import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs/promises"
import { homedir } from "node:os"
import * as path from "node:path"
import type { DatabaseSync } from "node:sqlite"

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

  acquire(): "granted" | "busy" | "limited" {
    return this.transaction(() => {
      const cooldown = this.db.prepare("SELECT until_ms FROM throttle WHERE id=1").get()
      if (Number(cooldown?.until_ms) > Date.now()) return "limited"
      const slots = this.db.prepare("SELECT sum(slots) AS active,min(ceiling) AS cap FROM lease").get()
      if (!slots || Number(slots.active) >= Number(slots.cap)) return "busy"
      this.db.prepare("UPDATE lease SET slots=slots+1 WHERE owner=?").run(this.owner)
      return "granted"
    })
  }

  release() {
    this.db.prepare("UPDATE lease SET slots=slots-1 WHERE owner=? AND slots>0").run(this.owner)
  }

  cooldown() {
    this.db.prepare("INSERT OR REPLACE INTO throttle VALUES (1,?)").run(Date.now() + 60_000)
  }

  lookup(p: Point) {
    return this.db
      .prepare("SELECT * FROM revision WHERE scope=? AND id=? AND revision=?")
      .get(this.scope, p.id, p.revision) as Revision | undefined
  }

  history(id?: string, before?: number) {
    return this.db
      .prepare(
        "SELECT * FROM revision WHERE scope=? AND (? IS NULL OR id=?) AND (? IS NULL OR revision<?) ORDER BY rowid DESC LIMIT 100",
      )
      .all(this.scope, id ?? null, id ?? null, before ?? null, before ?? null) as Revision[]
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

  complete(p: Point, file: string, sha: string, width: number, height: number, review: boolean) {
    const result = this.db
      .prepare(`UPDATE revision SET state='done',file=?,sha=?,width=?,height=?,review=?
      WHERE scope=? AND id=? AND revision=? AND state IN ('running','unknown')`)
      .run(file, sha, width, height, Number(review), this.scope, p.id, p.revision)
    if (!result.changes) throw new Error("Receipt conflict")
  }

  close() {
    try {
      this.db.prepare("DELETE FROM lease WHERE owner=?").run(this.owner)
    } finally {
      this.db.close()
    }
  }
}
