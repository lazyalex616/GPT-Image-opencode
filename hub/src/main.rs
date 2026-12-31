mod agents;
mod api;
mod batch;
mod codex;
mod codex_visibility;
mod credentials;
mod desktop;
mod media;
mod settings;
mod skill;
mod usage;

use anyhow::{Context, Result, ensure};
use clap::{Args, Parser, Subcommand};
use gpt_image_hub::Job;
use serde_json::{Value, json};
use std::{
    env,
    io::{self, IsTerminal, Read},
    path::PathBuf,
    process::ExitCode,
};
use zeroize::Zeroizing;

#[derive(Parser)]
#[command(version, about)]
struct Cli {
    #[command(subcommand)]
    cmd: Action,
}

#[derive(Subcommand)]
enum Action {
    /// Check local Codex sign-in and presence of Hub credentials and shared skill.
    Status,
    /// Read account usage, reset windows and local image counts. Never generates.
    Quota,
    /// Read current subscription tool support and measured native outcomes.
    Capabilities,
    /// Read or replace local preferences. Does not authorize billing.
    Settings {
        #[arg(long)]
        stdin: bool,
    },
    /// Preferences shared by the installed and portable desktop managers.
    Desktop {
        #[command(subcommand)]
        command: Desktop,
    },
    /// List local batch summaries without prompts.
    Tasks,
    /// Start, preflight, pause, cancel, review or resume a batch.
    Batch {
        #[command(flatten)]
        input: Input,
        #[arg(long)]
        allow_api: bool,
    },
    /// Discover compatible agents or deploy one shared skill and user-local runtime.
    Agents {
        #[command(subcommand)]
        command: Agents,
    },
    /// Start interactive ChatGPT device sign-in through Codex.
    Login,
    /// Query the OpenAI API image model catalog with the dedicated key.
    Models,
    /// Manage the dedicated project API key.
    Key {
        #[command(subcommand)]
        command: Key,
    },
    /// Install or stage the portable skill and both binaries.
    Skill {
        #[command(subcommand)]
        command: Skill,
    },
    /// Validate one job and show the route without accessing an account.
    Plan(Input),
    /// Generate or edit once. The request is never retried on another route.
    Generate {
        #[command(flatten)]
        input: Input,
        /// Authorize a paid API request for this invocation only.
        #[arg(long)]
        allow_api: bool,
    },
}
#[derive(Subcommand)]
enum Desktop {
    Preferences,
    Save {
        #[arg(long, required = true)]
        stdin: bool,
    },
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct Management {
    id: String,
    operation: String,
}
#[derive(Subcommand)]
enum Agents {
    /// Read-only detection of local clients and existing installations.
    Scan,
    /// Manage the integration for one agent.
    Manage {
        #[arg(long, required = true)]
        stdin: bool,
    },
    /// Restore manager-owned files for selected agents.
    Repair {
        #[arg(long, required = true)]
        stdin: bool,
    },
    /// Unregister managed files without deleting credentials.
    Uninstall {
        #[arg(long, required = true)]
        confirm: bool,
    },
    /// Check for the latest verified Windows release and optionally install it.
    Update {
        #[arg(long)]
        apply: bool,
        #[arg(long, requires = "apply")]
        quiet: bool,
        #[arg(long, requires = "apply")]
        desktop: bool,
    },
    /// Install selected agent IDs from one JSON object on stdin.
    Deploy {
        #[arg(long, required = true)]
        stdin: bool,
    },
}
#[derive(Subcommand)]
enum Key {
    /// Save a project key from a pipe in Windows Credential Manager.
    Set {
        #[arg(long, required = true)]
        stdin: bool,
        #[arg(long)]
        replace: bool,
    },
}
#[derive(Subcommand)]
enum Skill {
    /// Install under ~/.agents/skills on an unmanaged machine.
    Install {
        #[arg(long,value_parser=["shared"])]
        target: String,
    },
    /// Write a complete gpt-image-hub directory under the selected parent.
    Export {
        #[arg(long)]
        dir: PathBuf,
    },
}
#[derive(Args)]
struct Input {
    /// Read one JSON job from standard input.
    #[arg(long, required_unless_present = "file", conflicts_with = "file")]
    stdin: bool,
    /// Read a UTF-8 JSON job from a file.
    #[arg(long)]
    file: Option<PathBuf>,
}
fn bounded(mut reader: impl Read, max: u64) -> Result<Zeroizing<String>> {
    let mut buf = Zeroizing::new(String::new());
    reader
        .by_ref()
        .take(max + 4)
        .read_to_string(&mut buf)
        .context("Expected UTF-8 input.")?;
    // Some UTF-8 Windows hosts add a preamble to redirected stdin.
    if buf.starts_with('\u{feff}') {
        buf.drain(..3);
    }
    ensure!(buf.len() as u64 <= max, "Input too large.");
    Ok(buf)
}
impl Input {
    fn text(self, max: u64) -> Result<Zeroizing<String>> {
        let source: Box<dyn Read> = match self.file {
            Some(path) => {
                ensure!(path.is_file(), "Expected a JSON job file.");
                Box::new(std::fs::File::open(path)?)
            }
            None => Box::new(io::stdin().lock()),
        };
        bounded(source, max)
    }
    fn read(self) -> Result<Job> {
        let buf = self.text(1024 * 1024)?;
        let mut job: Job = serde_json::from_str(&buf).map_err(|_| {
            anyhow::anyhow!(
                "Invalid job. Provide prompt, out and supported options in one JSON object."
            )
        })?;
        let explicit = serde_json::from_str::<Value>(&buf)?.get("mode").is_some();
        agents::require_enabled(job.agent.as_deref())?;
        settings::apply(&mut job, &settings::load()?, explicit)?;
        media::validate_paths(&job)?;
        Ok(job)
    }
}
fn generate_guarded(
    job: Job,
    allow_api: bool,
    before: impl FnOnce() -> Result<()>,
) -> Result<Value> {
    let cfg = settings::load()?;
    let mut submitted = false;
    let outcome = submit(&job, allow_api, &cfg, || {
        agents::require_enabled(job.agent.as_deref())?;
        before()?;
        submitted = true;
        Ok(())
    });
    let tracked = submitted && usage::record(&job, outcome.as_ref().ok(), cfg.unit_cents).is_ok();
    let mut receipt = outcome?;
    receipt["usageRecorded"] = json!(tracked);
    receipt["estimatedCents"] = if receipt["paid"] == true {
        if cfg.unit_cents > 0 {
            json!(cfg.unit_cents)
        } else {
            Value::Null
        }
    } else {
        json!(0)
    };
    Ok(receipt)
}
fn submit(
    job: &Job,
    allow_api: bool,
    cfg: &settings::Settings,
    before: impl FnOnce() -> Result<()>,
) -> Result<Value> {
    let plan = job.plan()?;
    plan.authorize(allow_api)?;
    if plan.paid {
        settings::check_paid(cfg)?;
    }
    let engine = media::sibling()?;
    media::require_engine(&engine)?;
    if plan.format == "gif" {
        media::require_gif_support(&engine)?;
    }
    let inputs = media::prepare(job, &engine, plan.paid)?;
    let dest = media::Destination::new(&job.out)?;
    let (bytes, meta) = if plan.paid {
        let key = credentials::load()?;
        let images = inputs
            .images
            .into_iter()
            .map(media::Reference::into_api_image)
            .collect();
        let mut payload = plan.payload(&job.prompt, images)?;
        if let Some(mask) = inputs.mask {
            payload["mask"] = mask;
        }
        api::generate(&key, payload, before)?
    } else {
        codex::generate(
            &plan.prompt(&job.prompt),
            plan.frame_count.zip(plan.frame_duration_ms),
            plan.background.as_deref() == Some("transparent"),
            inputs.images,
            before,
        )?
    };
    dest.finish(&engine, &bytes, &plan, meta)
        .context("Image received but validation or saving failed. Do not retry automatically.")
}
fn run(cmd: Action) -> Result<Value> {
    Ok(match cmd {
        Action::Status => {
            let subscription = codex::status();
            let (api, key_source, stored) = credentials::state();
            let bin = media::sibling()?;
            let engine =
                media::require_engine(&bin).is_ok() && media::require_gif_support(&bin).is_ok();
            json!({
                "codexInstalled":codex::executable().is_some(),
                "subscription":subscription.as_ref().copied().unwrap_or(false),
                "statusError":subscription.is_err(),"apiKey":api,"storedKey":stored,
                "keySource":key_source,"skill":skill::present(),"engine":engine
            })
        }
        Action::Settings { stdin: true } => settings::save(&bounded(io::stdin().lock(), 4096)?)?,
        Action::Settings { stdin: false } => serde_json::to_value(settings::load()?)?,
        Action::Desktop { command } => match command {
            Desktop::Preferences => desktop::preferences()?,
            Desktop::Save { .. } => desktop::save(&bounded(io::stdin().lock(), 4096)?)?,
        },
        Action::Batch { input, allow_api } => {
            batch::run(&input.text(32 * 1024 * 1024)?, allow_api)?
        }
        Action::Tasks => batch::list()?,
        Action::Capabilities => {
            let reported = codex::capabilities().unwrap_or(Value::Null);
            json!({"version":env!("CARGO_PKG_VERSION"),"subscription":{
              "provider":reported,"formats":["png","gif"],"requestFields":["aspectRatio","background","frame_count","frame_duration_ms","referenceRoles","exactText"],
              "verificationOnly":["verifySize","verifyModel"],"observed":usage::summary()["observedSubscription"]},
              "api":{"requiresConsent":true,"supportedModels":gpt_image_hub::MODELS,"formats":["png","gif","jpeg","webp","svg"],"mask":true}
            })
        }
        Action::Quota => {
            let mut info = codex::quota().unwrap_or_else(
                |_| json!({"plan":null,"image":{"available":false},"rateLimitsAvailable":false}),
            );
            info["local"] = usage::summary();
            info["low"] = json!(["primary", "secondary"].iter().any(|key| {
                info["codex"][key]["resetsAt"]
                    .as_i64()
                    .is_none_or(|at| at > chrono::Utc::now().timestamp())
                    && info["codex"][key]["remainingPercent"]
                        .as_u64()
                        .is_some_and(|v| v <= 10)
            }));
            info
        }
        Action::Agents { command } => match command {
            Agents::Scan => agents::scan()?,
            Agents::Manage { .. } => {
                let entry: Management = serde_json::from_str(&bounded(io::stdin().lock(), 4096)?)?;
                agents::manage(&entry.id, &entry.operation)?
            }
            Agents::Repair { .. } => agents::repair(&bounded(io::stdin().lock(), 4096)?)?,
            Agents::Uninstall { confirm } => {
                ensure!(confirm, "Explicit confirmation required.");
                agents::uninstall()?
            }
            Agents::Update {
                apply,
                quiet,
                desktop,
            } => agents::update(apply, quiet, desktop)?,
            Agents::Deploy { .. } => agents::deploy(&bounded(io::stdin().lock(), 4096)?)?,
        },
        Action::Login => {
            codex::login()?;
            json!({"subscription":true})
        }
        Action::Models => json!({"models":api::models(&credentials::load()?)?}),
        Action::Skill { command } => {
            let root = match command {
                Skill::Install { .. } => skill::shared()?,
                Skill::Export { dir } => dir,
            };
            let engine = media::sibling()?;
            media::require_engine(&engine)?;
            media::require_gif_support(&engine)?;
            json!({"path":skill::install(&root,&env::current_exe()?,&engine)?})
        }
        Action::Key {
            command: Key::Set { replace, .. },
        } => {
            ensure!(
                !io::stdin().is_terminal(),
                "Pipe a project key through stdin. Do not paste it into a terminal."
            );
            let key = bounded(io::stdin().lock(), 1026)?;
            credentials::set(key.trim_end_matches(['\n', '\r']), replace)?;
            json!({"storedKey":true})
        }
        Action::Plan(input) => {
            let p = input.read()?.plan()?;
            let cfg = settings::load()?;
            let mut info = serde_json::to_value(&p)?;
            info["estimatedCents"] = if !p.paid {
                json!(0)
            } else if cfg.unit_cents > 0 {
                json!(cfg.unit_cents)
            } else {
                Value::Null
            };
            info["budgetAllows"] = json!(!p.paid || settings::check_paid(&cfg).is_ok());
            info
        }
        Action::Generate { input, allow_api } => {
            generate_guarded(input.read()?, allow_api, || Ok(()))?
        }
    })
}
fn main() -> ExitCode {
    let cli = match Cli::try_parse() {
        Ok(c) => c,
        Err(e) if !e.use_stderr() => {
            let _ = e.print();
            return ExitCode::SUCCESS;
        }
        // Clap's raw error can include an accidental API key or prompt.
        Err(_) => {
            eprintln!("Invalid command. Use gpt-image-hub --help.");
            return ExitCode::from(2);
        }
    };
    match run(cli.cmd) {
        Ok(v) => {
            if serde_json::to_writer(io::stdout().lock(), &v).is_err() {
                return ExitCode::FAILURE;
            }
            println!();
            ExitCode::SUCCESS
        }
        Err(e) => {
            eprintln!("{e:#}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::bounded;
    #[test]
    fn only_one_optional_utf8_preamble_is_removed_before_applying_the_limit() {
        assert_eq!(
            bounded("\u{feff}中文".as_bytes(), 6).unwrap().as_str(),
            "中文"
        );
        assert!(bounded("\u{feff}中文".as_bytes(), 5).is_err());
        assert!(bounded("abc".as_bytes(), 2).is_err());
        assert_eq!(
            bounded("\u{feff}\u{feff}x".as_bytes(), 4).unwrap().as_str(),
            "\u{feff}x"
        );
    }
}
