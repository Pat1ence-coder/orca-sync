import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join, parse, posix, relative, resolve, sep } from 'node:path'
import {
  acquireProfileStateMaintenanceLock,
  backupProfileDatabase,
  nodeSqliteDriver,
  readProfileSnapshot
} from './orca-store.mjs'

export const TEMPLATE_FORMAT_VERSION = 3
export const EXPORT_DOMAINS = ['schemaVersion', 'bots', 'botsNewerAgents', 'botOrder', 'automations']
export const APPLY_DOMAINS = [
  'schemaVersion',
  'bots',
  'botsNewerAgents',
  'botOrder',
  'projectGroups',
  'folderWorkspaces',
  'automations'
]

// Matches Orca's installed BotSchema agent enum (`mS`) and permissionMode enum (`M$e`).
export const VALID_BOT_AGENTS = new Set([
  'claude',
  'codex',
  'antigravity',
  'grok',
  'opencode',
  'omp',
  'pi',
  'cursor',
  'hermes',
  'copilot',
  'opencode2',
  'kimi',
  'kiro',
  'aug',
  'goose',
  'kilo',
  'mimo-code',
  'gemini',
  'droid',
  'qwen-code',
  'cline',
  'devin',
  'codebuddy',
  'dsh',
  'qoder-cn'
])
const VALID_PERMISSION_MODES = new Set(['ask', 'accept-edits', 'auto', 'full-access'])
const MAX_BOT_NAME_LENGTH = 64
const CONTROL_CHAR_REGEX = /\p{Cc}/u
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
const MIN_AVATAR_PNG_PX = 512
const MAX_AVATAR_PNG_PX = 2000
const DEFAULT_BOT_NOTIFICATIONS = Object.freeze({
  needsPermission: true,
  taskComplete: true,
  couldNotFinish: true
})

// Matches Orca's src/shared/bots/bot-older-build-support.ts: legacy 7 stay in `bots`, others in `botsNewerAgents`.
const BOT_AGENTS_LEGACY_DOMAIN = new Set([
  'claude',
  'codex',
  'grok',
  'opencode',
  'omp',
  'pi',
  'antigravity'
])

const SENSITIVE_FILE_NAMES = new Set([
  '.env',
  '.env.local',
  '.env.production',
  '.env.development',
  'credentials.json',
  'auth.json',
  'tokens.json',
  'secrets.json',
  'id_rsa',
  'id_ed25519'
])

const SENSITIVE_EXTENSIONS = new Set(['.pem', '.key', '.p12', '.pfx', '.kdbx'])
const ORCA_GENERATED_BOT_FILES = new Set(['AGENTS.md', 'CLAUDE.md', 'bot.json'])

// Aligned with Orca's src/shared/bots/bot-text-scan.ts.
const SECRET_LINE_PATTERN =
  /\b(passwords?|passwd|passcodes?|pins?|api ?keys?|secrets?|tokens?|private ?keys?|cookies?|credentials?|authorization)\b.*?(:|=|\bis\b)\s*\S|\bbearer\s+\S/i

const SECRET_SHAPE_RULES = [
  { name: 'Private key block', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'Anthropic API key', regex: /\bsk-ant-[\w-]{8,}\b/ },
  { name: 'OpenAI / provider key', regex: /\bsk-[\w-]{16,}\b/ },
  { name: 'GitHub token', regex: /\b(?:gh[opsu]_[\w]{8,}|github_pat_\w{8,})\b/ },
  { name: 'Slack token', regex: /\b(?:xox[abprse]-[\w-]{8,}|xapp-[\w-]{8,})\b/ },
  { name: 'AWS access key', regex: /\bAKIA[0-9A-Z]{12,}\b/ },
  { name: 'Google API key', regex: /\bAIza[\w-]{20,}\b/ },
  { name: 'Tavily API key', regex: /\btvly-[\w-]{8,}\b/ },
  { name: 'JWT token', regex: /\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{5,}\b/ },
  { name: 'URL with embedded credentials', regex: /\bhttps?:\/\/[^/\s:@]+:[^/\s@]+@[^\s/]+/i }
]

// Hardcoded host-specific absolute path patterns to surface for Agent parameterization.
const HARDCODED_PATH_PATTERNS = [
  /(?<![A-Za-z0-9_:/])\/(?:home|Users)\/[A-Za-z0-9._-]+(?:\/[^\s`"'<>)\],;]+)*/g,
  /(?<![A-Za-z0-9_])(?:[A-Za-z]:\\Users\\[^\s`"'<>)\],;]+)/g,
  /(?<![A-Za-z0-9_:/])\/(?:mnt\/[a-z]|opt|srv|data)\/[A-Za-z0-9._-]+(?:\/[^\s`"'<>)\],;]+)*/g
]

const MAX_BOT_FILE_BYTES = 2 * 1024 * 1024
export const VALID_BOT_FOLDER = /^(?!(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$)[a-z0-9]+(?:-[a-z0-9]+)*$/
export const VALID_VAR_KEY = /^[a-z][a-z0-9_]*$/
const PLACEHOLDER_REGEX = /\{\{([a-z][a-z0-9_]*)\}\}/g
const UTF8_FATAL_DECODER = new TextDecoder('utf-8', { fatal: true })
const CLEARABLE_PORTABLE_BOT_FIELDS = ['launch', 'permissionMode', 'avatarColor', 'avatarOutfit', 'sidebarOrder']

function lstatOrNull(p) {
  try {
    return lstatSync(p)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return null
    }
    throw error
  }
}

function isDirectoryPath(p) {
  try {
    const st = lstatSync(p)
    return !st.isSymbolicLink() && st.isDirectory()
  } catch {
    return false
  }
}

function isAllowedTemplateRelPath(scope, relPath) {
  const normalized = posix.normalize(relPath)
  if (!normalized || normalized === '.' || normalized.startsWith('..') || normalized.startsWith('/')) {
    return false
  }
  if (scope === 'files') {
    return normalized === 'SOUL.md' || normalized.startsWith('skills/')
  }
  if (scope === 'memory-seed') {
    return normalized === 'MEMORY.md' || normalized.startsWith('memory/')
  }
  return false
}

export function validateBotName(name) {
  if (typeof name !== 'string') {
    return 'Bot name must be a string'
  }
  const trimmed = name.trim()
  if (!trimmed) {
    return 'Bot name must be a non-empty string'
  }
  if (trimmed.length > MAX_BOT_NAME_LENGTH) {
    return `Bot name must be at most ${MAX_BOT_NAME_LENGTH} characters (got ${trimmed.length})`
  }
  if (CONTROL_CHAR_REGEX.test(trimmed)) {
    return 'Bot name must not contain control characters'
  }
  return null
}

function isValidBotNotifications(notifications) {
  return Boolean(
    notifications &&
      typeof notifications === 'object' &&
      !Array.isArray(notifications) &&
      typeof notifications.needsPermission === 'boolean' &&
      typeof notifications.taskComplete === 'boolean' &&
      typeof notifications.couldNotFinish === 'boolean'
  )
}

/** Validates avatar.png byte size (<= 2 MB) and PNG IHDR dimensions matching Orca's Pge() contract (square 512-2000 px). */
export function validatePngAvatarBuffer(buf) {
  if (!Buffer.isBuffer(buf) && !(buf instanceof Uint8Array)) {
    return { ok: false, reason: 'Avatar must be binary bytes' }
  }
  if (buf.byteLength > MAX_BOT_FILE_BYTES) {
    return { ok: false, reason: 'avatar.png exceeds 2 MB limit' }
  }
  if (buf.byteLength < 24) {
    return { ok: false, reason: 'avatar.png is not a valid PNG image' }
  }
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (buf[i] !== PNG_SIGNATURE[i]) {
      return { ok: false, reason: 'avatar.png is not a valid PNG image' }
    }
  }
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const ihdrLen = view.getUint32(8, false)
  const isIhdr =
    buf[12] === 0x49 && buf[13] === 0x48 && buf[14] === 0x44 && buf[15] === 0x52
  if (ihdrLen !== 13 || !isIhdr) {
    return { ok: false, reason: 'avatar.png is missing a valid PNG IHDR header' }
  }
  const width = view.getUint32(16, false)
  const height = view.getUint32(20, false)
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0) {
    return { ok: false, reason: 'avatar.png has invalid PNG dimensions' }
  }
  if (width !== height) {
    return { ok: false, reason: `avatar.png must be square (got ${width}x${height})` }
  }
  if (width < MIN_AVATAR_PNG_PX || width > MAX_AVATAR_PNG_PX) {
    return {
      ok: false,
      reason: `avatar.png dimensions must be between ${MIN_AVATAR_PNG_PX}x${MIN_AVATAR_PNG_PX} and ${MAX_AVATAR_PNG_PX}x${MAX_AVATAR_PNG_PX} (got ${width}x${height})`
    }
  }
  return { ok: true, width, height }
}

/** Ensures neither `targetPath` nor any existing ancestor directory traverses a symlink. */
export function assertNoSymlinkAncestors(targetPath, label = 'Path') {
  const abs = resolve(targetPath)
  const { root } = parse(abs)
  const parts = abs.slice(root.length).split(/[\\/]+/).filter(Boolean)
  let cursor = root
  for (let i = 0; i < parts.length; i += 1) {
    cursor = join(cursor, parts[i])
    // macOS APFS defines /tmp, /var, and /etc as top-level system symlinks to /private/*.
    if (process.platform === 'darwin' && i === 0 && (parts[0] === 'tmp' || parts[0] === 'var' || parts[0] === 'etc')) {
      continue
    }
    const st = lstatOrNull(cursor)
    if (!st) {
      break
    }
    if (st.isSymbolicLink()) {
      throw new Error(`${label} must not traverse a symlink: ${cursor}`)
    }
    if (i < parts.length - 1 && !st.isDirectory()) {
      throw new Error(`${label} ancestor is not a directory: ${cursor}`)
    }
  }
}

export function assertValidTargetBotHome(targetHome) {
  assertNoSymlinkAncestors(targetHome, 'Target bot directory')
  const st = lstatOrNull(targetHome)
  if (st && !st.isDirectory()) {
    throw new Error(`Target bot path exists and is not a directory: ${targetHome}`)
  }
  return st
}

function isProbablyUtf8Text(buf) {
  const sampleLen = Math.min(buf.length, 8192)
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) {
      return false
    }
  }
  return true
}

export function isSensitiveFileName(fileName) {
  const lower = fileName.toLowerCase()
  if (SENSITIVE_FILE_NAMES.has(lower) || lower.startsWith('.env.')) {
    return true
  }
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && SENSITIVE_EXTENSIONS.has(lower.slice(dot))
}

/** Scans text using Orca's bot-text-scan rules (camelCase/snake_case split + known token shapes). */
export function findSecretsInText(text) {
  for (const rule of SECRET_SHAPE_RULES) {
    if (rule.regex.test(text)) {
      return rule.name
    }
  }
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const normalized = lines[i]
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/_/g, ' ')
    if (SECRET_LINE_PATTERN.test(normalized)) {
      return `Secret assignment on line ${i + 1}`
    }
  }
  return null
}

function isSensitiveKeyName(key) {
  const normalizedKey = key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')
  return SECRET_LINE_PATTERN.test(`${normalizedKey}: x`)
}

function isNonEmptySecretValue(value) {
  if (typeof value === 'string') {
    return value.trim().length > 0
  }
  if (typeof value === 'number') {
    return Number.isFinite(value)
  }
  if (typeof value === 'bigint') {
    return true
  }
  if (Array.isArray(value)) {
    return value.length > 0
  }
  if (value && typeof value === 'object') {
    return Object.keys(value).length > 0
  }
  return false
}

/** Recursively scans JSON leaves and object keys (including numeric/non-empty sensitive keys) without cross-field JSON.stringify false positives. */
export function findSecretsInJson(value) {
  if (typeof value === 'string') {
    return findSecretsInText(value)
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findSecretsInJson(item)
      if (hit) {
        return hit
      }
    }
    return null
  }
  if (value && typeof value === 'object') {
    for (const [key, entryValue] of Object.entries(value)) {
      const keyHit = findSecretsInText(key)
      if (keyHit) {
        return keyHit
      }
      if (typeof entryValue === 'string') {
        const valHit = findSecretsInText(entryValue)
        if (valHit) {
          return valHit
        }
      } else if (entryValue && typeof entryValue === 'object') {
        const nestedHit = findSecretsInJson(entryValue)
        if (nestedHit) {
          return nestedHit
        }
      }
      if (isSensitiveKeyName(key) && isNonEmptySecretValue(entryValue)) {
        return `Secret assignment in key "${key}"`
      }
    }
  }
  return null
}

/** Finds hardcoded host-specific absolute paths in text so Agents can templatize them. */
export function findHardcodedPathsInText(text) {
  const hits = []
  const lines = text.split(/\r?\n/)
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    for (const pattern of HARDCODED_PATH_PATTERNS) {
      pattern.lastIndex = 0
      let match
      while ((match = pattern.exec(line)) !== null) {
        hits.push({ line: i + 1, match: match[0] })
      }
    }
  }
  return hits
}

/** Merges Orca's `bots` + `botsNewerAgents` domains respecting `botOrder`. */
export function mergeStoredBots(values) {
  const legacy = Array.isArray(values?.bots) ? values.bots : []
  const newer = Array.isArray(values?.botsNewerAgents) ? values.botsNewerAgents : []
  const byId = new Map()
  for (const bot of [...legacy, ...newer]) {
    if (bot && typeof bot.id === 'string' && !byId.has(bot.id)) {
      byId.set(bot.id, bot)
    }
  }
  const order = Array.isArray(values?.botOrder) ? values.botOrder : []
  const ordered = []
  for (const id of order) {
    const found = byId.get(id)
    if (found) {
      ordered.push(found)
      byId.delete(id)
    }
  }
  for (const bot of byId.values()) {
    ordered.push(bot)
  }
  return ordered
}

/** Partitions Bots back into Orca's `bots` / `botsNewerAgents` / `botOrder` domains. */
export function partitionStoredBots(allBots) {
  const readable = []
  const newer = []
  for (const bot of allBots) {
    if (BOT_AGENTS_LEGACY_DOMAIN.has(bot.agent)) {
      readable.push(bot)
    } else {
      newer.push(bot)
    }
  }
  return {
    bots: readable,
    // Match Orca's setBots invariant: omit/delete botsNewerAgents and botOrder when newer is empty.
    botsNewerAgents: newer.length > 0 ? newer : null,
    botOrder: newer.length > 0 ? allBots.map((b) => b.id) : null
  }
}

/** Extracts portable Bot metadata (strips machine/account connectors, project IDs & chat sessions). */
export function sanitizeBotForExport(bot) {
  return {
    name: bot.name,
    defaultFolder: bot.folder,
    agent: bot.agent ?? 'claude',
    avatar: bot.avatar ?? null,
    ...(bot.avatarColor !== undefined ? { avatarColor: bot.avatarColor } : {}),
    ...(bot.avatarOutfit !== undefined ? { avatarOutfit: bot.avatarOutfit } : {}),
    ...(bot.launch !== undefined ? { launch: bot.launch } : {}),
    ...(bot.permissionMode !== undefined ? { permissionMode: bot.permissionMode } : {}),
    notifications: isValidBotNotifications(bot.notifications)
      ? bot.notifications
      : { ...DEFAULT_BOT_NOTIFICATIONS },
    ...(bot.sidebarOrder !== undefined ? { sidebarOrder: bot.sidebarOrder } : {})
  }
}

/**
 * Extracts portable recurring Bot schedules matching Orca's bot-package-apply / automation-definition schema.
 * Drops one-shot waits (`once`), connector-bound event triggers (`on`), `bot.chat`, `bot.resultsTo`, and shell `precheck`.
 */
export function sanitizeScheduleForExport(automation) {
  if (!automation || automation.once) {
    return null
  }
  if (Array.isArray(automation.on) && automation.on.length > 0) {
    return null
  }
  const rrule = typeof automation.rrule === 'string' ? automation.rrule.trim() : ''
  if (!rrule || /\bCOUNT=0\b/i.test(rrule)) {
    return null
  }
  return {
    name: String(automation.name ?? ''),
    prompt: String(automation.prompt ?? ''),
    rrule,
    timezone: typeof automation.timezone === 'string' && automation.timezone ? automation.timezone : 'UTC',
    ...(automation.timezoneExplicit ? { timezoneExplicit: true } : {}),
    ...(automation.agentId ? { agentId: automation.agentId } : {}),
    ...(automation.surface === 'chat' || automation.surface === 'terminal' ? { surface: automation.surface } : {}),
    ...(automation.launchPreferences !== undefined ? { launchPreferences: automation.launchPreferences } : {}),
    ...(automation.launchSetup !== undefined ? { launchSetup: automation.launchSetup } : {}),
    ...(typeof automation.extraAgentArgs === 'string' && automation.extraAgentArgs.trim()
      ? { extraAgentArgs: automation.extraAgentArgs }
      : {}),
    ...(typeof automation.missedRunGraceMinutes === 'number'
      ? { missedRunGraceMinutes: automation.missedRunGraceMinutes }
      : {})
  }
}

function sanitizeHttpToolUrl(rawUrl) {
  const parsed = new URL(rawUrl)
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return null
  }
  parsed.username = ''
  parsed.password = ''
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString()
}

function readExportableBotTools(botDir) {
  const orcaDir = join(botDir, '.orca')
  const toolsPath = join(orcaDir, 'bot-tools.json')
  const tools = []
  const skipped = []
  const orcaStat = lstatOrNull(orcaDir)
  if (!orcaStat || orcaStat.isSymbolicLink() || !orcaStat.isDirectory()) {
    return { tools, skipped }
  }
  const toolsStat = lstatOrNull(toolsPath)
  if (!toolsStat || toolsStat.isSymbolicLink() || !toolsStat.isFile()) {
    return { tools, skipped }
  }
  let parsed
  try {
    parsed = JSON.parse(readFileSync(toolsPath, 'utf8'))
  } catch {
    skipped.push({ file: '.orca/bot-tools.json', reason: 'Invalid JSON skipped' })
    return { tools, skipped }
  }
  if (!Array.isArray(parsed?.servers)) {
    return { tools, skipped }
  }
  for (const server of parsed.servers) {
    if (!server || typeof server.name !== 'string') {
      continue
    }
    if (typeof server.url !== 'string') {
      skipped.push({ file: `.orca/bot-tools.json (${server.name})`, reason: 'Command MCP tool excluded' })
      continue
    }
    try {
      const cleanUrl = sanitizeHttpToolUrl(server.url)
      if (!cleanUrl) {
        skipped.push({ file: `.orca/bot-tools.json (${server.name})`, reason: 'Non-HTTP MCP tool excluded' })
        continue
      }
      tools.push({ name: server.name, url: cleanUrl })
    } catch {
      skipped.push({ file: `.orca/bot-tools.json (${server.name})`, reason: 'Invalid MCP tool URL skipped' })
    }
  }
  return { tools, skipped }
}

/** Collects allowlisted bot files split cleanly into pure template files vs optional memory-seed files. */
function collectBotFiles(botDir, { withMemorySeed = false } = {}) {
  const templateFiles = []
  const memoryFiles = []
  const skipped = []
  const hardcodedPaths = []
  if (!isDirectoryPath(botDir)) {
    return { templateFiles, memoryFiles, skipped, hardcodedPaths }
  }

  function walk(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name)
      const relPosix = relative(botDir, fullPath).split(sep).join('/')

      if (lstatSync(fullPath).isSymbolicLink()) {
        skipped.push({ file: relPosix, reason: 'Symlink skipped for safety' })
        continue
      }

      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'import') {
          continue
        }
        if (relPosix === 'memory' && !withMemorySeed) {
          continue
        }
        if (
          relPosix === 'memory' ||
          relPosix === 'skills' ||
          relPosix.startsWith('memory/') ||
          relPosix.startsWith('skills/')
        ) {
          walk(fullPath)
        }
        continue
      }

      if (ORCA_GENERATED_BOT_FILES.has(relPosix) || relPosix === 'avatar.png') {
        continue
      }

      const isMemory = relPosix === 'MEMORY.md' || relPosix.startsWith('memory/')
      if (isMemory && !withMemorySeed) {
        continue
      }
      const isTemplateFile = relPosix === 'SOUL.md' || relPosix.startsWith('skills/')
      if (!isTemplateFile && !isMemory) {
        continue
      }

      if (isSensitiveFileName(entry.name)) {
        skipped.push({ file: relPosix, reason: 'Sensitive filename excluded' })
        continue
      }

      const st = statSync(fullPath)
      if (st.size > MAX_BOT_FILE_BYTES) {
        skipped.push({ file: relPosix, reason: 'File exceeds 2 MB limit' })
        continue
      }

      const buf = readFileSync(fullPath)
      if (isProbablyUtf8Text(buf)) {
        const text = buf.toString('utf8')
        const secretHit = findSecretsInText(text)
        if (secretHit) {
          skipped.push({ file: relPosix, reason: `Potential secret detected (${secretHit})` })
          continue
        }
        const scopePrefix = isMemory ? 'memory-seed/' : 'files/'
        for (const hit of findHardcodedPathsInText(text)) {
          hardcodedPaths.push({ file: `${scopePrefix}${relPosix}`, line: hit.line, match: hit.match })
        }
      }

      const mode = st.mode & 0o777
      if (isMemory) {
        memoryFiles.push({ relPath: relPosix, content: buf, mode })
      } else {
        templateFiles.push({ relPath: relPosix, content: buf, mode })
      }
    }
  }

  walk(botDir)
  templateFiles.sort((a, b) => a.relPath.localeCompare(b.relPath))
  memoryFiles.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return { templateFiles, memoryFiles, skipped, hardcodedPaths }
}

function listTreeFiles(rootDir) {
  const out = []
  if (!isDirectoryPath(rootDir)) {
    return out
  }
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const fullPath = join(dir, entry.name)
      const relPosix = relative(rootDir, fullPath).split(sep).join('/')
      const isSymlink = lstatSync(fullPath).isSymbolicLink()
      if (isSymlink) {
        out.push({ relPath: relPosix, fullPath, isSymlink: true })
        continue
      }
      if (entry.isDirectory()) {
        walk(fullPath)
      } else {
        out.push({ relPath: relPosix, fullPath, isSymlink: false })
      }
    }
  }
  walk(rootDir)
  out.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return out
}

function countTreeFiles(dirPath) {
  return listTreeFiles(dirPath).filter((item) => !item.isSymlink).length
}

function extractPlaceholders(text) {
  const keys = new Set()
  PLACEHOLDER_REGEX.lastIndex = 0
  let match
  while ((match = PLACEHOLDER_REGEX.exec(text)) !== null) {
    keys.add(match[1])
  }
  return keys
}

/** Substitutes only declared `{{var_name}}` placeholders so unrelated syntax (e.g. ${{ ... }}) stays untouched. */
export function renderTemplateText(text, resolvedVars, declaredKeys) {
  if (!declaredKeys || declaredKeys.size === 0) {
    return text
  }
  return text.replace(PLACEHOLDER_REGEX, (full, key) => {
    if (!declaredKeys.has(key)) {
      return full
    }
    return Object.prototype.hasOwnProperty.call(resolvedVars, key) ? String(resolvedVars[key]) : full
  })
}

export function resolveTemplateVariables(variableDefs, providedVars = {}) {
  const defs = Array.isArray(variableDefs) ? variableDefs : []
  const resolved = {}
  const missing = []
  const declaredKeys = new Set()

  for (const def of defs) {
    if (!def || typeof def.key !== 'string' || !VALID_VAR_KEY.test(def.key)) {
      continue
    }
    declaredKeys.add(def.key)
    const raw = providedVars?.[def.key]
    if (raw !== undefined && raw !== null && String(raw) !== '') {
      resolved[def.key] = String(raw)
    } else if (def.default !== undefined && def.default !== null && String(def.default) !== '') {
      resolved[def.key] = String(def.default)
    } else if (def.required !== false) {
      missing.push(def.key)
    } else {
      resolved[def.key] = ''
    }
  }

  return { resolved, missing, declaredKeys }
}

/** Lists all Bots currently stored in the target Orca profile along with summary metrics. */
export function listLocalBots(paths, driver = nodeSqliteDriver) {
  const snap = readProfileSnapshot(paths.dbPath, EXPORT_DOMAINS, driver)
  const bots = mergeStoredBots(snap.values)
  const automations = Array.isArray(snap.values.automations) ? snap.values.automations : []

  return bots.map((bot) => {
    const botDir = join(paths.botsRoot, bot.folder)
    const hasMemory = existsSync(join(botDir, 'MEMORY.md')) || countTreeFiles(join(botDir, 'memory')) > 0
    const skillCount = countTreeFiles(join(botDir, 'skills'))
    const { tools } = readExportableBotTools(botDir)
    const automationCount = automations.filter(
      (a) => a?.bot?.botId === bot.id && Boolean(sanitizeScheduleForExport(a))
    ).length
    return {
      id: bot.id,
      name: bot.name,
      folder: bot.folder,
      agent: bot.agent ?? 'claude',
      model: bot.launch?.model ?? null,
      hasMemory,
      skillCount,
      toolCount: tools.length,
      automationCount
    }
  })
}

/**
 * Exports one local Bot into a clean Bot Template v3 skeleton (`template.json` + `files/` + optional `memory-seed/`).
 * Pure template by default (`withMemorySeed: false`); never executes git.
 */
export function exportBotTemplate(paths, botFolder, templateDir, options = {}, driver = nodeSqliteDriver) {
  const { slug = botFolder, description = '', withMemorySeed = false } = options
  if (!VALID_BOT_FOLDER.test(slug)) {
    throw new Error(`Invalid template slug "${slug}" (must match ${VALID_BOT_FOLDER})`)
  }

  const snap = readProfileSnapshot(paths.dbPath, EXPORT_DOMAINS, driver)
  const allBots = mergeStoredBots(snap.values)
  const bot = allBots.find((b) => b.folder === botFolder)
  if (!bot) {
    throw new Error(`Bot "${botFolder}" was not found in ${paths.dbPath}`)
  }

  const sourceDir = join(paths.botsRoot, bot.folder)
  assertNoSymlinkAncestors(sourceDir, 'Source bot directory')
  assertNoSymlinkAncestors(templateDir, 'Template output directory')
  const allAutomations = Array.isArray(snap.values.automations) ? snap.values.automations : []
  const schedules = allAutomations
    .filter((a) => a?.bot?.botId === bot.id)
    .map(sanitizeScheduleForExport)
    .filter(Boolean)

  const { templateFiles, memoryFiles, skipped, hardcodedPaths } = collectBotFiles(sourceDir, { withMemorySeed })
  const { tools, skipped: skippedTools } = readExportableBotTools(sourceDir)
  const skippedFiles = [...skipped, ...skippedTools]

  for (let i = 0; i < schedules.length; i++) {
    const promptSecret = findSecretsInText(schedules[i].prompt)
    if (promptSecret) {
      skippedFiles.push({
        file: `schedules[${i}] (${schedules[i].name})`,
        reason: `Potential secret detected (${promptSecret})`
      })
      schedules[i] = null
      continue
    }
    for (const hit of findHardcodedPathsInText(schedules[i].prompt)) {
      hardcodedPaths.push({
        file: `template.json#schedules[${i}].prompt`,
        line: hit.line,
        match: hit.match
      })
    }
  }
  const cleanSchedules = schedules.filter(Boolean)

  rmSync(templateDir, { recursive: true, force: true })
  mkdirSync(join(templateDir, 'files'), { recursive: true })

  for (const file of templateFiles) {
    const dest = join(templateDir, 'files', ...file.relPath.split('/'))
    mkdirSync(dirname(dest), { recursive: true })
    writeFileSync(dest, file.content)
    if (process.platform !== 'win32' && (file.mode & 0o111)) {
      chmodSync(dest, file.mode)
    }
  }

  let hasMemorySeed = false
  if (withMemorySeed && memoryFiles.length > 0) {
    hasMemorySeed = true
    mkdirSync(join(templateDir, 'memory-seed'), { recursive: true })
    for (const file of memoryFiles) {
      const dest = join(templateDir, 'memory-seed', ...file.relPath.split('/'))
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.content)
      if (process.platform !== 'win32' && (file.mode & 0o111)) {
        chmodSync(dest, file.mode)
      }
    }
  }

  const avatarPath = join(sourceDir, 'avatar.png')
  let hasAvatarFile = false
  const avatarStat = lstatOrNull(avatarPath)
  if (avatarStat && !avatarStat.isSymbolicLink() && avatarStat.isFile()) {
    if (avatarStat.size > MAX_BOT_FILE_BYTES) {
      skippedFiles.push({ file: 'avatar.png', reason: 'File exceeds 2 MB limit' })
    } else {
      const avatarBuf = readFileSync(avatarPath)
      const avatarCheck = validatePngAvatarBuffer(avatarBuf)
      if (!avatarCheck.ok) {
        skippedFiles.push({ file: 'avatar.png', reason: avatarCheck.reason })
      } else {
        writeFileSync(join(templateDir, 'avatar.png'), avatarBuf)
        hasAvatarFile = true
      }
    }
  }

  const templateJson = {
    formatVersion: TEMPLATE_FORMAT_VERSION,
    slug,
    description: description || `${bot.name} Orca Bot template`,
    bot: sanitizeBotForExport(bot),
    variables: [],
    requirements: {
      agents: [bot.agent ?? 'claude'],
      clis: [],
      notes: []
    },
    tools,
    schedules: cleanSchedules,
    hasAvatarFile,
    hasMemorySeed
  }

  writeFileSync(join(templateDir, 'template.json'), JSON.stringify(templateJson, null, 2) + '\n', 'utf8')

  return {
    slug,
    templateDir,
    templateFileCount: templateFiles.length,
    memorySeedFileCount: memoryFiles.length,
    hasMemorySeed,
    hasAvatarFile,
    toolCount: tools.length,
    scheduleCount: cleanSchedules.length,
    skippedFiles,
    hardcodedPaths
  }
}

/**
 * Validates a Bot Template directory before commit or apply.
 * Blocks secrets, symlinks, schema errors, and (when `vars` supplied) missing required variables.
 * Surfaces hardcoded host paths and variable hygiene issues as warnings.
 */
export function validateBotTemplate(templateDir, options = {}) {
  const { vars = null, includeMemorySeed = false } = options
  const errors = []
  const warnings = []
  const hardcodedPaths = []

  try {
    assertNoSymlinkAncestors(templateDir, 'Template directory')
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      warnings,
      hardcodedPaths,
      template: null
    }
  }

  const tplStat = lstatOrNull(templateDir)
  if (!tplStat) {
    return { ok: false, errors: [`Missing template directory: ${templateDir}`], warnings, hardcodedPaths, template: null }
  }
  if (tplStat.isSymbolicLink()) {
    return {
      ok: false,
      errors: [`Template directory must not be a symlink: ${templateDir}`],
      warnings,
      hardcodedPaths,
      template: null
    }
  }
  if (!tplStat.isDirectory()) {
    return {
      ok: false,
      errors: [`Template path is not a directory: ${templateDir}`],
      warnings,
      hardcodedPaths,
      template: null
    }
  }

  const jsonPath = join(templateDir, 'template.json')
  const jsonStat = lstatOrNull(jsonPath)
  if (!jsonStat) {
    return { ok: false, errors: [`Missing template.json in ${templateDir}`], warnings, hardcodedPaths, template: null }
  }
  if (jsonStat.isSymbolicLink()) {
    return { ok: false, errors: ['template.json must not be a symlink'], warnings, hardcodedPaths, template: null }
  }

  let template
  try {
    template = JSON.parse(readFileSync(jsonPath, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      errors: [`Invalid JSON in template.json: ${error instanceof Error ? error.message : String(error)}`],
      warnings,
      hardcodedPaths,
      template: null
    }
  }

  if (template?.formatVersion !== TEMPLATE_FORMAT_VERSION) {
    errors.push(`Unsupported formatVersion: expected ${TEMPLATE_FORMAT_VERSION}, got ${template?.formatVersion}`)
  }
  if (typeof template?.slug !== 'string' || !VALID_BOT_FOLDER.test(template.slug)) {
    errors.push(`Invalid template slug "${template?.slug}"`)
  }
  const defaultFolder = template?.bot?.defaultFolder ?? template?.slug
  if (typeof defaultFolder !== 'string' || !VALID_BOT_FOLDER.test(defaultFolder)) {
    errors.push(`Invalid bot.defaultFolder "${defaultFolder}"`)
  }
  if (!template?.bot || typeof template.bot !== 'object' || Array.isArray(template.bot)) {
    errors.push('template.bot must be an object')
  }
  const nameErr = validateBotName(template?.bot?.name)
  if (nameErr) {
    errors.push(`template.bot.name: ${nameErr}`)
  }
  const templateAgent = template?.bot?.agent ?? 'claude'
  if (typeof templateAgent !== 'string' || !VALID_BOT_AGENTS.has(templateAgent)) {
    errors.push(`Invalid bot.agent "${template?.bot?.agent}" (not a supported Orca agent)`)
  }
  if (
    template?.bot?.avatar !== undefined &&
    template.bot.avatar !== null &&
    typeof template.bot.avatar !== 'string'
  ) {
    errors.push('Invalid bot.avatar (must be a string or null)')
  }
  if (template?.bot?.notifications !== undefined && !isValidBotNotifications(template.bot.notifications)) {
    errors.push(
      'Invalid bot.notifications (must be an object with boolean needsPermission, taskComplete, and couldNotFinish)'
    )
  }
  if (
    template?.bot?.sidebarOrder !== undefined &&
    (typeof template.bot.sidebarOrder !== 'number' ||
      !Number.isSafeInteger(template.bot.sidebarOrder) ||
      template.bot.sidebarOrder < 0)
  ) {
    errors.push(`Invalid bot.sidebarOrder "${template.bot.sidebarOrder}" (must be a non-negative integer)`)
  }
  if (
    template?.bot?.permissionMode !== undefined &&
    (typeof template.bot.permissionMode !== 'string' || !VALID_PERMISSION_MODES.has(template.bot.permissionMode))
  ) {
    errors.push(`Invalid bot.permissionMode "${template.bot.permissionMode}"`)
  }

  const templateJsonSecret = findSecretsInJson(template)
  if (templateJsonSecret) {
    errors.push(`Potential secret detected in template.json (${templateJsonSecret})`)
  }

  const declaredKeys = new Set()
  const variableDefs = Array.isArray(template?.variables) ? template.variables : []
  for (const def of variableDefs) {
    if (!def || typeof def.key !== 'string' || !VALID_VAR_KEY.test(def.key)) {
      errors.push(`Invalid variable key "${def?.key}" (must match ${VALID_VAR_KEY})`)
      continue
    }
    if (declaredKeys.has(def.key)) {
      errors.push(`Duplicate variable key "${def.key}"`)
    }
    declaredKeys.add(def.key)
  }

  const tools = Array.isArray(template?.tools) ? template.tools : []
  for (const tool of tools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.url !== 'string') {
      errors.push('Each entry in template.tools must have string name and url')
      continue
    }
    try {
      const clean = sanitizeHttpToolUrl(tool.url)
      if (!clean) {
        errors.push(`MCP tool "${tool.name}" must use http:// or https://`)
      }
    } catch {
      errors.push(`MCP tool "${tool.name}" has an invalid URL`)
    }
  }

  const schedules = Array.isArray(template?.schedules) ? template.schedules : []
  const usedPlaceholders = new Set()
  for (let i = 0; i < schedules.length; i++) {
    const s = schedules[i]
    if (!s || typeof s.rrule !== 'string' || !s.rrule.trim()) {
      errors.push(`schedules[${i}] is missing a valid rrule`)
      continue
    }
    if (typeof s.prompt === 'string') {
      for (const k of extractPlaceholders(s.prompt)) {
        usedPlaceholders.add(k)
      }
      for (const hit of findHardcodedPathsInText(s.prompt)) {
        hardcodedPaths.push({ file: `template.json#schedules[${i}].prompt`, line: hit.line, match: hit.match })
      }
    }
  }

  const avatarPath = join(templateDir, 'avatar.png')
  const avatarStat = lstatOrNull(avatarPath)
  if (avatarStat?.isSymbolicLink()) {
    errors.push('avatar.png must not be a symlink')
  } else if (avatarStat && !avatarStat.isFile()) {
    errors.push('avatar.png must be a regular file')
  } else if (avatarStat?.isFile()) {
    if (avatarStat.size > MAX_BOT_FILE_BYTES) {
      errors.push('avatar.png exceeds 2 MB limit')
    } else {
      const avatarCheck = validatePngAvatarBuffer(readFileSync(avatarPath))
      if (!avatarCheck.ok) {
        errors.push(avatarCheck.reason)
      }
    }
  }

  const dirsToScan = []
  const filesDir = join(templateDir, 'files')
  const filesStat = lstatOrNull(filesDir)
  if (filesStat?.isSymbolicLink()) {
    errors.push('Template directory "files" must not be a symlink')
  } else if (filesStat && !filesStat.isDirectory()) {
    errors.push('Template entry "files" must be a directory')
  } else if (filesStat?.isDirectory()) {
    dirsToScan.push({ root: filesDir, prefix: 'files/', scope: 'files' })
  }

  const memSeedDir = join(templateDir, 'memory-seed')
  const memSeedStat = lstatOrNull(memSeedDir)
  if (memSeedStat?.isSymbolicLink()) {
    errors.push('Template directory "memory-seed" must not be a symlink')
  } else if (memSeedStat && !memSeedStat.isDirectory()) {
    errors.push('Template entry "memory-seed" must be a directory')
  } else if (memSeedStat?.isDirectory()) {
    dirsToScan.push({ root: memSeedDir, prefix: 'memory-seed/', scope: 'memory-seed' })
  }

  for (const { root, prefix, scope } of dirsToScan) {
    for (const item of listTreeFiles(root)) {
      const label = `${prefix}${item.relPath}`
      if (item.isSymlink) {
        errors.push(`Symlink is not allowed in template: ${label}`)
        continue
      }
      if (!isAllowedTemplateRelPath(scope, item.relPath)) {
        const allowedDesc = scope === 'files' ? 'SOUL.md and skills/**' : 'MEMORY.md and memory/**'
        errors.push(`Disallowed path in template: ${label} (only ${allowedDesc} are allowed)`)
        continue
      }
      const name = item.relPath.split('/').pop() ?? ''
      if (isSensitiveFileName(name)) {
        errors.push(`Sensitive file is not allowed in template: ${label}`)
        continue
      }
      const st = statSync(item.fullPath)
      if (st.size > MAX_BOT_FILE_BYTES) {
        errors.push(`File exceeds 2 MB limit: ${label}`)
        continue
      }
      const buf = readFileSync(item.fullPath)
      if (isProbablyUtf8Text(buf)) {
        const text = buf.toString('utf8')
        const secretHit = findSecretsInText(text)
        if (secretHit) {
          errors.push(`Potential secret detected in ${label} (${secretHit})`)
        }
        for (const k of extractPlaceholders(text)) {
          usedPlaceholders.add(k)
        }
        for (const hit of findHardcodedPathsInText(text)) {
          hardcodedPaths.push({ file: label, line: hit.line, match: hit.match })
        }
      }
    }
  }

  for (const key of usedPlaceholders) {
    if (!declaredKeys.has(key)) {
      warnings.push(`Placeholder {{${key}}} appears in template files but is not declared in template.json variables`)
    }
  }
  for (const key of declaredKeys) {
    if (!usedPlaceholders.has(key)) {
      warnings.push(`Variable "${key}" is declared in template.json but unused in files or schedules`)
    }
  }
  if (hardcodedPaths.length > 0) {
    warnings.push(
      `Found ${hardcodedPaths.length} hardcoded host path(s); consider parameterizing them with {{variable}} placeholders`
    )
  }
  if (includeMemorySeed && !isDirectoryPath(memSeedDir)) {
    warnings.push('includeMemorySeed was requested, but this template has no memory-seed/ directory')
  }

  let resolvedVars = {}
  if (vars !== null) {
    const varResult = resolveTemplateVariables(variableDefs, vars)
    resolvedVars = varResult.resolved
    for (const missingKey of varResult.missing) {
      errors.push(`Missing required variable "${missingKey}"`)
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    hardcodedPaths,
    resolvedVars,
    declaredKeys: [...declaredKeys],
    template
  }
}

/** Scans `<repoDir>/bots/<slug>/template.json` to list all available Bot Templates. */
export function inspectTemplatesFolder(repoDir, localBotFolders = []) {
  const botsDir = join(repoDir, 'bots')
  if (!isDirectoryPath(botsDir)) {
    return { templates: [], error: null }
  }

  const localSet = new Set(localBotFolders)
  const templates = []
  const parseErrors = []

  for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !VALID_BOT_FOLDER.test(entry.name)) {
      continue
    }
    const dir = join(botsDir, entry.name)
    if (!lstatOrNull(join(dir, 'template.json'))) {
      continue
    }
    const check = validateBotTemplate(dir)
    if (!check.template) {
      parseErrors.push(`bots/${entry.name}: ${check.errors.join('; ')}`)
      continue
    }
    const t = check.template
    const defaultFolder = t.bot?.defaultFolder ?? t.slug ?? entry.name
    const avatarStat = lstatOrNull(join(dir, 'avatar.png'))
    templates.push({
      slug: entry.name,
      templateDir: dir,
      name: t.bot?.name ?? entry.name,
      description: t.description ?? '',
      defaultFolder,
      agent: t.bot?.agent ?? 'claude',
      model: t.bot?.launch?.model ?? null,
      variables: Array.isArray(t.variables) ? t.variables : [],
      requirements: {
        agents: Array.isArray(t.requirements?.agents) ? t.requirements.agents : [t.bot?.agent ?? 'claude'],
        clis: Array.isArray(t.requirements?.clis) ? t.requirements.clis : [],
        notes: Array.isArray(t.requirements?.notes) ? t.requirements.notes : []
      },
      hasMemorySeed: isDirectoryPath(join(dir, 'memory-seed')) && countTreeFiles(join(dir, 'memory-seed')) > 0,
      hasAvatarFile: Boolean(t.hasAvatarFile && avatarStat && !avatarStat.isSymbolicLink() && avatarStat.isFile()),
      skillCount: countTreeFiles(join(dir, 'files', 'skills')),
      toolCount: Array.isArray(t.tools) ? t.tools.length : 0,
      scheduleCount: Array.isArray(t.schedules) ? t.schedules.length : 0,
      existsLocally: localSet.has(defaultFolder),
      valid: check.ok,
      errors: check.errors,
      warnings: check.warnings
    })
  }

  templates.sort((a, b) => a.name.localeCompare(b.name))
  return { templates, error: parseErrors.length > 0 ? parseErrors.join('；') : null }
}

function generatedBotHomeFiles(bot) {
  const shellQuoting =
    process.platform === 'win32'
      ? "write an apostrophe as `''` in PowerShell or `'\\''` in Bash; cmd.exe has no single quotes, so use double quotes there"
      : "write an apostrophe as `'\\''`"
  // Matches Orca's installed pNS() manifest output so avatar revision/epoch stays readable by ymi()/Smi().
  const clearedAvatarFallback = bot.avatarRevision ? null : undefined

  return [
    {
      path: 'AGENTS.md',
      text: [
        `# ${bot.name}`,
        '',
        `You are ${bot.name}, a bot that runs in Orca. This folder is your home.`,
        '',
        '- SOUL.md says who you are and how you work. Change it only when your owner asks.',
        '- MEMORY.md is your memory: one line per fact, details in memory/<topic>.md.',
        `- Keep it current: date new lines, never store secrets. Remove or replace a line with \`orca bot memory forget --fact '<its words>'\` (single quotes, so the shell runs nothing in them; ${shellQuoting}); a line taken out any other way is put back.`,
        '',
        'Orca writes this file, CLAUDE.md and bot.json; edits to them are replaced.',
        ''
      ].join('\n')
    },
    { path: 'CLAUDE.md', text: '@AGENTS.md\n' },
    {
      path: 'bot.json',
      text:
        JSON.stringify(
          {
            id: bot.id,
            name: bot.name,
            agent: bot.agent,
            avatar: bot.avatar ?? null,
            avatarColor: bot.avatarColor ?? clearedAvatarFallback,
            avatarOutfit: bot.avatarOutfit ?? clearedAvatarFallback,
            generatedOverMascot: bot.generatedOverMascot,
            avatarRevisionEpoch: bot.avatarRevisionEpoch,
            ...(bot.avatarRevision ? { avatarRevision: bot.avatarRevision } : {}),
            members: Array.isArray(bot.members) ? bot.members : [],
            ...(Array.isArray(bot.skillProjects) && bot.skillProjects.length > 0
              ? { skillProjects: bot.skillProjects }
              : {})
          },
          null,
          2
        ) + '\n'
    }
  ]
}

function normalizePathForCompare(p) {
  return resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

function ensureSafeRelative(relPosix) {
  const normalized = posix.normalize(relPosix)
  if (!normalized || normalized.startsWith('..') || normalized.startsWith('/')) {
    throw new Error(`Unsafe relative path in template: ${relPosix}`)
  }
  return normalized
}

/** Refuses to write through symlinks anywhere under dstRoot. */
function assertNoSymlinkInTargetPath(dstRoot, relSegments) {
  let cursor = dstRoot
  for (const seg of relSegments) {
    cursor = join(cursor, seg)
    const st = lstatOrNull(cursor)
    if (!st) {
      break
    }
    if (st.isSymbolicLink()) {
      unlinkSync(cursor)
      break
    }
  }
}

function copyTreeRendered(srcRoot, dstRoot, resolvedVars, declaredKeys, allowedScope = null) {
  const writtenFiles = []
  assertNoSymlinkAncestors(srcRoot, 'Template source directory')
  assertNoSymlinkAncestors(dstRoot, 'Target directory')
  const srcStat = lstatOrNull(srcRoot)
  if (!srcStat) {
    return writtenFiles
  }
  if (srcStat.isSymbolicLink()) {
    throw new Error(`Template source directory must not be a symlink: ${srcRoot}`)
  }
  if (!srcStat.isDirectory()) {
    throw new Error(`Template source path is not a directory: ${srcRoot}`)
  }
  for (const item of listTreeFiles(srcRoot)) {
    if (item.isSymlink) {
      throw new Error(`Symlink is not allowed in template: ${item.relPath}`)
    }
    const safeRel = ensureSafeRelative(item.relPath)
    if (allowedScope && !isAllowedTemplateRelPath(allowedScope, safeRel)) {
      throw new Error(`Disallowed path in template ${allowedScope}/: ${safeRel}`)
    }
    const segments = safeRel.split('/')
    const dstPath = join(dstRoot, ...segments)
    assertNoSymlinkInTargetPath(dstRoot, segments)
    mkdirSync(dirname(dstPath), { recursive: true })
    const srcMode = statSync(item.fullPath).mode & 0o777
    const buf = readFileSync(item.fullPath)
    let wroteRendered = false
    if (declaredKeys.size > 0 && isProbablyUtf8Text(buf)) {
      try {
        const text = UTF8_FATAL_DECODER.decode(buf)
        const rendered = renderTemplateText(text, resolvedVars, declaredKeys)
        if (rendered !== text) {
          writeFileSync(dstPath, rendered, 'utf8')
          wroteRendered = true
        }
      } catch {
        // Invalid UTF-8 bytes: preserve original bytes verbatim.
      }
    }
    if (!wroteRendered) {
      writeFileSync(dstPath, buf)
    }
    if (process.platform !== 'win32' && (srcMode & 0o111)) {
      chmodSync(dstPath, srcMode)
    }
    writtenFiles.push(safeRel)
  }
  return writtenFiles
}

/** Copies an existing Bot directory verbatim for rollback, preserving files, permissions, symlinks, and empty dirs. */
function copyTreeVerbatim(srcRoot, dstRoot) {
  const rootStat = lstatOrNull(srcRoot)
  if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return
  }
  mkdirSync(dstRoot, { recursive: true })
  function walk(srcDir, dstDir) {
    for (const entry of readdirSync(srcDir, { withFileTypes: true })) {
      const srcPath = join(srcDir, entry.name)
      const dstPath = join(dstDir, entry.name)
      const st = lstatSync(srcPath)
      if (st.isSymbolicLink()) {
        symlinkSync(readlinkSync(srcPath), dstPath)
      } else if (st.isDirectory()) {
        mkdirSync(dstPath, { recursive: true })
        walk(srcPath, dstPath)
        if (process.platform !== 'win32') {
          chmodSync(dstPath, st.mode & 0o777)
        }
      } else if (st.isFile()) {
        copyFileSync(srcPath, dstPath)
        if (process.platform !== 'win32') {
          chmodSync(dstPath, st.mode & 0o777)
        }
      }
    }
  }
  walk(srcRoot, dstRoot)
  if (process.platform !== 'win32') {
    chmodSync(dstRoot, rootStat.mode & 0o777)
  }
}

/** Restores owner rwx on our own temporary rollback directories (never following symlinks) before recursive removal. */
function removeTempRollbackDir(rollbackDir) {
  if (process.platform !== 'win32') {
    const makeDirsWritable = (dirPath) => {
      const st = lstatOrNull(dirPath)
      if (!st || st.isSymbolicLink() || !st.isDirectory()) {
        return
      }
      if ((st.mode & 0o700) !== 0o700) {
        chmodSync(dirPath, (st.mode & 0o777) | 0o700)
      }
      for (const entry of readdirSync(dirPath, { withFileTypes: true })) {
        const childPath = join(dirPath, entry.name)
        const childStat = lstatOrNull(childPath)
        if (childStat && !childStat.isSymbolicLink() && childStat.isDirectory()) {
          makeDirsWritable(childPath)
        }
      }
    }
    makeDirsWritable(rollbackDir)
  }
  rmSync(rollbackDir, { recursive: true, force: true })
}

function mergeRestoredBotTools(targetHome, portableTools) {
  if (!Array.isArray(portableTools) || portableTools.length === 0) {
    return
  }
  const orcaDir = join(targetHome, '.orca')
  const toolsPath = join(orcaDir, 'bot-tools.json')
  let existingServers = []
  const orcaStat = lstatOrNull(orcaDir)
  const toolsStat = orcaStat && !orcaStat.isSymbolicLink() && orcaStat.isDirectory() ? lstatOrNull(toolsPath) : null
  if (toolsStat && !toolsStat.isSymbolicLink() && toolsStat.isFile()) {
    try {
      const parsed = JSON.parse(readFileSync(toolsPath, 'utf8'))
      if (Array.isArray(parsed?.servers)) {
        existingServers = parsed.servers
      }
    } catch {
      existingServers = []
    }
  }

  const existingNames = new Set(existingServers.map((s) => s?.name).filter(Boolean))
  const additions = []
  for (const tool of portableTools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.url !== 'string' || existingNames.has(tool.name)) {
      continue
    }
    try {
      const cleanUrl = sanitizeHttpToolUrl(tool.url)
      if (!cleanUrl) {
        continue
      }
      additions.push({ name: tool.name, url: cleanUrl })
      existingNames.add(tool.name)
    } catch {
      // Skip invalid URLs.
    }
  }
  if (additions.length === 0) {
    return
  }
  assertNoSymlinkInTargetPath(targetHome, ['.orca', 'bot-tools.json'])
  mkdirSync(orcaDir, { recursive: true })
  writeFileSync(toolsPath, JSON.stringify({ servers: [...existingServers, ...additions] }, null, 2) + '\n', 'utf8')
}

/**
 * Instantiates or updates a Bot in the target Orca profile from a Bot Template v3 directory.
 * Defaults to pure template (`includeMemorySeed: false`); supports `--folder`/`--name`/`--agent` for multi-instance.
 * MUST only be called when Orca / orcad is NOT running (unless `dryRun: true`).
 */
export function applyBotTemplateToProfile(paths, templateDir, options = {}, driver = nodeSqliteDriver) {
  const {
    vars = {},
    targetFolder: requestedFolder,
    targetName: requestedName,
    targetAgent: requestedAgent,
    includeMemorySeed = false,
    restoreAutomations = false,
    allowUpdate = false,
    dryRun = false
  } = options

  const validation = validateBotTemplate(templateDir, { vars, includeMemorySeed })
  if (!validation.ok) {
    throw new Error(`Template validation failed: ${validation.errors.join('; ')}`)
  }

  const template = validation.template
  const portableBot = template.bot
  const folder = requestedFolder?.trim() || portableBot.defaultFolder || template.slug
  if (!VALID_BOT_FOLDER.test(folder)) {
    throw new Error(`Invalid target bot folder "${folder}" (must match ${VALID_BOT_FOLDER})`)
  }
  const rawName = requestedName !== undefined ? requestedName : portableBot.name
  const nameErr = validateBotName(rawName)
  if (nameErr) {
    throw new Error(`Invalid target bot name: ${nameErr}`)
  }
  const name = rawName.trim()
  const agent = requestedAgent !== undefined ? String(requestedAgent).trim() : portableBot.agent || 'claude'
  if (!VALID_BOT_AGENTS.has(agent)) {
    throw new Error(`Invalid target agent "${agent}" (not a supported Orca agent)`)
  }
  const agentExplicitlyOverridden = Boolean(requestedAgent !== undefined && String(requestedAgent).trim())
  const declaredKeys = new Set(validation.declaredKeys)
  const resolvedVars = validation.resolvedVars

  const targetHome = join(paths.botsRoot, folder)
  assertValidTargetBotHome(targetHome)

  const memSeedDir = join(templateDir, 'memory-seed')
  const willInjectMemory = Boolean(includeMemorySeed && isDirectoryPath(memSeedDir) && countTreeFiles(memSeedDir) > 0)

  const templateFilesList = listTreeFiles(join(templateDir, 'files'))
    .filter((f) => !f.isSymlink)
    .map((f) => f.relPath)
  const memorySeedList = willInjectMemory
    ? listTreeFiles(memSeedDir)
        .filter((f) => !f.isSymlink)
        .map((f) => f.relPath)
    : []

  const renderedSchedules = restoreAutomations
    ? (Array.isArray(template.schedules) ? template.schedules : [])
        .filter((s) => s && typeof s.rrule === 'string' && s.rrule.trim())
        .map((s) => ({
          ...s,
          prompt: renderTemplateText(String(s.prompt ?? ''), resolvedVars, declaredKeys)
        }))
    : []

  // Acquire the maintenance lock BEFORE reading the profile snapshot so concurrent writers cannot interleave.
  const accessLock =
    !dryRun && paths.userDataPath && existsSync(paths.userDataPath)
      ? acquireProfileStateMaintenanceLock(paths.userDataPath)
      : null

  try {
    const targetHomeStat = assertValidTargetBotHome(targetHome)
    const snap = readProfileSnapshot(paths.dbPath, APPLY_DOMAINS, driver)
    const allBots = mergeStoredBots(snap.values)
    const existingIdx = allBots.findIndex((b) => b.folder === folder)
    const targetExists = existingIdx >= 0 || Boolean(targetHomeStat)

    const normalizedName = name.toLowerCase()
    const selfBotId = existingIdx >= 0 ? allBots[existingIdx].id : null
    const nameConflict = allBots.find(
      (b) => b.id !== selfBotId && typeof b?.name === 'string' && b.name.trim().toLowerCase() === normalizedName
    )
    if (nameConflict) {
      throw new Error(
        `Bot name "${name}" is already used by "${nameConflict.name}" (${nameConflict.folder}). Pass --name <unique-name> to choose a distinct name.`
      )
    }

    if (targetExists && !allowUpdate && !dryRun) {
      throw new Error(
        `Target bot folder "${folder}" already exists. Pass --update (allowUpdate: true) to overwrite it, or pass --folder <new-folder> to create a separate instance.`
      )
    }

    if (dryRun) {
      return {
        dryRun: true,
        action: existingIdx >= 0 ? 'update' : 'create',
        slug: template.slug,
        folder,
        name,
        agent,
        dbPath: paths.dbPath,
        targetHome,
        resolvedVars,
        filesToWrite: templateFilesList,
        memorySeedFilesToWrite: memorySeedList,
        injectedMemorySeed: willInjectMemory,
        schedulesToAdd: renderedSchedules.map((s) => ({ name: s.name, rrule: s.rrule, paused: true })),
        requirements: template.requirements ?? { agents: [agent], clis: [], notes: [] },
        warnings: validation.warnings
      }
    }

    let backupPath = null
    if (existsSync(paths.dbPath)) {
      const { backupDir, backupDb } = backupProfileDatabase(paths.dbPath, paths.profileDir)
      mkdirSync(backupDir, { recursive: true })
      copyFileSync(paths.dbPath, backupDb)
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${paths.dbPath}${suffix}`)) {
          copyFileSync(`${paths.dbPath}${suffix}`, `${backupDb}${suffix}`)
        }
      }
      backupPath = backupDb
    }

    const projectGroups = Array.isArray(snap.values.projectGroups) ? structuredClone(snap.values.projectGroups) : []
    const folderWorkspaces = Array.isArray(snap.values.folderWorkspaces)
      ? structuredClone(snap.values.folderWorkspaces)
      : []
    const automations = Array.isArray(snap.values.automations) ? structuredClone(snap.values.automations) : []

    const now = Date.now()
    const existedBefore = Boolean(targetHomeStat)
    const rollbackDir = existedBefore ? mkdtempSync(join(tmpdir(), 'orca-bot-rollback-')) : null
    const savedCopy = rollbackDir ? join(rollbackDir, folder) : null
    let keepRollbackBackup = false
    let rollbackCleaned = false
    let restoredAutomations = 0
    let targetMutated = false

    try {
      if (existedBefore && savedCopy) {
        copyTreeVerbatim(targetHome, savedCopy)
      }

      mkdirSync(paths.botsRoot, { recursive: true })
      assertNoSymlinkAncestors(targetHome, 'Target bot directory')
      // Matches Orca's jDn(): only match local Bots group without a remote connectionId.
      let botsGroup = projectGroups.find(
        (g) =>
          !g?.connectionId &&
          typeof g?.parentPath === 'string' &&
          normalizePathForCompare(g.parentPath) === normalizePathForCompare(paths.botsRoot)
      )
      if (!botsGroup) {
        // Matches Orca's dto()/fQd() ProjectGroup schema.
        botsGroup = {
          id: randomUUID(),
          name: 'Bots',
          parentPath: paths.botsRoot,
          connectionId: null,
          parentGroupId: null,
          createdFrom: 'manual',
          tabOrder: projectGroups.length,
          isCollapsed: false,
          color: null,
          createdAt: now,
          updatedAt: now
        }
        projectGroups.push(botsGroup)
      }

      targetMutated = true
      mkdirSync(targetHome, { recursive: true })
      const realBotsRoot = realpathSync(paths.botsRoot)
      const realTargetHome = realpathSync(targetHome)
      if (
        normalizePathForCompare(dirname(realTargetHome)) !== normalizePathForCompare(realBotsRoot) ||
        basename(realTargetHome).toLowerCase() !== folder.toLowerCase()
      ) {
        throw new Error(`Target bot directory resolved outside botsRoot: ${targetHome}`)
      }
      assertNoSymlinkInTargetPath(targetHome, ['memory'])
      mkdirSync(join(targetHome, 'memory'), { recursive: true })

    // Clean stale skills on update so removed skills do not linger.
    const targetSkillsDir = join(targetHome, 'skills')
    if (lstatOrNull(targetSkillsDir)) {
      rmSync(targetSkillsDir, { recursive: true, force: true })
    }

    // Write rendered pure template files (SOUL.md, skills/**).
    copyTreeRendered(join(templateDir, 'files'), targetHome, resolvedVars, declaredKeys, 'files')

    // Inject optional memory-seed ONLY when explicitly requested; otherwise leave existing memory intact or create fresh MEMORY.md.
    if (willInjectMemory) {
      const targetMemDir = join(targetHome, 'memory')
      rmSync(targetMemDir, { recursive: true, force: true })
      mkdirSync(targetMemDir, { recursive: true })
      const targetMemFile = join(targetHome, 'MEMORY.md')
      if (lstatOrNull(targetMemFile)) {
        rmSync(targetMemFile, { force: true })
      }
      copyTreeRendered(memSeedDir, targetHome, resolvedVars, declaredKeys, 'memory-seed')
    } else if (!existedBefore && !lstatOrNull(join(targetHome, 'MEMORY.md'))) {
      writeFileSync(join(targetHome, 'MEMORY.md'), '# Memory\n', 'utf8')
    }

    // Handle avatar.png safely (validated PNG <= 2 MB; normalize upload:<sha256_16> when avatar file is provided).
    const srcAvatar = join(templateDir, 'avatar.png')
    const dstAvatar = join(targetHome, 'avatar.png')
    const srcAvatarStat = lstatOrNull(srcAvatar)
    let uploadedAvatarTag = null
    if (template.hasAvatarFile && srcAvatarStat && !srcAvatarStat.isSymbolicLink() && srcAvatarStat.isFile()) {
      const avatarBuf = readFileSync(srcAvatar)
      const avatarCheck = validatePngAvatarBuffer(avatarBuf)
      if (!avatarCheck.ok) {
        throw new Error(`Invalid template avatar.png: ${avatarCheck.reason}`)
      }
      assertNoSymlinkInTargetPath(targetHome, ['avatar.png'])
      writeFileSync(dstAvatar, avatarBuf)
      uploadedAvatarTag = `upload:${createHash('sha256').update(avatarBuf).digest('hex').slice(0, 16)}`
    } else if (!template.hasAvatarFile && lstatOrNull(dstAvatar)) {
      rmSync(dstAvatar, { force: true })
    }

    mergeRestoredBotTools(targetHome, template.tools)

    let savedBot
    if (existingIdx >= 0) {
      const prev = { ...allBots[existingIdx] }
      for (const field of CLEARABLE_PORTABLE_BOT_FIELDS) {
        if (portableBot[field] === undefined) {
          delete prev[field]
        } else {
          prev[field] = portableBot[field]
        }
      }
      let fwIdx = folderWorkspaces.findIndex((w) => w.id === prev.folderWorkspaceId)
      if (fwIdx < 0) {
        const newFwId = prev.folderWorkspaceId || randomUUID()
        folderWorkspaces.push({
          id: newFwId,
          projectGroupId: botsGroup.id,
          name,
          folderPath: targetHome,
          connectionId: null,
          creatorProvenance: { kind: 'host' },
          linkedTask: null,
          linkedTaskSourceContext: null,
          comment: '',
          isArchived: false,
          isUnread: false,
          isPinned: false,
          sortOrder: now,
          createdWithAgent: agent,
          lastActivityAt: 0,
          createdAt: now,
          updatedAt: now
        })
        prev.folderWorkspaceId = newFwId
      } else {
        folderWorkspaces[fwIdx] = {
          ...folderWorkspaces[fwIdx],
          name,
          folderPath: targetHome,
          updatedAt: now
        }
      }
      const resolvedAvatar =
        portableBot.avatar !== undefined ? portableBot.avatar : (prev.avatar ?? null)
      // Always normalize to upload:<sha256_16> matching actual avatar.png bytes when an avatar file is written.
      const nextAvatar = uploadedAvatarTag ?? resolvedAvatar
      savedBot = {
        ...prev,
        name,
        agent,
        avatar: nextAvatar,
        notifications:
          portableBot.notifications ??
          (isValidBotNotifications(prev.notifications) ? prev.notifications : { ...DEFAULT_BOT_NOTIFICATIONS }),
        updatedAt: now
      }
      allBots[existingIdx] = savedBot
    } else {
      const botId = randomUUID()
      const folderWorkspaceId = randomUUID()
      folderWorkspaces.push({
        id: folderWorkspaceId,
        projectGroupId: botsGroup.id,
        name,
        folderPath: targetHome,
        connectionId: null,
        creatorProvenance: { kind: 'host' },
        linkedTask: null,
        linkedTaskSourceContext: null,
        comment: '',
        isArchived: false,
        isUnread: false,
        isPinned: false,
        sortOrder: now,
        createdWithAgent: agent,
        lastActivityAt: 0,
        createdAt: now,
        updatedAt: now
      })
      const nextAvatar = uploadedAvatarTag ?? (portableBot.avatar ?? null)
      // IMPORTANT: omit `firstRun` completely (Orca's BotSchema requires `z.literal(true).optional()`, rejecting `false`).
      savedBot = {
        id: botId,
        name,
        hostId: 'local',
        folder,
        folderWorkspaceId,
        agent,
        avatar: nextAvatar,
        ...(portableBot.avatarColor !== undefined ? { avatarColor: portableBot.avatarColor } : {}),
        ...(portableBot.avatarOutfit !== undefined ? { avatarOutfit: portableBot.avatarOutfit } : {}),
        ...(portableBot.launch !== undefined ? { launch: portableBot.launch } : {}),
        ...(portableBot.permissionMode !== undefined ? { permissionMode: portableBot.permissionMode } : {}),
        ...(portableBot.sidebarOrder !== undefined ? { sidebarOrder: portableBot.sidebarOrder } : {}),
        paused: false,
        notifications: portableBot.notifications ?? { ...DEFAULT_BOT_NOTIFICATIONS },
        members: [],
        slack: null,
        linear: null,
        github: null,
        chatSessionId: null,
        createdAt: now,
        updatedAt: now
      }
      allBots.push(savedBot)
    }

    for (const file of generatedBotHomeFiles(savedBot)) {
      assertNoSymlinkInTargetPath(targetHome, [file.path])
      writeFileSync(join(targetHome, file.path), file.text, 'utf8')
    }

    if (renderedSchedules.length > 0) {
      const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
      for (const item of renderedSchedules) {
        const alreadyExists = automations.some(
          (a) =>
            a?.bot?.botId === savedBot.id &&
            a.name === item.name &&
            a.rrule === item.rrule &&
            a.prompt === item.prompt
        )
        if (alreadyExists) {
          continue
        }
        const sourceScheduleAgent = item.agentId || portableBot.agent || 'claude'
        const scheduleAgentId = agentExplicitlyOverridden ? savedBot.agent : sourceScheduleAgent
        const dropIncompatibleLaunch = agentExplicitlyOverridden && savedBot.agent !== sourceScheduleAgent
        let nextLaunchSetup = item.launchSetup
        if (dropIncompatibleLaunch && nextLaunchSetup && typeof nextLaunchSetup === 'object' && !Array.isArray(nextLaunchSetup)) {
          const cleaned = { ...nextLaunchSetup }
          delete cleaned.launchPreferences
          delete cleaned.extraAgentArgs
          nextLaunchSetup = Object.keys(cleaned).length > 0 ? cleaned : undefined
        }
        automations.push({
          id: randomUUID(),
          name: item.name,
          prompt: item.prompt,
          precheck: null,
          agentId: scheduleAgentId,
          ...(item.surface ? { surface: item.surface } : {}),
          ...(!dropIncompatibleLaunch && item.launchPreferences !== undefined
            ? { launchPreferences: item.launchPreferences }
            : {}),
          ...(nextLaunchSetup !== undefined ? { launchSetup: nextLaunchSetup } : {}),
          ...(!dropIncompatibleLaunch && item.extraAgentArgs ? { extraAgentArgs: item.extraAgentArgs } : {}),
          runContext: null,
          sourceContext: null,
          // Matches Orca's createPausedSchedule output (`runsIn: 'new'`, `resultsTo: 'chat'`).
          // `resultsTo` defaults to `'chat'` at runtime; explicit `runsIn: 'new'` matches request schemas and enables ephemeral session release.
          bot: { botId: savedBot.id, runsIn: 'new', resultsTo: 'chat' },
          projectId: '',
          executionTargetType: 'local',
          executionTargetId: 'local',
          schedulerOwner: 'local_host_service',
          workspaceMode: 'existing',
          workspaceId: `folder:${savedBot.folderWorkspaceId}`,
          baseBranch: null,
          reuseSession: false,
          timezone: item.timezoneExplicit && item.timezone ? item.timezone : localTz,
          ...(item.timezoneExplicit ? { timezoneExplicit: true } : {}),
          rrule: item.rrule,
          dtstart: now,
          enabled: false,
          nextRunAt: now,
          missedRunPolicy: 'run_once_within_grace',
          missedRunGraceMinutes: item.missedRunGraceMinutes ?? 720,
          createdAt: now,
          updatedAt: now
        })
        restoredAutomations += 1
      }
    }

    accessLock?.assertActive()
    const partitioned = partitionStoredBots(allBots)
    const { revision } = driver.writeDocuments(
      paths.dbPath,
      {
        bots: partitioned.bots,
        botsNewerAgents: partitioned.botsNewerAgents,
        botOrder: partitioned.botOrder,
        projectGroups,
        folderWorkspaces,
        automations
      },
      { expectedRevision: snap.revision }
    )

    const result = {
      dryRun: false,
      action: existingIdx >= 0 ? 'update' : 'create',
      slug: template.slug,
      folder,
      name,
      agent,
      botId: savedBot.id,
      targetHome,
      injectedMemorySeed: willInjectMemory,
      restoredAutomations,
      backupPath,
      revision,
      requirements: template.requirements ?? { agents: [agent], clis: [], notes: [] }
    }
    if (rollbackDir && !keepRollbackBackup) {
      rollbackCleaned = true
      try {
        removeTempRollbackDir(rollbackDir)
      } catch (cleanupError) {
        const msg = cleanupError instanceof Error ? cleanupError.message : String(cleanupError)
        result.warnings = [`Failed to clean up temporary rollback backup (${rollbackDir}): ${msg}`]
      }
    }
    return result
  } catch (error) {
    if (targetMutated) {
      try {
        rmSync(targetHome, { recursive: true, force: true })
        if (existedBefore && savedCopy) {
          mkdirSync(targetHome, { recursive: true })
          copyTreeVerbatim(savedCopy, targetHome)
        }
      } catch (rollbackError) {
        keepRollbackBackup = Boolean(existedBefore && savedCopy && existsSync(savedCopy))
        const origMsg = error instanceof Error ? error.message : String(error)
        const rbMsg = rollbackError instanceof Error ? rollbackError.message : String(rollbackError)
        const backupHint = keepRollbackBackup
          ? ` Original bot directory backup was preserved at: ${savedCopy}`
          : ''
        const combined = new Error(`${origMsg} (rollback failed: ${rbMsg}.${backupHint})`, { cause: error })
        if (keepRollbackBackup) {
          combined.rollbackBackupPath = savedCopy
        }
        throw combined
      }
    }
    throw error
    } finally {
      if (rollbackDir && !keepRollbackBackup && !rollbackCleaned) {
        try {
          removeTempRollbackDir(rollbackDir)
        } catch {
          // Best-effort cleanup on error path so cleanup failures never mask the original apply/rollback error.
        }
      }
    }
  } finally {
    accessLock?.release()
  }
}

/** Expands leading `~` or `~/` into the current user's home directory. */
export function expandLocalPath(rawPath, home = homedir()) {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) {
    return join(home, '.orca-profile-sync', 'repo')
  }
  if (trimmed === '~') {
    return home
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2))
  }
  return resolve(trimmed)
}

function sanitizeShellValue(value, label) {
  const str = String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (!str) {
    throw new Error(`${label} cannot be empty`)
  }
  return str
}

const VALID_GIT_BRANCH_CHARS = /^[A-Za-z0-9._/@+-]+$/

function assertSafeGitArg(value, label) {
  const str = sanitizeShellValue(value, label)
  if (str.startsWith('-')) {
    throw new Error(`${label} must not start with "-": ${str}`)
  }
  return str
}

function assertSafeGitBranch(value) {
  const raw = String(value ?? '').trim()
  if (!raw) {
    throw new Error('Git branch cannot be empty')
  }
  if (raw.startsWith('-')) {
    throw new Error(`Git branch must not start with "-": ${raw}`)
  }
  if (
    !VALID_GIT_BRANCH_CHARS.test(raw) ||
    raw === '@' ||
    raw.startsWith('/') ||
    raw.endsWith('/') ||
    raw.includes('//') ||
    raw.includes('..') ||
    raw.includes('@{') ||
    raw.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock'))
  ) {
    throw new Error(`Invalid Git branch name: ${raw}`)
  }
  return raw
}

function quoteShellArg(value, plat = process.platform) {
  const str = String(value ?? '').replace(/[\r\n]+/g, ' ')
  if (plat === 'win32') {
    return `'${str.replace(/'/g, "''")}'`
  }
  return `'${str.replace(/'/g, `'\\''`)}'`
}

export function buildExportGitCommands({
  repoDir,
  repoUrl = '',
  branch = 'main',
  commitMessage = '',
  platformName = process.platform
}) {
  const safeBranch = assertSafeGitBranch(branch || 'main')
  const safeUrl = repoUrl.trim() ? assertSafeGitArg(repoUrl.trim(), 'Repository URL') : ''
  const qDir = quoteShellArg(repoDir, platformName)
  const qBranch = quoteShellArg(safeBranch, platformName)
  const msg = sanitizeShellValue(commitMessage || `Update Orca Bot templates (${new Date().toISOString().slice(0, 10)})`, 'Commit message')
  const qMsg = quoteShellArg(msg, platformName)
  const lines = [`cd ${qDir}`]

  if (!existsSync(join(repoDir, '.git'))) {
    lines.push(`git init -b ${qBranch}`)
    if (safeUrl) {
      lines.push(`git remote add origin ${quoteShellArg(safeUrl, platformName)}`)
    }
  } else {
    if (safeUrl) {
      const qUrl = quoteShellArg(safeUrl, platformName)
      lines.push(
        platformName === 'win32'
          ? `git remote set-url origin ${qUrl}; if ($LASTEXITCODE -ne 0) { git remote add origin ${qUrl} }`
          : `git remote set-url origin ${qUrl} || git remote add origin ${qUrl}`
      )
    }
    const qLocalRef = quoteShellArg(`refs/heads/${safeBranch}`, platformName)
    lines.push(
      platformName === 'win32'
        ? `git show-ref --verify --quiet ${qLocalRef}; if ($LASTEXITCODE -eq 0) { git checkout ${qBranch} } else { git checkout -b ${qBranch} }`
        : `if git show-ref --verify --quiet ${qLocalRef}; then git checkout ${qBranch}; else git checkout -b ${qBranch}; fi`
    )
  }

  lines.push('git status -s')
  lines.push('git add -A')
  lines.push(`git commit -m ${qMsg}`)
  if (safeUrl || existsSync(join(repoDir, '.git'))) {
    lines.push(`git push -u origin ${qBranch}`)
  } else {
    lines.push('# 先填写你的私有 Git 仓库地址后再执行：')
    lines.push(`# git remote add origin <your-private-repo-url> && git push -u origin ${qBranch}`)
  }
  return lines.join('\n')
}

export function buildPullGitCommands({
  repoDir,
  repoUrl = '',
  branch = 'main',
  hasGitDir = false,
  platformName = process.platform
}) {
  const safeBranch = assertSafeGitBranch(branch || 'main')
  const safeUrl = repoUrl.trim() ? assertSafeGitArg(repoUrl.trim(), 'Repository URL') : ''
  const qDir = quoteShellArg(repoDir, platformName)
  const qBranch = quoteShellArg(safeBranch, platformName)

  if (hasGitDir) {
    const lines = [`cd ${qDir}`]
    if (safeUrl) {
      const qUrl = quoteShellArg(safeUrl, platformName)
      lines.push(
        platformName === 'win32'
          ? `git remote set-url origin ${qUrl}; if ($LASTEXITCODE -ne 0) { git remote add origin ${qUrl} }`
          : `git remote set-url origin ${qUrl} || git remote add origin ${qUrl}`
      )
    }
    const qLocalRef = quoteShellArg(`refs/heads/${safeBranch}`, platformName)
    const qRemoteBranch = quoteShellArg(`origin/${safeBranch}`, platformName)
    lines.push(
      platformName === 'win32'
        ? `git show-ref --verify --quiet ${qLocalRef}; if ($LASTEXITCODE -eq 0) { git checkout ${qBranch}; if ($LASTEXITCODE -eq 0) { git pull --ff-only origin ${qBranch} } } else { git fetch origin ${qBranch}; if ($LASTEXITCODE -eq 0) { git checkout -b ${qBranch} ${qRemoteBranch} } }`
        : `if git show-ref --verify --quiet ${qLocalRef}; then git checkout ${qBranch} && git pull --ff-only origin ${qBranch}; else git fetch origin ${qBranch} && git checkout -b ${qBranch} ${qRemoteBranch}; fi`
    )
    return lines.join('\n')
  }

  if (safeUrl) {
    return `git clone -b ${qBranch} -- ${quoteShellArg(safeUrl, platformName)} ${qDir}`
  }

  return `# 请先配置私有 Git 仓库地址，或手动执行：\ngit clone -b ${qBranch} -- <your-private-repo-url> ${qDir}`
}
