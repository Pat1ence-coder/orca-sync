import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from 'node:fs'
import { homedir, hostname, platform, tmpdir } from 'node:os'
import { dirname, join, posix, relative, resolve, sep } from 'node:path'
import { backupProfileDatabase, nodeSqliteDriver, readProfileSnapshot } from './orca-store.mjs'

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

// Orca-generated bot files that are rewritten on restore with the target host's bot id.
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

const MAX_BOT_FILE_BYTES = 2 * 1024 * 1024
const VALID_BOT_FOLDER = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const CLEARABLE_PORTABLE_BOT_FIELDS = ['launch', 'permissionMode', 'avatarColor', 'avatarOutfit', 'sidebarOrder']

function isDirectoryPath(p) {
  try {
    return statSync(p).isDirectory()
  } catch {
    return false
  }
}

export function isSensitiveFileName(fileName) {
  const lower = fileName.toLowerCase()
  if (SENSITIVE_FILE_NAMES.has(lower) || lower.startsWith('.env.')) {
    return true
  }
  const dot = lower.lastIndexOf('.')
  return dot >= 0 && SENSITIVE_EXTENSIONS.has(lower.slice(dot))
}

/** Scans bot text using Orca's bot-text-scan rules (camelCase/snake_case split + known token shapes). */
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
    folder: bot.folder,
    agent: bot.agent ?? 'claude',
    avatar: bot.avatar ?? null,
    ...(bot.avatarColor !== undefined ? { avatarColor: bot.avatarColor } : {}),
    ...(bot.avatarOutfit !== undefined ? { avatarOutfit: bot.avatarOutfit } : {}),
    ...(bot.launch !== undefined ? { launch: bot.launch } : {}),
    ...(bot.permissionMode !== undefined ? { permissionMode: bot.permissionMode } : {}),
    notifications: bot.notifications ?? {
      needsPermission: true,
      taskComplete: true,
      couldNotFinish: true
    },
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

/** Strips auth, query params, and hash from an HTTP MCP tool URL (aligned with Orca's shareableToolUrl). */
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

/** Reads portable HTTP MCP servers from `<botHome>/.orca/bot-tools.json`, skipping command tools & credentials. */
function readExportableBotTools(botDir) {
  const toolsPath = join(botDir, '.orca', 'bot-tools.json')
  const tools = []
  const skipped = []
  if (!existsSync(toolsPath) || lstatSync(toolsPath).isSymbolicLink()) {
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

function collectBotFiles(botDir, { includeMemory = true } = {}) {
  const files = []
  const skipped = []
  if (!isDirectoryPath(botDir)) {
    return { files, skipped }
  }

  function walk(currentDir) {
    for (const entry of readdirSync(currentDir, { withFileTypes: true })) {
      const fullPath = join(currentDir, entry.name)
      const relNative = relative(botDir, fullPath)
      const relPosix = relNative.split(sep).join('/')

      if (lstatSync(fullPath).isSymbolicLink()) {
        skipped.push({ file: relPosix, reason: 'Symlink skipped for safety' })
        continue
      }

      if (entry.isDirectory()) {
        if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === 'import') {
          continue
        }
        if (relPosix === 'memory' && !includeMemory) {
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
      if (relPosix === 'MEMORY.md' && !includeMemory) {
        continue
      }
      const allowed =
        relPosix === 'SOUL.md' ||
        relPosix === 'MEMORY.md' ||
        relPosix.startsWith('memory/') ||
        relPosix.startsWith('skills/')
      if (!allowed) {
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
      const secretHit = findSecretsInText(buf.toString('utf8'))
      if (secretHit) {
        skipped.push({ file: relPosix, reason: `Potential secret detected (${secretHit})` })
        continue
      }

      files.push({ relPath: relPosix, content: buf })
    }
  }

  walk(botDir)
  files.sort((a, b) => a.relPath.localeCompare(b.relPath))
  return { files, skipped }
}

export function listLocalBots(paths, driver = nodeSqliteDriver) {
  const snap = readProfileSnapshot(paths.dbPath, EXPORT_DOMAINS, driver)
  const bots = mergeStoredBots(snap.values)
  const automations = Array.isArray(snap.values.automations) ? snap.values.automations : []

  return bots.map((bot) => {
    const botDir = join(paths.botsRoot, bot.folder)
    const memoryDir = join(botDir, 'memory')
    const hasMemory =
      existsSync(join(botDir, 'MEMORY.md')) ||
      (isDirectoryPath(memoryDir) && readdirSync(memoryDir).length > 0)
    const skillsDir = join(botDir, 'skills')
    const skillCount = isDirectoryPath(skillsDir)
      ? readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
      : 0
    const automationCount = automations.filter(
      (a) => a?.bot?.botId === bot.id && sanitizeScheduleForExport(a) !== null
    ).length
    const { tools } = readExportableBotTools(botDir)
    return {
      id: bot.id,
      name: bot.name,
      folder: bot.folder,
      agent: bot.agent ?? 'claude',
      hasMemory,
      skillCount,
      toolCount: tools.length,
      automationCount
    }
  })
}

export function inspectBackupFolder(repoDir, localBotFolders = []) {
  const manifestPath = join(repoDir, 'manifest.json')
  if (!existsSync(manifestPath)) {
    return { manifest: null, error: null }
  }
  let manifest
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  } catch (error) {
    return {
      manifest: null,
      error: `manifest.json 解析失败（可能存在 Git 冲突标记）：${error instanceof Error ? error.message : String(error)}`
    }
  }

  const localSet = new Set(localBotFolders)
  const bots = []
  const parseErrors = []
  const botsDir = join(repoDir, 'bots')
  if (isDirectoryPath(botsDir)) {
    for (const entry of readdirSync(botsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !VALID_BOT_FOLDER.test(entry.name)) {
        continue
      }
      const metaPath = join(botsDir, entry.name, 'meta.json')
      if (!existsSync(metaPath)) {
        continue
      }
      let meta
      try {
        meta = JSON.parse(readFileSync(metaPath, 'utf8'))
      } catch {
        parseErrors.push(`bots/${entry.name}/meta.json JSON 格式无效`)
        continue
      }
      const filesDir = join(botsDir, entry.name, 'files')
      const memDir = join(filesDir, 'memory')
      const hasMemory =
        existsSync(join(filesDir, 'MEMORY.md')) ||
        (isDirectoryPath(memDir) && readdirSync(memDir).length > 0)
      const skillsDir = join(filesDir, 'skills')
      const skillCount = isDirectoryPath(skillsDir)
        ? readdirSync(skillsDir, { withFileTypes: true }).filter((d) => d.isDirectory()).length
        : 0
      const schedules = Array.isArray(meta.schedules) ? meta.schedules : []
      const tools = Array.isArray(meta.tools) ? meta.tools : []
      bots.push({
        folder: entry.name,
        name: meta.bot?.name ?? entry.name,
        agent: meta.bot?.agent ?? 'claude',
        hasMemory,
        skillCount,
        toolCount: tools.length,
        automationCount: schedules.length,
        existsLocally: localSet.has(entry.name)
      })
    }
  }
  bots.sort((a, b) => a.name.localeCompare(b.name))
  return {
    manifest: {
      exportedAt: manifest.exportedAt ?? '',
      sourcePlatform: manifest.sourcePlatform ?? 'unknown',
      hostname: manifest.hostname ?? '',
      schemaVersion: manifest.schemaVersion ?? 1,
      bots
    },
    error: parseErrors.length > 0 ? parseErrors.join('；') : null
  }
}

/** Exports selected Bots (metadata, files, avatar, HTTP tools, paused schedules) into the local sync folder. */
export function exportBotsToFolder(paths, repoDir, options, driver = nodeSqliteDriver) {
  const { includeMemory = true, includeAutomations = true, botFolders = [] } = options

  mkdirSync(repoDir, { recursive: true })
  const snap = readProfileSnapshot(paths.dbPath, EXPORT_DOMAINS, driver)
  const skippedFiles = []
  let exportedAutomations = 0
  const exportedBots = []

  const allBots = mergeStoredBots(snap.values)
  const allAutomations = Array.isArray(snap.values.automations) ? snap.values.automations : []
  const wanted = new Set(botFolders)

  for (const bot of allBots) {
    if (!wanted.has(bot.folder) || !VALID_BOT_FOLDER.test(bot.folder)) {
      continue
    }
    const sourceDir = join(paths.botsRoot, bot.folder)
    const targetBotDir = join(repoDir, 'bots', bot.folder)
    const targetFilesDir = join(targetBotDir, 'files')

    rmSync(targetBotDir, { recursive: true, force: true })
    mkdirSync(targetFilesDir, { recursive: true })

    const { files, skipped } = collectBotFiles(sourceDir, { includeMemory })
    for (const item of skipped) {
      skippedFiles.push({ file: `bots/${bot.folder}/${item.file}`, reason: item.reason })
    }
    for (const file of files) {
      const dest = join(targetFilesDir, ...file.relPath.split('/'))
      mkdirSync(dirname(dest), { recursive: true })
      writeFileSync(dest, file.content)
    }

    const { tools, skipped: skippedTools } = readExportableBotTools(sourceDir)
    for (const item of skippedTools) {
      skippedFiles.push({ file: `bots/${bot.folder}/${item.file}`, reason: item.reason })
    }

    const avatarPath = join(sourceDir, 'avatar.png')
    let hasAvatarFile = false
    if (existsSync(avatarPath) && !lstatSync(avatarPath).isSymbolicLink()) {
      copyFileSync(avatarPath, join(targetBotDir, 'avatar.png'))
      hasAvatarFile = true
    }

    const schedules = includeAutomations
      ? allAutomations
          .filter((a) => a?.bot?.botId === bot.id)
          .map(sanitizeScheduleForExport)
          .filter(Boolean)
      : []
    exportedAutomations += schedules.length

    writeFileSync(
      join(targetBotDir, 'meta.json'),
      JSON.stringify(
        {
          formatVersion: 2,
          bot: sanitizeBotForExport(bot),
          includesMemory: Boolean(includeMemory),
          hasAvatarFile,
          tools,
          schedules
        },
        null,
        2
      ) + '\n',
      'utf8'
    )
    exportedBots.push(bot.folder)
  }

  const manifest = {
    formatVersion: 2,
    exportedAt: new Date().toISOString(),
    sourcePlatform: platform(),
    hostname: hostname(),
    schemaVersion: snap.values.schemaVersion ?? 1,
    botFolders: exportedBots
  }
  writeFileSync(join(repoDir, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8')

  return { exportedBots, exportedAutomations, skippedFiles }
}

function generatedBotHomeFiles(bot) {
  const shellQuoting =
    process.platform === 'win32'
      ? "write an apostrophe as `''` in PowerShell or `'\\''` in Bash; cmd.exe has no single quotes, so use double quotes there"
      : "write an apostrophe as `'\\''`"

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
            members: Array.isArray(bot.members) ? bot.members : []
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
    throw new Error(`Unsafe relative path in backup bundle: ${relPosix}`)
  }
  return normalized
}

/** Refuses to write through symlinks anywhere under dstRoot. */
function assertNoSymlinkInTargetPath(dstRoot, relSegments) {
  let cursor = dstRoot
  for (const seg of relSegments) {
    cursor = join(cursor, seg)
    if (existsSync(cursor) && lstatSync(cursor).isSymbolicLink()) {
      unlinkSync(cursor)
    }
  }
}

function copyTreeSafe(srcRoot, dstRoot) {
  if (!isDirectoryPath(srcRoot)) {
    return
  }
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const srcPath = join(dir, entry.name)
      if (lstatSync(srcPath).isSymbolicLink()) {
        continue
      }
      const relPosix = ensureSafeRelative(relative(srcRoot, srcPath).split(sep).join('/'))
      const segments = relPosix.split('/')
      const dstPath = join(dstRoot, ...segments)
      assertNoSymlinkInTargetPath(dstRoot, segments)
      if (entry.isDirectory()) {
        mkdirSync(dstPath, { recursive: true })
        walk(srcPath)
      } else {
        mkdirSync(dirname(dstPath), { recursive: true })
        copyFileSync(srcPath, dstPath)
      }
    }
  }
  walk(srcRoot)
}

/** Merges portable HTTP MCP tools into `<targetHome>/.orca/bot-tools.json` preserving existing local credentials. */
function mergeRestoredBotTools(targetHome, portableTools) {
  if (!Array.isArray(portableTools) || portableTools.length === 0) {
    return
  }
  const toolsPath = join(targetHome, '.orca', 'bot-tools.json')
  let existingServers = []
  if (existsSync(toolsPath) && !lstatSync(toolsPath).isSymbolicLink()) {
    try {
      const parsed = JSON.parse(readFileSync(toolsPath, 'utf8'))
      if (Array.isArray(parsed?.servers)) {
        existingServers = parsed.servers
      }
    } catch {
      existingServers = []
    }
  }
  const byName = new Map()
  for (const s of existingServers) {
    if (s && typeof s.name === 'string') {
      byName.set(s.name, s)
    }
  }
  for (const tool of portableTools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.url !== 'string') {
      continue
    }
    const cleanUrl = (() => {
      try {
        return sanitizeHttpToolUrl(tool.url)
      } catch {
        return null
      }
    })()
    if (!cleanUrl) {
      continue
    }
    const prev = byName.get(tool.name)
    // Preserve existing local credential/headers if the same named tool already points to this URL.
    if (prev && typeof prev.url === 'string' && prev.url === cleanUrl) {
      continue
    }
    byName.set(tool.name, { name: tool.name, url: cleanUrl })
  }
  mkdirSync(dirname(toolsPath), { recursive: true })
  assertNoSymlinkInTargetPath(targetHome, ['.orca', 'bot-tools.json'])
  writeFileSync(toolsPath, JSON.stringify({ servers: [...byName.values()] }, null, 2) + '\n', 'utf8')
}

/**
 * Offline apply: validates all selected bundles first, backs up profile-state.db and existing Bot homes,
 * restores Bot files under ~/.orca/bots/<folder> (with full rollback on failure),
 * and atomically updates only Bot domains in profile-state.db.
 * MUST ONLY run when Orca is completely closed.
 */
export function applyBotPlanToProfile(paths, repoDir, plan, driver = nodeSqliteDriver) {
  const { restoreAutomations = true, botFolders = [] } = plan
  if (!existsSync(paths.dbPath)) {
    throw new Error(`Orca profile database not found at ${paths.dbPath}`)
  }

  // Phase 1: Pre-validate all selected bundles before mutating disk or SQLite.
  const validatedBundles = []
  for (const folder of botFolders) {
    if (!VALID_BOT_FOLDER.test(folder)) {
      throw new Error(`Invalid bot folder name: ${folder}`)
    }
    const srcBotDir = join(repoDir, 'bots', folder)
    const metaPath = join(srcBotDir, 'meta.json')
    if (!existsSync(metaPath)) {
      throw new Error(`Missing backup metadata: bots/${folder}/meta.json`)
    }
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'))
    if (!meta || typeof meta !== 'object' || !meta.bot || typeof meta.bot.name !== 'string') {
      throw new Error(`Invalid bot metadata in bots/${folder}/meta.json`)
    }
    validatedBundles.push({ folder, srcBotDir, meta })
  }

  const current = driver.readDocuments(paths.dbPath, APPLY_DOMAINS)
  if (validatedBundles.length === 0) {
    return { backupPath: null, revision: current.revision, restoredBots: [], restoredAutomations: 0 }
  }

  // Phase 2: Back up profile-state.db (+ WAL/SHM) and snapshot any existing target Bot homes for rollback.
  const { backupDir, backupDb } = backupProfileDatabase(paths.dbPath, paths.profileDir)
  mkdirSync(backupDir, { recursive: true })
  copyFileSync(paths.dbPath, backupDb)
  for (const suffix of ['-wal', '-shm']) {
    if (existsSync(`${paths.dbPath}${suffix}`)) {
      copyFileSync(`${paths.dbPath}${suffix}`, `${backupDb}${suffix}`)
    }
  }

  const rollbackDir = mkdtempSync(join(tmpdir(), 'orca-bot-sync-rb-'))
  const touchedHomes = []

  try {
    mkdirSync(paths.botsRoot, { recursive: true })
    const now = Date.now()
    const restoredBots = []
    let restoredAutomations = 0

    const projectGroups = Array.isArray(current.values.projectGroups) ? [...current.values.projectGroups] : []
    const folderWorkspaces = Array.isArray(current.values.folderWorkspaces)
      ? [...current.values.folderWorkspaces]
      : []
    const allBots = mergeStoredBots(current.values)
    const automations = Array.isArray(current.values.automations) ? [...current.values.automations] : []

    const botsRootNorm = normalizePathForCompare(paths.botsRoot)
    let botsGroup = projectGroups.find(
      (g) => !g.connectionId && typeof g.parentPath === 'string' && normalizePathForCompare(g.parentPath) === botsRootNorm
    )
    if (!botsGroup) {
      botsGroup = {
        id: randomUUID(),
        name: 'Bots',
        parentPath: paths.botsRoot,
        connectionId: null,
        parentGroupId: null,
        createdFrom: 'manual',
        tabOrder: 0,
        isCollapsed: false,
        color: null,
        createdAt: now,
        updatedAt: now
      }
      projectGroups.push(botsGroup)
    }

    for (const { folder, srcBotDir, meta } of validatedBundles) {
      const portableBot = meta.bot
      const targetHome = join(paths.botsRoot, folder)
      const existedBefore = existsSync(targetHome)

      // Save rollback copy of existing bot home before modifying it.
      if (existedBefore) {
        const savedCopy = join(rollbackDir, folder)
        mkdirSync(savedCopy, { recursive: true })
        copyTreeSafe(targetHome, savedCopy)
      }
      touchedHomes.push({ folder, targetHome, existedBefore })

      mkdirSync(targetHome, { recursive: true })
      mkdirSync(join(targetHome, 'memory'), { recursive: true })

      // Clean stale skills on update so removed skills do not linger.
      const targetSkillsDir = join(targetHome, 'skills')
      if (existsSync(targetSkillsDir)) {
        rmSync(targetSkillsDir, { recursive: true, force: true })
      }
      // Only overwrite memory if this backup explicitly included memory.
      if (meta.includesMemory !== false) {
        const targetMemDir = join(targetHome, 'memory')
        rmSync(targetMemDir, { recursive: true, force: true })
        mkdirSync(targetMemDir, { recursive: true })
        const targetMemFile = join(targetHome, 'MEMORY.md')
        if (existsSync(targetMemFile)) {
          rmSync(targetMemFile, { force: true })
        }
      }

      copyTreeSafe(join(srcBotDir, 'files'), targetHome)

      // Handle avatar.png safely (reject symlinked source; remove stale avatar when switched to mascot/none).
      const srcAvatar = join(srcBotDir, 'avatar.png')
      const dstAvatar = join(targetHome, 'avatar.png')
      if (meta.hasAvatarFile && existsSync(srcAvatar) && !lstatSync(srcAvatar).isSymbolicLink()) {
        assertNoSymlinkInTargetPath(targetHome, ['avatar.png'])
        copyFileSync(srcAvatar, dstAvatar)
      } else if (!meta.hasAvatarFile && existsSync(dstAvatar)) {
        rmSync(dstAvatar, { force: true })
      }

      mergeRestoredBotTools(targetHome, meta.tools)

      const existingIdx = allBots.findIndex((b) => b.folder === folder)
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
        // Ensure the Bot's FolderWorkspace exists and stays synced with its name.
        let fwIdx = folderWorkspaces.findIndex((w) => w.id === prev.folderWorkspaceId)
        if (fwIdx < 0) {
          const newFwId = prev.folderWorkspaceId || randomUUID()
          folderWorkspaces.push({
            id: newFwId,
            projectGroupId: botsGroup.id,
            name: portableBot.name,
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
            createdWithAgent: portableBot.agent ?? prev.agent ?? 'claude',
            lastActivityAt: 0,
            createdAt: now,
            updatedAt: now
          })
          prev.folderWorkspaceId = newFwId
        } else {
          folderWorkspaces[fwIdx] = {
            ...folderWorkspaces[fwIdx],
            name: portableBot.name,
            folderPath: targetHome,
            updatedAt: now
          }
        }
        savedBot = {
          ...prev,
          name: portableBot.name,
          agent: portableBot.agent ?? prev.agent ?? 'claude',
          avatar: portableBot.avatar !== undefined ? portableBot.avatar : prev.avatar,
          notifications: portableBot.notifications ?? prev.notifications,
          updatedAt: now
        }
        allBots[existingIdx] = savedBot
      } else {
        const botId = randomUUID()
        const folderWorkspaceId = randomUUID()
        folderWorkspaces.push({
          id: folderWorkspaceId,
          projectGroupId: botsGroup.id,
          name: portableBot.name,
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
          createdWithAgent: portableBot.agent ?? 'claude',
          lastActivityAt: 0,
          createdAt: now,
          updatedAt: now
        })
        // IMPORTANT: omit `firstRun` completely (Orca's BotSchema requires `z.literal(true).optional()`, rejecting `false`).
        savedBot = {
          id: botId,
          name: portableBot.name,
          hostId: 'local',
          folder,
          folderWorkspaceId,
          agent: portableBot.agent ?? 'claude',
          avatar: portableBot.avatar ?? null,
          ...(portableBot.avatarColor !== undefined ? { avatarColor: portableBot.avatarColor } : {}),
          ...(portableBot.avatarOutfit !== undefined ? { avatarOutfit: portableBot.avatarOutfit } : {}),
          ...(portableBot.launch !== undefined ? { launch: portableBot.launch } : {}),
          ...(portableBot.permissionMode !== undefined ? { permissionMode: portableBot.permissionMode } : {}),
          ...(portableBot.sidebarOrder !== undefined ? { sidebarOrder: portableBot.sidebarOrder } : {}),
          paused: false,
          notifications: portableBot.notifications ?? {
            needsPermission: true,
            taskComplete: true,
            couldNotFinish: true
          },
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

      const portableSchedules = Array.isArray(meta.schedules) ? meta.schedules : []
      if (restoreAutomations && portableSchedules.length > 0) {
        const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
        for (const item of portableSchedules) {
          if (!item || typeof item.rrule !== 'string' || !item.rrule.trim()) {
            continue
          }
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
          automations.push({
            id: randomUUID(),
            name: item.name,
            prompt: item.prompt,
            precheck: null,
            agentId: item.agentId || savedBot.agent,
            ...(item.surface ? { surface: item.surface } : {}),
            ...(item.launchPreferences !== undefined ? { launchPreferences: item.launchPreferences } : {}),
            ...(item.launchSetup !== undefined ? { launchSetup: item.launchSetup } : {}),
            ...(item.extraAgentArgs ? { extraAgentArgs: item.extraAgentArgs } : {}),
            runContext: null,
            sourceContext: null,
            bot: { botId: savedBot.id },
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

      restoredBots.push(folder)
    }

    const partitioned = partitionStoredBots(allBots)
    const updates = {
      projectGroups,
      folderWorkspaces,
      bots: partitioned.bots,
      botsNewerAgents: partitioned.botsNewerAgents,
      botOrder: partitioned.botOrder,
      ...(restoreAutomations && restoredAutomations > 0 ? { automations } : {})
    }
    const { revision } = driver.writeDocuments(paths.dbPath, updates)

    return { backupPath: backupDir, revision, restoredBots, restoredAutomations }
  } catch (error) {
    // Roll back filesystem changes if anything failed (including DB commit).
    for (const { folder, targetHome, existedBefore } of touchedHomes) {
      try {
        rmSync(targetHome, { recursive: true, force: true })
        if (existedBefore) {
          mkdirSync(targetHome, { recursive: true })
          copyTreeSafe(join(rollbackDir, folder), targetHome)
        }
      } catch {
        // Best-effort rollback per home.
      }
    }
    throw error
  } finally {
    rmSync(rollbackDir, { recursive: true, force: true })
  }
}

export function defaultLocalRepoPath(home = homedir()) {
  return join(home, '.orca-profile-sync', 'repo')
}

export function expandLocalPath(rawPath, home = homedir()) {
  const trimmed = String(rawPath ?? '').trim()
  if (!trimmed) {
    return defaultLocalRepoPath(home)
  }
  if (trimmed === '~') {
    return home
  }
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return resolve(join(home, trimmed.slice(2)))
  }
  return resolve(trimmed)
}

function sanitizeSingleLineArg(value, label, { rejectLeadingDash = false } = {}) {
  const cleaned = String(value ?? '').replace(/[\r\n]+/g, ' ').trim()
  if (rejectLeadingDash && cleaned.startsWith('-')) {
    throw new Error(`${label} cannot start with "-"`)
  }
  return cleaned
}

function quoteShellArg(value, plat = process.platform) {
  const str = String(value)
  if (plat === 'win32') {
    // PowerShell single-quoted literal strings never expand $vars, $(...) or backticks.
    return `'${str.replace(/'/g, "''")}'`
  }
  return `'${str.replace(/'/g, "'\\''")}'`
}

function buildRemoteSyncLine(remote, plat) {
  const q = (v) => quoteShellArg(v, plat)
  if (plat === 'win32') {
    return `git remote set-url origin ${q(remote)}; if ($LASTEXITCODE -ne 0) { git remote add origin ${q(remote)} }`
  }
  return `git remote set-url origin ${q(remote)} 2>/dev/null || git remote add origin ${q(remote)}`
}

/** Builds copyable terminal commands to commit and push the exported Bot sync folder. */
export function buildExportGitCommands({
  repoDir,
  repoUrl = '',
  branch = 'main',
  commitMessage = '',
  hasGitDir = existsSync(join(repoDir, '.git')),
  plat = process.platform
}) {
  const q = (v) => quoteShellArg(v, plat)
  const safeDir = sanitizeSingleLineArg(repoDir, 'repoDir')
  const safeBranch = sanitizeSingleLineArg(branch || 'main', 'branch', { rejectLeadingDash: true })
  const safeRemote = sanitizeSingleLineArg(repoUrl, 'repoUrl', { rejectLeadingDash: true })
  const safeMsg = sanitizeSingleLineArg(commitMessage, 'commitMessage') || `sync(bots): backup from ${hostname()}`
  const lines = [`cd ${q(safeDir)}`]

  if (!hasGitDir) {
    lines.push(`git init -b ${q(safeBranch)}`)
    if (safeRemote) {
      lines.push(`git remote add origin ${q(safeRemote)}`)
    }
  } else {
    lines.push(`git checkout -B ${q(safeBranch)}`)
    if (safeRemote) {
      lines.push(buildRemoteSyncLine(safeRemote, plat))
    }
  }

  lines.push('git status', 'git add -A', `git commit -m ${q(safeMsg)}`)

  if (safeRemote) {
    lines.push(`git push -u origin ${q(safeBranch)}`)
  } else {
    lines.push(`# 如需推送到远端私有仓库，先执行：git remote add origin <你的私有仓库URL> && git push -u origin ${q(safeBranch)}`)
  }
  return lines.join('\n')
}

/** Builds copyable terminal commands to clone or pull the private Bot sync repo locally. */
export function buildPullGitCommands({
  repoDir,
  repoUrl = '',
  branch = 'main',
  hasGitDir = existsSync(join(repoDir, '.git')),
  plat = process.platform
}) {
  const q = (v) => quoteShellArg(v, plat)
  const safeDir = sanitizeSingleLineArg(repoDir, 'repoDir')
  const safeBranch = sanitizeSingleLineArg(branch || 'main', 'branch', { rejectLeadingDash: true })
  const safeRemote = sanitizeSingleLineArg(repoUrl, 'repoUrl', { rejectLeadingDash: true })
  const remoteOrPlaceholder = safeRemote || '<你的私有仓库URL>'

  if (!hasGitDir) {
    const parent = dirname(safeDir)
    const mkdirCmd =
      plat === 'win32'
        ? `New-Item -ItemType Directory -Force -Path ${q(parent)} | Out-Null`
        : `mkdir -p ${q(parent)}`
    return [
      mkdirCmd,
      `git clone -- ${q(remoteOrPlaceholder)} ${q(safeDir)}`,
      `cd ${q(safeDir)}`,
      `git checkout ${q(safeBranch)}`
    ].join('\n')
  }

  const lines = [`cd ${q(safeDir)}`]
  if (safeRemote) {
    lines.push(buildRemoteSyncLine(safeRemote, plat))
  }
  lines.push('git fetch origin', `git checkout ${q(safeBranch)}`, `git pull --ff-only origin ${q(safeBranch)}`)
  return lines.join('\n')
}
