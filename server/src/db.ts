import { DatabaseSync } from 'node:sqlite'
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import type { FileRecord, Job, Pack } from './types.js'

// Local persistence so files + finished jobs + packs survive a server restart.
// Records are JSON-serializable, so files/jobs are stored whole (owner lives in the
// JSON). Packs are a small relational model so membership + per-pack identifier/
// version can be queried. Built-in node:sqlite (Node 22.5+) — no dependency.
let db: DatabaseSync | null = null
let DATA = ''

// Paths are stored relative to DATA so that restoring a backup onto a different
// directory, or changing DATA_DIR, keeps the existing rows resolvable. Absolute
// paths in the DB used to make every sticker vanish silently at boot, because the
// boot filter drops anything fs.existsSync rejects.
function toStored(p: string): string {
  const rel = path.relative(DATA, p)
  return rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel : p
}

function toResolved(p: string): string {
  if (!path.isAbsolute(p)) return path.resolve(DATA, p)
  if (fs.existsSync(p)) return p
  // Written by a different DATA_DIR — re-root whatever followed that dir, but only
  // when something is actually there, so a dead path is never disguised as a live one.
  const marker = `${path.sep}data${path.sep}`
  const i = p.lastIndexOf(marker)
  if (i >= 0) {
    const rerooted = path.join(DATA, p.slice(i + marker.length))
    if (fs.existsSync(rerooted)) return rerooted
  }
  return p
}

function rewriteJson(rowId: string, table: string, mutate: (rec: Record<string, unknown>) => Record<string, unknown>): void {
  const row = db!.prepare(`SELECT json FROM ${table} WHERE id = ?`).get(rowId) as { json: string } | undefined
  if (!row) return
  const rec = JSON.parse(row.json) as Record<string, unknown>
  db!.prepare(`UPDATE ${table} SET json = ? WHERE id = ?`).run(JSON.stringify(mutate(rec)), rowId)
}

// Multi-statement writes (delete-then-insert membership, a pack and its rows) must land
// whole or not at all: a crash between them leaves a pack half-rewritten.
function tx(fn: () => void): void {
  db!.exec('BEGIN')
  try { fn(); db!.exec('COMMIT') } catch (err) { db!.exec('ROLLBACK'); throw err }
}

export function initDb(dataDir: string): void {
  DATA = path.resolve(dataDir)
  db = new DatabaseSync(path.join(DATA, 'stickerforge.db'))
  db.exec(`
    CREATE TABLE IF NOT EXISTS files (id TEXT PRIMARY KEY, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS jobs  (id TEXT PRIMARY KEY, file_id TEXT NOT NULL, json TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS packs (
      code TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL,
      identifier TEXT NOT NULL, version INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS device_links (hash TEXT PRIMARY KEY, owner TEXT NOT NULL, created INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS pack_stickers (
      code TEXT NOT NULL, position INTEGER NOT NULL, job_id TEXT NOT NULL,
      PRIMARY KEY (code, position)
    );
  `)
  // Migrate a pre-multi-user packs table (had only code/identifier/version).
  for (const col of [
    "owner TEXT NOT NULL DEFAULT 'legacy'",
    "name TEXT NOT NULL DEFAULT 'StickerForge Pack'",
    "publisher TEXT NOT NULL DEFAULT 'StickerForge'",
    'tray_job TEXT',
    'built_sig TEXT',
    'is_guest INTEGER NOT NULL DEFAULT 0',
    'created_at INTEGER NOT NULL DEFAULT 0',
  ]) {
    try { db.exec(`ALTER TABLE packs ADD COLUMN ${col}`) } catch { /* column already exists */ }
  }
  normaliseStoredPaths()
}

// Rewriting paths is the only mutation init performs, it never touches files, and
// the pre-migration database is copied aside first.
const pathFields = (rec: Record<string, unknown>): string[] =>
  [rec.path, rec.outputPath, rec.trayPath].filter((v): v is string => typeof v === 'string')

// The rewrite is a fixpoint: once a value is stored in its DATA-relative form it no
// longer qualifies, so this runs exactly once per row and never churns.
function needsRewrite(rec: Record<string, unknown>): boolean {
  return pathFields(rec).some(v => toStored(toResolved(v)) !== v)
}

function normaliseStoredPaths(): void {
  const tables = ['files', 'jobs'] as const
  const dirty = tables.map(t => ({
    table: t,
    rows: (db!.prepare(`SELECT id, json FROM ${t}`).all() as Array<{ id: string; json: string }>)
      .filter(r => needsRewrite(JSON.parse(r.json))),
  }))
  const total = dirty.reduce((n, d) => n + d.rows.length, 0)
  if (!total) return

  const file = path.join(DATA, 'stickerforge.db')
  const backup = `${file}.pre-path-normalise.bak`
  if (!fs.existsSync(backup)) fs.copyFileSync(file, backup)

  tx(() => {
    for (const { table, rows } of dirty) {
      for (const r of rows) {
        rewriteJson(r.id, table, rec => {
          const next = { ...rec }
          for (const key of ['path', 'outputPath', 'trayPath'] as const) {
            if (typeof next[key] === 'string') next[key] = toStored(toResolved(String(next[key])))
          }
          return next
        })
      }
    }
  })
  console.log(`db: re-rooted stored paths in ${total} row(s) onto ${DATA}`)
}

// ── files & jobs (owner is inside the JSON) ──────────────────────────────────
export function loadFiles(): FileRecord[] {
  return db!.prepare('SELECT json FROM files').all().map(r => {
    const rec = JSON.parse((r as { json: string }).json) as FileRecord
    return { ...rec, path: toResolved(rec.path) }
  })
}
export function loadJobs(): Job[] {
  return db!.prepare('SELECT json FROM jobs').all().map(r => {
    const rec = JSON.parse((r as { json: string }).json) as Job
    return {
      ...rec,
      outputPath: toResolved(rec.outputPath),
      trayPath: rec.trayPath ? toResolved(rec.trayPath) : rec.trayPath,
    }
  })
}
export function saveFile(rec: FileRecord): void {
  db!.prepare('INSERT OR REPLACE INTO files (id, json) VALUES (?, ?)')
    .run(rec.id, JSON.stringify({ ...rec, path: toStored(rec.path) }))
}
export function saveJob(job: Job): void {
  db!.prepare('INSERT OR REPLACE INTO jobs (id, file_id, json) VALUES (?, ?, ?)')
    .run(job.id, job.fileId, JSON.stringify({
      ...job,
      outputPath: toStored(job.outputPath),
      trayPath: job.trayPath ? toStored(job.trayPath) : job.trayPath,
    }))
}
// A source and the stickers made from it now have independent lifetimes: building a
// pack deletes the source while the sticker lives on. Deleting the file row must
// therefore NOT cascade into jobs.
export function removeFile(id: string): void {
  db!.prepare('DELETE FROM files WHERE id = ?').run(id)
}

export function removeJob(id: string): void {
  db!.prepare('DELETE FROM jobs WHERE id = ?').run(id)
}

// ── packs ────────────────────────────────────────────────────────────────────
function readStickers(code: string): string[] {
  return db!.prepare('SELECT job_id FROM pack_stickers WHERE code = ? ORDER BY position').all(code)
    .map(r => (r as { job_id: string }).job_id)
}
type PackRow = {
  code: string; owner: string; name: string; identifier: string; version: number
  publisher: string; tray_job: string | null; built_sig: string | null
  is_guest?: number; created_at?: number
}
function rowToPack({ tray_job, built_sig, is_guest, created_at, ...row }: PackRow): Pack {
  return {
    ...row,
    trayJobId: tray_job,
    builtSig: built_sig,
    jobIds: readStickers(row.code),
    ...(created_at ? { createdAt: created_at } : {}),
    ...(is_guest ? { guest: true } : {}),
  }
}

export function createPack(owner: string, name: string, guest = false, createdAt = Date.now()): Pack {
  const code = crypto.randomBytes(6).toString('hex')          // 12-char unguessable capability
  const identifier = `stickerforge-${code}`
  db!.prepare('INSERT INTO packs (code, owner, name, identifier, version, is_guest, created_at) VALUES (?, ?, ?, ?, 0, ?, ?)')
    .run(code, owner, name, identifier, guest ? 1 : 0, createdAt)
  return {
    code, owner, name, identifier, version: 0, jobIds: [],
    publisher: 'StickerForge', trayJobId: null, builtSig: null,
    createdAt,
    ...(guest ? { guest: true } : {}),
  }
}

export function listExpiredGuestPacks(cutoffMs: number): Pack[] {
  return (db!.prepare('SELECT * FROM packs WHERE is_guest = 1 AND created_at > 0 AND created_at < ?').all(cutoffMs) as PackRow[])
    .map(rowToPack)
}

export function getPack(code: string): Pack | null {
  const row = db!.prepare('SELECT * FROM packs WHERE code = ?').get(code) as PackRow | undefined
  return row ? rowToPack(row) : null
}

export function listAllPacks(): Pack[] {
  return (db!.prepare('SELECT * FROM packs').all() as PackRow[]).map(rowToPack)
}

export function listPacks(owner: string): Pack[] {
  return (db!.prepare('SELECT * FROM packs WHERE owner = ? ORDER BY code').all(owner) as PackRow[]).map(rowToPack)
}

export function renamePack(code: string, name: string): void {
  db!.prepare('UPDATE packs SET name = ? WHERE code = ?').run(name, code)
}

export function setPackPublisher(code: string, publisher: string): void {
  db!.prepare('UPDATE packs SET publisher = ? WHERE code = ?').run(publisher, code)
}

export function setPackTray(code: string, jobId: string | null): void {
  db!.prepare('UPDATE packs SET tray_job = ? WHERE code = ?').run(jobId, code)
}

export function setBuiltSig(code: string, sig: string): void {
  db!.prepare('UPDATE packs SET built_sig = ? WHERE code = ?').run(sig, code)
}

export function bumpPackVersion(code: string): number {
  db!.prepare('UPDATE packs SET version = version + 1 WHERE code = ?').run(code)
  return (db!.prepare('SELECT version FROM packs WHERE code = ?').get(code) as { version: number }).version
}

export function setPackStickers(code: string, jobIds: string[]): void {
  const del = db!.prepare('DELETE FROM pack_stickers WHERE code = ?')
  const ins = db!.prepare('INSERT INTO pack_stickers (code, position, job_id) VALUES (?, ?, ?)')
  tx(() => {
    del.run(code)
    jobIds.forEach((jid, i) => ins.run(code, i, jid))
  })
}

export function deletePack(code: string): void {
  tx(() => {
    db!.prepare('DELETE FROM pack_stickers WHERE code = ?').run(code)
    db!.prepare('DELETE FROM packs WHERE code = ?').run(code)
  })
}

// Cross-pack reuse means a sticker's output files belong to no single pack. Nothing
// may delete them until no pack references the job any more.
export function countPacksWithJob(jobId: string): number {
  const row = db!.prepare('SELECT COUNT(DISTINCT code) AS n FROM pack_stickers WHERE job_id = ?')
    .get(jobId) as { n: number }
  return row.n
}

export function removeJobFromAllPacks(jobId: string): void {
  db!.prepare('DELETE FROM pack_stickers WHERE job_id = ?').run(jobId)
}

// ── linked phones ────────────────────────────────────────────────────────────
// A linked phone holds a random token; only its sha256 is stored. Linking again replaces
// the previous phone's token, which is how a lost phone is revoked.
const hashToken = (token: string): string => crypto.createHash('sha256').update(token).digest('hex')

export function linkDevice(owner: string): string {
  const token = crypto.randomBytes(24).toString('base64url')
  tx(() => {
    db!.prepare('DELETE FROM device_links WHERE owner = ?').run(owner)
    db!.prepare('INSERT INTO device_links (hash, owner, created) VALUES (?, ?, ?)').run(hashToken(token), owner, Date.now())
  })
  return token
}

/** When this account's phone was linked, or null when none is. */
export function deviceLinkedAt(owner: string): number | null {
  const row = db!.prepare('SELECT created FROM device_links WHERE owner = ?').get(owner) as { created: number } | undefined
  return row?.created ?? null
}

export function unlinkDevice(owner: string): void {
  db!.prepare('DELETE FROM device_links WHERE owner = ?').run(owner)
}

export function deviceOwner(token: string): string | null {
  const row = db!.prepare('SELECT owner FROM device_links WHERE hash = ?').get(hashToken(token)) as { owner: string } | undefined
  return row?.owner ?? null
}

/** Clear guest expiration flags when an anonymous uid links to a permanent account in-place. */
export function markOwnerPermanent(uid: string): void {
  if (!uid) return
  tx(() => {
    db!.prepare('UPDATE packs SET is_guest = 0 WHERE owner = ? AND is_guest = 1').run(uid)
    for (const table of ['files', 'jobs'] as const) {
      for (const row of db!.prepare(`SELECT id, json FROM ${table}`).all() as Array<{ id: string; json: string }>) {
        const rec = JSON.parse(row.json) as Record<string, unknown>
        if (rec.owner === uid && rec.guest) {
          delete rec.guest
          db!.prepare(`UPDATE ${table} SET json = ? WHERE id = ?`).run(JSON.stringify(rec), row.id)
        }
      }
    }
  })
}

/**
 * Move every pack, sticker job, staged file, and (if the destination has none) phone link
 * from an anonymous guest uid to a signed-in uid, atomically.
 */
export function transferOwner(fromUid: string, toUid: string): { packs: number; jobs: number; files: number } {
  if (!fromUid || !toUid || fromUid === toUid) return { packs: 0, jobs: 0, files: 0 }
  let packs = 0
  let jobsMoved = 0
  let filesMoved = 0
  tx(() => {
    const pRes = db!.prepare('UPDATE packs SET owner = ?, is_guest = 0 WHERE owner = ?').run(toUid, fromUid)
    packs = Number(pRes.changes ?? 0)
    for (const row of db!.prepare('SELECT id, json FROM files').all() as Array<{ id: string; json: string }>) {
      const rec = JSON.parse(row.json) as Record<string, unknown>
      if (rec.owner === fromUid) {
        rec.owner = toUid
        delete rec.guest
        db!.prepare('UPDATE files SET json = ? WHERE id = ?').run(JSON.stringify(rec), row.id)
        filesMoved++
      }
    }
    for (const row of db!.prepare('SELECT id, json FROM jobs').all() as Array<{ id: string; json: string }>) {
      const rec = JSON.parse(row.json) as Record<string, unknown>
      if (rec.owner === fromUid) {
        rec.owner = toUid
        delete rec.guest
        db!.prepare('UPDATE jobs SET json = ? WHERE id = ?').run(JSON.stringify(rec), row.id)
        jobsMoved++
      }
    }
    const existing = db!.prepare('SELECT hash FROM device_links WHERE owner = ?').get(toUid)
    if (existing) {
      db!.prepare('DELETE FROM device_links WHERE owner = ?').run(fromUid)
    } else {
      db!.prepare('UPDATE device_links SET owner = ? WHERE owner = ?').run(toUid, fromUid)
    }
  })
  return { packs, jobs: jobsMoved, files: filesMoved }
}
