import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const META_REVISION_KEY = 'revision'
const DOMAIN_VERSION = 1
const MACHINE_DATA_ROOT = /^\.orca-[a-f0-9]{8}$/u

function hasProfileMarker(dir) {
  return (
    existsSync(join(dir, 'orca-profile-index.json')) ||
    existsSync(join(dir, 'profiles')) ||
    existsSync(join(dir, 'profile-state.db'))
  )
}

function resolveAppDataPath(env, platform, home) {
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support')
  }
  if (platform === 'win32') {
    return env.APPDATA || join(home, 'AppData', 'Roaming')
  }
  return env.XDG_CONFIG_HOME?.trim() || join(home, '.config')
}

export function resolveOrcaUserDataPath(env = process.env, platform = process.platform, home = homedir()) {
  const explicit =
    env.ORCA_USER_DATA_PATH?.trim() ||
    env.ORCA_USER_DATA?.trim() ||
    env.ORCA_USER_DATA_DIR?.trim()
  if (explicit) {
    return resolve(explicit)
  }
  if (platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'Orca')
  }
  if (platform === 'win32') {
    return join(resolveAppDataPath(env, platform, home), 'Orca')
  }
  const configHome = resolveAppDataPath(env, platform, home)
  const candidates = [
    join(configHome, 'Orca'),
    join(configHome, 'orca'),
    // Headless orcad uses $XDG_DATA_HOME/Orca when set, otherwise ~/.orca.
    ...(env.XDG_DATA_HOME?.trim() ? [join(env.XDG_DATA_HOME.trim(), 'Orca')] : []),
    join(home, '.orca')
  ]
  for (const dir of candidates) {
    if (hasProfileMarker(dir)) {
      return dir
    }
  }
  return candidates[0]
}

function normalizeComparable(p) {
  return resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** Matches Orca's botsRootFolder(): ~/.orca/bots for standard profiles, <userData>/bots for custom ones. */
export function resolveOrcaBotsRoot(userDataPath, env = process.env, platform = process.platform, home = homedir()) {
  const appData = resolveAppDataPath(env, platform, home)
  const comparableUserData = normalizeComparable(userDataPath)
  const standardProfiles = [
    join(appData, 'orca'),
    join(appData, 'orca-dev'),
    join(home, '.orca'),
    ...(env.XDG_DATA_HOME?.trim() ? [join(env.XDG_DATA_HOME.trim(), 'Orca')] : [])
  ].map(normalizeComparable)

  const machineDataRoot =
    normalizeComparable(dirname(userDataPath)) === normalizeComparable(home) &&
    MACHINE_DATA_ROOT.test(basename(comparableUserData))

  return standardProfiles.includes(comparableUserData) || machineDataRoot
    ? join(home, '.orca', 'bots')
    : join(userDataPath, 'bots')
}

export function resolveOrcaPaths(options = {}) {
  const env = options.env ?? process.env
  const platform = options.platform ?? process.platform
  const home = options.home ?? homedir()
  const userDataPath = options.userDataPath ?? resolveOrcaUserDataPath(env, platform, home)
  const indexPath = join(userDataPath, 'orca-profile-index.json')

  let profileId = 'default'
  let profileDir = userDataPath
  let dbPath = join(userDataPath, 'profile-state.db')

  if (existsSync(indexPath)) {
    const index = JSON.parse(readFileSync(indexPath, 'utf8'))
    if (typeof index?.activeProfileId === 'string' && index.activeProfileId) {
      profileId = index.activeProfileId
      profileDir = join(userDataPath, 'profiles', profileId)
      dbPath = join(profileDir, 'profile-state.db')
    }
  } else if (existsSync(join(userDataPath, 'profiles', 'local', 'profile-state.db'))) {
    profileId = 'local'
    profileDir = join(userDataPath, 'profiles', 'local')
    dbPath = join(profileDir, 'profile-state.db')
  }

  const botsRoot = options.botsRoot ?? resolveOrcaBotsRoot(userDataPath, env, platform, home)
  return { userDataPath, profileId, profileDir, dbPath, botsRoot }
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false
  }
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/**
 * Checks whether an Orca Desktop or headless orcad process is currently alive for this userDataPath.
 * Reads orcad.lock (remote orcad) and orca-runtime.json (Desktop & orcad).
 */
export function detectRunningOrca(userDataPath) {
  const orcadLockPath = join(userDataPath, 'orcad.lock')
  if (existsSync(orcadLockPath)) {
    try {
      const lock = JSON.parse(readFileSync(orcadLockPath, 'utf8'))
      if (Number.isInteger(lock?.pid) && isPidAlive(lock.pid)) {
        return { running: true, kind: 'orcad', pid: lock.pid, source: orcadLockPath }
      }
    } catch {
      // Ignore corrupt lockfile and fall through to runtime metadata.
    }
  }

  const runtimePath = join(userDataPath, 'orca-runtime.json')
  if (existsSync(runtimePath)) {
    try {
      const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
      if (Number.isInteger(runtime?.pid) && isPidAlive(runtime.pid)) {
        const isOrcad = existsSync(orcadLockPath)
        return {
          running: true,
          kind: isOrcad ? 'orcad' : 'desktop',
          pid: runtime.pid,
          source: runtimePath
        }
      }
    } catch {
      // Ignore unreadable runtime metadata.
    }
  }

  return { running: false, kind: null, pid: null, source: null }
}

export function hashPayload(payload) {
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

function loadDatabaseSync() {
  const mod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null
  if (!mod || typeof mod.DatabaseSync !== 'function') {
    throw new Error('node:sqlite is unavailable (requires Node 22.5+ / Orca Node 24 runtime)')
  }
  return mod.DatabaseSync
}

/** Default SQLite driver backed by Node 24 built-in node:sqlite. */
export const nodeSqliteDriver = {
  readDocuments(dbPath, domains) {
    const DatabaseSync = loadDatabaseSync()
    const db = new DatabaseSync(dbPath, { readOnly: true, timeout: 5000 })
    try {
      // WAL MVCC read transaction gives a consistent atomic snapshot without blocking live Orca writers.
      db.exec('BEGIN')
      try {
        const revRow = db.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get(META_REVISION_KEY)
        const revision = revRow ? Number.parseInt(String(revRow.value), 10) : 0
        const placeholders = domains.map(() => '?').join(', ')
        const rows = db
          .prepare(`SELECT domain, payload FROM profile_state_documents WHERE domain IN (${placeholders})`)
          .all(...domains)
        const values = {}
        for (const row of rows) {
          values[row.domain] = JSON.parse(row.payload)
        }
        db.exec('COMMIT')
        return { revision, values }
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore rollback errors on read transactions.
        }
        throw error
      }
    } finally {
      db.close()
    }
  },

  writeDocuments(dbPath, entries) {
    const DatabaseSync = loadDatabaseSync()
    const db = new DatabaseSync(dbPath, { timeout: 5000 })
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        const revRow = db.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get(META_REVISION_KEY)
        const currentRev = revRow ? Number.parseInt(String(revRow.value), 10) : 0
        const nextRev = currentRev + 1
        const now = Date.now()

        const upsertDoc = db.prepare(
          `INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(domain) DO UPDATE SET
             payload = excluded.payload,
             domain_version = excluded.domain_version,
             revision = excluded.revision,
             updated_at = excluded.updated_at,
             content_hash = excluded.content_hash`
        )
        const deleteDoc = db.prepare('DELETE FROM profile_state_documents WHERE domain = ?')

        for (const [domain, value] of Object.entries(entries)) {
          if (value === null) {
            deleteDoc.run(domain)
            continue
          }
          const payload = JSON.stringify(value)
          upsertDoc.run(domain, payload, DOMAIN_VERSION, nextRev, now, hashPayload(payload))
        }

        db.prepare(
          `INSERT INTO profile_state_meta (key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`
        ).run(META_REVISION_KEY, String(nextRev))

        db.exec('COMMIT')
        try {
          db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
        } catch {
          // Non-WAL databases ignore checkpoint errors.
        }
        return { revision: nextRev }
      } catch (error) {
        try {
          db.exec('ROLLBACK')
        } catch {
          // Ignore rollback failure when transaction is already aborted.
        }
        throw error
      }
    } finally {
      db.close()
    }
  }
}

/** Reads profile domains atomically through SQLite's MVCC snapshot (safe while Orca is running). */
export function readProfileSnapshot(dbPath, domains, driver = nodeSqliteDriver) {
  if (!existsSync(dbPath)) {
    return { revision: 0, values: {} }
  }
  return driver.readDocuments(dbPath, domains)
}

/** Computes a timestamped backup directory path for profile-state.db before offline mutations. */
export function backupProfileDatabase(dbPath, profileDir) {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupDir = join(profileDir, 'backups', `orca-migrate-${stamp}`)
  const backupDb = join(backupDir, basename(dbPath))
  return { backupDir, backupDb }
}
