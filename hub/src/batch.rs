//! Cross-client batches. The runner owns one OS lock for its lifetime. Short
//! transactions serialize control messages with the last pre-submit checkpoint.
//! No prompt, credential, reference bytes, provider text or manifest is persisted.
mod store;

use anyhow::{Context, Result, ensure};
use gpt_image_hub::Job;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::File,
    io::Read,
    path::{Path, PathBuf},
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};
use store::{Store, digest, now};

#[derive(Default, Deserialize, PartialEq, Eq, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Action {
    #[default]
    Run,
    Resume,
    Pause,
    Cancel,
    Status,
    Plan,
    Approve,
    Revise,
}

#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Shared {
    #[serde(default)]
    prompt: String,
    #[serde(default)]
    images: Vec<PathBuf>,
    #[serde(default, rename = "referenceRoles")]
    roles: Vec<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    id: String,
    job: Value,
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Request {
    id: String,
    #[serde(default)]
    action: Action,
    #[serde(default)]
    jobs: Vec<Entry>,
    #[serde(default)]
    shared: Shared,
    item: Option<String>,
    revision: Option<u32>,
    job: Option<Value>,
    concurrency: Option<usize>,
    adaptive: Option<bool>,
    max_total_requests: Option<usize>,
    max_paid_requests: Option<usize>,
    review_every: Option<usize>,
    preflight_retries: Option<usize>,
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 96
        && s.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_'))
}
fn file_hash(path: &Path, max: u64) -> Result<String> {
    ensure!(path.is_file(), "Expected an available local file.");
    let f = File::open(path)?;
    let mut hash = Sha256::new();
    let n = std::io::copy(&mut f.take(max + 1), &mut hash)?;
    ensure!(n <= max, "File exceeds the supported size.");
    Ok(format!("{:x}", hash.finalize()))
}
struct Prepared {
    job: Job,
    fingerprint: String,
    paid: bool,
}
impl Prepared {
    fn prepare(value: Value, shared: &Shared, s: &crate::settings::Settings) -> Result<Self> {
        let explicit = value.get("mode").is_some();
        let mut job: Job =
            serde_json::from_value(value).map_err(|_| anyhow::anyhow!("Invalid job fields."))?;
        crate::agents::require_enabled(job.agent.as_deref())?;
        ensure!(
            shared.roles.is_empty() || shared.roles.len() == shared.images.len(),
            "Provide one shared role per shared image."
        );
        ensure!(
            job.reference_roles.is_empty() || job.reference_roles.len() == job.images.len(),
            "Provide one role per image."
        );
        if !job.reference_roles.is_empty() || !shared.roles.is_empty() {
            job.reference_roles
                .resize(job.images.len(), "reference".into());
            let mut roles = shared.roles.clone();
            roles.resize(shared.images.len(), "shared reference".into());
            job.reference_roles.splice(..0, roles);
        }
        if !shared.prompt.is_empty() {
            job.prompt = format!("{}\n{}", shared.prompt, job.prompt);
        }
        job.images.splice(..0, shared.images.iter().cloned());
        crate::settings::apply(&mut job, s, explicit)?;
        crate::media::validate_paths(&job)?;
        let paid = job.plan()?.paid;
        let fingerprint = fingerprint(&job)?;
        Ok(Self {
            job,
            fingerprint,
            paid,
        })
    }
}
fn fingerprint(job: &Job) -> Result<String> {
    let mut v = serde_json::to_value(job)?;
    // A handoff to another agent must not trigger a new generation.
    if let Some(obj) = v.as_object_mut() {
        obj.remove("agent");
    }
    let refs = job
        .images
        .iter()
        .chain(&job.mask)
        .map(|p| file_hash(p, 12 * 1024 * 1024))
        .collect::<Result<Vec<_>>>()?;
    let path = std::path::absolute(&job.out)?;
    let body = digest(&serde_json::to_vec(&(&path, v, refs))?);
    #[cfg(windows)]
    let path = path.to_string_lossy().to_lowercase();
    // Separate the normalized destination hash so a one-item revision cannot
    // claim another item's output without access to the rest of the manifest.
    Ok(format!("{}:{body}", digest(&serde_json::to_vec(&path)?)))
}
fn output_key(fingerprint: &str) -> Result<&str> {
    fingerprint
        .split_once(':')
        .map(|p| p.0)
        .context("Missing destination binding. Resume with the complete manifest first.")
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
enum State {
    Queued,
    Submitted,
    Review,
    Completed,
    Uncertain,
}

#[derive(Serialize, Deserialize)]
struct Item {
    id: String,
    revision: u32,
    state: State,
    fingerprint: String,
    paid: bool,
    receipt: Option<Value>,
    history: Vec<Value>,
}
impl Item {
    fn new(id: &str, p: &Prepared) -> Self {
        Self {
            id: id.to_owned(),
            revision: 1,
            state: State::Queued,
            fingerprint: p.fingerprint.clone(),
            paid: p.paid,
            receipt: None,
            history: Vec::new(),
        }
    }
    fn intact(&self) -> bool {
        let Some(r) = &self.receipt else { return false };
        let Some(path) = r["path"].as_str() else {
            return false;
        };
        file_hash(Path::new(path), 32 * 1024 * 1024).is_ok_and(|h| r["sha256"] == h)
    }
}
#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Journal {
    id: String,
    items: Vec<Item>,
    attempts: usize,
    paid_attempts: usize,
    #[serde(default)]
    unit_cents: Option<u64>,
    max_total: usize,
    max_paid: usize,
    review_every: usize,
    paused: bool,
    cancelled: bool,
    limited: bool,
    updated_at: i64,
    reason: Option<String>,
}
fn fits_settings(
    s: &crate::settings::Settings,
    attempts: usize,
    paid_attempts: usize,
    unit: Option<u64>,
    paid: bool,
) -> bool {
    if attempts >= s.max_requests {
        return false;
    }
    if !paid {
        return true;
    }
    if unit != Some(s.unit_cents) || paid_attempts >= s.max_paid {
        return false;
    }
    s.budget_cents == 0
        || (s.unit_cents > 0 && (paid_attempts as u64) < s.budget_cents / s.unit_cents)
}

impl Journal {
    fn recover(&mut self) {
        for item in &mut self.items {
            if item.state == State::Submitted {
                item.state = State::Uncertain;
                self.reason = Some("interrupted".into());
            }
        }
    }
    fn summary(&self, active: bool, details: bool) -> Value {
        let count = |state| self.items.iter().filter(|i| i.state == state).count();
        let completed = count(State::Completed);
        let review = count(State::Review);
        let uncertain = count(State::Uncertain);
        let state = if self.cancelled {
            "cancelled"
        } else if uncertain > 0 {
            "uncertain"
        } else if completed == self.items.len() {
            "completed"
        } else if self.paused {
            "paused"
        } else if self.limited {
            "limited"
        } else if active {
            "running"
        } else if review > 0 {
            "review"
        } else {
            "queued"
        };
        let mut v = json!({"id":self.id,"state":state,"total":self.items.len(),"completed":completed,"review":review,
            "uncertain":uncertain,"attempts":self.attempts,"paidAttempts":self.paid_attempts,"unitCents":self.unit_cents,
            "updatedAt":self.updated_at,"inFlight":count(State::Submitted),"reason":self.reason,
            "reviewEvery":self.review_every,"maxTotalRequests":self.max_total,"maxPaidRequests":self.max_paid});
        if details {
            v["items"] = Value::Array(
                self.items
                    .iter()
                    .map(|i| {
                        json!({"id":i.id,"revision":i.revision,"state":i.state,"paid":i.paid,
                    "receipt":i.receipt,"history":i.history})
                    })
                    .collect(),
            );
        }
        v
    }
    fn stopped(&self, revise: bool) -> bool {
        self.paused
            || self.cancelled
            || self.limited
            || (!revise && self.items.iter().any(|i| i.state == State::Uncertain))
    }
    fn claim(&mut self, index: usize, revise: bool) -> Result<()> {
        ensure!(!self.stopped(revise), "Batch stopped.");
        let item = &mut self.items[index];
        ensure!(
            item.state == State::Queued
                && self.attempts < self.max_total
                && (!item.paid || self.paid_attempts < self.max_paid),
            "Request cap reached."
        );
        item.state = State::Submitted;
        self.attempts += 1;
        self.paid_attempts += usize::from(item.paid);
        Ok(())
    }
}

fn control(store: &Store, r: &Request) -> Result<Value> {
    if r.action == Action::Status {
        return store.report(true);
    }
    let _guard = if r.action == Action::Approve {
        Some(store.owner()?)
    } else {
        None
    };
    store.update(|j| {
        match r.action {
            Action::Pause => j.paused = true,
            Action::Cancel => j.cancelled = true,
            Action::Approve => {
                ensure!(!j.cancelled, "Cancelled batch.");
                let item = j
                    .items
                    .iter_mut()
                    .find(|i| Some(&i.id) == r.item.as_ref())
                    .context("Unknown item.")?;
                ensure!(
                    item.state == State::Review
                        && Some(item.revision) == r.revision
                        && item.intact(),
                    "Review requires an intact image and the matching revision."
                );
                item.state = State::Completed;
            }
            _ => unreachable!(),
        }
        Ok(())
    })?;
    drop(_guard);
    store.report(true)
}

pub fn list() -> Result<Value> {
    store::list()
}

pub fn run(input: &str, allow_api: bool) -> Result<Value> {
    let mut r: Request = serde_json::from_str(input)
        .map_err(|_| anyhow::anyhow!("Invalid batch JSON or unknown field."))?;
    ensure!(
        valid(&r.id),
        "Choose a batch ID with 1–96 bytes of letters, digits, - or _."
    );
    if matches!(
        r.action,
        Action::Pause | Action::Cancel | Action::Status | Action::Approve
    ) {
        return control(&Store::new(&r.id)?, &r);
    }
    let s = crate::settings::load()?;
    let concurrency = r.concurrency.unwrap_or(s.concurrency);
    let retries = r.preflight_retries.unwrap_or(0);
    ensure!(
        (1..=32).contains(&concurrency) && retries <= 2,
        "Use concurrency 1–32 and preflightRetries 0–2."
    );
    ensure!(
        r.review_every.is_none_or(|v| v <= 1000),
        "Use reviewEvery 0–1000."
    );
    let revising = r.action == Action::Revise;
    if revising {
        ensure!(r.jobs.is_empty(), "Revise one item at a time.");
        r.jobs.push(Entry {
            id: r.item.clone().context("Missing item ID.")?,
            job: r.job.take().context("Missing revised job.")?,
        });
    } else {
        ensure!(
            r.job.is_none() && r.item.is_none() && r.revision.is_none(),
            "Only revise can replace an item."
        );
    }
    ensure!((1..=1000).contains(&r.jobs.len()), "Provide 1–1000 jobs.");
    let mut prepared = HashMap::new();
    let mut outputs = HashSet::new();
    let mut items = vec![];
    for entry in r.jobs {
        ensure!(
            valid(&entry.id) && !prepared.contains_key(&entry.id),
            "Invalid or duplicate item ID."
        );
        let p = Prepared::prepare(entry.job, &r.shared, &s)?;
        let out = output_key(&p.fingerprint)?.to_owned();
        ensure!(outputs.insert(out), "Use a different output path per item.");
        items.push(Item::new(&entry.id, &p));
        prepared.insert(entry.id, p);
    }
    let paid = items.iter().filter(|i| i.paid).count();
    let unit = s.unit_cents;
    ensure!(
        s.budget_cents == 0 || unit > 0,
        "Set an estimated unit cost before using a budget."
    );
    let mut paid_limit = s.max_paid;
    if s.budget_cents > 0 {
        paid_limit = paid_limit.min(usize::try_from(s.budget_cents / unit)?);
    }
    if r.action == Action::Plan {
        return Ok(
            json!({"id":r.id,"total":items.len(),"paid":paid,"subscription":items.len()-paid,
            "concurrency":concurrency,"maxTotalRequests":r.max_total_requests.unwrap_or(s.max_requests).min(s.max_requests),
            "maxPaidRequests":r.max_paid_requests.unwrap_or(0).min(paid_limit),
            "estimatedCostCents":if unit==0{None}else{Some(unit.saturating_mul(paid as u64))}}),
        );
    }
    ensure!(
        paid == 0 || allow_api,
        "Batch includes paid jobs. Use --allow-api and set maxPaidRequests explicitly."
    );
    let store = Store::new(&r.id)?;
    let _owner = store.owner()?;
    let guard = store.transaction()?;
    let mut j = if let Some(mut j) = store.read()? {
        j.recover();
        ensure!(!j.cancelled, "Cancelled batch. Use a new ID.");
        if j.unit_cents.is_none() && j.paid_attempts == 0 {
            j.unit_cents = Some(unit);
        }
        ensure!(
            paid == 0 || j.unit_cents == Some(unit),
            "Batch price missing or changed. Verify previous paid calls and restore the original unit estimate."
        );
        if revising {
            let destination = output_key(&items[0].fingerprint)?;
            for sibling in &j.items {
                if sibling.id != items[0].id {
                    ensure!(
                        output_key(&sibling.fingerprint)? != destination,
                        "Use a different output path per item."
                    );
                }
            }
            let i = j
                .items
                .iter_mut()
                .find(|i| Some(&i.id) == r.item.as_ref())
                .context("Unknown item.")?;
            ensure!(
                r.revision == Some(i.revision)
                    && matches!(i.state, State::Review | State::Uncertain | State::Completed),
                "Provide the current revision of a finished or uncertain item."
            );
            i.history
                .push(json!({"revision":i.revision,"state":i.state,"receipt":i.receipt}));
            i.revision = i
                .revision
                .checked_add(1)
                .context("Revision limit reached.")?;
            i.state = State::Queued;
            i.receipt = None;
            i.fingerprint = items[0].fingerprint.clone();
            i.paid = items[0].paid;
        } else {
            ensure!(
                items.len() == j.items.len()
                    && items.iter().zip(&j.items).all(|(a, b)| a.id == b.id
                        && a.paid == b.paid
                        && (a.fingerprint == b.fingerprint
                            || a.fingerprint
                                .split_once(':')
                                .is_some_and(|(_, body)| body == b.fingerprint))),
                "Manifest changed. Supply the same ordered jobs and references, or explicitly revise one item."
            );
            for (old, new) in j.items.iter_mut().zip(items) {
                old.fingerprint = new.fingerprint;
            }
            if let Some(n) = r.review_every {
                ensure!(j.review_every == n, "Review interval changed.")
            }
            for i in &mut j.items {
                if matches!(i.state, State::Completed | State::Review) && !i.intact() {
                    i.state = State::Uncertain;
                    j.reason = Some("outputChanged".into());
                }
            }
        }
        if matches!(r.action, Action::Resume | Action::Revise) {
            j.paused = false;
            j.limited = false;
            if !j.items.iter().any(|i| i.state == State::Uncertain) {
                j.reason = None;
            }
            j.max_total = r
                .max_total_requests
                .unwrap_or(j.max_total)
                .min(s.max_requests);
            j.max_paid = r.max_paid_requests.unwrap_or(j.max_paid).min(paid_limit);
        } else {
            j.max_total = j
                .max_total
                .min(r.max_total_requests.unwrap_or(j.max_total))
                .min(s.max_requests);
            j.max_paid = j
                .max_paid
                .min(r.max_paid_requests.unwrap_or(j.max_paid))
                .min(paid_limit);
        }
        j
    } else {
        ensure!(r.action == Action::Run, "Start the batch using action run.");
        Journal {
            id: r.id,
            items,
            attempts: 0,
            paid_attempts: 0,
            unit_cents: Some(unit),
            max_total: r
                .max_total_requests
                .unwrap_or(s.max_requests)
                .min(s.max_requests),
            max_paid: r.max_paid_requests.unwrap_or(0).min(paid_limit),
            review_every: r.review_every.unwrap_or(0),
            paused: false,
            cancelled: false,
            limited: false,
            updated_at: now(),
            reason: None,
        }
    };
    ensure!(
        j.max_total > 0 && (paid == 0 || j.max_paid > 0),
        "No request budget. Paid jobs require maxPaidRequests."
    );
    ensure!(
        !revising || (j.attempts < j.max_total && (paid == 0 || j.paid_attempts < j.max_paid)),
        "No request budget remains for this revision. Review the batch caps."
    );
    store.save(&mut j)?;
    drop(guard);
    execute(
        &store,
        &prepared,
        concurrency,
        r.adaptive.unwrap_or(true),
        retries,
        revising,
    )?;
    Ok(store
        .read()?
        .context("Missing journal.")?
        .summary(false, true))
}

// Keep a strictly typed allow-list for data retained across sessions.
fn verified_receipt(r: &Value) -> Result<Value> {
    let path = r["path"].as_str().context("Missing saved image path.")?;
    let hash = file_hash(Path::new(path), 32 * 1024 * 1024)?;
    let mut safe = json!({"sha256":hash});
    for key in [
        "path",
        "route",
        "paid",
        "format",
        "native",
        "loopPlays",
        "alpha",
        "motion",
        "bytes",
        "width",
        "height",
        "transparent",
        "frames",
        "durationMs",
        "frameDelaysMs",
        "satisfied",
        "estimatedCents",
        "usageRecorded",
        "unconfirmed",
    ] {
        if !r[key].is_null() {
            safe[key] = r[key].clone();
        }
    }
    Ok(safe)
}

fn dispatch(
    store: &Store,
    index: usize,
    p: &Prepared,
    retries: usize,
    revising: bool,
) -> Result<bool> {
    for retry in 0..=retries {
        let mut job = p.job.clone();
        job.retry = retry > 0;
        let mut accepted = false;
        let mut blocked = false;
        let mut checkpoint_failed = false;
        if fingerprint(&job).as_ref().ok() != Some(&p.fingerprint) {
            store.update(|j| {
                j.paused = true;
                j.reason = Some("referencesChanged".into());
                Ok(())
            })?;
            return Ok(false);
        }
        let receipt = crate::generate_guarded(job, p.paid, || {
            // The only transition that permits an external request. There is no
            // automatic retry after this checkpoint, even after a process crash.
            checkpoint_failed = true;
            store.update(|j| {
                if j.stopped(revising) {
                    return Ok(());
                }
                if fingerprint(&p.job).as_ref().ok() != Some(&p.fingerprint) {
                    j.paused = true;
                    j.reason = Some("referencesChanged".into());
                    return Ok(());
                }
                let live = crate::settings::load()?;
                if !fits_settings(&live, j.attempts, j.paid_attempts, j.unit_cents, p.paid) {
                    j.limited = true;
                    j.reason = Some("settingsChanged".into());
                    return Ok(());
                }
                if j.attempts >= j.max_total || (p.paid && j.paid_attempts >= j.max_paid) {
                    j.limited = true;
                    return Ok(());
                }
                j.claim(index, revising)?;
                accepted = true;
                Ok(())
            })?;
            checkpoint_failed = false;
            blocked = !accepted;
            ensure!(accepted, "Dispatch paused or capped.");
            Ok(())
        })
        .and_then(|r| verified_receipt(&r));
        ensure!(
            !checkpoint_failed,
            "Could not commit the pre-submit checkpoint."
        );
        if accepted {
            store.update(|j| {
                let i = &mut j.items[index];
                ensure!(
                    i.state == State::Submitted,
                    "Batch changed during generation."
                );
                if let Ok(r) = &receipt {
                    i.state = if j.review_every > 0 || r["satisfied"] != true {
                        State::Review
                    } else {
                        State::Completed
                    };
                    i.receipt = Some(r.clone());
                } else {
                    i.state = State::Uncertain;
                    j.reason = Some("verifyBeforeRetry".into());
                }
                Ok(())
            })?;
            return Ok(receipt.is_ok() && retry == 0);
        }
        if blocked {
            return Ok(false);
        }
        if retry < retries {
            thread::sleep(Duration::from_millis(250 * (retry as u64 + 1)));
            continue;
        }
        store.update(|j| {
            j.paused = true;
            j.reason = Some("preflightFailed".into());
            Ok(())
        })?;
    }
    Ok(false)
}

struct Window {
    cap: usize,
    active: usize,
    adaptive: bool,
    good: usize,
    baseline: Option<f64>,
}
impl Window {
    fn new(cap: usize, adaptive: bool) -> Self {
        Self {
            cap,
            active: if adaptive { cap.min(3) } else { cap },
            adaptive,
            good: 0,
            baseline: None,
        }
    }
    fn observe(&mut self, ok: bool, elapsed: Duration) {
        if !self.adaptive {
            return;
        }
        let seconds = elapsed.as_secs_f64();
        let old = self.baseline.unwrap_or(seconds);
        if !ok || seconds > 2. * old {
            self.active = (self.active / 2).max(1);
            self.good = 0;
        } else {
            self.good += 1;
            if self.good >= self.active {
                self.active = (self.active * 2).min(self.cap);
                self.good = 0;
            }
        }
        if ok {
            self.baseline = Some(old * 0.8 + seconds * 0.2);
        }
    }
}

fn exhausted(quota: &Value, now: i64) -> bool {
    quota["rateLimitsAvailable"] == true
        && ["primary", "secondary"].iter().any(|&key| {
            let window = &quota["codex"][key];
            window["remainingPercent"].as_u64() == Some(0)
                && window["resetsAt"].as_i64().is_none_or(|t| t > now)
        })
}

fn execute(
    store: &Store,
    prepared: &HashMap<String, Prepared>,
    cap: usize,
    adaptive: bool,
    retries: usize,
    revising: bool,
) -> Result<()> {
    let mut window = Window::new(cap, adaptive);
    thread::scope(|scope| -> Result<()> {
        let (tx, rx) = mpsc::channel();
        let mut pending = HashSet::<usize>::new();
        let mut waiting: Option<Instant> = None;
        let mut checked: Option<Instant> = None;
        loop {
            let guard = store.transaction()?;
            let j = store.read()?.context("Missing journal.")?;
            drop(guard);
            let review = j.review_every.clamp(1, 1000);
            let head = j
                .items
                .iter()
                .position(|i| i.state != State::Completed)
                .unwrap_or(j.items.len());
            let stop = if revising || j.review_every == 0 {
                j.items.len()
            } else {
                (head / review + 1) * review
            };
            let barrier = j.items.iter().any(|i| {
                i.state == State::Review
                    && (j.review_every == 0
                        || i.receipt.as_ref().is_some_and(|r| r["satisfied"] != true))
            });
            let mut busy = false;
            let mut budget = j.max_total.saturating_sub(j.attempts);
            let mut paid = j.max_paid.saturating_sub(j.paid_attempts);
            for index in &pending {
                let i = &j.items[*index];
                if i.state == State::Queued {
                    budget = budget.saturating_sub(1);
                    paid = paid.saturating_sub(usize::from(i.paid));
                }
            }
            if !j.stopped(revising) && (revising || !barrier) {
                for (index, item) in j.items.iter().enumerate().take(stop) {
                    if pending.len() >= window.active {
                        break;
                    }
                    if item.state != State::Queued || pending.contains(&index) {
                        continue;
                    }
                    let Some(p) = prepared.get(&item.id) else {
                        continue;
                    };
                    if budget == 0 || (p.paid && paid == 0) {
                        if pending.is_empty() {
                            store.update(|j| {
                                j.limited = true;
                                Ok(())
                            })?;
                        }
                        break;
                    }
                    // Only query the official client for a dispatchable subscription item.
                    // Missing rate data cannot prove exhaustion. Never switch billing routes.
                    if !p.paid && checked.is_none_or(|t| t.elapsed() >= Duration::from_secs(300)) {
                        checked = Some(Instant::now());
                        if crate::codex::quota().is_ok_and(|v| exhausted(&v, now())) {
                            store.update(|j| {
                                j.paused = true;
                                j.reason = Some("subscriptionExhausted".into());
                                Ok(())
                            })?;
                            break;
                        }
                    }
                    let Some(slot) = store.slot()? else {
                        busy = true;
                        break;
                    };
                    waiting = None;
                    pending.insert(index);
                    budget -= 1;
                    paid -= usize::from(p.paid);
                    let sender = tx.clone();
                    thread::Builder::new().spawn_scoped(scope, move || {
                        let _permit = slot;
                        let start = Instant::now();
                        let result = std::panic::catch_unwind(|| {
                            dispatch(store, index, p, retries, revising)
                        })
                        .unwrap_or_else(|_| {
                            Err(anyhow::anyhow!(
                                "Worker stopped. Inspect status before retrying."
                            ))
                        });
                        let _ = sender.send((index, result, start.elapsed()));
                    })?;
                }
            }
            if pending.is_empty() {
                if !busy {
                    break;
                }
                if waiting.get_or_insert_with(Instant::now).elapsed() > Duration::from_secs(120) {
                    store.update(|j| {
                        j.paused = true;
                        j.reason = Some("workersBusy".into());
                        Ok(())
                    })?;
                    break;
                }
                thread::sleep(Duration::from_millis(250));
            } else {
                let (index, result, elapsed) = rx.recv()?;
                pending.remove(&index);
                window.observe(result?, elapsed);
            }
        }
        Ok(())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn authorize_only_with_matching_estimate_and_enough_remaining_budget() {
        let mut s = crate::settings::Settings {
            max_requests: 5,
            max_paid: 4,
            unit_cents: 7,
            budget_cents: 15,
            ..Default::default()
        };
        assert!(fits_settings(&s, 4, 1, Some(7), true));
        assert!(!fits_settings(&s, 4, 2, Some(7), true));
        assert!(!fits_settings(&s, 4, 1, Some(6), true));
        assert!(!fits_settings(&s, 4, 1, None, true));
        assert!(fits_settings(&s, 4, 1, None, false));
        assert!(!fits_settings(&s, 5, 1, None, false));
        s.max_paid = 1;
        assert!(!fits_settings(&s, 4, 1, Some(7), true));
        s.unit_cents = 0;
        assert!(!fits_settings(&s, 1, 0, Some(0), true));
    }
    #[test]
    fn only_an_unexpired_empty_window_pauses_dispatch() {
        assert!(!exhausted(&json!({}), 1));
        let v = json!({"rateLimitsAvailable":true,"codex":{"primary":{"remainingPercent":5},"secondary":{"remainingPercent":0,"resetsAt":120}}});
        assert!(exhausted(&v, 119));
        assert!(!exhausted(&v, 120));
        assert!(!exhausted(
            &json!({"rateLimitsAvailable":true,"codex":{"primary":{"remainingPercent":10}}}),
            1
        ));
    }

    #[test]
    fn adaptive_window_fills_then_slows_and_honors_user_cap() {
        let mut w = Window::new(8, true);
        assert_eq!(w.active, 3);
        for _ in 0..3 {
            w.observe(true, Duration::from_secs(10));
        }
        assert_eq!(w.active, 6);
        for _ in 0..6 {
            w.observe(true, Duration::from_secs(10));
        }
        assert_eq!(w.active, 8);
        w.observe(true, Duration::from_secs(24));
        assert_eq!(w.active, 4);
        for _ in 0..8 {
            w.observe(false, Duration::from_secs(1));
        }
        assert_eq!(w.active, 1);
        let mut fixed = Window::new(32, false);
        fixed.observe(false, Duration::from_secs(5));
        assert_eq!(fixed.active, 32);
    }

    #[test]
    fn references_are_bound_to_content_not_client_identity() {
        let tmp = tempfile::tempdir().unwrap();
        let path = tmp.path().join("ref.png");
        std::fs::write(&path, b"foo").unwrap();
        let mut job = Job {
            out: tmp.path().join("out.png"),
            images: vec![path.clone()],
            agent: Some("codex".into()),
            ..Default::default()
        };
        let key = fingerprint(&job).unwrap();
        job.agent = Some("opencode".into());
        assert_eq!(key, fingerprint(&job).unwrap());
        std::fs::write(&path, b"bar").unwrap();
        assert_ne!(key, fingerprint(&job).unwrap());
    }
}
