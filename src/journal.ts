import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import { join } from "node:path"
import type { DatabaseSync } from "node:sqlite"
import { setTimeout as sleep } from "node:timers/promises"
import type { Priority } from "./queue"
import type { ImageGenerationDetails } from "./types"

export type JournalOptions = { batchStateDir?: string; baseURL?: string; concurrency: number }
export const hash = (s: string | Uint8Array) => createHash("sha256").update(s).digest("hex")
export const stateDir = (opts: JournalOptions) =>
  opts.batchStateDir ?? join(homedir(), ".local", "state", "gpt-image-opencode")
const running = "('waiting','reserved','submitted','writing','recovering')"
function dead(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
  }
}
export async function journal(opts: JournalOptions, dir: string) {
  const { DatabaseSync } = await import("node:sqlite")
  const root = stateDir(opts)
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  const file = join(root, "requests.sqlite")
  const handle = await fs.open(file, "a", 0o600)
  const empty = await handle
    .stat()
    .then((info) => info.size === 0)
    .finally(() => handle.close())
  const db = new DatabaseSync(file)
  try {
    db.exec("PRAGMA busy_timeout=5000")
    // Incremental mode needs a pointer map from the first schema write.
    // Leave existing databases intact; never rebuild a live journal.
    if (empty) db.exec("PRAGMA auto_vacuum=INCREMENTAL")
    db.exec(`PRAGMA secure_delete=ON;
 CREATE TABLE IF NOT EXISTS attempt(
 id TEXT PRIMARY KEY,project TEXT NOT NULL,route TEXT NOT NULL,kind TEXT NOT NULL,
 state TEXT NOT NULL,pid INTEGER,issued INTEGER,updated INTEGER,priority INTEGER,ceiling INTEGER,
 fingerprint TEXT,info TEXT NOT NULL, problem TEXT);
 CREATE INDEX IF NOT EXISTS active ON attempt(route,state);
 CREATE INDEX IF NOT EXISTS history ON attempt(project,issued);
 CREATE TABLE IF NOT EXISTS pending(id TEXT PRIMARY KEY,content BLOB NOT NULL,digest TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS hold(route TEXT PRIMARY KEY,until_ms INTEGER,cause TEXT);
 `)
    const j = new Journal(
      db,
      hash(await fs.realpath(dir)),
      hash(opts.baseURL ? new URL(opts.baseURL).href.replace(/\/+$/, "") : "direct"),
      opts.concurrency,
    )
    j.reap()
    return j
  } catch (e) {
    db.close()
    throw e
  }
}

export class Journal {
  readonly id = randomUUID()
  constructor(
    private db: DatabaseSync,
    private project: string,
    private route: string,
    private ceiling: number,
  ) {}
  close() {
    this.db.close()
  }
  private tx<T>(fn: () => T) {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      const result = fn()
      this.db.exec("COMMIT")
      return result
    } catch (e) {
      this.db.exec("ROLLBACK")
      throw e
    }
  }
  reap() {
    const rows = this.db.prepare(`SELECT DISTINCT pid FROM attempt WHERE state IN ${running}`).all()
    for (const r of rows) {
      if (dead(Number(r.pid))) {
        this.db
          .prepare(`UPDATE attempt SET state=CASE WHEN state IN ('writing','recovering') THEN 'recoverable'
       WHEN state='submitted' THEN 'unknown' ELSE 'not_sent' END,updated=? WHERE pid=? AND state IN ${running}`)
          .run(Date.now(), r.pid)
      }
    }
  }
  hold() {
    const r = this.db
      .prepare("SELECT until_ms AS resetAt,cause FROM hold WHERE route=? AND until_ms>?")
      .get(this.route, Date.now())
    return r ? { resetAt: Number(r.resetAt), cause: String(r.cause) } : undefined
  }
  private ready() {
    const hold = this.hold()
    if (hold)
      throw Object.assign(
        new Error(`No request sent. Shared ${hold.cause} hold until ${new Date(hold.resetAt).toISOString()}.`),
        { kind: hold.cause, retryAfterMs: hold.resetAt - Date.now(), resetAt: hold.resetAt, outcome: "not_sent" },
      )
  }
  cooldown(resetAt: number, cause: string) {
    this.db
      .prepare(
        `INSERT INTO hold VALUES(?,?,?) ON CONFLICT(route) DO UPDATE SET until_ms=excluded.until_ms,cause=excluded.cause WHERE excluded.until_ms>hold.until_ms`,
      )
      .run(this.route, resetAt, cause)
  }
  async reserve(
    kind: string,
    priority: Priority,
    info: ImageGenerationDetails,
    fingerprint: string | undefined,
    signal?: AbortSignal,
  ) {
    this.tx(() => {
      this.ready()
      if (
        fingerprint &&
        this.db
          .prepare(`SELECT id FROM attempt WHERE project=? AND route=? AND fingerprint=? AND state IN ${running}`)
          .get(this.project, this.route, fingerprint)
      )
        throw new Error("Duplicate image request already active. No request sent.")
      const t = Date.now()
      this.db
        .prepare("INSERT INTO attempt VALUES(?,?,?,?,'waiting',?,?,?,?,?,?,?,NULL)")
        .run(
          this.id,
          this.project,
          this.route,
          kind,
          process.pid,
          t,
          t,
          { interactive: 2, normal: 1, background: 0 }[priority],
          this.ceiling,
          fingerprint ?? null,
          JSON.stringify(info),
        )
    })
    for (let i = 0; ; i++) {
      signal?.throwIfAborted()
      if (i > 0 && i % 40 === 0) this.reap()
      if (i >= 4800) throw new Error("Global image queue timed out. No request sent.")
      const acquired = this.tx(() => {
        this.ready()
        const slot = this.db
          .prepare(
            `SELECT sum(state<>'waiting') AS busy,min(ceiling) AS cap FROM attempt WHERE route=? AND state IN ${running}`,
          )
          .get(this.route)
        if (!slot || Number(slot.busy) >= Number(slot.cap)) return false
        const first = this.db
          .prepare(
            "SELECT id FROM attempt WHERE route=? AND state='waiting' ORDER BY priority+((?-issued)/5000) DESC,rowid LIMIT 1",
          )
          .get(this.route, Date.now())
        if (first?.id !== this.id) return false
        this.set("reserved")
        return true
      })
      if (acquired) return
      await sleep(125, undefined, { signal })
    }
  }
  submitted() {
    this.ready()
    this.set("submitted")
  }
  set(state: string, problem?: string) {
    this.db
      .prepare("UPDATE attempt SET state=?,updated=?,problem=? WHERE id=?")
      .run(state, Date.now(), problem ?? null, this.id)
  }
  // Store one transient copy while the platform writer validates and commits it.
  // Both the state and content change together, even after a process exit.
  stage(bytes: Buffer, info: ImageGenerationDetails) {
    this.tx(() => {
      this.db.prepare("INSERT INTO pending VALUES(?,?,?)").run(this.id, bytes, hash(bytes))
      this.db
        .prepare("UPDATE attempt SET state='writing',info=?,updated=? WHERE id=?")
        .run(JSON.stringify(info), Date.now(), this.id)
    })
  }
  finish(id: string, actual: Record<string, unknown>) {
    const released = this.tx(() => {
      const changed = this.db
        .prepare(
          "UPDATE attempt SET state='saved',problem=NULL, info=json_patch(info,?),updated=? WHERE id=? AND project=? AND route=?",
        )
        .run(JSON.stringify(actual), Date.now(), id, this.project, this.route)
      if (!changed.changes) throw new Error("No matching request in this project and route")
      const deleted = this.db.prepare("DELETE FROM pending WHERE id=?").run(id)
      this.db
        .prepare(
          "DELETE FROM attempt WHERE rowid IN (SELECT rowid FROM attempt WHERE project=? AND route=? AND state IN ('saved','rejected','not_sent') ORDER BY issued DESC LIMIT 50 OFFSET 500)",
        )
        .run(this.project, this.route)
      return deleted.changes
    })
    if (released) {
      try {
        // At most one 32 MiB response worth of 4 KiB pages per commit.
        // Do this after publication. Compaction failure cannot undo a saved receipt.
        this.db.exec("PRAGMA incremental_vacuum(8192)")
      } catch {
        /* A later save can reclaim pages after contention subsides. */
      }
    }
  }
  take(id: string) {
    return this.tx(() => {
      const changed = this.db
        .prepare(
          "UPDATE attempt SET state='recovering',pid=?,updated=? WHERE id=? AND project=? AND route=? AND state='recoverable'",
        )
        .run(process.pid, Date.now(), id, this.project, this.route)
      if (!changed.changes) throw new Error("No recoverable request with this ID in this project")
      const row = this.db.prepare("SELECT content,digest FROM pending WHERE id=?").get(id)
      if (!row || !(row.content instanceof Uint8Array) || hash(row.content) !== row.digest)
        throw new Error("Recovery payload failed integrity check")
      return Buffer.from(row.content)
    })
  }
  releaseRecovery(id: string) {
    this.db
      .prepare(
        "UPDATE attempt SET state='recoverable',updated=? WHERE id=? AND project=? AND route=? AND state='recovering'",
      )
      .run(Date.now(), id, this.project, this.route)
  }
  history(limit: number) {
    const rows = this.db
      .prepare(
        "SELECT id,kind,state,issued,updated,problem,info FROM attempt WHERE project=? AND route=? ORDER BY issued DESC,rowid DESC LIMIT ?",
      )
      .all(this.project, this.route, limit)
    return rows.map(({ info, id, state, ...r }) => ({
      ...r,
      id: String(id),
      state: String(state),
      details: JSON.parse(String(info)),
    }))
  }
  status() {
    const counts = this.db
      .prepare("SELECT state,count(*) AS n FROM attempt WHERE project=? AND route=? GROUP BY state")
      .all(this.project, this.route)
    const hold = this.hold()
    // Keep recovery IDs discoverable even after newer successes fill history.
    const recoverableIds = this.db
      .prepare(
        "SELECT id FROM attempt WHERE project=? AND route=? AND state='recoverable' ORDER BY updated DESC,rowid DESC LIMIT 100",
      )
      .all(this.project, this.route)
      .map((r) => String(r.id))
    return {
      recoverableIds,
      counts: Object.fromEntries(counts.map((r) => [String(r.state), Number(r.n)])),
      ...(hold
        ? {
            hold: {
              ...hold,
              resetBeijing: new Date(hold.resetAt).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai" }),
              resetLocal: new Date(hold.resetAt).toLocaleString("en-CA", { timeZoneName: "short" }),
            },
          }
        : {}),
    }
  }
}
