import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  closeSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, hostname } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'

const META_REVISION_KEY = 'revision'
const DOMAIN_VERSION = 1
const MACHINE_DATA_ROOT = /^\.orca-[a-f0-9]{8}$/u
const ACCESS_TOKEN_PATTERN = /^[a-f0-9-]{36}$/
const START_IDENTITY_PATTERN = /^(?:(?:linux-start-ticks|darwin-utc-start-ms|wall-time-ms):\d+|win32-creation-ms:[1-9]\d*)$/
const RESTART_MARKER_WINDOW_MS = 90_000
const START_TIME_TOLERANCE_MS = 5_000

let cachedBootId
let cachedMachineId
let cachedClkTck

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

function readLinuxBootId() {
  if (cachedBootId !== undefined) {
    return cachedBootId
  }
  cachedBootId = null
  if (process.platform === 'linux') {
    try {
      cachedBootId = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null
    } catch {
      cachedBootId = null
    }
  }
  return cachedBootId
}

function readLinuxMachineId() {
  if (cachedMachineId !== undefined) {
    return cachedMachineId
  }
  cachedMachineId = null
  if (process.platform === 'linux') {
    try {
      const id = readFileSync('/etc/machine-id', 'utf8').trim()
      cachedMachineId = /^[a-f0-9]{32}$/.test(id) && !/^0+$/.test(id) ? id : null
    } catch {
      cachedMachineId = null
    }
  }
  return cachedMachineId
}

function readLinuxPidNamespace() {
  if (process.platform !== 'linux') {
    return null
  }
  try {
    return readlinkSync('/proc/self/ns/pid')
  } catch {
    return null
  }
}

function readLinuxStartTicks(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
    return null
  }
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const idx = text.lastIndexOf(')')
    if (idx === -1) {
      return null
    }
    const ticks = text.slice(idx + 1).trim().split(/\s+/)[19]
    return ticks && /^\d+$/.test(ticks) ? ticks : null
  } catch {
    return null
  }
}

function readLinuxBootTimeMs() {
  if (process.platform !== 'linux') {
    return null
  }
  try {
    const text = readFileSync('/proc/stat', 'utf8')
    for (const line of text.split('\n')) {
      if (line.startsWith('btime ')) {
        const secs = Number(line.trim().split(/\s+/)[1])
        return Number.isFinite(secs) && secs > 0 ? secs * 1000 : null
      }
    }
  } catch {
    // Ignore unreadable /proc/stat.
  }
  return null
}

function readLinuxClkTck() {
  if (cachedClkTck !== undefined) {
    return cachedClkTck
  }
  cachedClkTck = 100
  if (process.platform === 'linux') {
    try {
      const val = Number(execFileSync('getconf', ['CLK_TCK'], { encoding: 'utf8', timeout: 1000 }).trim())
      if (Number.isFinite(val) && val > 0) {
        cachedClkTck = val
      }
    } catch {
      cachedClkTck = 100
    }
  }
  return cachedClkTck
}

function readLinuxProcessStartMs(pid) {
  const ticks = readLinuxStartTicks(pid)
  const btimeMs = readLinuxBootTimeMs()
  if (ticks === null || btimeMs === null) {
    return null
  }
  return btimeMs + (Number(ticks) / readLinuxClkTck()) * 1000
}

function readLinuxProcessCmdline(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
    return null
  }
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`)
    return raw.toString('utf8').replace(/\0+/g, ' ').trim()
  } catch {
    return null
  }
}

function getProcessStartIdentity(pid) {
  const ticks = readLinuxStartTicks(pid)
  return ticks !== null ? `linux-start-ticks:${ticks}` : null
}

function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value
  }
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null
  }
  return null
}

function extractProcessIdentity(record) {
  if (!record || typeof record !== 'object') {
    return null
  }
  const identity = {}
  if (typeof record.bootId === 'string' && record.bootId) {
    identity.bootId = record.bootId
  } else if (typeof record.bootIdentity === 'string' && record.bootIdentity) {
    identity.bootId = record.bootIdentity
  }
  if (typeof record.linuxStartTicks === 'string' && /^\d+$/.test(record.linuxStartTicks)) {
    identity.linuxStartTicks = record.linuxStartTicks
  } else if (typeof record.linuxStartTicks === 'number' && Number.isSafeInteger(record.linuxStartTicks)) {
    identity.linuxStartTicks = String(record.linuxStartTicks)
  }
  if (typeof record.processStartIdentity === 'string' && START_IDENTITY_PATTERN.test(record.processStartIdentity)) {
    identity.processStartIdentity = record.processStartIdentity
  }
  const startedAtMs = parseTimestampMs(record.startedAtMs ?? record.startedAt)
  if (startedAtMs !== null) {
    identity.startedAtMs = startedAtMs
  }
  if (typeof record.cmdline === 'string' && record.cmdline) {
    identity.cmdline = record.cmdline
  }
  return Object.keys(identity).length > 0 ? identity : null
}

function captureCurrentProcessIdentity(pid, extraRecord = null) {
  const base = extractProcessIdentity(extraRecord) ?? {}
  if (process.platform === 'linux') {
    const bootId = readLinuxBootId()
    const ticks = readLinuxStartTicks(pid)
    const cmdline = readLinuxProcessCmdline(pid)
    if (bootId && !base.bootId) {
      base.bootId = bootId
    }
    if (ticks && !base.linuxStartTicks) {
      base.linuxStartTicks = ticks
    }
    if (cmdline && !base.cmdline) {
      base.cmdline = cmdline
    }
  }
  return Object.keys(base).length > 0 ? base : null
}

/**
 * Verifies that `pid` still matches the expected Orca/orcad process before sending SIGTERM.
 * On Linux, validates recorded bootId / start ticks / start timestamp and `/proc/<pid>/cmdline`.
 */
export function verifyProcessIdentityForSignal(pid, { kind = 'orcad', identity = null } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, reason: `Invalid PID: ${pid}` }
  }
  if (!isPidAlive(pid)) {
    return { ok: false, reason: `Process ${pid} is not running` }
  }
  if (process.platform !== 'linux') {
    return { ok: true }
  }

  const currentBootId = readLinuxBootId()
  if (identity?.bootId && currentBootId && identity.bootId !== currentBootId) {
    return { ok: false, reason: `PID ${pid} bootId mismatch (stale record from previous boot)` }
  }

  const currentTicks = readLinuxStartTicks(pid)
  if (identity?.linuxStartTicks) {
    if (!currentTicks || currentTicks !== String(identity.linuxStartTicks)) {
      return {
        ok: false,
        reason: `PID ${pid} start ticks mismatch (expected ${identity.linuxStartTicks}, actual ${currentTicks ?? 'unreadable'})`
      }
    }
  }
  if (identity?.processStartIdentity?.startsWith('linux-start-ticks:')) {
    const expectedTicks = identity.processStartIdentity.slice('linux-start-ticks:'.length)
    if (!currentTicks || currentTicks !== expectedTicks) {
      return {
        ok: false,
        reason: `PID ${pid} processStartIdentity mismatch (expected ${expectedTicks}, actual ${currentTicks ?? 'unreadable'})`
      }
    }
  }
  if (typeof identity?.startedAtMs === 'number' && Number.isFinite(identity.startedAtMs)) {
    const actualStartMs = readLinuxProcessStartMs(pid)
    if (actualStartMs !== null && Math.abs(actualStartMs - identity.startedAtMs) > START_TIME_TOLERANCE_MS) {
      return {
        ok: false,
        reason: `PID ${pid} start time mismatch (recorded ${identity.startedAtMs}, actual ${Math.round(actualStartMs)})`
      }
    }
  }

  const cmdline = readLinuxProcessCmdline(pid)
  if (cmdline === null) {
    return { ok: false, reason: `Cannot read /proc/${pid}/cmdline to verify process identity` }
  }
  if (identity?.cmdline) {
    if (cmdline !== identity.cmdline) {
      return { ok: false, reason: `PID ${pid} cmdline mismatch (process identity changed)` }
    }
    return { ok: true }
  }

  const pattern = kind === 'desktop' ? /orca|electron/i : /orca/i
  if (!pattern.test(cmdline)) {
    return { ok: false, reason: `PID ${pid} cmdline "${cmdline}" does not match expected ${kind} process` }
  }
  return { ok: true }
}

function parseAccessOwnerFile(filePath) {
  let st
  try {
    st = lstatSync(filePath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null
    }
    return { unverifiable: true, reason: `Cannot stat owner file: ${filePath}` }
  }
  if (!st.isFile()) {
    return { unverifiable: true, reason: `Profile state owner is not a regular file: ${filePath}` }
  }
  try {
    const data = JSON.parse(readFileSync(filePath, 'utf8'))
    if (
      data &&
      typeof data === 'object' &&
      typeof data.token === 'string' &&
      ACCESS_TOKEN_PATTERN.test(data.token) &&
      typeof data.pid === 'number' &&
      Number.isSafeInteger(data.pid) &&
      data.pid > 0 &&
      typeof data.host === 'string' &&
      data.host.length > 0 &&
      typeof data.platform === 'string' &&
      (data.pidNamespace === null || typeof data.pidNamespace === 'string')
    ) {
      const startId =
        typeof data.processStartIdentity === 'string' &&
        START_IDENTITY_PATTERN.test(data.processStartIdentity) &&
        Number.isSafeInteger(Number(data.processStartIdentity.split(':')[1]))
          ? data.processStartIdentity
          : null
      return {
        owner: {
          token: data.token,
          pid: data.pid,
          host: data.host,
          platform: data.platform,
          pidNamespace: data.pidNamespace,
          bootIdentity: typeof data.bootIdentity === 'string' ? data.bootIdentity : null,
          machineIdentity: typeof data.machineIdentity === 'string' ? data.machineIdentity : null,
          processStartIdentity: startId
        }
      }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null
    }
  }
  return { unverifiable: true, reason: `Profile state ownership is malformed or unverifiable: ${filePath}` }
}

/**
 * Matches Orca's `.profile-state-access` owner liveness check (`oGb`):
 * returns true ONLY when the owner is proven dead/stale; returns false when alive or unverifiable.
 */
function isAccessOwnerStale(owner, ownerFilePath) {
  const myBoot = readLinuxBootId()
  const myMachine = readLinuxMachineId()
  const sameBoot = Boolean(owner.bootIdentity && owner.bootIdentity === myBoot)
  const sameMachine = Boolean(owner.machineIdentity && owner.machineIdentity === myMachine)
  const sameHost = owner.host === hostname()

  if (
    (process.platform === 'win32' && !sameHost) ||
    (!sameBoot && !sameHost) ||
    owner.platform !== process.platform ||
    (!sameBoot && owner.machineIdentity && myMachine && !sameMachine)
  ) {
    return false
  }
  if (sameHost && sameMachine && owner.bootIdentity && myBoot && owner.bootIdentity !== myBoot) {
    const btimeMs = readLinuxBootTimeMs()
    try {
      return btimeMs !== null && statSync(ownerFilePath).mtimeMs <= btimeMs
    } catch {
      return false
    }
  }
  if (process.platform === 'linux' && (owner.pidNamespace === null || owner.pidNamespace !== readLinuxPidNamespace())) {
    return false
  }
  try {
    process.kill(owner.pid, 0)
  } catch (error) {
    return error?.code === 'ESRCH'
  }
  if (sameBoot && owner.processStartIdentity) {
    const currentId = getProcessStartIdentity(owner.pid)
    if (
      currentId !== null &&
      currentId.split(':')[0] === owner.processStartIdentity.split(':')[0] &&
      currentId !== owner.processStartIdentity
    ) {
      return true
    }
  }
  return false
}

function inspectAccessOwnerDir(dirPath, kind) {
  let entries
  try {
    if (!lstatSync(dirPath).isDirectory()) {
      return { running: true, kind, pid: null, source: dirPath }
    }
    entries = readdirSync(dirPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null
    }
    return { running: true, kind, pid: null, source: dirPath }
  }
  for (const entry of entries) {
    const token = entry.endsWith('.owner') ? entry.slice(0, -6) : ''
    const entryPath = join(dirPath, entry)
    if (!ACCESS_TOKEN_PATTERN.test(token)) {
      return { running: true, kind, pid: null, source: entryPath }
    }
    const parsed = parseAccessOwnerFile(entryPath)
    if (!parsed) {
      continue
    }
    if (parsed.unverifiable || parsed.owner.token !== token) {
      return { running: true, kind, pid: null, source: entryPath }
    }
    if (!isAccessOwnerStale(parsed.owner, entryPath)) {
      return {
        running: true,
        kind,
        pid: parsed.owner.pid,
        source: entryPath,
        identity: extractProcessIdentity(parsed.owner)
      }
    }
  }
  return null
}

function scanProfileStateAccess(userDataPath) {
  const accessRoot = join(userDataPath, '.profile-state-access')
  if (!existsSync(accessRoot)) {
    return null
  }
  const maint = inspectAccessOwnerDir(join(accessRoot, 'maintenance'), 'maintenance')
  if (maint) {
    return maint
  }
  const participantsDir = join(accessRoot, 'participants')
  let entries
  try {
    entries = readdirSync(participantsDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null
    }
    return { running: true, kind: 'participant', pid: null, source: participantsDir }
  }
  for (const entry of entries) {
    const active = inspectAccessOwnerDir(join(participantsDir, entry), 'participant')
    if (active) {
      return active
    }
  }
  return null
}

export function checkRestartingMarker(userDataPath, now = Date.now()) {
  const restartingPath = join(userDataPath, 'orca-runtime-restarting.json')
  if (!existsSync(restartingPath)) {
    return null
  }
  try {
    const data = JSON.parse(readFileSync(restartingPath, 'utf8'))
    if (
      data &&
      typeof data === 'object' &&
      (data.reason === 'update' || data.reason === 'relaunch') &&
      typeof data.writtenAt === 'number' &&
      Number.isFinite(data.writtenAt) &&
      typeof data.pid === 'number' &&
      Number.isInteger(data.pid)
    ) {
      const age = now - data.writtenAt
      if (age >= 0 && age < RESTART_MARKER_WINDOW_MS) {
        return { running: true, kind: 'restarting', pid: data.pid, source: restartingPath }
      }
      return null
    }
  } catch {
    try {
      const age = now - statSync(restartingPath).mtimeMs
      if (age >= 0 && age < RESTART_MARKER_WINDOW_MS) {
        return { running: true, kind: 'restarting', pid: null, source: restartingPath }
      }
    } catch {
      // File disappeared concurrently.
    }
  }
  return null
}

function safeUnlink(filePath) {
  try {
    unlinkSync(filePath)
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      throw error
    }
  }
}

function safeRmdir(dirPath) {
  try {
    rmdirSync(dirPath)
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY'].includes(error?.code)) {
      throw error
    }
  }
}

function reclaimStaleAccessDir(dirPath) {
  let entries
  try {
    if (!lstatSync(dirPath).isDirectory()) {
      throw new Error(`Profile state owner is not a directory: ${dirPath}`)
    }
    entries = readdirSync(dirPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return
    }
    throw error
  }
  for (const entry of entries) {
    const token = entry.endsWith('.owner') ? entry.slice(0, -6) : ''
    const entryPath = join(dirPath, entry)
    if (!ACCESS_TOKEN_PATTERN.test(token)) {
      throw new Error(`Profile state ownership is unverifiable: ${dirPath}`)
    }
    const parsed = parseAccessOwnerFile(entryPath)
    if (!parsed) {
      continue
    }
    if (parsed.unverifiable) {
      throw new Error(parsed.reason)
    }
    if (parsed.owner.token !== token || !isAccessOwnerStale(parsed.owner, entryPath)) {
      throw new Error(
        `Profile state is in use by active participant (PID ${parsed.owner.pid} on ${parsed.owner.host}, ${entryPath}). Stop Orca and orcad before writing.`
      )
    }
    safeUnlink(entryPath)
  }
  safeRmdir(dirPath)
}

/**
 * Acquires Orca's `.profile-state-access/maintenance` lock and verifies no live participants
 * or active restart marker exist before offline profile writes.
 */
export function acquireProfileStateMaintenanceLock(userDataPath) {
  const realRoot = realpathSync(userDataPath)
  const accessRoot = join(realRoot, '.profile-state-access')
  const participantsDir = join(accessRoot, 'participants')
  const candidatesDir = join(accessRoot, 'candidates')
  const maintenanceDir = join(accessRoot, 'maintenance')
  for (const dir of [accessRoot, participantsDir, candidatesDir]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  }

  const token = randomUUID()
  const candidateDir = join(candidatesDir, token)
  const ownerFile = `${token}.owner`
  const ownerPayload = JSON.stringify({
    token,
    pid: process.pid,
    host: hostname(),
    platform: process.platform,
    pidNamespace: readLinuxPidNamespace(),
    bootIdentity: readLinuxBootId(),
    machineIdentity: readLinuxMachineId(),
    processStartIdentity: getProcessStartIdentity(process.pid)
  })

  mkdirSync(candidateDir, { mode: 0o700 })
  let claimed = false
  try {
    writeFileSync(join(candidateDir, ownerFile), ownerPayload, { flag: 'wx', mode: 0o600 })
    for (let attempt = 0; ; attempt += 1) {
      try {
        renameSync(candidateDir, maintenanceDir)
        claimed = true
        break
      } catch (error) {
        if (attempt >= 2) {
          throw error
        }
        reclaimStaleAccessDir(maintenanceDir)
      }
    }
  } catch (error) {
    if (claimed) {
      safeUnlink(join(maintenanceDir, ownerFile))
      safeRmdir(maintenanceDir)
    }
    throw error
  } finally {
    if (!claimed) {
      safeUnlink(join(candidateDir, ownerFile))
      safeRmdir(candidateDir)
    }
  }

  let released = false
  const release = () => {
    if (released) {
      return
    }
    released = true
    safeUnlink(join(maintenanceDir, ownerFile))
    safeRmdir(maintenanceDir)
  }

  try {
    const restarting = checkRestartingMarker(userDataPath)
    if (restarting) {
      throw new Error(`Orca runtime is currently restarting (${restarting.source}); refusing offline write.`)
    }
    for (const entry of readdirSync(participantsDir)) {
      reclaimStaleAccessDir(join(participantsDir, entry))
    }
    return { token, release }
  } catch (error) {
    release()
    throw error
  }
}

/**
 * Checks whether an Orca Desktop or headless orcad process is currently alive for this userDataPath.
 * Reads orcad.lock, orca-runtime.json, orca-runtime-restarting.json, and .profile-state-access.
 */
export function detectRunningOrca(userDataPath) {
  const orcadLockPath = join(userDataPath, 'orcad.lock')
  if (existsSync(orcadLockPath)) {
    try {
      const lock = JSON.parse(readFileSync(orcadLockPath, 'utf8'))
      if (Number.isInteger(lock?.pid) && isPidAlive(lock.pid)) {
        return {
          running: true,
          kind: lock.role === 'desktop' ? 'desktop' : 'orcad',
          pid: lock.pid,
          source: orcadLockPath,
          identity: extractProcessIdentity(lock)
        }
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
        return {
          running: true,
          kind: 'desktop',
          pid: runtime.pid,
          source: runtimePath,
          identity: extractProcessIdentity(runtime)
        }
      }
    } catch {
      // Ignore unreadable runtime metadata.
    }
  }

  const restarting = checkRestartingMarker(userDataPath)
  if (restarting) {
    return restarting
  }

  const access = scanProfileStateAccess(userDataPath)
  if (access) {
    return access
  }

  return { running: false, kind: null, pid: null, source: null }
}

/** Prefers live PID from orca-runtime.json and cross-checks against fallback ppid. */
export function resolveOrcaHostTarget(userDataPath, fallbackPpid = process.ppid) {
  const runtimePath = join(userDataPath, 'orca-runtime.json')
  if (existsSync(runtimePath)) {
    try {
      const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
      if (Number.isInteger(runtime?.pid) && isPidAlive(runtime.pid)) {
        return {
          pid: runtime.pid,
          source: runtimePath,
          ppidMatches: runtime.pid === fallbackPpid,
          identity: captureCurrentProcessIdentity(runtime.pid, runtime)
        }
      }
    } catch {
      // Fall back to ppid when runtime metadata is unreadable.
    }
  }
  if (Number.isInteger(fallbackPpid) && fallbackPpid > 0 && isPidAlive(fallbackPpid)) {
    return {
      pid: fallbackPpid,
      source: 'ppid',
      ppidMatches: true,
      identity: captureCurrentProcessIdentity(fallbackPpid)
    }
  }
  return { pid: null, source: null, ppidMatches: false, identity: null }
}

export function resolveSyncHome(env = process.env, home = homedir()) {
  const explicit = env.ORCA_SYNC_HOME?.trim()
  return explicit ? resolve(explicit) : join(home, '.orca-profile-sync')
}

export function resolveApplyLockPath(env = process.env, home = homedir()) {
  return join(resolveSyncHome(env, home), 'apply.lock')
}

export function checkActiveApplyLock(lockPath = resolveApplyLockPath(), { cleanStale = false } = {}) {
  if (!existsSync(lockPath)) {
    return null
  }
  try {
    const lock = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (Number.isInteger(lock?.pid) && isPidAlive(lock.pid)) {
      return { pid: lock.pid, token: typeof lock.token === 'string' ? lock.token : null, lockPath }
    }
  } catch {
    // Stale or corrupt lockfile.
  }
  if (cleanStale) {
    try {
      unlinkSync(lockPath)
    } catch {
      // Ignore concurrent removal.
    }
  }
  return null
}

/** Atomically acquires apply.lock using exclusive file creation ('wx'). */
export function acquireApplyLockAtomic(lockPath = resolveApplyLockPath(), initialData = {}) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const token = randomUUID()
  const payload = JSON.stringify({
    token,
    pid: process.pid,
    createdAt: new Date().toISOString(),
    ...initialData
  })

  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600)
      try {
        writeFileSync(fd, payload, 'utf8')
      } finally {
        closeSync(fd)
      }
      return { token, lockPath }
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        throw error
      }
      const active = checkActiveApplyLock(lockPath, { cleanStale: attempt === 0 })
      if (active) {
        const err = new Error(`已有离线创建任务正在等待执行（PID ${active.pid}），请勿重复触发。`)
        err.code = 'APPLY_LOCK_ACTIVE'
        err.activePid = active.pid
        throw err
      }
    }
  }
  throw new Error('已有离线创建任务正在启动，请勿重复触发。')
}

export function updateApplyLockOwned(lockPath, expectedToken, patch) {
  if (!lockPath || !expectedToken || !existsSync(lockPath)) {
    return false
  }
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf8'))
    if (current?.token !== expectedToken) {
      return false
    }
    writeFileSync(lockPath, JSON.stringify({ ...current, ...patch, token: expectedToken }), 'utf8')
    return true
  } catch {
    return false
  }
}

export function releaseApplyLockOwned(lockPath, { token = null, pid = null } = {}) {
  if (!lockPath || !existsSync(lockPath)) {
    return false
  }
  try {
    const current = JSON.parse(readFileSync(lockPath, 'utf8'))
    const owned = token ? current?.token === token : pid !== null && current?.pid === pid
    if (!owned) {
      return false
    }
    unlinkSync(lockPath)
    return true
  } catch {
    return false
  }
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
    if (!existsSync(dbPath)) {
      throw new Error(
        `Profile state database not found: ${dbPath}. Start Orca once to initialize this profile before writing.`
      )
    }
    const DatabaseSync = loadDatabaseSync()
    const db = new DatabaseSync(dbPath, { timeout: 5000 })
    try {
      db.exec('BEGIN IMMEDIATE')
      try {
        const revRow = db.prepare('SELECT value FROM profile_state_meta WHERE key = ?').get(META_REVISION_KEY)
        let currentRev = 0
        if (revRow !== undefined && revRow !== null) {
          const rawRev = String(revRow.value).trim()
          if (!/^\d+$/.test(rawRev)) {
            throw new Error(`Invalid profile_state_meta revision in ${dbPath}: ${JSON.stringify(revRow.value)}`)
          }
          currentRev = Number(rawRev)
          if (!Number.isSafeInteger(currentRev) || currentRev < 0 || !Number.isSafeInteger(currentRev + 1)) {
            throw new Error(`Out-of-range profile_state_meta revision in ${dbPath}: ${JSON.stringify(revRow.value)}`)
          }
        }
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
