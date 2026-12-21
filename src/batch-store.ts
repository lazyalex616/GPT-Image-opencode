import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import type { DatabaseSync } from "node:sqlite"
import type { ImageGenerationDetails } from "./types"

export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex")
export type Point = { id: string; revision: number }
export type RecordState = "running" | "unknown" | "rejected" | "done"
export type Revision = Point & {
  fingerprint: string
  state: RecordState
  file: string
  sha: string
  width: number
  height: number
  review: number
  parent: string
}
export type Progress = {
  file: string
  sha: string
  config: string
  total: number
  position: number
  submitted: number
  budget: number
  state: string
}

export async function openStore(scope: string, options?: Record<string, unknown>) {
  const location = options?.batchStateDir ?? path.join(homedir(), ".local", "state", "gpt-image-opencode")
  if (typeof location !== "string" || !path.isAbsolute(location))
    throw new Error("Expected an absolute batch state directory")
  const { DatabaseSync } = await import("node:sqlite")
  await fs.mkdir(location, { recursive: true, mode: 0o700 })
  const filename = path.join(location, "batch.sqlite")
  // A private database outside the project prevents committing receipts with artwork.
  const handle = await fs.open(filename, "a", 0o600)
  await handle.close()
  const db = new DatabaseSync(filename)
  try {
    db.exec(`PRAGMA busy_timeout=3000;
      CREATE TABLE IF NOT EXISTS revision(
        scope TEXT, id TEXT, revision INTEGER, fingerprint TEXT, parent TEXT, state TEXT,
        file TEXT DEFAULT '', sha TEXT DEFAULT '', width INTEGER DEFAULT 0, height INTEGER DEFAULT 0,
        review INTEGER DEFAULT 0, PRIMARY KEY(scope,id,revision), UNIQUE(scope,id,fingerprint));
      CREATE TABLE IF NOT EXISTS lease(scope TEXT PRIMARY KEY, owner TEXT, pid INTEGER, slots INTEGER, ceiling INTEGER);
      CREATE TABLE IF NOT EXISTS pending_control(scope TEXT PRIMARY KEY, owner TEXT, state TEXT);
      CREATE TABLE IF NOT EXISTS progress(scope TEXT PRIMARY KEY,file TEXT,sha TEXT,config TEXT,total INTEGER,position INTEGER,submitted INTEGER,budget INTEGER,state TEXT);
      CREATE TABLE IF NOT EXISTS delivery(scope TEXT,tag TEXT,file TEXT,sha TEXT,PRIMARY KEY(scope,tag));
      CREATE TABLE IF NOT EXISTS provider_receipt(scope TEXT,id TEXT,revision INTEGER,details TEXT,PRIMARY KEY(scope,id,revision));
      CREATE TABLE IF NOT EXISTS asset_order(scope TEXT,id TEXT,PRIMARY KEY(scope,id));
      CREATE TABLE IF NOT EXISTS throttle(id INTEGER PRIMARY KEY, until_ms INTEGER);`)
    return new Store(db, scope)
  } catch (e) {
    db.close()
    throw e
  }
}

function dead(pid: number) {
  try {
    process.kill(pid, 0)
    return false
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "ESRCH"
  }
}

export class Store {
  private readonly owner = randomUUID()
  constructor(
    private db: DatabaseSync,
    private scope: string,
  ) {}

  private transaction<T>(action: () => T): T {
    this.db.exec("BEGIN IMMEDIATE")
    try {
      for (const row of this.db.prepare("SELECT DISTINCT pid FROM lease").all()) {
        if (dead(Number(row.pid))) this.db.prepare("DELETE FROM lease WHERE pid=?").run(row.pid)
      }
      const result = action()
      this.db.exec("COMMIT")
      return result
    } catch (e) {
      this.db.exec("ROLLBACK")
      throw e
    }
  }

  claim(ceiling: number) {
    this.transaction(() => {
      const change = this.db
        .prepare("INSERT OR IGNORE INTO lease VALUES (?,?,?,0,?)")
        .run(this.scope, this.owner, process.pid, ceiling)
      if (!change.changes) throw new Error("Batch already running. Use history to check progress.")
      // Dead owners can leave submitted calls without a final receipt.
      this.db.prepare("UPDATE revision SET state='unknown' WHERE scope=? AND state='running'").run(this.scope)
    })
  }

  recover() {
    this.transaction(() => {
      if (this.db.prepare("SELECT 1 FROM lease WHERE scope=?").get(this.scope)) return
      this.db.prepare("UPDATE revision SET state='unknown' WHERE scope=? AND state='running'").run(this.scope)
      this.db.prepare("UPDATE progress SET state='interrupted' WHERE scope=? AND state='running'").run(this.scope)
    })
  }

  progress() {
    return this.db
      .prepare("SELECT file,sha,config,total,position,submitted,budget,state FROM progress WHERE scope=?")
      .get(this.scope) as Progress | undefined
  }

  begin(p: Progress, ids: string[]) {
    this.transaction(() => {
      // A host permission prompt can keep preflight open for minutes. Honor
      // another session's stop request before admitting the first submission.
      const stop = this.db
        .prepare("SELECT state FROM pending_control WHERE scope=? AND owner=?")
        .get(this.scope, this.owner)
      this.db
        .prepare("INSERT OR REPLACE INTO progress VALUES (?,?,?,?,?,?,?,?,?)")
        .run(this.scope, p.file, p.sha, p.config, p.total, p.position, p.submitted, p.budget, stop?.state ?? p.state)
      const order = this.db.prepare("INSERT OR IGNORE INTO asset_order VALUES (?,?)")
      for (const id of ids) order.run(this.scope, id)
    })
  }

  control(state: "paused" | "cancelled") {
    this.transaction(() => {
      this.db
        .prepare("INSERT OR REPLACE INTO pending_control SELECT scope,owner,? FROM lease WHERE scope=?")
        .run(state, this.scope)
      this.db
        .prepare("UPDATE progress SET state=? WHERE scope=? AND state IN ('running','paused','pending','interrupted')")
        .run(state, this.scope)
    })
  }

  finish(position: number, state: string) {
    this.db
      .prepare("UPDATE progress SET position=?,state=CASE WHEN state='running' THEN ? ELSE state END WHERE scope=?")
      .run(position, state, this.scope)
  }

  dispatch(id: string, fingerprint: string, parent?: Point) {
    return this.transaction(() => {
      if (this.retryAfterMs() > 0) throw new Error("Rate limited")
      const changed = this.db
        .prepare("UPDATE progress SET submitted=submitted+1 WHERE scope=? AND state='running' AND submitted<budget")
        .run(this.scope)
      if (!changed.changes) throw new Error("Batch is stopped or out of budget")
      return this.start(id, fingerprint, parent)
    })
  }

  delivery(tag: string) {
    return this.db.prepare("SELECT file,sha FROM delivery WHERE scope=? AND tag=?").get(this.scope, tag) as
      | { file: string; sha: string }
      | undefined
  }

  delivered(tag: string, file: string, sha: string) {
    this.db.prepare("INSERT OR REPLACE INTO delivery VALUES (?,?,?,?)").run(this.scope, tag, file, sha)
  }

  overview(limit: number, offset: number) {
    return this.db
      .prepare(`SELECT r.* FROM revision r JOIN
      (SELECT id,max(revision) AS rev,min(rowid) AS first_seen FROM revision WHERE scope=? AND state='done' GROUP BY id) latest
      ON r.id=latest.id AND r.revision=latest.rev
      LEFT JOIN asset_order a ON a.id=r.id AND a.scope=r.scope
      WHERE r.scope=? ORDER BY a.rowid, latest.first_seen LIMIT ? OFFSET ?`)
      .all(this.scope, this.scope, limit, offset) as Revision[]
  }

  latest(id: string) {
    return this.db
      .prepare("SELECT * FROM revision WHERE scope=? AND id=? AND state='done' ORDER BY revision DESC LIMIT 1")
      .get(this.scope, id) as Revision | undefined
  }

  totals() {
    return Object.fromEntries(
      this.db
        .prepare("SELECT state,count(*) AS n FROM revision WHERE scope=? GROUP BY state")
        .all(this.scope)
        .map((row) => [row.state, Number(row.n)]),
    )
  }

  acquire(interval = 0): "granted" | "busy" | "limited" {
    return this.transaction(() => {
      const cooldown = this.db.prepare("SELECT until_ms FROM throttle WHERE id=1").get()
      if (Number(cooldown?.until_ms) > Date.now()) return "limited"
      if (Number(this.db.prepare("SELECT until_ms FROM throttle WHERE id=2").get()?.until_ms) > Date.now())
        return "busy"
      const slots = this.db.prepare("SELECT sum(slots) AS active,min(ceiling) AS cap FROM lease").get()
      if (!slots || Number(slots.active) >= Number(slots.cap)) return "busy"
      if (!this.db.prepare("UPDATE lease SET slots=slots+1 WHERE owner=?").run(this.owner).changes)
        throw new Error("Batch lease was lost")
      const delay = Number(cooldown?.until_ms) > Date.now() - 300_000 ? Math.max(750, interval) : interval
      if (delay) this.db.prepare("INSERT OR REPLACE INTO throttle VALUES (2,?)").run(Date.now() + delay)
      return "granted"
    })
  }

  release() {
    this.db.prepare("UPDATE lease SET slots=slots-1 WHERE owner=? AND slots>0").run(this.owner)
  }

  retryAfterMs() {
    const row = this.db.prepare("SELECT until_ms FROM throttle WHERE id=1").get()
    return Math.max(0, Number(row?.until_ms ?? 0) - Date.now())
  }

  cooldown(wait = 0) {
    const delay = Number.isFinite(wait) && wait > 0 ? Math.ceil(wait) : 60_000
    this.db
      .prepare(
        "INSERT INTO throttle VALUES (1,?) ON CONFLICT(id) DO UPDATE SET until_ms=max(until_ms,excluded.until_ms)",
      )
      .run(Math.min(Number.MAX_SAFE_INTEGER, Date.now() + delay))
  }

  lookup(p: Point) {
    return this.db
      .prepare("SELECT * FROM revision WHERE scope=? AND id=? AND revision=?")
      .get(this.scope, p.id, p.revision) as Revision | undefined
  }

  history(id?: string, before?: number, limit = 100, offset = 0) {
    return this.db
      .prepare(
        "SELECT * FROM revision WHERE scope=? AND (? IS NULL OR id=?) AND (? IS NULL OR revision<?) ORDER BY rowid DESC LIMIT ? OFFSET ?",
      )
      .all(this.scope, id ?? null, id ?? null, before ?? null, before ?? null, limit, offset) as Revision[]
  }

  find(id: string, fingerprint: string) {
    return this.db
      .prepare("SELECT * FROM revision WHERE scope=? AND id=? AND fingerprint=?")
      .get(this.scope, id, fingerprint) as Revision | undefined
  }

  start(id: string, fingerprint: string, parent?: Point) {
    const result = this.db
      .prepare(`INSERT INTO revision(scope,id,revision,fingerprint,parent,state)
    SELECT ?,?,coalesce(max(revision),0)+1,?,?,'running' FROM revision WHERE scope=? AND id=?
    ON CONFLICT(scope,id,fingerprint) DO UPDATE SET state='running' WHERE state='rejected' RETURNING revision`)
      .get(this.scope, id, fingerprint, parent ? JSON.stringify(parent) : "", this.scope, id)
    if (!result) throw new Error("Already submitted. Check batch history.")
    return { id, revision: Number(result.revision) }
  }

  failed(p: Point, state: "unknown" | "rejected") {
    this.db
      .prepare("UPDATE revision SET state=? WHERE scope=? AND id=? AND revision=? AND state='running'")
      .run(state, this.scope, p.id, p.revision)
  }

  details(p: Point): ImageGenerationDetails {
    const info = this.db
      .prepare("SELECT details FROM provider_receipt WHERE scope=? AND id=? AND revision=?")
      .get(this.scope, p.id, p.revision)
    return info ? JSON.parse(String(info.details)) : {}
  }

  complete(
    p: Point,
    file: string,
    sha: string,
    width: number,
    height: number,
    review: boolean,
    nativeMismatch = false,
    details?: ImageGenerationDetails,
  ) {
    this.transaction(() => {
      const result = this.db
        .prepare(`UPDATE revision SET state='done',file=?,sha=?,width=?,height=?,review=?
      WHERE scope=? AND id=? AND revision=? AND state IN ('running','unknown')`)
        .run(file, sha, width, height, nativeMismatch ? 2 : Number(review), this.scope, p.id, p.revision)
      if (!result.changes) throw new Error("Receipt conflict")
      if (details)
        this.db
          .prepare("INSERT INTO provider_receipt VALUES (?,?,?,?)")
          .run(this.scope, p.id, p.revision, JSON.stringify(details))
    })
  }

  close() {
    try {
      this.db.prepare("DELETE FROM lease WHERE owner=?").run(this.owner)
      this.db.prepare("DELETE FROM pending_control WHERE scope=? AND owner=?").run(this.scope, this.owner)
    } finally {
      this.db.close()
    }
  }
}
