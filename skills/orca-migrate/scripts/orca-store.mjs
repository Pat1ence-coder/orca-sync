import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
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
const APPLY_LOCK_CORRUPT_GRACE_MS = 10_000
const APPLY_LOCK_MUTEX_WAIT_MS = 2_000
const SLEEP_INT32 = new Int32Array(new SharedArrayBuffer(4))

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

function readLinuxProcessArgv(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) {
    return null
  }
  try {
    const raw = readFileSync(`/proc/${pid}/cmdline`)
    if (raw.length === 0) {
      return []
    }
    const parts = raw.toString('utf8').split('\0')
    while (parts.length > 0 && parts[parts.length - 1] === '') {
      parts.pop()
    }
    return parts
  } catch {
    return null
  }
}

const NODE_DISQUALIFYING_FLAGS = new Set([
  '-',
  '-e',
  '--eval',
  '-p',
  '--print',
  '-c',
  '--check',
  '-i',
  '--interactive',
  '-h',
  '--help',
  '-v',
  '--version',
  '--run',
  '--test',
  '--entry-url',
  '--v8-options',
  '--completion-bash',
  '--build-snapshot',
  '--build-snapshot-config',
  '--experimental-config-file',
  '--experimental-default-config-file',
  '--experimental-sea-config',
  '--snapshot-blob',
  '--prof-process'
])

const NODE_VALUE_FLAGS = new Set([
  '-r',
  '--require',
  '-C',
  '--conditions',
  '--import',
  '--loader',
  '--experimental-loader',
  '--input-type',
  '--title',
  '--env-file',
  '--env-file-if-exists',
  '--redirect-warnings',
  '--disable-warning',
  '--disable-proto',
  '--diagnostic-dir',
  '--cpu-prof-dir',
  '--cpu-prof-interval',
  '--cpu-prof-name',
  '--heap-prof-dir',
  '--heap-prof-interval',
  '--heap-prof-name',
  '--heapsnapshot-near-heap-limit',
  '--heapsnapshot-signal',
  '--report-dir',
  '--report-directory',
  '--report-filename',
  '--report-signal',
  '--icu-data-dir',
  '--localstorage-file',
  '--openssl-config',
  '--secure-heap',
  '--secure-heap-min',
  '--tls-cipher-list',
  '--tls-keylog',
  '--dns-result-order',
  '--unhandled-rejections',
  '--use-largepages',
  '--max-http-header-size',
  '--max-old-space-size-percentage',
  '--v8-pool-size',
  '--network-family-autoselection-attempt-timeout',
  '--inspect-port',
  '--debug-port',
  '--inspect-publish-uid',
  '--allow-fs-read',
  '--allow-fs-write',
  '--trace-event-categories',
  '--trace-event-file-pattern',
  '--trace-require-module',
  '--watch-path',
  '--watch-kill-signal',
  '--experimental-package-map'
])

const NODE_INLINE_ONLY_VALUE_FLAGS = new Set([
  '--force-fips',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
  '--max-old-space-size',
  '--max-semi-space-size',
  '--stack-size'
])

const NODE_BOOLEAN_FLAGS = new Set([
  '--abort-on-uncaught-exception',
  '--allow-addons',
  '--allow-child-process',
  '--allow-inspector',
  '--allow-openssl-store',
  '--allow-wasi',
  '--allow-worker',
  '--cpu-prof',
  '--disable-sigusr1',
  '--disable-wasm-trap-handler',
  '--disallow-code-generation-from-strings',
  '--enable-etw-stack-walking',
  '--enable-fips',
  '--enable-fips-indicator-events',
  '--enable-network-family-autoselection',
  '--enable-source-maps',
  '--experimental-addon-modules',
  '--experimental-eventsource',
  '--experimental-import-meta-resolve',
  '--experimental-import-text',
  '--experimental-inspector-network-resource',
  '--experimental-network-inspection',
  '--experimental-print-required-tla',
  '--experimental-require-module',
  '--experimental-sqlite',
  '--experimental-storage-inspection',
  '--experimental-stream-iter',
  '--experimental-strip-types',
  '--experimental-transform-types',
  '--experimental-vm-modules',
  '--experimental-webstorage',
  '--experimental-worker-inspection',
  '--expose-gc',
  '--force-context-aware',
  '--force-fips',
  '--force-node-api-uncaught-exceptions-policy',
  '--frozen-intrinsics',
  '--heap-prof',
  '--insecure-http-parser',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
  '--interpreted-frames-native-stack',
  '--jitless',
  '--no-addons',
  '--no-async-context-frame',
  '--no-deprecation',
  '--no-experimental-detect-module',
  '--no-experimental-global-navigator',
  '--no-experimental-repl-await',
  '--no-experimental-require-module',
  '--no-experimental-sqlite',
  '--no-experimental-websocket',
  '--no-extra-info-on-fatal-exception',
  '--no-force-async-hooks-checks',
  '--no-global-search-paths',
  '--no-network-family-autoselection',
  '--no-require-module',
  '--no-strip-types',
  '--no-warnings',
  '--node-memory-debug',
  '--openssl-legacy-provider',
  '--openssl-shared-config',
  '--pending-deprecation',
  '--permission',
  '--permission-audit',
  '--preserve-symlinks',
  '--preserve-symlinks-main',
  '--prof',
  '--report-compact',
  '--report-exclude-env',
  '--report-exclude-network',
  '--report-on-fatalerror',
  '--report-on-signal',
  '--report-uncaught-exception',
  '--throw-deprecation',
  '--tls-max-v1.2',
  '--tls-max-v1.3',
  '--tls-min-v1.0',
  '--tls-min-v1.1',
  '--tls-min-v1.2',
  '--tls-min-v1.3',
  '--trace-deprecation',
  '--trace-env',
  '--trace-env-js-stack',
  '--trace-env-native-stack',
  '--trace-exit',
  '--trace-promises',
  '--trace-sigint',
  '--trace-sync-io',
  '--trace-tls',
  '--trace-uncaught',
  '--trace-warnings',
  '--track-heap-objects',
  '--use-bundled-ca',
  '--use-env-proxy',
  '--use-openssl-ca',
  '--use-system-ca',
  '--watch',
  '--watch-preserve-output',
  '--zero-fill-buffers'
])

/**
 * Resolves the single entry script executed by `node`, normalizing long option underscores
 * to hyphens and skipping only recognized non-entry-changing options (and their arguments).
 * Fails closed (returns null) for eval/stdin/check/test/snapshot/config modes or any
 * unrecognized option form (with or without `=`).
 */
function resolveNodeEntryScript(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg) {
      return null
    }
    if (arg === '--') {
      const next = argv[i + 1]
      return next && next !== '-' ? next : null
    }
    if (!arg.startsWith('-')) {
      return arg
    }
    if (NODE_DISQUALIFYING_FLAGS.has(arg)) {
      return null
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=')
      const rawName = eqIdx !== -1 ? arg.slice(0, eqIdx) : arg
      // Node treats underscores and hyphens as equivalent in long option names.
      const name = `--${rawName.slice(2).replace(/_/g, '-')}`
      if (NODE_DISQUALIFYING_FLAGS.has(name)) {
        return null
      }
      if (eqIdx !== -1) {
        if (NODE_VALUE_FLAGS.has(name) || NODE_INLINE_ONLY_VALUE_FLAGS.has(name)) {
          continue
        }
        return null
      }
      if (NODE_VALUE_FLAGS.has(name)) {
        if (i + 1 >= argv.length) {
          return null
        }
        i += 1
        continue
      }
      if (NODE_BOOLEAN_FLAGS.has(name)) {
        continue
      }
      return null
    }
    if (NODE_VALUE_FLAGS.has(arg)) {
      if (i + 1 >= argv.length) {
        return null
      }
      i += 1
      continue
    }
    return null
  }
  return null
}

function resolveFirstNonOptionArg(argv) {
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!arg) {
      return null
    }
    if (arg === '--') {
      return argv[i + 1] || null
    }
    if (!arg.startsWith('-')) {
      return arg
    }
  }
  return null
}

export function isExpectedOrcaArgv(argv, kind) {
  if (!Array.isArray(argv) || argv.length === 0 || !argv[0]) {
    return false
  }
  const exeBase = basename(argv[0]).toLowerCase()

  if (kind === 'desktop') {
    // Electron child processes (renderer/gpu/utility) pass --type=...; only signal the main desktop host.
    if (argv.some((arg) => arg.startsWith('--type='))) {
      return false
    }
    if (/^orca(?:-ide|-desktop|-dev)?(?:\.appimage|\.exe)?$/i.test(exeBase)) {
      return true
    }
    if (/^electron(?:\.exe)?$/i.test(exeBase)) {
      const appArg = resolveFirstNonOptionArg(argv)
      return appArg !== null && /(?:^|[\\/])orca(?:-desktop|-ide|-dev)?(?:[\\/]|$)/i.test(appArg)
    }
    return false
  }

  if (/^orcad(?:\.exe)?$/i.test(exeBase)) {
    return true
  }
  if (/^orca(?:-ide|-dev)?(?:\.exe)?$/i.test(exeBase)) {
    const firstArg = resolveFirstNonOptionArg(argv)
    return firstArg === 'serve' || (firstArg !== null && /^orcad(?:-server)?\.c?m?js$/i.test(basename(firstArg)))
  }
  if (/^node(?:\.exe)?$/i.test(exeBase)) {
    const entry = resolveNodeEntryScript(argv)
    return entry !== null && /^orcad(?:-server)?\.c?m?js$/i.test(basename(entry))
  }
  return false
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
  if (typeof record.platform === 'string' && record.platform) {
    identity.platform = record.platform
  }
  if (typeof record.cmdline === 'string' && record.cmdline) {
    identity.cmdline = record.cmdline
  }
  return Object.keys(identity).length > 0 ? identity : null
}

function mergeProcessIdentities(...identities) {
  const merged = {}
  for (const id of identities) {
    if (!id || typeof id !== 'object') {
      continue
    }
    for (const [k, v] of Object.entries(id)) {
      if (v !== undefined && v !== null && merged[k] === undefined) {
        merged[k] = v
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : null
}

function attachObservedProcessSnapshot(pid, recordedIdentity) {
  const out = recordedIdentity ? { ...recordedIdentity } : {}
  if (process.platform === 'linux') {
    const bootId = readLinuxBootId()
    const ticks = readLinuxStartTicks(pid)
    const argv = readLinuxProcessArgv(pid)
    if (bootId) {
      out.observedBootId = bootId
    }
    if (ticks) {
      out.observedStartTicks = ticks
    }
    if (argv && argv.length > 0) {
      out.observedCmdline = argv.join(' ')
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

/**
 * Verifies that `pid` is proven to be the expected Orca/orcad process before sending an exit signal.
 * On Linux, requires recorded start identity (bootId+ticks or startedAt) AND matching Orca argv/cmdline.
 * Platforms without native identity verification fail closed as unverified.
 */
export function verifyProcessIdentityForSignal(
  pid,
  { kind = 'orcad', identity = null, platform = process.platform } = {}
) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { ok: false, verified: false, reason: `Invalid PID: ${pid}` }
  }
  if (!isPidAlive(pid)) {
    return { ok: false, verified: false, reason: `Process ${pid} is not running` }
  }
  if (identity?.platform && identity.platform !== platform) {
    return { ok: false, verified: false, reason: `PID ${pid} platform mismatch (${identity.platform} !== ${platform})` }
  }
  if (platform !== 'linux' || process.platform !== 'linux') {
    const unsupportedPlatform = platform !== 'linux' ? platform : process.platform
    return {
      ok: false,
      verified: false,
      unverified: true,
      reason: `Process identity verification before signaling is unsupported on platform "${unsupportedPlatform}"; refusing to signal PID ${pid}`
    }
  }

  const hasBootAndTicks = Boolean(
    identity?.bootId &&
      (identity?.linuxStartTicks || identity?.processStartIdentity?.startsWith('linux-start-ticks:'))
  )
  const hasStartedAtMs = typeof identity?.startedAtMs === 'number' && Number.isFinite(identity.startedAtMs)
  if (!hasBootAndTicks && !hasStartedAtMs) {
    return {
      ok: false,
      verified: false,
      unverified: true,
      reason: `PID ${pid} lacks recorded start identity (bootId/linuxStartTicks or startedAt); refusing to signal`
    }
  }

  const currentBootId = readLinuxBootId()
  if (identity?.bootId && (!currentBootId || identity.bootId !== currentBootId)) {
    return { ok: false, verified: false, reason: `PID ${pid} bootId mismatch (stale record from previous boot)` }
  }

  const currentTicks = readLinuxStartTicks(pid)
  if (identity?.linuxStartTicks) {
    if (!currentTicks || currentTicks !== String(identity.linuxStartTicks)) {
      return {
        ok: false,
        verified: false,
        reason: `PID ${pid} start ticks mismatch (expected ${identity.linuxStartTicks}, actual ${currentTicks ?? 'unreadable'})`
      }
    }
  }
  if (identity?.processStartIdentity?.startsWith('linux-start-ticks:')) {
    const expectedTicks = identity.processStartIdentity.slice('linux-start-ticks:'.length)
    if (!currentTicks || currentTicks !== expectedTicks) {
      return {
        ok: false,
        verified: false,
        reason: `PID ${pid} processStartIdentity mismatch (expected ${expectedTicks}, actual ${currentTicks ?? 'unreadable'})`
      }
    }
  }
  if (hasStartedAtMs) {
    const actualStartMs = readLinuxProcessStartMs(pid)
    if (actualStartMs === null) {
      return {
        ok: false,
        verified: false,
        unverified: true,
        reason: `Cannot read start time for PID ${pid} to verify process identity`
      }
    }
    if (Math.abs(actualStartMs - identity.startedAtMs) > START_TIME_TOLERANCE_MS) {
      return {
        ok: false,
        verified: false,
        reason: `PID ${pid} start time mismatch (recorded ${identity.startedAtMs}, actual ${Math.round(actualStartMs)})`
      }
    }
  }

  // Anti-TOCTOU snapshot checks tighten verification but never bypass recorded checks or Orca argv check.
  if (identity?.observedBootId && (!currentBootId || identity.observedBootId !== currentBootId)) {
    return { ok: false, verified: false, reason: `PID ${pid} observed bootId changed before signaling` }
  }
  if (identity?.observedStartTicks && (!currentTicks || currentTicks !== String(identity.observedStartTicks))) {
    return { ok: false, verified: false, reason: `PID ${pid} observed start ticks changed before signaling` }
  }

  const argv = readLinuxProcessArgv(pid)
  if (!argv || argv.length === 0) {
    return {
      ok: false,
      verified: false,
      unverified: true,
      reason: `Cannot read /proc/${pid}/cmdline to verify process identity`
    }
  }
  const cmdline = argv.join(' ')
  const expectedObservedCmdline = identity?.observedCmdline ?? identity?.cmdline ?? null
  if (expectedObservedCmdline && cmdline !== expectedObservedCmdline) {
    return { ok: false, verified: false, reason: `PID ${pid} cmdline mismatch (process identity changed)` }
  }
  if (!isExpectedOrcaArgv(argv, kind)) {
    return {
      ok: false,
      verified: false,
      reason: `PID ${pid} cmdline "${cmdline}" does not match expected ${kind} process`
    }
  }
  return { ok: true, verified: true, unverified: false }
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
  const assertActive = () => {
    if (released) {
      throw new Error('Profile state maintenance lock has already been released')
    }
    const parsed = parseAccessOwnerFile(join(maintenanceDir, ownerFile))
    if (!parsed || parsed.unverifiable || parsed.owner.token !== token) {
      throw new Error(`Profile state maintenance lock ownership lost: ${maintenanceDir}`)
    }
  }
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
    return { token, assertActive, release }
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

function collectActiveParticipantIdentities(userDataPath) {
  const byPid = new Map()
  const participantsDir = join(userDataPath, '.profile-state-access', 'participants')
  let entries
  try {
    entries = readdirSync(participantsDir)
  } catch {
    return byPid
  }
  for (const entry of entries) {
    const active = inspectAccessOwnerDir(join(participantsDir, entry), 'participant')
    if (active && Number.isInteger(active.pid) && active.identity && !byPid.has(active.pid)) {
      byPid.set(active.pid, active.identity)
    }
  }
  return byPid
}

/**
 * Resolves and verifies the Orca Desktop host target PID from recorded runtime/lock metadata.
 * Refuses unverified PIDs (missing start identity, mismatched start time/ticks, or non-Orca argv).
 */
export function resolveOrcaHostTarget(
  userDataPath,
  fallbackPpid = process.ppid,
  { platform = process.platform } = {}
) {
  const candidates = []
  const recordedByPid = collectActiveParticipantIdentities(userDataPath)

  const addRecorded = (pid, identity) => {
    if (!Number.isInteger(pid) || pid <= 0 || !identity) {
      return
    }
    recordedByPid.set(pid, mergeProcessIdentities(recordedByPid.get(pid), identity))
  }

  const runtimePath = join(userDataPath, 'orca-runtime.json')
  if (existsSync(runtimePath)) {
    try {
      const runtime = JSON.parse(readFileSync(runtimePath, 'utf8'))
      if (Number.isInteger(runtime?.pid) && runtime.pid > 0) {
        addRecorded(runtime.pid, extractProcessIdentity(runtime))
        candidates.push({ pid: runtime.pid, source: runtimePath })
      }
    } catch {
      // Ignore unreadable runtime metadata.
    }
  }

  const orcadLockPath = join(userDataPath, 'orcad.lock')
  if (existsSync(orcadLockPath)) {
    try {
      const lock = JSON.parse(readFileSync(orcadLockPath, 'utf8'))
      if (lock?.role === 'desktop' && Number.isInteger(lock?.pid) && lock.pid > 0) {
        addRecorded(lock.pid, extractProcessIdentity(lock))
        candidates.push({ pid: lock.pid, source: orcadLockPath })
      }
    } catch {
      // Ignore unreadable lockfile.
    }
  }

  if (Number.isInteger(fallbackPpid) && fallbackPpid > 0) {
    candidates.push({ pid: fallbackPpid, source: 'ppid' })
  }

  if (platform !== 'linux' || process.platform !== 'linux') {
    const unsupportedPlatform = platform !== 'linux' ? platform : process.platform
    return {
      pid: null,
      source: candidates[0]?.source ?? null,
      ppidMatches: false,
      verified: false,
      unverified: true,
      reason: `Process identity verification before signaling is unsupported on platform "${unsupportedPlatform}"`,
      identity: null
    }
  }

  const seenPids = new Set()
  const verifiedCandidates = []
  let firstFailure = null

  for (const candidate of candidates) {
    if (seenPids.has(candidate.pid)) {
      continue
    }
    seenPids.add(candidate.pid)
    const recorded = recordedByPid.get(candidate.pid) ?? null
    const check = verifyProcessIdentityForSignal(candidate.pid, {
      kind: 'desktop',
      identity: recorded,
      platform
    })
    if (check.ok) {
      verifiedCandidates.push({
        pid: candidate.pid,
        source: candidate.source,
        ppidMatches: candidate.pid === fallbackPpid,
        recorded
      })
    } else if (!firstFailure) {
      firstFailure = { source: candidate.source, reason: check.reason }
    }
  }

  if (verifiedCandidates.length > 0) {
    // Prefer a verified candidate matching fallbackPpid when available; otherwise keep source priority.
    const chosen = verifiedCandidates.find((c) => c.ppidMatches) ?? verifiedCandidates[0]
    return {
      pid: chosen.pid,
      source: chosen.source,
      ppidMatches: chosen.ppidMatches,
      verified: true,
      unverified: false,
      reason: null,
      identity: attachObservedProcessSnapshot(chosen.pid, chosen.recorded)
    }
  }

  return {
    pid: null,
    source: firstFailure?.source ?? null,
    ppidMatches: false,
    verified: false,
    unverified: true,
    reason: firstFailure?.reason ?? 'No verified Orca Desktop host process found',
    identity: null
  }
}

export function resolveSyncHome(env = process.env, home = homedir()) {
  const explicit = env.ORCA_SYNC_HOME?.trim()
  return explicit ? resolve(explicit) : join(home, '.orca-profile-sync')
}

export function resolveApplyLockPath(env = process.env, home = homedir()) {
  return join(resolveSyncHome(env, home), 'apply.lock')
}

function reclaimStaleApplyLockOpDir(opDir) {
  let entries
  try {
    const st = lstatSync(opDir)
    if (!st.isDirectory()) {
      return false
    }
    entries = readdirSync(opDir)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return true
    }
    return false
  }
  if (entries.length === 0) {
    safeRmdir(opDir)
    return true
  }
  for (const entry of entries) {
    const token = entry.endsWith('.owner') ? entry.slice(0, -6) : ''
    const entryPath = join(opDir, entry)
    if (!ACCESS_TOKEN_PATTERN.test(token)) {
      return false
    }
    const parsed = parseAccessOwnerFile(entryPath)
    if (!parsed) {
      continue
    }
    if (parsed.unverifiable || parsed.owner.token !== token || !isAccessOwnerStale(parsed.owner, entryPath)) {
      return false
    }
    safeUnlink(entryPath)
  }
  safeRmdir(opDir)
  return true
}

/**
 * Cross-process operation mutex for apply.lock using an atomically published owner directory
 * (`<token>.owner` with PID + host + boot/start identity). Never reclaims a live holder by age.
 */
export function withApplyLockOpMutex(lockPath, fn, { waitMs = APPLY_LOCK_MUTEX_WAIT_MS } = {}) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const opDir = `${lockPath}.op`
  const opToken = randomUUID()
  const ownerFile = `${opToken}.owner`
  const candidateDir = `${lockPath}.op-cand-${process.pid}-${opToken}`
  const ownerPayload = JSON.stringify({
    token: opToken,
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
    const deadline = Date.now() + waitMs
    while (true) {
      try {
        renameSync(candidateDir, opDir)
        claimed = true
        break
      } catch (error) {
        const isContention =
          ['EEXIST', 'ENOTEMPTY'].includes(error?.code) ||
          (process.platform === 'win32' && ['EPERM', 'EACCES'].includes(error?.code))
        if (!isContention) {
          throw error
        }
        if (reclaimStaleApplyLockOpDir(opDir)) {
          continue
        }
        if (Date.now() >= deadline) {
          const err = new Error(`已有离线创建任务正在操作锁文件（${lockPath}），请稍后重试。`)
          err.code = 'APPLY_LOCK_ACTIVE'
          throw err
        }
        Atomics.wait(SLEEP_INT32, 0, 0, 10)
      }
    }
  } finally {
    if (!claimed) {
      safeUnlink(join(candidateDir, ownerFile))
      safeRmdir(candidateDir)
    }
  }

  const isActive = () => {
    const parsed = parseAccessOwnerFile(join(opDir, ownerFile))
    return Boolean(parsed && !parsed.unverifiable && parsed.owner.token === opToken)
  }
  const assertActive = () => {
    if (!isActive()) {
      const err = new Error(`apply.lock operation mutex ownership lost (${opDir})`)
      err.code = 'APPLY_LOCK_MUTEX_LOST'
      throw err
    }
  }

  try {
    return fn({ token: opToken, isActive, assertActive })
  } finally {
    if (isActive()) {
      safeUnlink(join(opDir, ownerFile))
      safeRmdir(opDir)
    }
  }
}

function inspectApplyLock(lockPath) {
  let st
  try {
    st = lstatSync(lockPath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: 'absent' }
    }
    return { state: 'active', pid: null, token: null, lockPath, unverifiable: true }
  }
  if (!st.isFile()) {
    return { state: 'active', pid: null, token: null, lockPath, unverifiable: true }
  }

  let lock
  try {
    lock = JSON.parse(readFileSync(lockPath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { state: 'absent' }
    }
    const age = Date.now() - st.mtimeMs
    if (age <= APPLY_LOCK_CORRUPT_GRACE_MS) {
      return { state: 'active', pid: null, token: null, lockPath, unverifiable: true }
    }
    return { state: 'stale' }
  }

  if (!lock || typeof lock !== 'object' || !Number.isInteger(lock.pid) || lock.pid <= 0) {
    const age = Date.now() - st.mtimeMs
    if (age <= APPLY_LOCK_CORRUPT_GRACE_MS) {
      return { state: 'active', pid: null, token: null, lockPath, unverifiable: true }
    }
    return { state: 'stale' }
  }

  const sameHost = !lock.host || lock.host === hostname()
  const samePlatform = !lock.platform || lock.platform === process.platform
  const samePidNs =
    process.platform !== 'linux' || !lock.pidNamespace || lock.pidNamespace === readLinuxPidNamespace()
  if (!sameHost || !samePlatform || !samePidNs) {
    return {
      state: 'active',
      pid: lock.pid,
      token: typeof lock.token === 'string' ? lock.token : null,
      lockPath,
      unverifiable: true
    }
  }

  if (!isPidAlive(lock.pid)) {
    return { state: 'stale' }
  }

  if (process.platform === 'linux' && typeof lock.bootId === 'string' && lock.bootId) {
    const myBoot = readLinuxBootId()
    if (myBoot && lock.bootId !== myBoot) {
      const btimeMs = readLinuxBootTimeMs()
      if (btimeMs !== null && st.mtimeMs <= btimeMs) {
        return { state: 'stale' }
      }
    } else if (myBoot && lock.bootId === myBoot && typeof lock.processStartIdentity === 'string') {
      const currentId = getProcessStartIdentity(lock.pid)
      if (
        currentId !== null &&
        currentId.split(':')[0] === lock.processStartIdentity.split(':')[0] &&
        currentId !== lock.processStartIdentity
      ) {
        return { state: 'stale' }
      }
    }
  }

  return {
    state: 'active',
    pid: lock.pid,
    token: typeof lock.token === 'string' ? lock.token : null,
    lockPath
  }
}

export function checkActiveApplyLock(lockPath = resolveApplyLockPath(), { cleanStale = false } = {}) {
  const check = (opLock = null) => {
    const status = inspectApplyLock(lockPath)
    if (status.state === 'active') {
      return {
        pid: status.pid,
        token: status.token,
        lockPath: status.lockPath,
        ...(status.unverifiable ? { unverifiable: true } : {})
      }
    }
    if (status.state === 'stale' && cleanStale && (!opLock || opLock.isActive())) {
      safeUnlink(lockPath)
    }
    return null
  }
  return cleanStale ? withApplyLockOpMutex(lockPath, check) : check()
}

/** Atomically acquires apply.lock via a fully-written staged file + hardlink inside a cross-process op mutex. */
export function acquireApplyLockAtomic(lockPath = resolveApplyLockPath(), initialData = {}) {
  mkdirSync(dirname(lockPath), { recursive: true })
  const token = randomUUID()
  const ownerPid = Number.isInteger(initialData.pid) && initialData.pid > 0 ? initialData.pid : process.pid
  const payload = JSON.stringify({
    ...initialData,
    token,
    pid: ownerPid,
    host: hostname(),
    platform: process.platform,
    pidNamespace: readLinuxPidNamespace(),
    bootId: readLinuxBootId(),
    processStartIdentity: getProcessStartIdentity(ownerPid),
    createdAt: new Date().toISOString()
  })
  const stagedPath = `${lockPath}.staged-${process.pid}-${token}`
  writeFileSync(stagedPath, payload, { flag: 'wx', mode: 0o600 })

  const publishStaged = () => {
    try {
      linkSync(stagedPath, lockPath)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') {
        return false
      }
      if (['EPERM', 'EXDEV', 'ENOTSUP'].includes(error?.code)) {
        if (existsSync(lockPath)) {
          return false
        }
        renameSync(stagedPath, lockPath)
        return true
      }
      throw error
    }
  }

  try {
    return withApplyLockOpMutex(lockPath, (opLock) => {
      if (publishStaged()) {
        return { token, lockPath }
      }
      const status = inspectApplyLock(lockPath)
      if (status.state === 'active') {
        const holder = status.pid ? `PID ${status.pid}` : '未完成/不可验证的锁'
        const err = new Error(`已有离线创建任务正在等待执行（${holder}，${lockPath}），请勿重复触发。`)
        err.code = 'APPLY_LOCK_ACTIVE'
        err.activePid = status.pid
        throw err
      }
      if (status.state === 'stale') {
        opLock.assertActive()
        safeUnlink(lockPath)
      }
      opLock.assertActive()
      if (publishStaged()) {
        return { token, lockPath }
      }
      const err = new Error(`已有离线创建任务正在启动（${lockPath}），请勿重复触发。`)
      err.code = 'APPLY_LOCK_ACTIVE'
      throw err
    })
  } finally {
    safeUnlink(stagedPath)
  }
}

export function verifyApplyLockOwned(lockPath, { token = null, pid = null } = {}) {
  if (!lockPath) {
    return { ok: false, reason: 'Missing apply.lock path' }
  }
  let current
  try {
    current = JSON.parse(readFileSync(lockPath, 'utf8'))
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, reason: `apply.lock no longer exists (${lockPath})` }
    }
    return { ok: false, reason: `Cannot read apply.lock (${lockPath})` }
  }
  if (!current || typeof current !== 'object') {
    return { ok: false, reason: `Malformed apply.lock (${lockPath})` }
  }
  if (typeof token === 'string' && token) {
    if (current.token !== token) {
      return { ok: false, reason: `apply.lock is owned by another task (${lockPath})` }
    }
    return { ok: true, lock: current }
  }
  if (Number.isInteger(pid) && pid > 0) {
    if (current.token || current.pid !== pid) {
      return { ok: false, reason: `apply.lock is owned by another process (${lockPath})` }
    }
    return { ok: true, lock: current }
  }
  return { ok: false, reason: 'No lock token or PID provided to verify apply.lock ownership' }
}

export function updateApplyLockOwned(lockPath, expectedToken, patch) {
  if (!lockPath || !expectedToken || !existsSync(lockPath)) {
    return false
  }
  return withApplyLockOpMutex(lockPath, (opLock) => {
    let current
    try {
      current = JSON.parse(readFileSync(lockPath, 'utf8'))
    } catch {
      return false
    }
    if (current?.token !== expectedToken) {
      return false
    }
    const next = { ...current, ...patch, token: expectedToken }
    if (Number.isInteger(patch?.pid) && patch.pid > 0 && patch.pid !== current.pid) {
      next.bootId = readLinuxBootId()
      next.processStartIdentity = getProcessStartIdentity(patch.pid)
    }
    const tmpPath = `${lockPath}.upd-${process.pid}-${randomUUID()}`
    try {
      writeFileSync(tmpPath, JSON.stringify(next), { flag: 'wx', mode: 0o600 })
      if (!opLock.isActive() || !verifyApplyLockOwned(lockPath, { token: expectedToken }).ok) {
        safeUnlink(tmpPath)
        return false
      }
      renameSync(tmpPath, lockPath)
      return true
    } catch {
      safeUnlink(tmpPath)
      return false
    }
  })
}

export function releaseApplyLockOwned(lockPath, { token = null, pid = null } = {}) {
  if (!lockPath || !existsSync(lockPath)) {
    return false
  }
  return withApplyLockOpMutex(lockPath, (opLock) => {
    const check = verifyApplyLockOwned(lockPath, { token, pid })
    if (!check.ok || !opLock.isActive()) {
      return false
    }
    safeUnlink(lockPath)
    return true
  })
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

  writeDocuments(dbPath, entries, options = {}) {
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
        if (
          options?.expectedRevision !== undefined &&
          options?.expectedRevision !== null &&
          currentRev !== options.expectedRevision
        ) {
          throw new Error(
            `Profile state database revision changed concurrently in ${dbPath} (expected ${options.expectedRevision}, actual ${currentRev})`
          )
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
