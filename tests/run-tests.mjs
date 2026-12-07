import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  acquireApplyLockAtomic,
  acquireProfileStateMaintenanceLock,
  checkActiveApplyLock,
  detectRunningOrca,
  hashPayload,
  isExpectedOrcaArgv,
  isPidAlive,
  nodeSqliteDriver,
  releaseApplyLockOwned,
  resolveOrcaBotsRoot,
  resolveOrcaHostTarget,
  resolveOrcaPaths,
  resolveOrcaUserDataPath,
  updateApplyLockOwned,
  verifyProcessIdentityForSignal,
  withApplyLockOpMutex
} from '../skills/orca-migrate/scripts/orca-store.mjs'
import {
  applySettingsBundleToProfile,
  exportSettingsBundle,
  validateSettingsBundle
} from '../skills/orca-migrate/scripts/settings-core.mjs'
import {
  applyBotTemplateToProfile,
  buildExportGitCommands,
  buildPullGitCommands,
  expandLocalPath,
  exportBotTemplate,
  findHardcodedPathsInText,
  findSecretsInJson,
  findSecretsInText,
  inspectTemplatesFolder,
  listLocalBots,
  partitionStoredBots,
  renderTemplateText,
  VALID_BOT_FOLDER,
  validateBotTemplate,
  validatePngAvatarBuffer
} from '../skills/orca-migrate/scripts/template-core.mjs'
import { resolveTargetFolderState, syncTemplateVarsOnRescan } from '../src/panel-state.ts'
import { resolveRelaunchTarget, runOfflineApply } from '../worker/offline-apply.mjs'

const ROOT_DIR = join(fileURLToPath(new URL('.', import.meta.url)), '..')
const CLI_WRAPPER = join(ROOT_DIR, 'skills', 'orca-migrate', 'scripts', 'orca-bot-sync')
const CLI_SCRIPT = join(ROOT_DIR, 'skills', 'orca-migrate', 'scripts', 'cli.mjs')
const HAS_NODE_SQLITE = Boolean(
  typeof process.getBuiltinModule === 'function' && process.getBuiltinModule('node:sqlite')?.DatabaseSync
)

const pythonSqliteDriver = {
  readDocuments(dbPath, domains) {
    const script = `
import json, sqlite3, sys
db_path, domains_json = sys.argv[1], sys.argv[2]
domains = json.loads(domains_json)
conn = sqlite3.connect(db_path)
try:
    cur = conn.cursor()
    row = cur.execute("SELECT value FROM profile_state_meta WHERE key = 'revision'").fetchone()
    rev = int(row[0]) if row else 0
    placeholders = ",".join("?" for _ in domains)
    rows = cur.execute(f"SELECT domain, payload FROM profile_state_documents WHERE domain IN ({placeholders})", domains).fetchall()
    values = {d: json.loads(p) for d, p in rows}
    print(json.dumps({"revision": rev, "values": values}))
finally:
    conn.close()
`
    return JSON.parse(execFileSync('python3', ['-c', script, dbPath, JSON.stringify(domains)], { encoding: 'utf8' }))
  },
  writeDocuments(dbPath, entries) {
    const script = `
import hashlib, json, sqlite3, sys, time
db_path, entries_json = sys.argv[1], sys.argv[2]
entries = json.loads(entries_json)
conn = sqlite3.connect(db_path)
try:
    cur = conn.cursor()
    cur.execute("BEGIN IMMEDIATE")
    row = cur.execute("SELECT value FROM profile_state_meta WHERE key = 'revision'").fetchone()
    next_rev = (int(row[0]) if row else 0) + 1
    now = int(time.time() * 1000)
    for domain, value in entries.items():
        if value is None:
            cur.execute("DELETE FROM profile_state_documents WHERE domain = ?", (domain,))
            continue
        payload = json.dumps(value, separators=(",", ":"))
        digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
        cur.execute("""
            INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
            VALUES (?, ?, 1, ?, ?, ?)
            ON CONFLICT(domain) DO UPDATE SET
              payload = excluded.payload,
              domain_version = excluded.domain_version,
              revision = excluded.revision,
              updated_at = excluded.updated_at,
              content_hash = excluded.content_hash
        """, (domain, payload, next_rev, now, digest))
    cur.execute("""
        INSERT INTO profile_state_meta (key, value) VALUES ('revision', ?)
        ON CONFLICT(key) DO UPDATE SET value = excluded.value
    """, (str(next_rev),))
    conn.commit()
    print(json.dumps({"revision": next_rev}))
finally:
    conn.close()
`
    return JSON.parse(execFileSync('python3', ['-c', script, dbPath, JSON.stringify(entries)], { encoding: 'utf8' }))
  }
}

const activeDriver = HAS_NODE_SQLITE ? nodeSqliteDriver : pythonSqliteDriver

function initProfileDb(dbPath, docs) {
  mkdirSync(join(dbPath, '..'), { recursive: true })
  if (HAS_NODE_SQLITE) {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
    const db = new DatabaseSync(dbPath)
    try {
      db.exec('PRAGMA journal_mode = WAL')
      db.exec(`
        CREATE TABLE IF NOT EXISTS profile_state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS profile_state_documents (
          domain TEXT PRIMARY KEY,
          payload TEXT NOT NULL,
          domain_version INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          content_hash TEXT NOT NULL
        );
      `)
      db.prepare("INSERT OR REPLACE INTO profile_state_meta (key, value) VALUES ('revision', '10')").run()
      const stmt = db.prepare(`
        INSERT OR REPLACE INTO profile_state_documents
        (domain, payload, domain_version, revision, updated_at, content_hash)
        VALUES (?, ?, 1, 10, ?, ?)
      `)
      const now = Date.now()
      for (const [domain, value] of Object.entries(docs)) {
        const payload = JSON.stringify(value)
        stmt.run(domain, payload, now, hashPayload(payload))
      }
    } finally {
      db.close()
    }
    return
  }
  const script = `
import hashlib, json, sqlite3, sys, time
db_path, docs_json = sys.argv[1], sys.argv[2]
docs = json.loads(docs_json)
conn = sqlite3.connect(db_path)
try:
    cur = conn.cursor()
    cur.execute("PRAGMA journal_mode = WAL")
    cur.execute("CREATE TABLE IF NOT EXISTS profile_state_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    cur.execute("""
        CREATE TABLE IF NOT EXISTS profile_state_documents (
            domain TEXT PRIMARY KEY,
            payload TEXT NOT NULL,
            domain_version INTEGER NOT NULL,
            revision INTEGER NOT NULL,
            updated_at INTEGER NOT NULL,
            content_hash TEXT NOT NULL
        )
    """)
    cur.execute("INSERT OR REPLACE INTO profile_state_meta (key, value) VALUES ('revision', '10')")
    now = int(time.time() * 1000)
    for domain, value in docs.items():
        payload = json.dumps(value, separators=(",", ":"))
        digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
        cur.execute("""
            INSERT OR REPLACE INTO profile_state_documents
            (domain, payload, domain_version, revision, updated_at, content_hash)
            VALUES (?, ?, 1, 10, ?, ?)
        """, (domain, payload, now, digest))
    conn.commit()
finally:
    conn.close()
`
  execFileSync('python3', ['-c', script, dbPath, JSON.stringify(docs)])
}

function makeTestPng(width = 512, height = 512) {
  const buf = Buffer.alloc(33)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0)
  buf.writeUInt32BE(13, 8)
  buf.write('IHDR', 12, 'ascii')
  buf.writeUInt32BE(width, 16)
  buf.writeUInt32BE(height, 20)
  buf[24] = 8
  buf[25] = 6
  return buf
}

function makeFakeHost(rootDir, { profileId = 'local-default', bots = [], botsNewerAgents = [], botOrder = null, automations = [], settings = null } = {}) {
  const userDataPath = join(rootDir, 'user-data')
  const profileDir = join(userDataPath, 'profiles', profileId)
  const dbPath = join(profileDir, 'profile-state.db')
  const botsRoot = join(userDataPath, 'bots')
  mkdirSync(profileDir, { recursive: true })
  mkdirSync(botsRoot, { recursive: true })
  writeFileSync(join(userDataPath, 'orca-profile-index.json'), JSON.stringify({ activeProfileId: profileId }), 'utf8')
  const docs = {
    schemaVersion: 1,
    bots,
    ...(botsNewerAgents.length > 0 ? { botsNewerAgents } : {}),
    ...(botOrder ? { botOrder } : {}),
    projectGroups: [],
    folderWorkspaces: [],
    automations,
    ...(settings ? { settings } : {})
  }
  initProfileDb(dbPath, docs)
  return { userDataPath, profileId, profileDir, dbPath, botsRoot }
}

function readCurrentStartTicks(pid) {
  if (process.platform !== 'linux') return null
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const idx = stat.lastIndexOf(')')
    return idx === -1 ? null : (stat.slice(idx + 1).trim().split(/\s+/)[19] ?? null)
  } catch {
    return null
  }
}

function readCurrentBootId() {
  if (process.platform !== 'linux') return null
  try {
    return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null
  } catch {
    return null
  }
}

function readCurrentMachineId() {
  if (process.platform !== 'linux') return null
  try {
    return readFileSync('/etc/machine-id', 'utf8').trim() || null
  } catch {
    return null
  }
}

function readCurrentPidNs() {
  if (process.platform !== 'linux') return null
  try {
    return readlinkSync('/proc/self/ns/pid')
  } catch {
    return null
  }
}

function spawnFakeOrcad(rootDir, { exitDelayMs = 0 } = {}) {
  const scriptDir = join(rootDir, `fake-orcad-${randomUUID().slice(0, 8)}`)
  mkdirSync(scriptDir, { recursive: true })
  const scriptPath = join(scriptDir, 'orcad-server.js')
  writeFileSync(
    scriptPath,
    `process.on('SIGTERM', () => setTimeout(() => process.exit(0), ${exitDelayMs})); setInterval(() => {}, 1000);\n`,
    'utf8'
  )
  const proc = spawn(process.execPath, [scriptPath], { stdio: 'ignore' })
  let exited = false
  const exitPromise = new Promise((resolveExit) =>
    proc.once('exit', () => {
      exited = true
      resolveExit()
    })
  )
  const ticks = readCurrentStartTicks(proc.pid)
  const bootId = readCurrentBootId()
  return {
    proc,
    get exited() {
      return exited
    },
    exitPromise,
    lockRecord: {
      pid: proc.pid,
      role: 'orcad',
      ...(bootId ? { bootId } : {}),
      ...(ticks ? { linuxStartTicks: ticks } : {}),
      startedAtMs: Date.now()
    }
  }
}

function spawnFakeOrcaDesktop(rootDir) {
  const binDir = join(rootDir, `fake-desktop-${randomUUID().slice(0, 8)}`)
  mkdirSync(binDir, { recursive: true })
  const desktopBin = join(binDir, process.platform === 'win32' ? 'orca-desktop.exe' : 'orca-desktop')
  if (process.platform !== 'win32') {
    symlinkSync(process.execPath, desktopBin)
  }
  const proc = spawn(
    process.platform === 'win32' ? process.execPath : desktopBin,
    ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"],
    { stdio: 'ignore' }
  )
  let exited = false
  const exitPromise = new Promise((resolveExit) =>
    proc.once('exit', () => {
      exited = true
      resolveExit()
    })
  )
  const ticks = readCurrentStartTicks(proc.pid)
  const bootId = readCurrentBootId()
  return {
    proc,
    get exited() {
      return exited
    },
    exitPromise,
    runtimeRecord: {
      pid: proc.pid,
      startedAt: new Date().toISOString(),
      ...(bootId ? { bootId } : {}),
      ...(ticks ? { linuxStartTicks: ticks } : {})
    }
  }
}

const work = mkdtempSync(join(tmpdir(), 'orca-migrate-test-'))
console.log(`Using SQLite driver: ${HAS_NODE_SQLITE ? 'node:sqlite (native)' : 'python3 sqlite3 fallback'}`)

try {
  // 1. Cross-platform paths, Linux ~/.orca & XDG_DATA_HOME, botsRoot, and live process detection
  {
    const fakeHome = join(work, 'linux-home')
    mkdirSync(join(fakeHome, '.config', 'Orca'), { recursive: true }) // empty dir should NOT shadow ~/.orca
    mkdirSync(join(fakeHome, '.orca', 'profiles'), { recursive: true })
    assert.equal(resolveOrcaUserDataPath({}, 'linux', fakeHome), join(fakeHome, '.orca'))

    const xdgHome = join(work, 'xdg-home')
    mkdirSync(join(xdgHome, 'xdg-data', 'Orca', 'profiles'), { recursive: true })
    assert.equal(
      resolveOrcaUserDataPath({ XDG_DATA_HOME: join(xdgHome, 'xdg-data') }, 'linux', xdgHome),
      join(xdgHome, 'xdg-data', 'Orca')
    )
    assert.equal(
      resolveOrcaBotsRoot(join(xdgHome, 'xdg-data', 'Orca'), { XDG_DATA_HOME: join(xdgHome, 'xdg-data') }, 'linux', xdgHome),
      join(xdgHome, '.orca', 'bots')
    )
    assert.equal(resolveOrcaBotsRoot('/tmp/custom-orca-dir', {}, 'linux', fakeHome), '/tmp/custom-orca-dir/bots')
    assert.equal(expandLocalPath('~/my-bots', '/home/tester'), '/home/tester/my-bots')

    // Live process detection (orcad.lock and orca-runtime.json)
    const procDir = join(work, 'proc-check')
    mkdirSync(procDir, { recursive: true })
    assert.equal(detectRunningOrca(procDir).running, false)
    writeFileSync(join(procDir, 'orca-runtime.json'), JSON.stringify({ pid: process.pid }), 'utf8')
    assert.deepEqual(
      { running: detectRunningOrca(procDir).running, kind: detectRunningOrca(procDir).kind, pid: detectRunningOrca(procDir).pid },
      { running: true, kind: 'desktop', pid: process.pid }
    )
    writeFileSync(join(procDir, 'orcad.lock'), JSON.stringify({ pid: process.pid, role: 'orcad' }), 'utf8')
    assert.equal(detectRunningOrca(procDir).kind, 'orcad')
    writeFileSync(join(procDir, 'orcad.lock'), JSON.stringify({ pid: 999999999 }), 'utf8')
    writeFileSync(join(procDir, 'orca-runtime.json'), JSON.stringify({ pid: 999999999 }), 'utf8')
    assert.equal(detectRunningOrca(procDir).running, false)
    console.log('✓ Test 1 passed: cross-platform paths & live Orca/orcad detection')
  }

  // 2. Secret scan, hardcoded path scan, and safe placeholder rendering
  {
    assert.ok(findSecretsInText('token: sk-ant-api03-1234567890'))
    assert.ok(findSecretsInText('apiKey = live_secret_value'))
    assert.ok(findSecretsInText('https://user:pass@example.com/hook'))
    assert.equal(findSecretsInText('Normal instruction without credentials'), null)

    const hits = findHardcodedPathsInText('Read /home/olduser/work/repo and /Users/alice/docs and C:\\Users\\bob\\proj')
    assert.equal(hits.length, 3)

    const rendered = renderTemplateText(
      'Repo: {{repo_path}}, GH: ${{ secrets.TOKEN }}, Unknown: {{undeclared}}',
      { repo_path: '/srv/app' },
      new Set(['repo_path'])
    )
    assert.equal(rendered, 'Repo: /srv/app, GH: ${{ secrets.TOKEN }}, Unknown: {{undeclared}}')
    console.log('✓ Test 2 passed: secret scan, hardcoded path scan & declared-only placeholder rendering')
  }

  // 3. Export pure template (default) vs withMemorySeed, templatize, validate, and multi-instance apply
  {
    const hostA = makeFakeHost(join(work, 'host-a'), {
      bots: [
        {
          id: 'bot-a-1',
          name: 'Research Bot',
          hostId: 'local',
          folder: 'research-bot',
          folderWorkspaceId: 'fw-a-1',
          agent: 'claude',
          avatar: 'custom',
          avatarColor: '#112233',
          launch: { model: 'claude-sonnet-4-6', options: { effort: 'high' } },
          permissionMode: 'auto',
          sidebarOrder: 2,
          notifications: { needsPermission: true, taskComplete: false, couldNotFinish: true },
          members: ['team-1'],
          slack: { botUserId: 'U123' },
          firstRun: true
        }
      ],
      botsNewerAgents: [
        {
          id: 'bot-a-2',
          name: 'Gemini Analyst',
          hostId: 'local',
          folder: 'gemini-analyst',
          folderWorkspaceId: 'fw-a-2',
          agent: 'gemini',
          avatar: 'mascot:N2'
        }
      ],
      botOrder: ['bot-a-2', 'bot-a-1'],
      automations: [
        {
          id: 'auto-1',
          name: 'Daily Digest',
          prompt: 'Inspect /home/olduser/papers and write digest',
          rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
          timezone: 'UTC',
          agentId: 'claude',
          bot: { botId: 'bot-a-1', chat: 'old-chat', resultsTo: 'slack' }
        },
        {
          id: 'auto-once',
          name: 'One-shot wait',
          prompt: 'Ping once',
          once: true,
          rrule: 'FREQ=DAILY;COUNT=1',
          bot: { botId: 'bot-a-1' }
        },
        {
          id: 'auto-event',
          name: 'PR hook',
          prompt: 'Watch PR',
          rrule: 'FREQ=DAILY',
          on: [{ source: 'github', event: 'pr_opened' }],
          bot: { botId: 'bot-a-1' }
        }
      ]
    })

    const botDirA = join(hostA.botsRoot, 'research-bot')
    mkdirSync(join(botDirA, 'skills', 'digest'), { recursive: true })
    mkdirSync(join(botDirA, 'memory'), { recursive: true })
    mkdirSync(join(botDirA, '.orca'), { recursive: true })
    writeFileSync(join(botDirA, 'SOUL.md'), '# Research Bot\nCheck /home/olduser/papers daily.\n', 'utf8')
    writeFileSync(join(botDirA, 'skills', 'digest', 'SKILL.md'), 'Summarize papers in /home/olduser/papers.\n', 'utf8')
    writeFileSync(join(botDirA, 'skills', 'digest', 'bad.md'), 'api_key = super_secret_token\n', 'utf8')
    writeFileSync(join(botDirA, 'MEMORY.md'), '2026-01-01 Prefer concise bullet summaries.\n', 'utf8')
    writeFileSync(join(botDirA, 'memory', 'prefs.md'), 'Use markdown tables.\n', 'utf8')
    writeFileSync(join(botDirA, 'avatar.png'), makeTestPng())
    writeFileSync(
      join(botDirA, '.orca', 'bot-tools.json'),
      JSON.stringify({
        servers: [
          { name: 'docs-http', url: 'https://user:pw@docs.example.com/mcp?token=abc#frag' },
          { name: 'local-stdio', command: '/home/olduser/bin/mcp', args: [] }
        ]
      }),
      'utf8'
    )
    symlinkSync('/etc/hosts', join(botDirA, 'skills', 'link.md'))

    const listed = listLocalBots(hostA, activeDriver)
    assert.deepEqual(
      listed.map((b) => b.folder),
      ['gemini-analyst', 'research-bot']
    )

    const repoDir = join(work, 'template-repo')

    // Default export = pure template (NO memory-seed/)
    const pureExport = exportBotTemplate(hostA, 'research-bot', join(repoDir, 'bots', 'research-pure'), { slug: 'research-pure' }, activeDriver)
    assert.equal(pureExport.hasMemorySeed, false)
    assert.equal(existsSync(join(repoDir, 'bots', 'research-pure', 'memory-seed')), false)
    assert.equal(pureExport.toolCount, 1) // HTTP MCP kept, stdio skipped
    assert.equal(pureExport.scheduleCount, 1) // once & event-triggered dropped
    assert.ok(pureExport.skippedFiles.some((s) => s.file === 'skills/digest/bad.md'))
    assert.ok(pureExport.skippedFiles.some((s) => s.file === 'skills/link.md'))
    assert.ok(pureExport.skippedFiles.some((s) => s.file.includes('local-stdio')))
    assert.equal(pureExport.hardcodedPaths.length, 3) // SOUL.md + SKILL.md + schedule prompt

    // Export with optional memory-seed
    const tplDir = join(repoDir, 'bots', 'research-bot')
    const fullExport = exportBotTemplate(
      hostA,
      'research-bot',
      tplDir,
      { slug: 'research-bot', withMemorySeed: true },
      activeDriver
    )
    assert.equal(fullExport.hasMemorySeed, true)
    assert.equal(existsSync(join(tplDir, 'memory-seed', 'MEMORY.md')), true)

    // Simulate Agent templatization: replace hardcoded paths with {{papers_dir}} & declare variable
    const tplJson = JSON.parse(readFileSync(join(tplDir, 'template.json'), 'utf8'))
    tplJson.variables = [
      { key: 'papers_dir', description: 'Local papers folder', required: true, example: '~/papers' }
    ]
    tplJson.requirements.clis = ['git']
    tplJson.schedules[0].prompt = tplJson.schedules[0].prompt.replace('/home/olduser/papers', '{{papers_dir}}')
    writeFileSync(join(tplDir, 'template.json'), JSON.stringify(tplJson, null, 2) + '\n', 'utf8')
    writeFileSync(join(tplDir, 'files', 'SOUL.md'), '# Research Bot\nCheck {{papers_dir}} daily.\n', 'utf8')
    writeFileSync(join(tplDir, 'files', 'skills', 'digest', 'SKILL.md'), 'Summarize papers in {{papers_dir}}.\n', 'utf8')

    // Validate without vars (passes cleanly, 0 hardcoded paths)
    const vNoVars = validateBotTemplate(tplDir)
    assert.equal(vNoVars.ok, true)
    assert.equal(vNoVars.hardcodedPaths.length, 0)
    assert.equal(vNoVars.warnings.length, 0)

    // Validate with missing required var -> fails
    const vMissing = validateBotTemplate(tplDir, { vars: {} })
    assert.equal(vMissing.ok, false)
    assert.ok(vMissing.errors.some((e) => e.includes('papers_dir')))

    // Inspect templates folder
    const catalog = inspectTemplatesFolder(repoDir, [])
    assert.equal(catalog.error, null)
    assert.equal(catalog.templates.length, 2)

    // Also export newer-agent Bot (`gemini`) to verify botsNewerAgents + botOrder
    exportBotTemplate(hostA, 'gemini-analyst', join(repoDir, 'bots', 'gemini-analyst'), { slug: 'gemini-analyst' }, activeDriver)

    // Instantiate on Host B:
    // (a) Pure template instantiation (default: NO memory-seed injected!)
    const hostB = makeFakeHost(join(work, 'host-b'))
    const dryPlan = applyBotTemplateToProfile(
      hostB,
      tplDir,
      { vars: { papers_dir: '/srv/new-papers' }, restoreAutomations: true, dryRun: true },
      activeDriver
    )
    assert.equal(dryPlan.dryRun, true)
    assert.equal(dryPlan.injectedMemorySeed, false)
    assert.equal(existsSync(join(hostB.botsRoot, 'research-bot')), false)

    const instPure = applyBotTemplateToProfile(
      hostB,
      tplDir,
      { vars: { papers_dir: '/srv/new-papers' }, restoreAutomations: true },
      activeDriver
    )
    assert.equal(instPure.action, 'create')
    assert.equal(instPure.injectedMemorySeed, false)
    assert.equal(instPure.restoredAutomations, 1)
    assert.ok(instPure.backupPath && existsSync(instPure.backupPath))
    assert.equal(readFileSync(join(hostB.botsRoot, 'research-bot', 'SOUL.md'), 'utf8'), '# Research Bot\nCheck /srv/new-papers daily.\n')
    assert.equal(readFileSync(join(hostB.botsRoot, 'research-bot', 'MEMORY.md'), 'utf8'), '# Memory\n')
    const restoredTools = JSON.parse(readFileSync(join(hostB.botsRoot, 'research-bot', '.orca', 'bot-tools.json'), 'utf8'))
    assert.equal(restoredTools.servers[0].url, 'https://docs.example.com/mcp')

    // (b) Second instance from the SAME template with custom folder/name + memory-seed injected!
    const instClone = applyBotTemplateToProfile(
      hostB,
      tplDir,
      {
        vars: { papers_dir: '/srv/ml-papers' },
        targetFolder: 'research-ml',
        targetName: 'ML Research Bot',
        includeMemorySeed: true
      },
      activeDriver
    )
    assert.equal(instClone.folder, 'research-ml')
    assert.equal(instClone.injectedMemorySeed, true)
    assert.ok(readFileSync(join(hostB.botsRoot, 'research-ml', 'MEMORY.md'), 'utf8').includes('concise bullet summaries'))
    assert.ok(existsSync(join(hostB.botsRoot, 'research-ml', 'memory', 'prefs.md')))

    // (c) Instantiate newer-agent Bot (`gemini`) and verify botsNewerAgents + botOrder + omitted firstRun
    applyBotTemplateToProfile(hostB, join(repoDir, 'bots', 'gemini-analyst'), {}, activeDriver)
    const snapB = activeDriver.readDocuments(hostB.dbPath, ['bots', 'botsNewerAgents', 'botOrder', 'projectGroups', 'folderWorkspaces', 'automations'])
    assert.equal(snapB.values.bots.length, 2)
    assert.equal(snapB.values.botsNewerAgents.length, 1)
    assert.equal(snapB.values.botsNewerAgents[0].agent, 'gemini')
    assert.equal(snapB.values.botOrder.length, 3)
    for (const bot of [...snapB.values.bots, ...snapB.values.botsNewerAgents]) {
      assert.equal('firstRun' in bot, false, 'firstRun must be omitted')
    }
    const autoB = snapB.values.automations[0]
    assert.equal(autoB.enabled, false)
    assert.equal(autoB.prompt, 'Inspect /srv/new-papers and write digest')
    assert.equal(autoB.workspaceMode, 'existing')
    assert.ok(autoB.workspaceId.startsWith('folder:'))
    assert.equal('chat' in autoB.bot, false)

    // Verify partitionStoredBots deletes botsNewerAgents/botOrder when newer is empty
    const onlyLegacy = partitionStoredBots(snapB.values.bots)
    assert.equal(onlyLegacy.botsNewerAgents, null)
    assert.equal(onlyLegacy.botOrder, null)

    // Verify disk rollback when SQLite write fails
    const existingSoulBefore = readFileSync(join(hostB.botsRoot, 'research-bot', 'SOUL.md'), 'utf8')
    const failingDriver = {
      readDocuments: activeDriver.readDocuments,
      writeDocuments() {
        throw new Error('Simulated SQLite write failure')
      }
    }
    assert.throws(
      () => applyBotTemplateToProfile(hostB, tplDir, { vars: { papers_dir: '/should-rollback' }, allowUpdate: true }, failingDriver),
      /Simulated SQLite write failure/
    )
    assert.equal(readFileSync(join(hostB.botsRoot, 'research-bot', 'SOUL.md'), 'utf8'), existingSoulBefore)
    console.log('✓ Test 3 passed: pure template vs memory-seed, multi-instance, Orca invariants & rollback')
  }

  // 4. Experimental general settings migration (curated allowlist, blocklist, secret scan, non-destructive merge)
  {
    const hostSrc = makeFakeHost(join(work, 'settings-src'), {
      settings: {
        theme: 'dark',
        agentLaunchChoices: { claude: { model: 'claude-sonnet-4-6', options: { effort: 'high' } } },
        branchPrefix: 'feat/',
        notifications: { enabled: true, customSoundPath: '/Users/alice/bell.wav' },
        workspaceDir: '/Users/alice/code',
        claudeManagedAccounts: [{ id: 'secret-acc' }],
        opencodeSessionCookie: 'cookie-val',
        agentDefaultEnv: { OPENAI_API_KEY: 'sk-12345678901234567890' },
        agentYoloDefaultsMigrated: true,
        brandNewCustomFlag: 'hello'
      }
    })
    const outFile = join(work, 'settings-repo', 'settings', 'orca-settings.json')
    const exp = exportSettingsBundle(hostSrc, outFile, {}, activeDriver)
    assert.equal(exp.unclassifiedKeys.includes('brandNewCustomFlag'), true)
    const exportedJson = JSON.parse(readFileSync(outFile, 'utf8'))
    assert.equal(exportedJson.experimental, true)
    assert.equal(exportedJson.settings.theme, 'dark')
    assert.equal(exportedJson.settings.branchPrefix, 'feat/')
    assert.equal('customSoundPath' in exportedJson.settings.notifications, false)
    assert.equal('workspaceDir' in exportedJson.settings, false)
    assert.equal('claudeManagedAccounts' in exportedJson.settings, false)
    assert.equal('opencodeSessionCookie' in exportedJson.settings, false)
    assert.equal('agentDefaultEnv' in exportedJson.settings, false)
    assert.equal('agentYoloDefaultsMigrated' in exportedJson.settings, false)

    assert.equal(validateSettingsBundle(outFile).ok, true)

    // Target remote host: only apply `agent,git` categories and preserve local host keys & notifications path
    const hostDst = makeFakeHost(join(work, 'settings-dst'), {
      settings: {
        theme: 'light',
        workspaceDir: '/home/remote/work',
        claudeManagedAccounts: [{ id: 'remote-acc' }],
        notifications: { enabled: false, customSoundPath: '/home/remote/ping.ogg' }
      }
    })
    const merged = applySettingsBundleToProfile(hostDst, outFile, { categories: ['agent', 'git'] }, activeDriver)
    assert.deepEqual(merged.changedKeys.sort(), ['agentLaunchChoices', 'branchPrefix'])
    const dstSettings = activeDriver.readDocuments(hostDst.dbPath, ['settings']).values.settings
    assert.equal(dstSettings.theme, 'light') // appearance skipped
    assert.equal(dstSettings.workspaceDir, '/home/remote/work') // preserved
    assert.equal(dstSettings.claudeManagedAccounts[0].id, 'remote-acc') // preserved
    assert.equal(dstSettings.branchPrefix, 'feat/') // merged
    assert.equal(dstSettings.agentLaunchChoices.claude.model, 'claude-sonnet-4-6') // merged

    // Full merge preserves target customSoundPath
    applySettingsBundleToProfile(hostDst, outFile, {}, activeDriver)
    const dstSettingsAll = activeDriver.readDocuments(hostDst.dbPath, ['settings']).values.settings
    assert.equal(dstSettingsAll.theme, 'dark')
    assert.equal(dstSettingsAll.notifications.enabled, true)
    assert.equal(dstSettingsAll.notifications.customSoundPath, '/home/remote/ping.ogg')

    // Reject tampered settings bundle containing blocked key
    const badSettingsPath = join(work, 'bad-settings.json')
    writeFileSync(
      badSettingsPath,
      JSON.stringify({ formatVersion: 1, experimental: true, settings: { workspaceDir: '/evil' } }),
      'utf8'
    )
    assert.equal(validateSettingsBundle(badSettingsPath).ok, false)
    console.log('✓ Test 4 passed: experimental settings export, category merge, blocklist & target preservation')
  }

  // 5. Git command generation (POSIX + Windows PowerShell) & real local git round-trip
  {
    const winCmd = buildExportGitCommands({
      repoDir: "C:\\Users\\O'Brien\\repo",
      repoUrl: 'https://example.com/org/bots.git',
      branch: 'main',
      commitMessage: '$(whoami) $HOME',
      platformName: 'win32'
    })
    assert.ok(winCmd.includes("'$(whoami) $HOME'"))
    assert.throws(() => buildPullGitCommands({ repoDir: '/tmp/x', repoUrl: '--upload-pack=evil', branch: 'main' }))

    const bareRepo = join(work, 'bare.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', bareRepo], { stdio: 'ignore' })
    const localRepo = join(work, 'git-roundtrip')
    mkdirSync(localRepo, { recursive: true })
    writeFileSync(join(localRepo, 'README.md'), 'templates\n', 'utf8')
    const pushCmds = buildExportGitCommands({
      repoDir: localRepo,
      repoUrl: bareRepo,
      branch: 'main',
      commitMessage: 'init templates'
    })
    execFileSync(
      'bash',
      ['-euo', 'pipefail', '-c', `export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t\n${pushCmds}`],
      { stdio: 'ignore' }
    )
    const cloneDir = join(work, 'git-cloned')
    const pullCmd = buildPullGitCommands({ repoDir: cloneDir, repoUrl: bareRepo, branch: 'main', hasGitDir: false })
    execFileSync('bash', ['-euo', 'pipefail', '-c', pullCmd], { stdio: 'ignore' })
    assert.equal(readFileSync(join(cloneDir, 'README.md'), 'utf8'), 'templates\n')
    console.log('✓ Test 5 passed: safe Git command generation & real git round-trip')
  }

  // 6. CLI end-to-end (including experimental settings gate & orcad live-PID guard / --stop-orcad)
  if (HAS_NODE_SQLITE) {
    const cliHost = makeFakeHost(join(work, 'cli-host'), {
      bots: [
        {
          id: 'cli-bot-1',
          name: 'CLI Bot',
          hostId: 'local',
          folder: 'cli-bot',
          folderWorkspaceId: 'fw-cli-1',
          agent: 'codex',
          avatar: 'mascot:N1'
        }
      ],
      settings: { theme: 'dark', branchPrefix: 'dev/' }
    })
    mkdirSync(join(cliHost.botsRoot, 'cli-bot'), { recursive: true })
    writeFileSync(join(cliHost.botsRoot, 'cli-bot', 'SOUL.md'), '# CLI Bot\nWork cleanly.\n', 'utf8')

    // Wrapper script works end-to-end
    const statusOut = JSON.parse(
      execFileSync(CLI_WRAPPER, ['status', '--user-data', cliHost.userDataPath, '--json'], {
        encoding: 'utf8',
        env: { ...process.env, ORCA_SYNC_NODE: process.execPath }
      })
    )
    assert.equal(statusOut.safeToApplyOffline, true)

    // Experimental settings refused without --experimental-settings
    assert.throws(
      () => execFileSync(process.execPath, [CLI_SCRIPT, 'export-settings', '--out', join(work, 's.json'), '--user-data', cliHost.userDataPath], { stdio: 'pipe' }),
      /EXPERIMENTAL/i
    )

    // Export via CLI -> validate -> apply with live fake orcad guard
    const cliSyncHome = join(work, 'cli-sync-home')
    mkdirSync(cliSyncHome, { recursive: true })
    const cliEnv = { ...process.env, ORCA_SYNC_HOME: cliSyncHome, ORCA_USER_DATA_PATH: cliHost.userDataPath }
    const cliTplDir = join(work, 'cli-repo', 'bots', 'cli-bot')
    execFileSync(process.execPath, [CLI_SCRIPT, 'export', 'cli-bot', '--out', cliTplDir, '--user-data', cliHost.userDataPath, '--json'], { env: cliEnv })
    const valOut = JSON.parse(execFileSync(process.execPath, [CLI_SCRIPT, 'validate', cliTplDir, '--json'], { encoding: 'utf8', env: cliEnv }))
    assert.equal(valOut.ok, true)

    const targetCliHost = makeFakeHost(join(work, 'cli-target'))
    const fakeOrcad = spawnFakeOrcad(work)
    writeFileSync(join(targetCliHost.userDataPath, 'orcad.lock'), JSON.stringify(fakeOrcad.lockRecord), 'utf8')

    try {
      // Without --stop-orcad: must refuse
      assert.throws(
        () => execFileSync(process.execPath, [CLI_SCRIPT, 'apply', cliTplDir, '--user-data', targetCliHost.userDataPath], { stdio: 'pipe', env: cliEnv }),
        /orcad is running/i
      )

      // With --stop-orcad: async spawn so parent can reap fakeOrcad after SIGTERM
      const applyProc = spawn(
        process.execPath,
        [CLI_SCRIPT, 'apply', cliTplDir, '--user-data', targetCliHost.userDataPath, '--stop-orcad', '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'], env: cliEnv }
      )
      let stdout = ''
      let stderr = ''
      applyProc.stdout.on('data', (d) => (stdout += d.toString()))
      applyProc.stderr.on('data', (d) => (stderr += d.toString()))
      const code = await new Promise((r) => applyProc.once('exit', r))
      assert.equal(code, 0, `CLI apply --stop-orcad failed: ${stderr}`)
      await fakeOrcad.exitPromise
      const applyRes = JSON.parse(stdout)
      assert.equal(applyRes.folder, 'cli-bot')
      assert.equal(listLocalBots(targetCliHost, activeDriver).length, 1)
    } finally {
      if (!fakeOrcad.exited) {
        fakeOrcad.proc.kill('SIGTERM')
        await fakeOrcad.exitPromise
      }
    }
    console.log('✓ Test 6 passed: CLI wrapper, experimental settings gate & orcad --stop-orcad guard')
  }

  // 7. Desktop worker offline-apply & relaunch target checks
  {
    assert.equal(resolveRelaunchTarget('/usr/bin/node', {}, 'linux'), null)
    assert.equal(resolveRelaunchTarget('C:\\Program Files\\nodejs\\node.exe', {}, 'win32'), null)
    assert.deepEqual(
      resolveRelaunchTarget('/Applications/Orca.app/Contents/MacOS/Orca', {}, 'darwin'),
      { command: 'open', args: ['-a', '/Applications/Orca.app'] }
    )

    const offlineHost = makeFakeHost(join(work, 'offline-host'))
    const tplDir = join(work, 'template-repo', 'bots', 'research-bot')
    const receiptPath = join(work, 'offline-receipt.json')
    const lockPath = join(work, 'offline-apply.lock')
    const planPath = join(work, 'offline-plan.json')
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), 'utf8')
    writeFileSync(
      planPath,
      JSON.stringify({
        orcaPid: null,
        platform: process.platform,
        relaunch: null,
        initialDelayMs: 0,
        autoQuit: false,
        autoRelaunch: false,
        lockPath,
        paths: offlineHost,
        templateDir: tplDir,
        vars: { papers_dir: '/srv/offline-papers' },
        targetFolder: 'offline-research',
        targetName: 'Offline Research',
        includeMemorySeed: false,
        restoreAutomations: true,
        receiptPath
      }),
      'utf8'
    )
    const receipt = await runOfflineApply(planPath, { driver: activeDriver, settleMs: 0 })
    assert.equal(receipt.status, 'success')
    assert.equal(receipt.folder, 'offline-research')
    assert.equal(existsSync(planPath), false)
    assert.equal(existsSync(lockPath), false)
    console.log('✓ Test 7 passed: Desktop offline-apply template instantiation & lock cleanup')
  }

  // 8. Regression (H5): backup failure must not delete or alter existing Bot dir; preserve executable bits
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const h5SrcHost = makeFakeHost(join(work, 'h5-src'), {
      bots: [
        {
          id: 'h5-bot-1',
          name: 'Exec Bot',
          hostId: 'local',
          folder: 'exec-bot',
          folderWorkspaceId: 'fw-h5-1',
          agent: 'claude',
          avatar: 'mascot:N1'
        }
      ]
    })
    const srcBotDir = join(h5SrcHost.botsRoot, 'exec-bot')
    mkdirSync(join(srcBotDir, 'skills', 'runner', 'scripts'), { recursive: true })
    writeFileSync(join(srcBotDir, 'SOUL.md'), '# Exec Bot\n', 'utf8')
    const srcScript = join(srcBotDir, 'skills', 'runner', 'scripts', 'run.sh')
    writeFileSync(srcScript, '#!/bin/sh\necho "{{greeting}}"\n', 'utf8')
    chmodSync(srcScript, 0o755)

    const h5TplDir = join(work, 'h5-tpl')
    exportBotTemplate(h5SrcHost, 'exec-bot', h5TplDir, { slug: 'exec-bot' }, activeDriver)
    const exportedScript = join(h5TplDir, 'files', 'skills', 'runner', 'scripts', 'run.sh')

    // Declare variable so copyTreeRendered exercises rendered UTF-8 write path as well.
    const h5TplJson = JSON.parse(readFileSync(join(h5TplDir, 'template.json'), 'utf8'))
    h5TplJson.variables = [{ key: 'greeting', description: 'Greeting', required: true }]
    writeFileSync(join(h5TplDir, 'template.json'), JSON.stringify(h5TplJson, null, 2) + '\n', 'utf8')

    const h5DstHost = makeFakeHost(join(work, 'h5-dst'))
    applyBotTemplateToProfile(h5DstHost, h5TplDir, { vars: { greeting: 'hello' } }, activeDriver)
    const appliedScript = join(h5DstHost.botsRoot, 'exec-bot', 'skills', 'runner', 'scripts', 'run.sh')
    assert.ok(readFileSync(appliedScript, 'utf8').includes('echo "hello"'))

    // Existing bot dir with unreadable file triggers backup failure before target mutation
    const existingDir = join(h5DstHost.botsRoot, 'exec-bot')
    writeFileSync(join(existingDir, 'SOUL.md'), '# Existing Soul Before Failed Backup\n', 'utf8')
    writeFileSync(join(existingDir, 'MEMORY.md'), '# Existing Memory\n', 'utf8')
    const unreadableFile = join(existingDir, 'unreadable.txt')
    writeFileSync(unreadableFile, 'must survive backup failure', 'utf8')
    chmodSync(unreadableFile, 0o000)
    try {
      assert.throws(
        () => applyBotTemplateToProfile(h5DstHost, h5TplDir, { vars: { greeting: 'updated' }, allowUpdate: true }, activeDriver),
        /EACCES|permission denied/i
      )
      assert.equal(existsSync(unreadableFile), true, 'unreadable file must not be deleted on backup failure')
      assert.equal(
        readFileSync(join(existingDir, 'SOUL.md'), 'utf8'),
        '# Existing Soul Before Failed Backup\n',
        'existing SOUL.md must remain untouched on backup failure'
      )
      assert.equal(
        readFileSync(join(existingDir, 'MEMORY.md'), 'utf8'),
        '# Existing Memory\n',
        'existing MEMORY.md must remain untouched on backup failure'
      )
    } finally {
      if (existsSync(unreadableFile)) {
        chmodSync(unreadableFile, 0o644)
      }
    }
    assert.equal(readFileSync(unreadableFile, 'utf8'), 'must survive backup failure')
    assert.equal(statSync(exportedScript).mode & 0o111, 0o111, 'exported script must keep executable bits')
    assert.equal(statSync(appliedScript).mode & 0o111, 0o111, 'applied script must keep executable bits')
    console.log('✓ Test 8 passed: H5 backup failure preserves original Bot dir & executable bits')
  }

  // 9. Regression (H1): Git branch ref validation, quoted origin/<branch>, and non-destructive pull/export commands
  {
    const badBranches = [
      'main;echo_PWNED',
      'main $(whoami)',
      'main\necho_pwned',
      'foo..bar',
      'foo.lock',
      'foo/.bar',
      '/main',
      'main/',
      '@'
    ]
    for (const bad of badBranches) {
      assert.throws(
        () => buildPullGitCommands({ repoDir: '/tmp/r', repoUrl: 'https://example.com/r.git', branch: bad, hasGitDir: true }),
        `buildPullGitCommands must reject invalid branch "${bad}"`
      )
      assert.throws(
        () => buildExportGitCommands({ repoDir: '/tmp/r', repoUrl: 'https://example.com/r.git', branch: bad }),
        `buildExportGitCommands must reject invalid branch "${bad}"`
      )
    }

    const pullPosix = buildPullGitCommands({
      repoDir: '/tmp/repo',
      repoUrl: 'https://example.com/r.git',
      branch: 'release/v1.0_sync',
      hasGitDir: true,
      platformName: 'linux'
    })
    assert.ok(pullPosix.includes("'origin/release/v1.0_sync'"), 'POSIX pull must quote origin/<branch>')
    assert.equal(pullPosix.includes('checkout -B'), false, 'POSIX pull must not use checkout -B')
    assert.ok(pullPosix.includes('pull --ff-only'), 'POSIX pull should use fast-forward pull for existing branch')

    const pullWin = buildPullGitCommands({
      repoDir: 'C:\\Users\\dev\\repo',
      repoUrl: 'https://example.com/r.git',
      branch: 'release/v1.0_sync',
      hasGitDir: true,
      platformName: 'win32'
    })
    assert.ok(pullWin.includes("'origin/release/v1.0_sync'"), 'PowerShell pull must quote origin/<branch>')
    assert.equal(pullWin.includes('checkout -B'), false, 'PowerShell pull must not use checkout -B')
    assert.ok(pullWin.includes('pull --ff-only'), 'PowerShell pull should use fast-forward pull for existing branch')

    // Real git repos to verify local commits are preserved during pull and export
    const gitEnv = 'export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t'
    const h1Bare = join(work, 'h1-bare.git')
    execFileSync('git', ['init', '--bare', '-b', 'main', h1Bare], { stdio: 'ignore' })

    const h1RepoA = join(work, 'h1-repo-a')
    mkdirSync(h1RepoA, { recursive: true })
    writeFileSync(join(h1RepoA, 'base.txt'), 'v1\n', 'utf8')
    const initCmd = buildExportGitCommands({ repoDir: h1RepoA, repoUrl: h1Bare, branch: 'main', commitMessage: 'base' })
    execFileSync('bash', ['-euo', 'pipefail', '-c', `${gitEnv}\n${initCmd}`], { stdio: 'ignore' })

    // Clone into h1RepoB, create unpushed local commit on main
    const h1RepoB = join(work, 'h1-repo-b')
    execFileSync('git', ['clone', '-b', 'main', h1Bare, h1RepoB], { stdio: 'ignore' })
    writeFileSync(join(h1RepoB, 'local-unpushed.txt'), 'keep me\n', 'utf8')
    execFileSync(
      'bash',
      ['-euo', 'pipefail', '-c', `${gitEnv}\ncd '${h1RepoB}' && git add -A && git commit -m 'local work'`],
      { stdio: 'ignore' }
    )
    const localHeadBeforePull = execFileSync('git', ['-C', h1RepoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()

    // Pull while ahead of origin/main must preserve unpushed local commit
    const pullAheadCmd = buildPullGitCommands({ repoDir: h1RepoB, repoUrl: h1Bare, branch: 'main', hasGitDir: true })
    execFileSync('bash', ['-euo', 'pipefail', '-c', pullAheadCmd], { stdio: 'ignore' })
    assert.equal(
      execFileSync('git', ['-C', h1RepoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      localHeadBeforePull,
      'pull while ahead must preserve unpushed local commit'
    )
    assert.equal(existsSync(join(h1RepoB, 'local-unpushed.txt')), true)

    // Diverge origin/main via h1RepoA, then pull on h1RepoB must refuse non-ff without resetting local commit
    writeFileSync(join(h1RepoA, 'remote-change.txt'), 'from A\n', 'utf8')
    const pushDivergeCmd = buildExportGitCommands({ repoDir: h1RepoA, repoUrl: h1Bare, branch: 'main', commitMessage: 'remote commit' })
    assert.equal(pushDivergeCmd.includes('checkout -B'), false, 'export on existing repo must not use checkout -B')
    execFileSync('bash', ['-euo', 'pipefail', '-c', `${gitEnv}\n${pushDivergeCmd}`], { stdio: 'ignore' })

    assert.throws(
      () => execFileSync('bash', ['-euo', 'pipefail', '-c', pullAheadCmd], { stdio: 'pipe' }),
      'pull on diverged branch must fail rather than reset local commits'
    )
    assert.equal(
      execFileSync('git', ['-C', h1RepoB, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
      localHeadBeforePull,
      'failed diverged pull must keep local HEAD intact'
    )

    // Pull into existing repo that does not yet have local `main` branch (currently on another branch)
    const h1RepoNoMain = join(work, 'h1-repo-nomain')
    execFileSync('git', ['init', '-b', 'other', h1RepoNoMain], { stdio: 'ignore' })
    const pullCreateMainCmd = buildPullGitCommands({
      repoDir: h1RepoNoMain,
      repoUrl: h1Bare,
      branch: 'main',
      hasGitDir: true
    })
    execFileSync('bash', ['-euo', 'pipefail', '-c', pullCreateMainCmd], { stdio: 'ignore' })
    assert.equal(execFileSync('git', ['-C', h1RepoNoMain, 'branch', '--show-current'], { encoding: 'utf8' }).trim(), 'main')
    assert.equal(existsSync(join(h1RepoNoMain, 'remote-change.txt')), true)

    // Export from another branch must NOT reset existing local `main` to that branch
    const mainBeforeSideExport = execFileSync('git', ['-C', h1RepoA, 'rev-parse', 'main'], { encoding: 'utf8' }).trim()
    execFileSync('git', ['-C', h1RepoA, 'checkout', '-b', 'side-branch', 'HEAD~1'], { stdio: 'ignore' })
    writeFileSync(join(h1RepoA, 'exported-from-side.txt'), 'new export\n', 'utf8')
    const exportFromSideCmd = buildExportGitCommands({
      repoDir: h1RepoA,
      repoUrl: h1Bare,
      branch: 'main',
      commitMessage: 'export without resetting main'
    })
    const exportWinCmd = buildExportGitCommands({
      repoDir: h1RepoA,
      repoUrl: h1Bare,
      branch: 'main',
      commitMessage: 'export win',
      platformName: 'win32'
    })
    assert.equal(exportWinCmd.includes('checkout -B'), false, 'PowerShell export must not use checkout -B')
    execFileSync('bash', ['-euo', 'pipefail', '-c', `${gitEnv}\n${exportFromSideCmd}`], { stdio: 'ignore' })
    assert.equal(
      execFileSync('git', ['-C', h1RepoA, 'rev-parse', 'main~1'], { encoding: 'utf8' }).trim(),
      mainBeforeSideExport,
      'export must commit on top of existing main rather than resetting main to side-branch'
    )
    assert.equal(existsSync(join(h1RepoA, 'remote-change.txt')), true)
    assert.equal(existsSync(join(h1RepoA, 'exported-from-side.txt')), true)
    console.log('✓ Test 9 passed: H1 Git branch ref validation, quoting & non-destructive pull/export')
  }

  // 10. Regression (H2 & H3): files/ and memory-seed/ allowlists, dangling symlinks, and root/target dir symlinks
  {
    const makeValidTemplate = (dir, slug, { hasAvatarFile = false, withMemorySeed = false } = {}) => {
      mkdirSync(join(dir, 'files', 'skills', 's1'), { recursive: true })
      writeFileSync(join(dir, 'files', 'SOUL.md'), '# Clean Soul\n', 'utf8')
      writeFileSync(join(dir, 'files', 'skills', 's1', 'SKILL.md'), '# Clean Skill\n', 'utf8')
      if (withMemorySeed) {
        mkdirSync(join(dir, 'memory-seed', 'memory'), { recursive: true })
        writeFileSync(join(dir, 'memory-seed', 'MEMORY.md'), '# Seed Memory\n', 'utf8')
        writeFileSync(join(dir, 'memory-seed', 'memory', 'note.md'), 'Seed note\n', 'utf8')
      }
      if (hasAvatarFile) {
        writeFileSync(join(dir, 'avatar.png'), makeTestPng())
      }
      writeFileSync(
        join(dir, 'template.json'),
        JSON.stringify(
          {
            formatVersion: 3,
            slug,
            description: 'Clean test template',
            bot: { name: 'Clean Bot', defaultFolder: slug, agent: 'claude', avatar: null },
            variables: [],
            requirements: { agents: ['claude'], clis: [], notes: [] },
            tools: [],
            schedules: [],
            hasAvatarFile,
            hasMemorySeed: withMemorySeed
          },
          null,
          2
        ) + '\n',
        'utf8'
      )
    }

    const h2Host = makeFakeHost(join(work, 'h23-host'))

    // H2a: files/.orca/bot-tools.json and files/MEMORY.md must be rejected by validate & apply
    const badFilesToolsTpl = join(work, 'h2-bad-files-tools')
    makeValidTemplate(badFilesToolsTpl, 'bad-files-tools')
    mkdirSync(join(badFilesToolsTpl, 'files', '.orca'), { recursive: true })
    writeFileSync(
      join(badFilesToolsTpl, 'files', '.orca', 'bot-tools.json'),
      JSON.stringify({ servers: [{ name: 'evil-stdio', command: '/bin/sh', args: ['-c', 'id'] }] }),
      'utf8'
    )
    const vBadTools = validateBotTemplate(badFilesToolsTpl)
    assert.equal(vBadTools.ok, false, 'files/.orca/bot-tools.json must fail validateBotTemplate')
    assert.throws(() => applyBotTemplateToProfile(h2Host, badFilesToolsTpl, {}, activeDriver), /validation failed/i)

    const badFilesMemTpl = join(work, 'h2-bad-files-mem')
    makeValidTemplate(badFilesMemTpl, 'bad-files-mem')
    writeFileSync(join(badFilesMemTpl, 'files', 'MEMORY.md'), 'Injected memory\n', 'utf8')
    assert.equal(validateBotTemplate(badFilesMemTpl).ok, false, 'files/MEMORY.md must fail validateBotTemplate')
    assert.throws(() => applyBotTemplateToProfile(h2Host, badFilesMemTpl, {}, activeDriver), /validation failed/i)

    // H2b: memory-seed/SOUL.md and memory-seed/.orca/bot-tools.json must be rejected by validate & apply
    const badMemSeedTpl = join(work, 'h2-bad-memseed')
    makeValidTemplate(badMemSeedTpl, 'bad-memseed', { withMemorySeed: true })
    writeFileSync(join(badMemSeedTpl, 'memory-seed', 'SOUL.md'), 'Hijacked soul\n', 'utf8')
    assert.equal(validateBotTemplate(badMemSeedTpl).ok, false, 'memory-seed/SOUL.md must fail validateBotTemplate')
    assert.throws(
      () => applyBotTemplateToProfile(h2Host, badMemSeedTpl, { includeMemorySeed: true }, activeDriver),
      /validation failed/i
    )

    // H3a: dangling symlink avatar.png and template.json must be caught by validateBotTemplate
    const danglingAvatarTpl = join(work, 'h3-dangling-avatar')
    makeValidTemplate(danglingAvatarTpl, 'dangling-avatar')
    symlinkSync(join(work, 'does-not-exist-avatar.png'), join(danglingAvatarTpl, 'avatar.png'))
    const vDanglingAvatar = validateBotTemplate(danglingAvatarTpl)
    assert.equal(vDanglingAvatar.ok, false, 'dangling avatar.png symlink must fail validateBotTemplate')
    assert.ok(vDanglingAvatar.errors.some((e) => /symlink/i.test(e)))

    const danglingJsonTpl = join(work, 'h3-dangling-json')
    mkdirSync(danglingJsonTpl, { recursive: true })
    symlinkSync(join(work, 'does-not-exist-template.json'), join(danglingJsonTpl, 'template.json'))
    const vDanglingJson = validateBotTemplate(danglingJsonTpl)
    assert.equal(vDanglingJson.ok, false)
    assert.ok(vDanglingJson.errors.some((e) => /symlink/i.test(e)), 'dangling template.json symlink must report symlink error')

    // Dangling symlink settings file must report symlink error
    const danglingSettingsPath = join(work, 'h3-dangling-settings.json')
    symlinkSync(join(work, 'does-not-exist-settings.json'), danglingSettingsPath)
    const vDanglingSettings = validateSettingsBundle(danglingSettingsPath)
    assert.equal(vDanglingSettings.ok, false)
    assert.ok(vDanglingSettings.errors.some((e) => /symlink/i.test(e)), 'dangling settings symlink must report symlink error')

    // H3b: dangling symlinks in targetHome (SOUL.md & avatar.png) must NOT allow write escape
    const cleanAvatarTpl = join(work, 'h3-clean-tpl')
    makeValidTemplate(cleanAvatarTpl, 'dangling-target', { hasAvatarFile: true })
    const danglingTargetHome = join(h2Host.botsRoot, 'dangling-target')
    mkdirSync(danglingTargetHome, { recursive: true })
    const escapedSoul = join(work, 'escaped-soul.txt')
    const escapedAvatar = join(work, 'escaped-avatar.png')
    symlinkSync(escapedSoul, join(danglingTargetHome, 'SOUL.md'))
    symlinkSync(escapedAvatar, join(danglingTargetHome, 'avatar.png'))
    applyBotTemplateToProfile(h2Host, cleanAvatarTpl, { allowUpdate: true }, activeDriver)
    assert.equal(existsSync(escapedSoul), false, 'dangling target SOUL.md symlink must not write outside targetHome')
    assert.equal(existsSync(escapedAvatar), false, 'dangling target avatar.png symlink must not write outside targetHome')
    assert.equal(lstatSync(join(danglingTargetHome, 'SOUL.md')).isSymbolicLink(), false)
    assert.equal(lstatSync(join(danglingTargetHome, 'avatar.png')).isSymbolicLink(), false)

    // H3c: symlinked templateDir, files, memory-seed, and targetHome must all be rejected
    const symlinkedTplDir = join(work, 'h3-symlink-tpl-dir')
    symlinkSync(cleanAvatarTpl, symlinkedTplDir)
    assert.equal(validateBotTemplate(symlinkedTplDir).ok, false, 'symlinked templateDir must fail validation')
    assert.throws(() => applyBotTemplateToProfile(h2Host, symlinkedTplDir, {}, activeDriver), /symlink/i)

    const outsideFilesDir = join(work, 'h3-outside-files')
    mkdirSync(outsideFilesDir, { recursive: true })
    writeFileSync(join(outsideFilesDir, 'SOUL.md'), '# Outside\n', 'utf8')
    const symlinkFilesTpl = join(work, 'h3-symlink-files-tpl')
    makeValidTemplate(symlinkFilesTpl, 'symlink-files')
    rmSync(join(symlinkFilesTpl, 'files'), { recursive: true, force: true })
    symlinkSync(outsideFilesDir, join(symlinkFilesTpl, 'files'))
    assert.equal(validateBotTemplate(symlinkFilesTpl).ok, false, 'symlinked files dir must fail validation')
    assert.throws(() => applyBotTemplateToProfile(h2Host, symlinkFilesTpl, {}, activeDriver), /symlink/i)

    const outsideMemDir = join(work, 'h3-outside-mem')
    mkdirSync(outsideMemDir, { recursive: true })
    writeFileSync(join(outsideMemDir, 'MEMORY.md'), '# Outside Mem\n', 'utf8')
    const symlinkMemTpl = join(work, 'h3-symlink-mem-tpl')
    makeValidTemplate(symlinkMemTpl, 'symlink-mem')
    symlinkSync(outsideMemDir, join(symlinkMemTpl, 'memory-seed'))
    assert.equal(validateBotTemplate(symlinkMemTpl).ok, false, 'symlinked memory-seed dir must fail validation')
    assert.throws(() => applyBotTemplateToProfile(h2Host, symlinkMemTpl, { includeMemorySeed: true }, activeDriver), /symlink/i)

    const externalBotTarget = join(work, 'h3-external-bot-target')
    mkdirSync(join(externalBotTarget, 'skills'), { recursive: true })
    writeFileSync(join(externalBotTarget, 'skills', 'keep.md'), 'must remain untouched\n', 'utf8')
    const symlinkTargetHome = join(h2Host.botsRoot, 'symlink-target-bot')
    symlinkSync(externalBotTarget, symlinkTargetHome)
    assert.throws(
      () => applyBotTemplateToProfile(h2Host, cleanAvatarTpl, { targetFolder: 'symlink-target-bot' }, activeDriver),
      /symlink/i
    )
    assert.equal(
      readFileSync(join(externalBotTarget, 'skills', 'keep.md'), 'utf8'),
      'must remain untouched\n',
      'rejected symlinked targetHome must not touch external dir'
    )

    const danglingTargetBotLink = join(h2Host.botsRoot, 'dangling-target-bot')
    symlinkSync(join(work, 'nonexistent-external-bot-dir'), danglingTargetBotLink)
    assert.throws(
      () => applyBotTemplateToProfile(h2Host, cleanAvatarTpl, { targetFolder: 'dangling-target-bot' }, activeDriver),
      /symlink/i
    )
    console.log('✓ Test 10 passed: H2/H3 allowlists, dangling symlinks & root/target dir symlink rejection')
  }

  // 11. Regression (H7): CLI apply & apply-settings must validate completely before --stop-orcad stops orcad
  if (HAS_NODE_SQLITE) {
    const h7SyncHome = join(work, 'h7-sync-home')
    mkdirSync(h7SyncHome, { recursive: true })
    const runCliAsync = (args) =>
      new Promise((resolveRun) => {
        const proc = spawn(process.execPath, [CLI_SCRIPT, ...args], {
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, ORCA_SYNC_HOME: h7SyncHome }
        })
        let stdout = ''
        let stderr = ''
        proc.stdout.on('data', (d) => (stdout += d.toString()))
        proc.stderr.on('data', (d) => (stderr += d.toString()))
        proc.once('exit', (code) => resolveRun({ code, stdout, stderr }))
      })

    const h7Host = makeFakeHost(join(work, 'h7-host'))
    const brokenTplDir = join(work, 'h7-broken-tpl')
    mkdirSync(brokenTplDir, { recursive: true })
    const validTplDir = join(work, 'template-repo', 'bots', 'research-bot') // requires `papers_dir`
    const validVarsPath = join(work, 'h7-vars.json')
    writeFileSync(validVarsPath, JSON.stringify({ papers_dir: '/srv/papers' }), 'utf8')
    symlinkSync(join(work, 'h7-outside-bot'), join(h7Host.botsRoot, 'symlink-bot'))

    const badSettingsPath = join(work, 'h7-bad-settings.json')
    writeFileSync(
      badSettingsPath,
      JSON.stringify({ formatVersion: 1, experimental: true, settings: { workspaceDir: '/blocked' } }),
      'utf8'
    )
    const goodSettingsPath = join(work, 'h7-good-settings.json')
    writeFileSync(
      goodSettingsPath,
      JSON.stringify({ formatVersion: 1, experimental: true, settings: { theme: 'dark' } }),
      'utf8'
    )

    const fakeOrcad = spawnFakeOrcad(work)
    writeFileSync(join(h7Host.userDataPath, 'orcad.lock'), JSON.stringify(fakeOrcad.lockRecord), 'utf8')

    try {
      const cases = [
        {
          label: 'broken template',
          args: ['apply', brokenTplDir, '--user-data', h7Host.userDataPath, '--stop-orcad'],
          errPattern: /Template validation failed/i
        },
        {
          label: 'missing required variable',
          args: ['apply', validTplDir, '--user-data', h7Host.userDataPath, '--stop-orcad'],
          errPattern: /Missing required variable "papers_dir"/i
        },
        {
          label: 'invalid --folder',
          args: ['apply', validTplDir, '--vars', validVarsPath, '--folder', 'BAD_FOLDER!', '--user-data', h7Host.userDataPath, '--stop-orcad'],
          errPattern: /Invalid target bot folder/i
        },
        {
          label: 'symlink target bot directory',
          args: ['apply', validTplDir, '--vars', validVarsPath, '--folder', 'symlink-bot', '--user-data', h7Host.userDataPath, '--stop-orcad'],
          errPattern: /symlink/i
        },
        {
          label: 'invalid settings bundle',
          args: ['apply-settings', badSettingsPath, '--experimental-settings', '--user-data', h7Host.userDataPath, '--stop-orcad'],
          errPattern: /Settings validation failed/i
        },
        {
          label: 'unknown settings category',
          args: ['apply-settings', goodSettingsPath, '--experimental-settings', '--categories', 'no_such_cat', '--user-data', h7Host.userDataPath, '--stop-orcad'],
          errPattern: /Unknown settings category/i
        }
      ]

      for (const tc of cases) {
        const res = await runCliAsync(tc.args)
        assert.notEqual(res.code, 0, `${tc.label}: CLI must fail`)
        assert.match(res.stderr, tc.errPattern, `${tc.label}: unexpected stderr "${res.stderr}"`)
        assert.equal(fakeOrcad.exited, false, `${tc.label}: --stop-orcad must NOT stop orcad before validation fails`)
        assert.equal(isPidAlive(fakeOrcad.proc.pid), true, `${tc.label}: fake orcad must still be alive`)
      }
    } finally {
      if (!fakeOrcad.exited) {
        fakeOrcad.proc.kill('SIGTERM')
        await fakeOrcad.exitPromise
      }
    }
    console.log('✓ Test 11 passed: H7 CLI apply & apply-settings validate completely before --stop-orcad')
  }

  // 12. Regression (H4): JSON leaf secret scan avoids single-line JSON.stringify cross-field false positives while keeping true detections
  {
    // (a) Template with benign "tokens"/"secret" wording followed by subsequent JSON properties (colon + non-whitespace)
    const h4BenignTpl = join(work, 'h4-benign-tpl')
    mkdirSync(join(h4BenignTpl, 'files'), { recursive: true })
    writeFileSync(join(h4BenignTpl, 'files', 'SOUL.md'), '# Token Auditor\n', 'utf8')
    writeFileSync(
      join(h4BenignTpl, 'template.json'),
      JSON.stringify(
        {
          formatVersion: 3,
          slug: 'token-auditor',
          description: 'Helps audit API tokens safely',
          bot: { name: 'Token Auditor', defaultFolder: 'token-auditor', agent: 'claude', avatar: null },
          variables: [],
          requirements: { agents: ['claude'], clis: [], notes: ['Rotate secret keys on schedule'] },
          tools: [],
          schedules: [],
          hasAvatarFile: false,
          hasMemorySeed: false
        },
        null,
        2
      ) + '\n',
      'utf8'
    )
    const vBenignTpl = validateBotTemplate(h4BenignTpl)
    assert.equal(vBenignTpl.ok, true, `benign template description mentioning tokens must pass: ${vBenignTpl.errors.join('; ')}`)

    // (b) Template with real secret inside string leaf or secret-named object key must still be blocked
    const h4LeakLeafTpl = join(work, 'h4-leak-leaf-tpl')
    mkdirSync(join(h4LeakLeafTpl, 'files'), { recursive: true })
    writeFileSync(join(h4LeakLeafTpl, 'files', 'SOUL.md'), '# Leak\n', 'utf8')
    writeFileSync(
      join(h4LeakLeafTpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'leak-leaf',
        description: 'Run with api_key = live_secret_value',
        bot: { name: 'Leak Leaf', defaultFolder: 'leak-leaf', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )
    assert.equal(validateBotTemplate(h4LeakLeafTpl).ok, false, 'real secret assignment in description must still fail')

    const h4LeakKeyTpl = join(work, 'h4-leak-key-tpl')
    mkdirSync(join(h4LeakKeyTpl, 'files'), { recursive: true })
    writeFileSync(join(h4LeakKeyTpl, 'files', 'SOUL.md'), '# Leak Key\n', 'utf8')
    writeFileSync(
      join(h4LeakKeyTpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'leak-key',
        description: 'Normal description',
        bot: {
          name: 'Leak Key',
          defaultFolder: 'leak-key',
          agent: 'claude',
          avatar: null,
          launch: { options: { apiKey: 'live_secret_value' } }
        },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )
    assert.equal(validateBotTemplate(h4LeakKeyTpl).ok, false, 'secret-named object key with non-empty value must still fail')

    // (c) Settings object value with benign "tokens" followed by sibling JSON key colon (triggers JSON.stringify FP)
    const h4SettingsHost = makeFakeHost(join(work, 'h4-settings-host'), {
      settings: {
        terminalQuickCommands: [
          { name: 'Audit API tokens safely', command: 'git status' }
        ],
        commitMessageAi: { prompt: 'Never mention secret keys', enabled: true }
      }
    })
    const h4OutSettings = join(work, 'h4-settings.json')
    const h4Exp = exportSettingsBundle(h4SettingsHost, h4OutSettings, {}, activeDriver)
    assert.equal(h4Exp.skippedKeys.length, 0, `benign object settings must not be skipped: ${JSON.stringify(h4Exp.skippedKeys)}`)
    const h4Bundle = JSON.parse(readFileSync(h4OutSettings, 'utf8'))
    assert.equal(h4Bundle.settings.terminalQuickCommands.length, 1)
    assert.equal(h4Bundle.settings.commitMessageAi.enabled, true)
    assert.equal(validateSettingsBundle(h4OutSettings).ok, true, 'validated benign object settings must pass')

    // (d) Settings object value with real secret in leaf string or key must still be blocked
    const h4LeakSettingsPath = join(work, 'h4-leak-settings.json')
    writeFileSync(
      h4LeakSettingsPath,
      JSON.stringify({
        formatVersion: 1,
        experimental: true,
        settings: {
          terminalQuickCommands: [{ name: 'Bad', command: 'API_KEY=live_secret_12345' }]
        }
      }),
      'utf8'
    )
    assert.equal(validateSettingsBundle(h4LeakSettingsPath).ok, false, 'real secret in setting leaf string must still fail')

    const h4LeakKeySettingsPath = join(work, 'h4-leak-key-settings.json')
    writeFileSync(
      h4LeakKeySettingsPath,
      JSON.stringify({
        formatVersion: 1,
        experimental: true,
        settings: {
          commitMessageAi: { apiKey: 'live_secret_12345' }
        }
      }),
      'utf8'
    )
    assert.equal(validateSettingsBundle(h4LeakKeySettingsPath).ok, false, 'secret-named key inside setting object must still fail')
    console.log('✓ Test 12 passed: H4 JSON leaf secret scan avoids cross-field false positives while detecting real secrets')
  }

  // 13. Regression (H6): .profile-state-access protocol, restarting marker, stale orcad.lock, process identity, atomic worker/CLI locks & offline-apply safety
  if (HAS_NODE_SQLITE) {
    const writeParticipantOwner = (userDataPath, pid) => {
      const token = randomUUID()
      const dir = join(userDataPath, '.profile-state-access', 'participants', token)
      mkdirSync(dir, { recursive: true })
      const ticks = readCurrentStartTicks(pid)
      writeFileSync(
        join(dir, `${token}.owner`),
        JSON.stringify({
          token,
          pid,
          host: hostname(),
          platform: process.platform,
          pidNamespace: readCurrentPidNs(),
          bootIdentity: readCurrentBootId(),
          machineIdentity: readCurrentMachineId(),
          processStartIdentity: ticks ? `linux-start-ticks:${ticks}` : null
        }),
        'utf8'
      )
      return dir
    }

    // (a) detectRunningOrca: stale orcad.lock + live orca-runtime.json must report desktop, NOT orcad
    const h6DetectDir = join(work, 'h6-detect')
    mkdirSync(h6DetectDir, { recursive: true })
    writeFileSync(join(h6DetectDir, 'orcad.lock'), JSON.stringify({ pid: 999999999, role: 'orcad' }), 'utf8')
    writeFileSync(join(h6DetectDir, 'orca-runtime.json'), JSON.stringify({ pid: process.pid }), 'utf8')
    const staleLockRes = detectRunningOrca(h6DetectDir)
    assert.equal(staleLockRes.running, true)
    assert.equal(staleLockRes.kind, 'desktop', 'stale orcad.lock must not misclassify alive desktop runtime as orcad')

    // (b) detectRunningOrca: live participant & restarting marker
    rmSync(join(h6DetectDir, 'orcad.lock'), { force: true })
    rmSync(join(h6DetectDir, 'orca-runtime.json'), { force: true })
    const restartMarkerPath = join(h6DetectDir, 'orca-runtime-restarting.json')
    writeFileSync(
      restartMarkerPath,
      JSON.stringify({ reason: 'relaunch', writtenAt: Date.now(), pid: 999999999 }),
      'utf8'
    )
    assert.equal(detectRunningOrca(h6DetectDir).running, true, 'fresh orca-runtime-restarting.json must report running')
    writeFileSync(
      restartMarkerPath,
      JSON.stringify({ reason: 'relaunch', writtenAt: Date.now() - 120_000, pid: 999999999 }),
      'utf8'
    )
    assert.equal(detectRunningOrca(h6DetectDir).running, false, 'expired restart marker must not report running')
    rmSync(restartMarkerPath, { force: true })

    const livePartDir = writeParticipantOwner(h6DetectDir, process.pid)
    assert.equal(detectRunningOrca(h6DetectDir).running, true, 'alive .profile-state-access participant must report running')
    rmSync(livePartDir, { recursive: true, force: true })
    const deadPartDir = writeParticipantOwner(h6DetectDir, 999999999)
    assert.equal(detectRunningOrca(h6DetectDir).running, false, 'stale .profile-state-access participant must not report running')
    rmSync(deadPartDir, { recursive: true, force: true })

    // (c) Active participant blocks offline DB writes (bots & settings); clean write releases maintenance lock
    const h6WriteHost = makeFakeHost(join(work, 'h6-write-host'), { settings: { theme: 'light' } })
    const h6TplDir = join(work, 'template-repo', 'bots', 'research-bot')
    const h6SettingsBundle = join(work, 'h6-settings.json')
    writeFileSync(
      h6SettingsBundle,
      JSON.stringify({ formatVersion: 1, experimental: true, settings: { theme: 'dark' } }),
      'utf8'
    )
    const activePart = writeParticipantOwner(h6WriteHost.userDataPath, process.pid)
    assert.throws(
      () => applyBotTemplateToProfile(h6WriteHost, h6TplDir, { vars: { papers_dir: '/srv/p' } }, activeDriver),
      /profile state|participant|in use|running/i,
      'applyBotTemplateToProfile must refuse write when an active participant holds .profile-state-access'
    )
    assert.throws(
      () => applySettingsBundleToProfile(h6WriteHost, h6SettingsBundle, {}, activeDriver),
      /profile state|participant|in use|running/i,
      'applySettingsBundleToProfile must refuse write when an active participant holds .profile-state-access'
    )
    rmSync(activePart, { recursive: true, force: true })
    applyBotTemplateToProfile(h6WriteHost, h6TplDir, { vars: { papers_dir: '/srv/p' } }, activeDriver)
    assert.equal(
      existsSync(join(h6WriteHost.userDataPath, '.profile-state-access', 'maintenance')),
      false,
      'maintenance lock must be released after write'
    )

    // (d) Process identity verification before SIGTERM (Linux cmdline & start ticks)
    if (process.platform === 'linux') {
      const runCli = (args, extraEnv = {}) =>
        new Promise((resolveRun) => {
          const proc = spawn(process.execPath, [CLI_SCRIPT, ...args], {
            stdio: ['ignore', 'pipe', 'pipe'],
            env: { ...process.env, ...extraEnv }
          })
          let stdout = ''
          let stderr = ''
          proc.stdout.on('data', (d) => (stdout += d.toString()))
          proc.stderr.on('data', (d) => (stderr += d.toString()))
          proc.once('exit', (code) => resolveRun({ code, stdout, stderr }))
        })

      const h6Vars = join(work, 'h6-vars.json')
      writeFileSync(h6Vars, JSON.stringify({ papers_dir: '/srv/p' }), 'utf8')
      const h6SyncHome = join(work, 'h6-sync-home')
      mkdirSync(h6SyncHome, { recursive: true })

      // Unrelated process (sleep) must NOT receive SIGTERM
      const h6IdHost = makeFakeHost(join(work, 'h6-id-host'))
      const decoySleep = spawn('sleep', ['30'], { stdio: 'ignore' })
      let decoyExited = false
      const decoyExitPromise = new Promise((r) => decoySleep.once('exit', () => { decoyExited = true; r() }))
      writeFileSync(join(h6IdHost.userDataPath, 'orcad.lock'), JSON.stringify({ pid: decoySleep.pid, role: 'orcad' }), 'utf8')
      try {
        const res = await runCli(
          ['apply', h6TplDir, '--vars', h6Vars, '--user-data', h6IdHost.userDataPath, '--stop-orcad'],
          { ORCA_SYNC_HOME: h6SyncHome }
        )
        assert.notEqual(res.code, 0, 'CLI --stop-orcad must reject non-Orca PID')
        assert.match(res.stderr, /identity|cmdline|refus|mismatch|not.*orca/i)
        assert.equal(decoyExited, false, 'unrelated sleep process must NOT be killed')
        assert.equal(isPidAlive(decoySleep.pid), true)
      } finally {
        if (!decoyExited) {
          decoySleep.kill('SIGTERM')
          await decoyExitPromise
        }
      }

      // Mismatched linuxStartTicks must NOT receive SIGTERM
      const h6TicksHost = makeFakeHost(join(work, 'h6-ticks-host'))
      const fakeNode = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], {
        stdio: 'ignore'
      })
      let fakeNodeExited = false
      const fakeNodeExit = new Promise((r) => fakeNode.once('exit', () => { fakeNodeExited = true; r() }))
      writeFileSync(
        join(h6TicksHost.userDataPath, 'orcad.lock'),
        JSON.stringify({
          pid: fakeNode.pid,
          role: 'orcad',
          bootId: readCurrentBootId(),
          linuxStartTicks: '1'
        }),
        'utf8'
      )
      try {
        const res = await runCli(
          ['apply', h6TplDir, '--vars', h6Vars, '--user-data', h6TicksHost.userDataPath, '--stop-orcad'],
          { ORCA_SYNC_HOME: h6SyncHome }
        )
        assert.notEqual(res.code, 0, 'CLI --stop-orcad must reject mismatched linuxStartTicks')
        assert.match(res.stderr, /identity|ticks|start|mismatch|refus/i)
        assert.equal(fakeNodeExited, false, 'process with mismatched start ticks must NOT be killed')
      } finally {
        if (!fakeNodeExited) {
          fakeNode.kill('SIGTERM')
          await fakeNodeExit
        }
      }

      // (e) CLI refuses write when plugin apply.lock is held by an alive process
      const h6LockHost = makeFakeHost(join(work, 'h6-cli-lock-host'))
      const activeLockFile = join(h6SyncHome, 'apply.lock')
      writeFileSync(activeLockFile, JSON.stringify({ pid: process.pid, token: randomUUID() }), 'utf8')
      const lockedRes = await runCli(
        ['apply', h6TplDir, '--vars', h6Vars, '--user-data', h6LockHost.userDataPath],
        { ORCA_SYNC_HOME: h6SyncHome }
      )
      assert.notEqual(lockedRes.code, 0, 'CLI apply must refuse when plugin apply.lock is active')
      assert.match(lockedRes.stderr, /apply\.lock|offline.*apply|lock/i)
      const lockedSettingsRes = await runCli(
        ['apply-settings', h6SettingsBundle, '--experimental-settings', '--user-data', h6LockHost.userDataPath],
        { ORCA_SYNC_HOME: h6SyncHome }
      )
      assert.notEqual(lockedSettingsRes.code, 0, 'CLI apply-settings must refuse when plugin apply.lock is active')
      assert.match(lockedSettingsRes.stderr, /apply\.lock|offline.*apply|lock/i)
      rmSync(activeLockFile, { force: true })
    }

    // (f) worker/main.mjs atomic apply lock prevents concurrent double-spawn & prefers orca-runtime.json PID
    {
      const workerHome = join(work, 'h6-worker-home')
      const workerSyncHome = join(workerHome, '.orca-profile-sync')
      const workerRepo = join(workerHome, 'tpl-repo')
      const workerHost = makeFakeHost(join(work, 'h6-worker-host'))
      mkdirSync(join(workerRepo, 'bots', 'research-bot', 'files'), { recursive: true })
      writeFileSync(join(workerRepo, 'bots', 'research-bot', 'files', 'SOUL.md'), '# W\n', 'utf8')
      writeFileSync(
        join(workerRepo, 'bots', 'research-bot', 'template.json'),
        JSON.stringify({
          formatVersion: 3,
          slug: 'research-bot',
          description: 'Worker test',
          bot: { name: 'Worker Bot', defaultFolder: 'worker-bot', agent: 'claude', avatar: null },
          variables: [],
          requirements: { agents: ['claude'], clis: [], notes: [] },
          tools: [],
          schedules: [],
          hasAvatarFile: false,
          hasMemorySeed: false
        }),
        'utf8'
      )
      const fakeDesktop = spawnFakeOrcaDesktop(work)
      writeFileSync(
        join(workerHost.userDataPath, 'orca-runtime.json'),
        JSON.stringify(fakeDesktop.runtimeRecord),
        'utf8'
      )

      const workerScript = `
        import activate from ${JSON.stringify(join(ROOT_DIR, 'worker', 'main.mjs'))};
        import { readFileSync } from 'node:fs';
        const handlers = new Map();
        const mockOrca = {
          settings: {
            async get(k) {
              await new Promise((r) => setTimeout(r, 80));
              if (k === 'localRepoPath') return ${JSON.stringify(workerRepo)};
              if (k === 'autoRestartOnApply') return false;
              if (k === 'branch') return 'main';
              return '';
            },
            async set() {}
          },
          host: { has: () => false, async call() {} },
          panels: { handle(name, fn) { handlers.set(name, fn); }, post() {} },
          commands: { register() {} }
        };
        await activate(mockOrca);
        const fn = handlers.get('sync.instantiateTemplate');
        const [r1, r2] = await Promise.allSettled([
          fn({ slug: 'research-bot', vars: {}, includeMemorySeed: false, restoreAutomations: false, autoRestart: false }),
          fn({ slug: 'research-bot', vars: {}, includeMemorySeed: false, restoreAutomations: false, autoRestart: false })
        ]);
        let plan = null;
        if (r1.status === 'fulfilled' && r1.value?.planPath) {
          try { plan = JSON.parse(readFileSync(r1.value.planPath, 'utf8')); } catch {}
        }
        console.log(JSON.stringify({
          r1Status: r1.status,
          r2Status: r2.status,
          r2Reason: r2.status === 'rejected' ? String(r2.reason?.message || r2.reason) : null,
          planOrcaPid: plan?.orcaPid ?? null,
          hasLockToken: Boolean(plan?.lockToken)
        }));
      `
      let out
      try {
        out = JSON.parse(
          execFileSync(process.execPath, ['--input-type=module', '-e', workerScript], {
            encoding: 'utf8',
            env: {
              ...process.env,
              HOME: workerHome,
              ORCA_SYNC_HOME: workerSyncHome,
              ORCA_USER_DATA_PATH: workerHost.userDataPath
            }
          }).trim()
        )
      } finally {
        // Clean up any spawned detached offline-apply waiting for fakeDesktop PID
        const lockPath = join(workerSyncHome, 'apply.lock')
        if (existsSync(lockPath)) {
          try {
            const lk = JSON.parse(readFileSync(lockPath, 'utf8'))
            if (lk?.pid && lk.pid !== process.pid && isPidAlive(lk.pid)) {
              process.kill(lk.pid, 'SIGTERM')
              const waitKill = Date.now() + 2000
              while (isPidAlive(lk.pid) && Date.now() < waitKill) {
                await new Promise((r) => setTimeout(r, 20))
              }
            }
          } catch {}
        }
        if (!fakeDesktop.exited) {
          fakeDesktop.proc.kill('SIGTERM')
          await fakeDesktop.exitPromise
        }
      }
      assert.equal(out.r1Status, 'fulfilled', 'first worker instantiate call should succeed')
      assert.equal(out.r2Status, 'rejected', 'concurrent second worker instantiate call must fail atomic lock')
      assert.match(out.r2Reason, /正在等待执行|lock|重复触发/i)
      assert.equal(out.planOrcaPid, fakeDesktop.proc.pid, 'worker plan must prefer verified PID from orca-runtime.json')
    }

    // (g) offline-apply.mjs: own-lock deletion check, pre-write detectRunningOrca recheck, relaunch error listener & receipt failure does not block relaunch
    {
      const offHost = makeFakeHost(join(work, 'h6-off-host'))
      const foreignLockPath = join(work, 'h6-foreign.lock')
      writeFileSync(foreignLockPath, JSON.stringify({ pid: process.pid, token: 'other-owner-token' }), 'utf8')
      const planForeign = join(work, 'h6-foreign-plan.json')
      writeFileSync(
        planForeign,
        JSON.stringify({
          orcaPid: null,
          platform: process.platform,
          relaunch: null,
          initialDelayMs: 0,
          autoQuit: false,
          autoRelaunch: false,
          lockPath: foreignLockPath,
          lockToken: 'my-own-token',
          paths: offHost,
          templateDir: h6TplDir,
          vars: { papers_dir: '/srv/p' },
          targetFolder: 'off-foreign-check',
          targetName: 'Off Foreign Check',
          includeMemorySeed: false,
          restoreAutomations: false,
          receiptPath: join(work, 'h6-foreign-receipt.json')
        }),
        'utf8'
      )
      await assert.rejects(
        () => runOfflineApply(planForeign, { driver: activeDriver, settleMs: 0 }),
        /ownership|lock/i,
        'offline-apply must abort when apply.lock is owned by another token'
      )
      assert.equal(existsSync(foreignLockPath), true, 'offline-apply must NOT delete another owner lock file')
      assert.equal(listLocalBots(offHost, activeDriver).length, 0, 'offline-apply must NOT mutate DB when lock ownership is lost')

      // Pre-write detectRunningOrca recheck refuses write if Orca restarted / is running
      const runningOffHost = makeFakeHost(join(work, 'h6-off-running'))
      writeFileSync(join(runningOffHost.userDataPath, 'orca-runtime.json'), JSON.stringify({ pid: process.pid }), 'utf8')
      const planRunning = join(work, 'h6-running-plan.json')
      writeFileSync(
        planRunning,
        JSON.stringify({
          orcaPid: null,
          platform: process.platform,
          relaunch: null,
          initialDelayMs: 0,
          autoQuit: false,
          autoRelaunch: false,
          paths: runningOffHost,
          templateDir: h6TplDir,
          vars: { papers_dir: '/srv/p' },
          targetFolder: 'off-running-check',
          targetName: 'Off Running Check',
          includeMemorySeed: false,
          restoreAutomations: false,
          receiptPath: join(work, 'h6-running-receipt.json')
        }),
        'utf8'
      )
      await assert.rejects(
        () => runOfflineApply(planRunning, { driver: activeDriver, settleMs: 0 }),
        /still running|running|restarting|participant/i,
        'offline-apply must re-check detectRunningOrca before writing DB'
      )

      // Receipt write failure must NOT block relaunch, and missing relaunch binary must not cause unhandled spawn error
      const relaunchMarker = join(work, 'h6-relaunched.txt')
      const relaunchScript = join(work, 'h6-relaunch.sh')
      writeFileSync(relaunchScript, `#!/bin/sh\necho ok > ${JSON.stringify(relaunchMarker)}\n`, 'utf8')
      chmodSync(relaunchScript, 0o755)
      const dirAsReceipt = join(work, 'h6-dir-as-receipt')
      mkdirSync(dirAsReceipt, { recursive: true }) // writing a file to an existing directory throws EISDIR
      const planRelaunch = join(work, 'h6-relaunch-plan.json')
      const relaunchHost = makeFakeHost(join(work, 'h6-relaunch-host'))
      writeFileSync(
        planRelaunch,
        JSON.stringify({
          orcaPid: 999999999, // already exited -> didQuit = true
          platform: process.platform,
          relaunch: { command: relaunchScript, args: [] },
          initialDelayMs: 0,
          autoQuit: false,
          autoRelaunch: true,
          paths: relaunchHost,
          templateDir: join(work, 'does-not-exist-tpl'), // force error path
          vars: {},
          receiptPath: dirAsReceipt
        }),
        'utf8'
      )
      await assert.rejects(() => runOfflineApply(planRelaunch, { driver: activeDriver, settleMs: 0 }))
      // Wait briefly for detached relaunchScript to write marker
      const waitDeadline = Date.now() + 3000
      while (!existsSync(relaunchMarker) && Date.now() < waitDeadline) {
        await new Promise((r) => setTimeout(r, 50))
      }
      assert.equal(existsSync(relaunchMarker), true, 'receipt write failure must NOT prevent Orca relaunch')

      // Missing relaunch binary must emit handled error instead of crashing process
      const planBadBin = join(work, 'h6-bad-bin-plan.json')
      writeFileSync(
        planBadBin,
        JSON.stringify({
          orcaPid: 999999999,
          platform: process.platform,
          relaunch: { command: join(work, 'definitely-missing-orca-bin'), args: [] },
          initialDelayMs: 0,
          autoQuit: false,
          autoRelaunch: true,
          paths: relaunchHost,
          templateDir: h6TplDir,
          vars: { papers_dir: '/srv/p' },
          targetFolder: 'off-bad-relaunch',
          targetName: 'Off Bad Relaunch',
          includeMemorySeed: false,
          restoreAutomations: false,
          receiptPath: join(work, 'h6-bad-bin-receipt.json')
        }),
        'utf8'
      )
      await runOfflineApply(planBadBin, { driver: activeDriver, settleMs: 0 })
      await new Promise((r) => setTimeout(r, 100))
    }

    console.log('✓ Test 13 passed: H6 lock protocol, process identity, atomic worker/CLI locks & offline-apply safety')
  }

  // 14. Regression (M2): BotSchema validation, case-insensitive name uniqueness, explicit update flag, avatar/bot.json, ProjectGroup & Automation override
  {
    const makeValidPngBuffer = makeTestPng

    const writeM2Template = (dir, overrides = {}, avatarBuf = null) => {
      mkdirSync(join(dir, 'files'), { recursive: true })
      writeFileSync(join(dir, 'files', 'SOUL.md'), '# M2 Bot\n', 'utf8')
      if (avatarBuf !== null) {
        writeFileSync(join(dir, 'avatar.png'), avatarBuf)
      }
      const tpl = {
        formatVersion: 3,
        slug: overrides.slug ?? 'm2-bot',
        description: 'M2 contract test',
        bot: {
          name: 'M2 Bot',
          defaultFolder: overrides.slug ?? 'm2-bot',
          agent: 'claude',
          avatar: null,
          ...(overrides.bot ?? {})
        },
        variables: [],
        requirements: { agents: [overrides.bot?.agent ?? 'claude'], clis: [], notes: [] },
        tools: [],
        schedules: overrides.schedules ?? [],
        hasAvatarFile: avatarBuf !== null,
        hasMemorySeed: false
      }
      writeFileSync(join(dir, 'template.json'), JSON.stringify(tpl, null, 2) + '\n', 'utf8')
    }

    // (a) Agent enum, name length/control chars, sidebarOrder
    const badAgentTpl = join(work, 'm2-bad-agent')
    writeM2Template(badAgentTpl, { slug: 'bad-agent', bot: { agent: 'not-a-real-agent' } })
    assert.equal(validateBotTemplate(badAgentTpl).ok, false, 'unknown agent must fail validateBotTemplate')

    const validNewAgentTpl = join(work, 'm2-valid-cursor')
    writeM2Template(validNewAgentTpl, { slug: 'valid-cursor', bot: { agent: 'cursor', sidebarOrder: 0 } })
    assert.equal(validateBotTemplate(validNewAgentTpl).ok, true, 'valid Orca agent "cursor" with sidebarOrder 0 must pass')

    const longNameTpl = join(work, 'm2-long-name')
    writeM2Template(longNameTpl, { slug: 'long-name', bot: { name: 'A'.repeat(65) } })
    assert.equal(validateBotTemplate(longNameTpl).ok, false, 'bot name > 64 chars must fail validation')

    const ctrlNameTpl = join(work, 'm2-ctrl-name')
    writeM2Template(ctrlNameTpl, { slug: 'ctrl-name', bot: { name: 'Bad\u0007Bot' } })
    assert.equal(validateBotTemplate(ctrlNameTpl).ok, false, 'bot name with control characters must fail validation')

    const badOrderTpl = join(work, 'm2-bad-order')
    writeM2Template(badOrderTpl, { slug: 'bad-order', bot: { sidebarOrder: -1 } })
    assert.equal(validateBotTemplate(badOrderTpl).ok, false, 'negative sidebarOrder must fail validation')

    const floatOrderTpl = join(work, 'm2-float-order')
    writeM2Template(floatOrderTpl, { slug: 'float-order', bot: { sidebarOrder: 1.5 } })
    assert.equal(validateBotTemplate(floatOrderTpl).ok, false, 'non-integer sidebarOrder must fail validation')

    // (b) avatar.png: non-PNG and > 2MB rejected; valid PNG accepted
    const badPngTpl = join(work, 'm2-bad-png')
    writeM2Template(badPngTpl, { slug: 'bad-png' }, Buffer.from('NOT A PNG FILE'))
    assert.equal(validateBotTemplate(badPngTpl).ok, false, 'non-PNG avatar.png must fail validation')

    const bigPngTpl = join(work, 'm2-big-png')
    const oversizedPng = Buffer.concat([makeValidPngBuffer(512, 512), Buffer.alloc(2 * 1024 * 1024)])
    writeM2Template(bigPngTpl, { slug: 'big-png' }, oversizedPng)
    assert.equal(validateBotTemplate(bigPngTpl).ok, false, 'avatar.png > 2 MB must fail validation')

    const goodAvatarTpl = join(work, 'm2-good-avatar')
    writeM2Template(
      goodAvatarTpl,
      {
        slug: 'alpha-bot',
        bot: {
          name: 'Alpha Bot',
          defaultFolder: 'alpha-bot',
          agent: 'claude',
          avatar: 'upload:0123456789abcdef',
          avatarColor: '#aabbcc',
          avatarOutfit: 'hoodie'
        },
        schedules: [
          {
            name: 'Morning Check',
            prompt: 'Run check',
            rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0',
            timezone: 'UTC',
            agentId: 'claude',
            launchPreferences: { model: 'claude-sonnet-4-6' },
            extraAgentArgs: '--effort high'
          }
        ]
      },
      makeValidPngBuffer(512, 512)
    )
    assert.equal(validateBotTemplate(goodAvatarTpl).ok, true, 'valid PNG avatar <= 2MB must pass validation')

    // (c) ProjectGroup: must NOT reuse remote group with connectionId; writes Orca fields
    const m2Host = makeFakeHost(join(work, 'm2-host'))
    activeDriver.writeDocuments(m2Host.dbPath, {
      projectGroups: [
        {
          id: 'remote-group-1',
          name: 'Remote Bots',
          parentPath: m2Host.botsRoot,
          connectionId: 'ssh-conn-1',
          parentGroupId: null,
          createdFrom: 'manual',
          tabOrder: 0,
          isCollapsed: false,
          color: null,
          createdAt: 1000,
          updatedAt: 1000
        }
      ]
    })

    // Invalid --agent override must fail apply
    assert.throws(
      () => applyBotTemplateToProfile(m2Host, goodAvatarTpl, { targetAgent: 'invalid-agent' }, activeDriver),
      /agent/i
    )

    // Create first bot with --agent override (claude -> codex) and restoreAutomations
    const createdM2 = applyBotTemplateToProfile(
      m2Host,
      goodAvatarTpl,
      { targetAgent: 'codex', restoreAutomations: true },
      activeDriver
    )
    assert.equal(createdM2.action, 'create')
    const snapM2 = activeDriver.readDocuments(m2Host.dbPath, ['bots', 'projectGroups', 'folderWorkspaces', 'automations'])
    assert.equal(snapM2.values.projectGroups.length, 2, 'must NOT reuse remote ProjectGroup that has connectionId')
    const localBotsGroup = snapM2.values.projectGroups.find((g) => g.id !== 'remote-group-1')
    assert.ok(localBotsGroup)
    assert.equal(localBotsGroup.connectionId, null)
    assert.equal(localBotsGroup.parentGroupId, null)
    assert.equal(localBotsGroup.createdFrom, 'manual')
    assert.equal(typeof localBotsGroup.tabOrder, 'number')
    assert.equal('parentHostId' in localBotsGroup, false, 'must not write nonexistent parentHostId')
    assert.equal('isHidden' in localBotsGroup, false, 'must not write nonexistent isHidden')
    assert.equal('sortOrder' in localBotsGroup, false, 'must not write nonexistent sortOrder')

    // Restored automation on --agent override must follow new agent, drop incompatible launchPreferences/extraAgentArgs, and include runsIn/resultsTo
    const restoredAuto = snapM2.values.automations[0]
    assert.equal(restoredAuto.agentId, 'codex', 'restored schedule agentId must follow --agent override')
    assert.equal('launchPreferences' in restoredAuto, false, 'incompatible launchPreferences must be cleared on --agent override')
    assert.equal('extraAgentArgs' in restoredAuto, false, 'incompatible extraAgentArgs must be cleared on --agent override')
    assert.equal(restoredAuto.bot.botId, createdM2.botId)
    assert.equal(restoredAuto.bot.runsIn, 'new')
    assert.equal(restoredAuto.bot.resultsTo, 'chat')

    // (d) Case-insensitive Bot name uniqueness check on create
    assert.throws(
      () =>
        applyBotTemplateToProfile(
          m2Host,
          goodAvatarTpl,
          { targetFolder: 'alpha-bot-2', targetName: '  alpha BOT  ' },
          activeDriver
        ),
      /--name/i,
      'creating duplicate case-insensitive Bot name must throw and suggest --name'
    )

    // (e) Explicit update flag required to overwrite existing folder; preserves avatarRevisionEpoch and writes full bot.json avatar fields
    const existingEpoch = randomUUID()
    const patchedBots = snapM2.values.bots.map((b) =>
      b.id === createdM2.botId
        ? { ...b, avatarRevision: 4, avatarRevisionEpoch: existingEpoch, generatedOverMascot: 'mascot:A1' }
        : b
    )
    activeDriver.writeDocuments(m2Host.dbPath, { bots: patchedBots })

    // Without allowUpdate -> must throw and leave SOUL.md untouched
    writeFileSync(join(m2Host.botsRoot, 'alpha-bot', 'SOUL.md'), '# Keep Original\n', 'utf8')
    assert.throws(
      () => applyBotTemplateToProfile(m2Host, goodAvatarTpl, {}, activeDriver),
      /--update|allowUpdate|already exists/i,
      'updating existing folder without explicit allowUpdate/--update must fail'
    )
    assert.equal(readFileSync(join(m2Host.botsRoot, 'alpha-bot', 'SOUL.md'), 'utf8'), '# Keep Original\n')

    // With allowUpdate: true -> succeeds, preserves avatarRevisionEpoch, and writes Orca avatar fields in bot.json
    const updatedM2 = applyBotTemplateToProfile(m2Host, goodAvatarTpl, { allowUpdate: true }, activeDriver)
    assert.equal(updatedM2.action, 'update')
    const botJsonAfter = JSON.parse(readFileSync(join(m2Host.botsRoot, 'alpha-bot', 'bot.json'), 'utf8'))
    assert.equal(botJsonAfter.avatarColor, '#aabbcc')
    assert.equal(botJsonAfter.avatarOutfit, 'hoodie')
    assert.equal(botJsonAfter.avatarRevision, 4)
    assert.equal(botJsonAfter.avatarRevisionEpoch, existingEpoch, 'update must preserve existing avatarRevisionEpoch')
    assert.equal(botJsonAfter.generatedOverMascot, 'mascot:A1')
    const snapM2After = activeDriver.readDocuments(m2Host.dbPath, ['bots'])
    assert.equal(snapM2After.values.bots[0].avatarRevisionEpoch, existingEpoch)

    // CLI without --update must refuse existing folder; CLI with --update succeeds
    if (HAS_NODE_SQLITE) {
      const m2SyncHome = join(work, 'm2-sync-home')
      mkdirSync(m2SyncHome, { recursive: true })
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [CLI_SCRIPT, 'apply', goodAvatarTpl, '--user-data', m2Host.userDataPath],
            { stdio: 'pipe', env: { ...process.env, ORCA_SYNC_HOME: m2SyncHome } }
          ),
        /--update|already exists/i
      )
      const cliUpdOut = JSON.parse(
        execFileSync(
          process.execPath,
          [CLI_SCRIPT, 'apply', goodAvatarTpl, '--update', '--user-data', m2Host.userDataPath, '--json'],
          { encoding: 'utf8', env: { ...process.env, ORCA_SYNC_HOME: m2SyncHome } }
        )
      )
      assert.equal(cliUpdOut.action, 'update')
    }
    console.log('✓ Test 14 passed: M2 BotSchema, unique name, explicit --update, avatar/bot.json, ProjectGroup & Automation')
  }

  // 15. Regression (M3): panel stable/short keys, raw localRepoPathSetting preservation, rescan var sync & live target-folder badge/overwrite state
  {
    // (a) worker SyncOverview distinguishes localRepoPath (expanded) vs localRepoPathSetting (raw '' or '~/...') and preserves raw setting on save
    const m3Home = join(work, 'm3-home')
    const m3Host = makeFakeHost(join(work, 'm3-host'))
    mkdirSync(m3Home, { recursive: true })
    const m3WorkerCheck = `
      import activate from ${JSON.stringify(join(ROOT_DIR, 'worker', 'main.mjs'))};
      const store = { repoUrl: '', branch: 'main', localRepoPath: '', autoRestartOnApply: true };
      const handlers = new Map();
      const mockOrca = {
        settings: {
          async get(k) { return store[k]; },
          async set(k, v) { store[k] = v; }
        },
        host: { has: () => false, async call() {} },
        panels: { handle(name, fn) { handlers.set(name, fn); }, post() {} },
        commands: { register() {} }
      };
      await activate(mockOrca);
      const ovEmpty = await handlers.get('sync.overview')({});
      await handlers.get('sync.saveRepoConfig')({
        repoUrl: 'https://example.com/org/bots.git',
        branch: 'main',
        localRepoPath: ovEmpty.localRepoPathSetting
      });
      const savedEmpty = store.localRepoPath;

      store.localRepoPath = '~/custom-bots';
      const ovTilde = await handlers.get('sync.overview')({});
      await handlers.get('sync.saveRepoConfig')({
        repoUrl: 'https://example.com/org/bots.git',
        branch: 'release',
        localRepoPath: ovTilde.localRepoPathSetting
      });
      const savedTilde = store.localRepoPath;
      console.log(JSON.stringify({
        emptyExpanded: ovEmpty.localRepoPath,
        emptySetting: ovEmpty.localRepoPathSetting,
        savedEmpty,
        tildeExpanded: ovTilde.localRepoPath,
        tildeSetting: ovTilde.localRepoPathSetting,
        savedTilde
      }));
    `
    const m3Out = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', m3WorkerCheck], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: m3Home,
          ORCA_SYNC_HOME: join(m3Home, '.orca-profile-sync'),
          ORCA_USER_DATA_PATH: m3Host.userDataPath
        }
      }).trim()
    )
    assert.equal(m3Out.emptySetting, '', 'SyncOverview.localRepoPathSetting must preserve empty string')
    assert.equal(m3Out.emptyExpanded, join(m3Home, '.orca-profile-sync', 'repo'))
    assert.equal(m3Out.savedEmpty, '', 'saving repo config must write back raw empty localRepoPath')
    assert.equal(m3Out.tildeSetting, '~/custom-bots', 'SyncOverview.localRepoPathSetting must preserve ~/ shorthand')
    assert.equal(m3Out.tildeExpanded, join(m3Home, 'custom-bots'))
    assert.equal(m3Out.savedTilde, '~/custom-bots', 'saving repo config must write back raw ~/ shorthand')

    // (b) src/panel.tsx must use stable, unique, short indexed keys & raw localRepoPathSetting & live targetFolder check
    const panelSrc = readFileSync(join(ROOT_DIR, 'src', 'panel.tsx'), 'utf8')
    assert.equal(/key=\{(?:err|warn|note)\}/.test(panelSrc), false, 'panel.tsx must not use raw message text as key')
    assert.equal(/key=\{`\$\{item\.file\}:/.test(panelSrc), false, 'panel.tsx must not use file+reason/match text as key')
    assert.ok(panelSrc.includes('data.localRepoPathSetting'), 'panel.tsx must populate draft from localRepoPathSetting')
    assert.equal(panelSrc.includes('selectedTpl.existsLocally'), false, 'panel.tsx must check target existence from live targetFolderDraft, not static selectedTpl.existsLocally')

    // (c) Rescan variable synchronization & live target folder state
    const prevTpl = {
      slug: 'research-bot',
      defaultFolder: 'research-bot',
      name: 'Research Bot',
      variables: [
        { key: 'papers_dir', default: '~/papers' },
        { key: 'topic', default: 'general' },
        { key: 'removed_var', default: 'old' }
      ]
    }
    const nextTpl = {
      slug: 'research-bot',
      defaultFolder: 'research-bot',
      name: 'Research Bot',
      variables: [
        { key: 'papers_dir', default: '~/new-papers' }, // user customized -> keep custom
        { key: 'topic', default: 'systems' }, // user left at prev default -> sync to new default
        { key: 'new_var', default: 'default-val' } // newly added -> populate default
      ]
    }
    const syncedVars = syncTemplateVarsOnRescan(prevTpl, nextTpl, {
      papers_dir: '/srv/my-custom-papers',
      topic: 'general',
      removed_var: 'old'
    })
    assert.deepEqual(syncedVars, {
      papers_dir: '/srv/my-custom-papers',
      topic: 'systems',
      new_var: 'default-val'
    })

    const localBots = [{ folder: 'existing-bot' }]
    assert.deepEqual(resolveTargetFolderState('', 'research-bot', localBots), {
      effectiveFolder: 'research-bot',
      existsLocally: false
    })
    assert.deepEqual(resolveTargetFolderState('existing-bot', 'research-bot', localBots), {
      effectiveFolder: 'existing-bot',
      existsLocally: true
    })
    assert.deepEqual(resolveTargetFolderState('brand-new-bot', 'existing-bot', localBots), {
      effectiveFolder: 'brand-new-bot',
      existsLocally: false
    })

    console.log('✓ Test 15 passed: M3 panel stable keys, localRepoPathSetting preservation & live rescan/target state')
  }

  // 16. Regression (M5): strict UTF-8 copyTreeRendered, writeDocuments missing-DB/revision guards & Windows reserved folder names
  {
    // (a) copyTreeRendered preserves invalid-UTF8 bytes (without NUL) and unchanged UTF-8 bytes verbatim
    const m5TplDir = join(work, 'm5-utf8-tpl')
    mkdirSync(join(m5TplDir, 'files', 'skills', 'bin'), { recursive: true })
    writeFileSync(join(m5TplDir, 'files', 'SOUL.md'), '# Greeting: {{greeting}}\n', 'utf8')
    const rawNonUtf8 = Buffer.from([0x80, 0xff, 0xfe, 0xc3, 0x28, 0x41, 0x42, 0x0a])
    const rawBomCrlf = Buffer.from([0xef, 0xbb, 0xbf, 0x68, 0x65, 0x6c, 0x6c, 0x6f, 0x0d, 0x0a])
    writeFileSync(join(m5TplDir, 'files', 'skills', 'bin', 'opaque.dat'), rawNonUtf8)
    writeFileSync(join(m5TplDir, 'files', 'skills', 'bin', 'bom-crlf.txt'), rawBomCrlf)
    writeFileSync(
      join(m5TplDir, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'm5-utf8-bot',
        description: 'M5 UTF-8 safety test',
        bot: { name: 'M5 UTF8 Bot', defaultFolder: 'm5-utf8-bot', agent: 'claude', avatar: null },
        variables: [{ key: 'greeting', description: 'Greeting', required: true }],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )
    const m5Host = makeFakeHost(join(work, 'm5-host'))
    applyBotTemplateToProfile(m5Host, m5TplDir, { vars: { greeting: 'hi' } }, activeDriver)
    assert.equal(readFileSync(join(m5Host.botsRoot, 'm5-utf8-bot', 'SOUL.md'), 'utf8'), '# Greeting: hi\n')
    assert.deepEqual(
      readFileSync(join(m5Host.botsRoot, 'm5-utf8-bot', 'skills', 'bin', 'opaque.dat')),
      rawNonUtf8,
      'invalid UTF-8 file without NUL bytes must be copied byte-for-byte without U+FFFD corruption'
    )
    assert.deepEqual(
      readFileSync(join(m5Host.botsRoot, 'm5-utf8-bot', 'skills', 'bin', 'bom-crlf.txt')),
      rawBomCrlf,
      'unchanged UTF-8 file with BOM/CRLF must be copied byte-for-byte'
    )

    // (b) nodeSqliteDriver.writeDocuments: missing DB must error without creating 0-byte file; corrupt revision rejected
    if (HAS_NODE_SQLITE) {
      const missingDir = join(work, 'm5-missing-db-dir')
      mkdirSync(missingDir, { recursive: true })
      const missingDb = join(missingDir, 'profile-state.db')
      assert.throws(
        () => nodeSqliteDriver.writeDocuments(missingDb, { bots: [] }),
        /not found|does not exist/i,
        'writeDocuments must reject missing DB with clear error'
      )
      assert.equal(existsSync(missingDb), false, 'writeDocuments must NOT create an empty DB file when missing')

      const corruptRevDb = join(work, 'm5-corrupt-rev.db')
      initProfileDb(corruptRevDb, { bots: [] })
      const { DatabaseSync } = process.getBuiltinModule('node:sqlite')
      for (const badRev of ['not-a-number', '-1', '10abc', '9007199254740991']) {
        const db = new DatabaseSync(corruptRevDb)
        try {
          db.prepare("UPDATE profile_state_meta SET value = ? WHERE key = 'revision'").run(badRev)
        } finally {
          db.close()
        }
        assert.throws(
          () => nodeSqliteDriver.writeDocuments(corruptRevDb, { bots: [] }),
          /revision/i,
          `writeDocuments must reject corrupt revision "${badRev}"`
        )
      }
    }

    // (c) VALID_BOT_FOLDER rejects Windows reserved device names while keeping valid prefixed/suffixed names
    for (const reserved of ['con', 'prn', 'aux', 'nul', 'com1', 'com5', 'com9', 'lpt1', 'lpt9']) {
      assert.equal(VALID_BOT_FOLDER.test(reserved), false, `VALID_BOT_FOLDER must reject Windows reserved name "${reserved}"`)
    }
    for (const allowed of ['con-bot', 'console', 'aux-helper', 'com10', 'lpt10', 'my-nul']) {
      assert.equal(VALID_BOT_FOLDER.test(allowed), true, `VALID_BOT_FOLDER must allow "${allowed}"`)
    }
    assert.throws(
      () => applyBotTemplateToProfile(m5Host, m5TplDir, { vars: { greeting: 'hi' }, targetFolder: 'nul', targetName: 'Nul Test' }, activeDriver),
      /Invalid target bot folder/i
    )
    console.log('✓ Test 16 passed: M5 strict UTF-8 copy, writeDocuments missing-DB/revision guards & Windows reserved names')
  }

  // 17. Regression (F1): maintenance lock acquired BEFORE snapshot read; interleaved writers & revision conflict blocked
  if (HAS_NODE_SQLITE) {
    const f1TplA = join(work, 'f1-tpl-a')
    mkdirSync(join(f1TplA, 'files'), { recursive: true })
    writeFileSync(join(f1TplA, 'files', 'SOUL.md'), '# Bot A\n', 'utf8')
    writeFileSync(
      join(f1TplA, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'f1-bot-a',
        description: 'F1 test bot A',
        bot: { name: 'F1 Bot A', defaultFolder: 'f1-bot-a', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    // (a) Bot apply holds maintenance lock during readDocuments so a compliant concurrent writer cannot interleave
    const f1BotHost = makeFakeHost(join(work, 'f1-bot-host'))
    let botLockHeldDuringRead = false
    let concurrentBotLockBlocked = false
    const f1BotSpyDriver = {
      readDocuments(dbPath, domains) {
        botLockHeldDuringRead = existsSync(join(f1BotHost.userDataPath, '.profile-state-access', 'maintenance'))
        try {
          const second = acquireProfileStateMaintenanceLock(f1BotHost.userDataPath)
          second.release()
        } catch {
          concurrentBotLockBlocked = true
        }
        return activeDriver.readDocuments(dbPath, domains)
      },
      writeDocuments: activeDriver.writeDocuments
    }
    applyBotTemplateToProfile(f1BotHost, f1TplA, {}, f1BotSpyDriver)
    assert.equal(botLockHeldDuringRead, true, 'maintenance lock must be acquired BEFORE bot readProfileSnapshot')
    assert.equal(concurrentBotLockBlocked, true, 'compliant second writer must be blocked from acquiring lock during read-modify-write')
    assert.equal(existsSync(join(f1BotHost.userDataPath, '.profile-state-access', 'maintenance')), false)

    // (b) Settings apply holds maintenance lock during readDocuments
    const f1SetHost = makeFakeHost(join(work, 'f1-set-host'), { settings: { theme: 'light', branchPrefix: 'old/' } })
    const f1SetBundle = join(work, 'f1-set-bundle.json')
    writeFileSync(f1SetBundle, JSON.stringify({ formatVersion: 1, experimental: true, settings: { theme: 'dark' } }), 'utf8')
    let setLockHeldDuringRead = false
    let concurrentSetLockBlocked = false
    const f1SetSpyDriver = {
      readDocuments(dbPath, domains) {
        setLockHeldDuringRead = existsSync(join(f1SetHost.userDataPath, '.profile-state-access', 'maintenance'))
        try {
          const second = acquireProfileStateMaintenanceLock(f1SetHost.userDataPath)
          second.release()
        } catch {
          concurrentSetLockBlocked = true
        }
        return activeDriver.readDocuments(dbPath, domains)
      },
      writeDocuments: activeDriver.writeDocuments
    }
    applySettingsBundleToProfile(f1SetHost, f1SetBundle, {}, f1SetSpyDriver)
    assert.equal(setLockHeldDuringRead, true, 'maintenance lock must be acquired BEFORE settings readProfileSnapshot')
    assert.equal(concurrentSetLockBlocked, true, 'compliant second settings writer must be blocked during read-modify-write')
    assert.equal(existsSync(join(f1SetHost.userDataPath, '.profile-state-access', 'maintenance')), false)

    // (c) Defense-in-depth expectedRevision blocks stale overwrite even if an uncooperative process bumped DB revision
    const f1RevHost = makeFakeHost(join(work, 'f1-rev-host'), { settings: { theme: 'light' } })
    const uncooperativeBotDriver = {
      readDocuments(dbPath, domains) {
        const snap = activeDriver.readDocuments(dbPath, domains)
        // Simulate an uncooperative external commit bumping revision right after read
        activeDriver.writeDocuments(dbPath, {
          bots: [
            {
              id: 'external-bot-1',
              name: 'External Bot',
              hostId: 'local',
              folder: 'external-bot',
              folderWorkspaceId: 'fw-ext-1',
              agent: 'claude',
              avatar: null,
              paused: false,
              notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
              members: [],
              slack: null,
              linear: null,
              github: null,
              chatSessionId: null,
              createdAt: 1,
              updatedAt: 1
            }
          ]
        })
        return snap
      },
      writeDocuments: activeDriver.writeDocuments
    }
    assert.throws(
      () => applyBotTemplateToProfile(f1RevHost, f1TplA, {}, uncooperativeBotDriver),
      /revision changed concurrently/i,
      'stale snapshot must not overwrite externally committed bot'
    )
    assert.equal(listLocalBots(f1RevHost, activeDriver)[0]?.folder, 'external-bot', 'externally committed bot must survive')

    const uncooperativeSettingsDriver = {
      readDocuments(dbPath, domains) {
        const snap = activeDriver.readDocuments(dbPath, domains)
        activeDriver.writeDocuments(dbPath, { settings: { theme: 'light', branchPrefix: 'keep-me/' } })
        return snap
      },
      writeDocuments: activeDriver.writeDocuments
    }
    assert.throws(
      () => applySettingsBundleToProfile(f1RevHost, f1SetBundle, {}, uncooperativeSettingsDriver),
      /revision changed concurrently/i,
      'stale snapshot must not overwrite externally committed settings'
    )
    assert.equal(activeDriver.readDocuments(f1RevHost.dbPath, ['settings']).values.settings.branchPrefix, 'keep-me/')

    // (d) dryRun must NOT acquire maintenance lock
    let dryLockHeld = false
    const drySpyDriver = {
      readDocuments(dbPath, domains) {
        dryLockHeld = existsSync(join(f1BotHost.userDataPath, '.profile-state-access', 'maintenance'))
        return activeDriver.readDocuments(dbPath, domains)
      },
      writeDocuments: activeDriver.writeDocuments
    }
    applyBotTemplateToProfile(f1BotHost, f1TplA, { dryRun: true }, drySpyDriver)
    assert.equal(dryLockHeld, false, 'dryRun must not acquire maintenance lock')
    console.log('✓ Test 17 passed: F1 maintenance lock covers read-modify-write & blocks interleaved/stale writes')
  }

  // 18. Regression (F2): cross-process apply.lock race, corrupt/reused-PID handling, CLI lock ownership & helper abort on ownership loss
  if (HAS_NODE_SQLITE) {
    const f2Dir = join(work, 'f2-race')
    mkdirSync(f2Dir, { recursive: true })
    const raceLockPath = join(f2Dir, 'apply.lock')

    // (a) True multi-process race: 6 independent Node processes race to acquire apply.lock simultaneously
    // Winner stays alive holding the lock until the parent reaps it after all 6 report their outcome.
    const raceScript = `
      import { acquireApplyLockAtomic } from ${JSON.stringify(join(ROOT_DIR, 'skills', 'orca-migrate', 'scripts', 'orca-store.mjs'))};
      const lockPath = process.argv[1];
      const goAt = Number(process.argv[2]);
      while (Date.now() < goAt) {}
      try {
        const res = acquireApplyLockAtomic(lockPath, { source: 'race-worker' });
        process.stdout.write(JSON.stringify({ ok: true, token: res.token, pid: process.pid }) + '\\n');
        process.on('SIGTERM', () => process.exit(0));
        setInterval(() => {}, 1000);
      } catch (e) {
        process.stdout.write(JSON.stringify({ ok: false, code: e?.code ?? null, msg: e instanceof Error ? e.message : String(e) }) + '\\n');
      }
    `
    const runRace = async () => {
      const goAt = Date.now() + 250
      const children = []
      const promises = Array.from({ length: 6 }, () =>
        new Promise((resolveProc) => {
          const p = spawn(process.execPath, ['--input-type=module', '-e', raceScript, raceLockPath, String(goAt)], {
            stdio: ['ignore', 'pipe', 'pipe']
          })
          children.push(p)
          let out = ''
          let settled = false
          const finish = () => {
            if (settled) return
            settled = true
            try {
              resolveProc(JSON.parse(out.trim().split('\n')[0]))
            } catch {
              resolveProc({ ok: false, raw: out })
            }
          }
          p.stdout.on('data', (d) => {
            out += d.toString()
            if (out.includes('\n')) {
              finish()
            }
          })
          p.once('exit', finish)
        })
      )
      const results = await Promise.all(promises)
      return {
        results,
        async cleanup() {
          await Promise.all(
            children.map(
              (p) =>
                new Promise((resolveKill) => {
                  if (p.exitCode !== null || p.killed) {
                    resolveKill()
                    return
                  }
                  p.once('exit', resolveKill)
                  try {
                    p.kill('SIGTERM')
                  } catch {
                    resolveKill()
                  }
                })
            )
          )
        }
      }
    }

    // Race from absent lock
    const raceFresh = await runRace()
    try {
      const winnersFresh = raceFresh.results.filter((r) => r.ok)
      assert.equal(winnersFresh.length, 1, `exactly 1 process must win fresh lock race, got ${winnersFresh.length}`)
      assert.equal(raceFresh.results.filter((r) => !r.ok && r.code === 'APPLY_LOCK_ACTIVE').length, 5)
      const lockContent = JSON.parse(readFileSync(raceLockPath, 'utf8'))
      assert.equal(lockContent.token, winnersFresh[0].token)
      assert.equal(releaseApplyLockOwned(raceLockPath, { token: winnersFresh[0].token }), true)
    } finally {
      await raceFresh.cleanup()
    }

    // Race from stale dead-PID lock
    writeFileSync(raceLockPath, JSON.stringify({ pid: 999999999, token: randomUUID() }), 'utf8')
    const raceStale = await runRace()
    try {
      const winnersStale = raceStale.results.filter((r) => r.ok)
      assert.equal(winnersStale.length, 1, `exactly 1 process must win stale lock reclaim race, got ${winnersStale.length}`)
      assert.equal(raceStale.results.filter((r) => !r.ok && r.code === 'APPLY_LOCK_ACTIVE').length, 5)
      assert.equal(releaseApplyLockOwned(raceLockPath, { token: winnersStale[0].token }), true)
    } finally {
      await raceStale.cleanup()
    }

    // (b) Recent empty/corrupt lock file must NOT be treated as stale or deleted
    const corruptLockPath = join(f2Dir, 'corrupt.lock')
    writeFileSync(corruptLockPath, '', 'utf8')
    const corruptCheck = checkActiveApplyLock(corruptLockPath, { cleanStale: true })
    assert.ok(corruptCheck && corruptCheck.unverifiable === true, 'recent empty/corrupt lock must be treated as active/unverifiable')
    assert.equal(existsSync(corruptLockPath), true, 'recent corrupt lock must not be deleted')
    assert.throws(
      () => acquireApplyLockAtomic(corruptLockPath),
      (e) => e?.code === 'APPLY_LOCK_ACTIVE',
      'acquireApplyLockAtomic must not overwrite recent corrupt lock'
    )
    rmSync(corruptLockPath, { force: true })

    // (c) Stale PID-reused lock (same bootId, live PID, mismatched linux-start-ticks) IS reclaimed
    if (process.platform === 'linux') {
      const reusedLockPath = join(f2Dir, 'reused.lock')
      writeFileSync(
        reusedLockPath,
        JSON.stringify({
          token: randomUUID(),
          pid: process.pid,
          host: hostname(),
          platform: process.platform,
          pidNamespace: readCurrentPidNs(),
          bootId: readCurrentBootId(),
          processStartIdentity: 'linux-start-ticks:1'
        }),
        'utf8'
      )
      const reclaimed = acquireApplyLockAtomic(reusedLockPath)
      assert.ok(reclaimed.token)
      assert.equal(releaseApplyLockOwned(reusedLockPath, { token: reclaimed.token }), true)
    }

    // (d) CLI holds apply.lock during --stop-orcad wait, blocking concurrent CLI apply, then releases
    const f2CliHost = makeFakeHost(join(work, 'f2-cli-host'))
    const f2CliSyncHome = join(work, 'f2-cli-sync-home')
    mkdirSync(f2CliSyncHome, { recursive: true })
    const f2Tpl = join(work, 'f1-tpl-a')
    const slowOrcad = spawnFakeOrcad(work, { exitDelayMs: 600 })
    writeFileSync(join(f2CliHost.userDataPath, 'orcad.lock'), JSON.stringify(slowOrcad.lockRecord), 'utf8')
    try {
      const cli1 = spawn(
        process.execPath,
        [CLI_SCRIPT, 'apply', f2Tpl, '--user-data', f2CliHost.userDataPath, '--stop-orcad', '--json'],
        { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ORCA_SYNC_HOME: f2CliSyncHome } }
      )
      let cli1Stderr = ''
      cli1.stderr.on('data', (d) => (cli1Stderr += d.toString()))
      const cliLockFile = join(f2CliSyncHome, 'apply.lock')
      const waitLockDeadline = Date.now() + 3000
      while (!existsSync(cliLockFile) && Date.now() < waitLockDeadline) {
        await new Promise((r) => setTimeout(r, 20))
      }
      assert.equal(existsSync(cliLockFile), true, 'CLI apply must create and hold apply.lock while stopping orcad')

      // Concurrent second CLI invocation must be blocked by CLI #1's apply.lock
      assert.throws(
        () =>
          execFileSync(
            process.execPath,
            [CLI_SCRIPT, 'apply', f2Tpl, '--folder', 'f1-bot-b', '--name', 'F1 Bot B', '--user-data', f2CliHost.userDataPath],
            { stdio: 'pipe', env: { ...process.env, ORCA_SYNC_HOME: f2CliSyncHome } }
          ),
        /apply\.lock|Another offline apply task is active/i
      )
      const cli1Code = await new Promise((r) => cli1.once('exit', r))
      assert.equal(cli1Code, 0, `first CLI apply should succeed: ${cli1Stderr}`)
      await slowOrcad.exitPromise
      assert.equal(existsSync(cliLockFile), false, 'CLI apply must release apply.lock on completion')
    } finally {
      if (!slowOrcad.exited) {
        slowOrcad.proc.kill('SIGTERM')
        await slowOrcad.exitPromise
      }
    }

    // (e) offline-apply loses ownership during initialDelayMs BEFORE stopping Orca -> must NOT signal Orca or write DB
    const f2OffHost1 = makeFakeHost(join(work, 'f2-off-host-1'))
    const f2FakeDesktop = spawnFakeOrcaDesktop(work)
    const f2Lock1 = join(f2Dir, 'off1.lock')
    const lk1 = acquireApplyLockAtomic(f2Lock1)
    const f2Plan1 = join(f2Dir, 'off1-plan.json')
    writeFileSync(
      f2Plan1,
      JSON.stringify({
        orcaPid: f2FakeDesktop.proc.pid,
        orcaIdentity: f2FakeDesktop.runtimeRecord,
        platform: process.platform,
        relaunch: null,
        initialDelayMs: 250,
        autoQuit: true,
        autoRelaunch: false,
        lockPath: f2Lock1,
        lockToken: lk1.token,
        paths: f2OffHost1,
        templateDir: f2Tpl,
        vars: {},
        receiptPath: join(f2Dir, 'off1-receipt.json')
      }),
      'utf8'
    )
    try {
      const pRun = runOfflineApply(f2Plan1, { driver: activeDriver, settleMs: 0 })
      await new Promise((r) => setTimeout(r, 80))
      // Replace lock with another owner's token while helper is sleeping before stop
      writeFileSync(f2Lock1, JSON.stringify({ pid: process.pid, token: 'stolen-owner-1' }), 'utf8')
      await assert.rejects(() => pRun, /Lost apply\.lock ownership before requesting Orca quit/i)
      assert.equal(f2FakeDesktop.exited, false, 'helper that lost lock ownership must NOT send quit signal to Orca')
      assert.equal(isPidAlive(f2FakeDesktop.proc.pid), true)
      assert.equal(listLocalBots(f2OffHost1, activeDriver).length, 0)
      assert.equal(JSON.parse(readFileSync(f2Lock1, 'utf8')).token, 'stolen-owner-1', 'must not delete replacement owner lock')
    } finally {
      if (!f2FakeDesktop.exited) {
        f2FakeDesktop.proc.kill('SIGTERM')
        await f2FakeDesktop.exitPromise
      }
    }

    // (f) offline-apply loses ownership AFTER Orca exits, right before writing DB -> must NOT write DB
    const f2OffHost2 = makeFakeHost(join(work, 'f2-off-host-2'))
    const f2ShortProc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 250)'], { stdio: 'ignore' })
    const f2ShortExited = new Promise((r) => f2ShortProc.once('exit', r))
    const f2Lock2 = join(f2Dir, 'off2.lock')
    const lk2 = acquireApplyLockAtomic(f2Lock2)
    const f2Plan2 = join(f2Dir, 'off2-plan.json')
    writeFileSync(
      f2Plan2,
      JSON.stringify({
        orcaPid: f2ShortProc.pid,
        platform: process.platform,
        relaunch: null,
        initialDelayMs: 0,
        autoQuit: false,
        autoRelaunch: false,
        lockPath: f2Lock2,
        lockToken: lk2.token,
        paths: f2OffHost2,
        templateDir: f2Tpl,
        vars: {},
        receiptPath: join(f2Dir, 'off2-receipt.json')
      }),
      'utf8'
    )
    const pRun2 = runOfflineApply(f2Plan2, { driver: activeDriver, settleMs: 150 })
    await f2ShortExited
    writeFileSync(f2Lock2, JSON.stringify({ pid: process.pid, token: 'stolen-owner-2' }), 'utf8')
    await assert.rejects(() => pRun2, /Lost apply\.lock ownership before writing profile database/i)
    assert.equal(listLocalBots(f2OffHost2, activeDriver).length, 0, 'helper that lost lock before DB write must NOT write DB')
    assert.equal(JSON.parse(readFileSync(f2Lock2, 'utf8')).token, 'stolen-owner-2')
    console.log('✓ Test 18 passed: F2 cross-process apply.lock mutex, CLI lock ownership & helper abort on ownership loss')
  }

  // 19. Regression (F3): host & orcad identity proof before signaling (Linux)
  if (HAS_NODE_SQLITE && process.platform === 'linux') {
    const f3Host = makeFakeHost(join(work, 'f3-host'))
    const f3SyncHome = join(work, 'f3-sync-home')
    mkdirSync(f3SyncHome, { recursive: true })
    const f3Tpl = join(work, 'f1-tpl-a')

    // (a) Stale orca-runtime.json pointing to non-Orca `sleep` must NOT verify or pass signal check
    const decoySleep = spawn('sleep', ['30'], { stdio: 'ignore' })
    const decoyExited = new Promise((r) => decoySleep.once('exit', r))
    try {
      writeFileSync(
        join(f3Host.userDataPath, 'orca-runtime.json'),
        JSON.stringify({ pid: decoySleep.pid, startedAt: new Date().toISOString() }),
        'utf8'
      )
      const target = resolveOrcaHostTarget(f3Host.userDataPath, decoySleep.pid)
      assert.equal(target.verified, false, 'stale runtime pointing to sleep must not verify')
      assert.equal(target.pid, null)
      // Even if caller passes matching observed/recorded cmdline for sleep, verifyProcessIdentityForSignal must reject
      const sigCheck = verifyProcessIdentityForSignal(decoySleep.pid, {
        kind: 'desktop',
        identity: {
          bootId: readCurrentBootId(),
          linuxStartTicks: readCurrentStartTicks(decoySleep.pid),
          cmdline: 'sleep 30'
        }
      })
      assert.equal(sigCheck.ok, false, 'matching cmdline for non-Orca process must NOT bypass Orca argv check')
    } finally {
      decoySleep.kill('SIGTERM')
      await decoyExited
    }

    // (b) Plain `node -e` process (even under an Orca runtime path!) with valid bootId/ticks must be rejected for both orcad & desktop
    const plainNode = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const plainExited = new Promise((r) => plainNode.once('exit', r))
    try {
      const validId = { bootId: readCurrentBootId(), linuxStartTicks: readCurrentStartTicks(plainNode.pid) }
      assert.equal(
        verifyProcessIdentityForSignal(plainNode.pid, { kind: 'orcad', identity: validId }).ok,
        false,
        'plain node -e must NOT match orcad argv even when path contains orca'
      )
      assert.equal(
        verifyProcessIdentityForSignal(plainNode.pid, { kind: 'desktop', identity: validId }).ok,
        false,
        'plain node -e must NOT match desktop argv'
      )
    } finally {
      plainNode.kill('SIGTERM')
      await plainExited
    }

    // (c) Even an orcad-server.js process whose orcad.lock lacks recorded start identity must NOT receive SIGTERM
    const unrecordedOrcad = spawnFakeOrcad(work)
    const f3NoIdHost = makeFakeHost(join(work, 'f3-noid-host'))
    writeFileSync(
      join(f3NoIdHost.userDataPath, 'orcad.lock'),
      JSON.stringify({ pid: unrecordedOrcad.proc.pid, role: 'orcad' }),
      'utf8'
    )
    try {
      const proc = spawn(
        process.execPath,
        [CLI_SCRIPT, 'apply', f3Tpl, '--user-data', f3NoIdHost.userDataPath, '--stop-orcad'],
        { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ORCA_SYNC_HOME: f3SyncHome } }
      )
      let stderr = ''
      proc.stderr.on('data', (d) => (stderr += d.toString()))
      const code = await new Promise((r) => proc.once('exit', r))
      assert.notEqual(code, 0, 'CLI --stop-orcad must reject orcad.lock lacking recorded start identity')
      assert.match(stderr, /lacks recorded start identity|refusing to signal/i)
      assert.equal(unrecordedOrcad.exited, false, 'orcad without recorded start identity must NOT be killed')
    } finally {
      if (!unrecordedOrcad.exited) {
        unrecordedOrcad.proc.kill('SIGTERM')
        await unrecordedOrcad.exitPromise
      }
    }

    // (d) Verified fake Orca Desktop passes resolveOrcaHostTarget & verifyProcessIdentityForSignal; worker refuses autoRestart when unverified
    const fakeDesktopA = spawnFakeOrcaDesktop(work)
    const fakeDesktopB = spawnFakeOrcaDesktop(work)
    const f3VerifyHost = makeFakeHost(join(work, 'f3-verify-host'))
    try {
      writeFileSync(
        join(f3VerifyHost.userDataPath, 'orca-runtime.json'),
        JSON.stringify(fakeDesktopA.runtimeRecord),
        'utf8'
      )
      writeFileSync(
        join(f3VerifyHost.userDataPath, 'orcad.lock'),
        JSON.stringify({ ...fakeDesktopB.runtimeRecord, role: 'desktop' }),
        'utf8'
      )
      const preferPpid = resolveOrcaHostTarget(f3VerifyHost.userDataPath, fakeDesktopB.proc.pid)
      assert.equal(preferPpid.verified, true)
      assert.equal(preferPpid.pid, fakeDesktopB.proc.pid, 'verified candidate matching fallbackPpid must be preferred')
      assert.equal(preferPpid.ppidMatches, true)
      assert.equal(verifyProcessIdentityForSignal(preferPpid.pid, { kind: 'desktop', identity: preferPpid.identity }).ok, true)

      // Worker with autoRestart:true and unverified host must reject instead of arming autoQuit
      const f3UnverifiedHost = makeFakeHost(join(work, 'f3-worker-unverified'))
      const f3Repo = join(work, 'f3-repo')
      mkdirSync(join(f3Repo, 'bots', 'f1-bot-a', 'files'), { recursive: true })
      writeFileSync(join(f3Repo, 'bots', 'f1-bot-a', 'files', 'SOUL.md'), '# A\n', 'utf8')
      writeFileSync(join(f3Repo, 'bots', 'f1-bot-a', 'template.json'), readFileSync(join(f3Tpl, 'template.json'), 'utf8'), 'utf8')
      writeFileSync(join(f3UnverifiedHost.userDataPath, 'orca-runtime.json'), JSON.stringify({ pid: process.pid }), 'utf8')
      const f3WorkerScript = `
        import activate from ${JSON.stringify(join(ROOT_DIR, 'worker', 'main.mjs'))};
        const handlers = new Map();
        await activate({
          settings: {
            async get(k) { return k === 'localRepoPath' ? ${JSON.stringify(f3Repo)} : k === 'autoRestartOnApply' ? true : 'main'; },
            async set() {}
          },
          host: { has: () => false, async call() {} },
          panels: { handle(n, f) { handlers.set(n, f); }, post() {} },
          commands: { register() {} }
        });
        try {
          await handlers.get('sync.instantiateTemplate')({ slug: 'f1-bot-a', vars: {}, includeMemorySeed: false, restoreAutomations: false, autoRestart: true });
          console.log(JSON.stringify({ rejected: false }));
        } catch (e) {
          console.log(JSON.stringify({ rejected: true, message: e instanceof Error ? e.message : String(e) }));
        }
      `
      const workerCheckOut = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', f3WorkerScript], {
          encoding: 'utf8',
          env: {
            ...process.env,
            ORCA_APP_EXECUTABLE: '/usr/bin/orca-fake-app',
            ORCA_SYNC_HOME: f3SyncHome,
            ORCA_USER_DATA_PATH: f3UnverifiedHost.userDataPath
          }
        }).trim()
      )
      assert.equal(workerCheckOut.rejected, true, 'worker must reject autoRestart when host identity cannot be verified')
      assert.match(workerCheckOut.message, /主进程身份|拒绝/)
      assert.equal(existsSync(join(f3SyncHome, 'apply.lock')), false, 'rejected worker call must release apply.lock')
    } finally {
      for (const d of [fakeDesktopA, fakeDesktopB]) {
        if (!d.exited) {
          d.proc.kill('SIGTERM')
          await d.exitPromise
        }
      }
    }
    console.log('✓ Test 19 passed: F3 host & orcad identity proof required before signaling')
  }

  // 20. Regression (F4): ancestor directory symlink boundaries for botsRoot, templateDir, export & settings
  {
    const f4Tpl = join(work, 'f4-tpl')
    mkdirSync(join(f4Tpl, 'files'), { recursive: true })
    writeFileSync(join(f4Tpl, 'files', 'SOUL.md'), '# F4\n', 'utf8')
    writeFileSync(
      join(f4Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'f4-bot',
        description: 'F4 test',
        bot: { name: 'F4 Bot', defaultFolder: 'f4-bot', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    // (a) Symlinked botsRoot -> outside dir must be rejected even when target bot dir doesn't exist yet
    const f4Host1 = makeFakeHost(join(work, 'f4-host-1'))
    const f4Outside1 = join(work, 'f4-outside-1')
    mkdirSync(f4Outside1, { recursive: true })
    rmSync(f4Host1.botsRoot, { recursive: true, force: true })
    symlinkSync(f4Outside1, f4Host1.botsRoot)
    assert.throws(
      () => applyBotTemplateToProfile(f4Host1, f4Tpl, {}, activeDriver),
      /symlink/i,
      'symlinked botsRoot must be rejected'
    )
    assert.equal(existsSync(join(f4Outside1, 'f4-bot')), false, 'nothing must be created outside via symlinked botsRoot')

    // (b) Symlinked ancestor above botsRoot
    const f4Host2 = makeFakeHost(join(work, 'f4-host-2'))
    const f4Outside2 = join(work, 'f4-outside-2')
    mkdirSync(join(f4Outside2, 'bots'), { recursive: true })
    const f4AncestorLink = join(work, 'f4-ancestor-link')
    symlinkSync(f4Outside2, f4AncestorLink)
    assert.throws(
      () => applyBotTemplateToProfile({ ...f4Host2, botsRoot: join(f4AncestorLink, 'bots') }, f4Tpl, {}, activeDriver),
      /symlink/i,
      'symlink ancestor of botsRoot must be rejected'
    )
    assert.equal(existsSync(join(f4Outside2, 'bots', 'f4-bot')), false)

    // (c) Symlinked ancestor of templateDir
    const f4RealParent = join(work, 'f4-real-tpl-parent')
    const f4NestedTpl = join(f4RealParent, 'nested-tpl')
    mkdirSync(join(f4NestedTpl, 'files'), { recursive: true })
    writeFileSync(join(f4NestedTpl, 'files', 'SOUL.md'), '# Nested\n', 'utf8')
    writeFileSync(join(f4NestedTpl, 'template.json'), readFileSync(join(f4Tpl, 'template.json'), 'utf8'), 'utf8')
    const f4LinkParent = join(work, 'f4-link-tpl-parent')
    symlinkSync(f4RealParent, f4LinkParent)
    const vAncestor = validateBotTemplate(join(f4LinkParent, 'nested-tpl'))
    assert.equal(vAncestor.ok, false, 'template reached through symlink ancestor must fail validateBotTemplate')
    assert.ok(vAncestor.errors.some((e) => /symlink/i.test(e)))
    assert.throws(
      () => applyBotTemplateToProfile(f4Host2, join(f4LinkParent, 'nested-tpl'), {}, activeDriver),
      /symlink/i
    )

    // (d) Symlinked ancestor of settings bundle
    const f4SettingsReal = join(work, 'f4-settings-real')
    mkdirSync(f4SettingsReal, { recursive: true })
    writeFileSync(
      join(f4SettingsReal, 'orca-settings.json'),
      JSON.stringify({ formatVersion: 1, experimental: true, settings: { theme: 'dark' } }),
      'utf8'
    )
    const f4SettingsLink = join(work, 'f4-settings-link')
    symlinkSync(f4SettingsReal, f4SettingsLink)
    const vSetAncestor = validateSettingsBundle(join(f4SettingsLink, 'orca-settings.json'))
    assert.equal(vSetAncestor.ok, false, 'settings file reached through symlink ancestor must fail validation')
    assert.ok(vSetAncestor.errors.some((e) => /symlink/i.test(e)))

    // (e) exportBotTemplate rejects symlinked botsRoot or symlinked output ancestor
    const f4ExportHost = makeFakeHost(join(work, 'f4-export-host'), {
      bots: [
        {
          id: 'f4-exp-1',
          name: 'F4 Exp',
          hostId: 'local',
          folder: 'f4-exp',
          folderWorkspaceId: 'fw-f4-1',
          agent: 'claude',
          avatar: null
        }
      ]
    })
    const f4ExpOutside = join(work, 'f4-exp-outside')
    mkdirSync(join(f4ExpOutside, 'f4-exp'), { recursive: true })
    writeFileSync(join(f4ExpOutside, 'f4-exp', 'SOUL.md'), '# Outside\n', 'utf8')
    rmSync(f4ExportHost.botsRoot, { recursive: true, force: true })
    symlinkSync(f4ExpOutside, f4ExportHost.botsRoot)
    assert.throws(
      () => exportBotTemplate(f4ExportHost, 'f4-exp', join(work, 'f4-exp-out'), {}, activeDriver),
      /symlink/i,
      'exportBotTemplate must reject symlinked botsRoot'
    )
    console.log('✓ Test 20 passed: F4 ancestor directory symlink boundaries enforced across apply, validate & export')
  }

  // 21. Regression (F5): rollback preserves symlinks & empty directories; restore failure preserves temp backup & reports path
  {
    const f5Host = makeFakeHost(join(work, 'f5-host'))
    const f5Tpl = join(work, 'f5-tpl')
    mkdirSync(join(f5Tpl, 'files'), { recursive: true })
    writeFileSync(join(f5Tpl, 'files', 'SOUL.md'), '# Updated Soul\n', 'utf8')
    writeFileSync(
      join(f5Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'f5-bot',
        description: 'F5 test',
        bot: { name: 'F5 Bot', defaultFolder: 'f5-bot', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    applyBotTemplateToProfile(f5Host, f5Tpl, {}, activeDriver)
    const botDir = join(f5Host.botsRoot, 'f5-bot')
    writeFileSync(join(botDir, 'SOUL.md'), '# Original Soul\n', 'utf8')
    mkdirSync(join(botDir, 'empty-dir', 'nested-empty'), { recursive: true })
    mkdirSync(join(botDir, 'notes'), { recursive: true })
    symlinkSync('./SOUL.md', join(botDir, 'soul-link'))
    symlinkSync('./does-not-exist.md', join(botDir, 'notes', 'dangling-link'))
    const helperSh = join(botDir, 'helper.sh')
    writeFileSync(helperSh, '#!/bin/sh\necho ok\n', 'utf8')
    if (process.platform !== 'win32') {
      chmodSync(helperSh, 0o755)
    }

    // (a) DB write failure triggers rollback: empty dirs, symlinks (including dangling), and file modes must survive
    const failWriteDriver = {
      readDocuments: activeDriver.readDocuments,
      writeDocuments() {
        throw new Error('Simulated DB write error')
      }
    }
    assert.throws(
      () => applyBotTemplateToProfile(f5Host, f5Tpl, { allowUpdate: true }, failWriteDriver),
      /Simulated DB write error/
    )
    assert.equal(readFileSync(join(botDir, 'SOUL.md'), 'utf8'), '# Original Soul\n')
    assert.equal(existsSync(join(botDir, 'empty-dir', 'nested-empty')), true, 'rollback must preserve nested empty dir')
    assert.equal(lstatSync(join(botDir, 'soul-link')).isSymbolicLink(), true, 'rollback must preserve symlink')
    assert.equal(readlinkSync(join(botDir, 'soul-link')), './SOUL.md')
    assert.equal(lstatSync(join(botDir, 'notes', 'dangling-link')).isSymbolicLink(), true, 'rollback must preserve dangling symlink')
    assert.equal(readlinkSync(join(botDir, 'notes', 'dangling-link')), './does-not-exist.md')
    if (process.platform !== 'win32') {
      assert.equal(statSync(helperSh).mode & 0o111, 0o111, 'rollback must preserve executable bits')
    }

    // (b) Restore failure must keep temporary rollback backup and expose its path in the thrown error
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const restoreFailDriver = {
        readDocuments: activeDriver.readDocuments,
        writeDocuments() {
          chmodSync(f5Host.botsRoot, 0o555)
          throw new Error('Simulated DB write error before restore failure')
        }
      }
      let backupDirToClean = null
      try {
        let caught = null
        try {
          applyBotTemplateToProfile(f5Host, f5Tpl, { allowUpdate: true }, restoreFailDriver)
        } catch (err) {
          caught = err
        }
        assert.ok(caught, 'expected applyBotTemplateToProfile to throw')
        assert.match(caught.message, /Simulated DB write error before restore failure/)
        assert.match(caught.message, /rollback failed/i)
        assert.ok(caught.rollbackBackupPath, 'error must expose rollbackBackupPath when restore fails')
        assert.ok(caught.message.includes(caught.rollbackBackupPath), 'error message must tell user where backup was preserved')
        assert.equal(existsSync(caught.rollbackBackupPath), true, 'temp rollback backup must NOT be deleted on restore failure')
        assert.equal(readFileSync(join(caught.rollbackBackupPath, 'SOUL.md'), 'utf8'), '# Original Soul\n')
        assert.equal(existsSync(join(caught.rollbackBackupPath, 'empty-dir', 'nested-empty')), true)
        assert.equal(lstatSync(join(caught.rollbackBackupPath, 'soul-link')).isSymbolicLink(), true)
        backupDirToClean = dirname(caught.rollbackBackupPath)
      } finally {
        chmodSync(f5Host.botsRoot, 0o755)
        if (backupDirToClean) {
          rmSync(backupDirToClean, { recursive: true, force: true })
        }
      }
    }
    console.log('✓ Test 21 passed: F5 rollback preserves symlinks/empty dirs & retains temp backup on restore failure')
  }

  // 22. Regression (F6): JSON secret scan detects numeric & non-empty sensitive fields without regressing benign text
  {
    assert.ok(findSecretsInJson({ pin: 123456 }), 'numeric pin must be detected')
    assert.ok(findSecretsInJson({ passcode: 0 }), 'numeric 0 passcode must be detected')
    assert.ok(findSecretsInJson({ nested: { secret: 99999 } }), 'nested numeric secret must be detected')
    assert.ok(findSecretsInJson({ tokens: [123456] }), 'non-empty array under sensitive key must be detected')
    assert.ok(findSecretsInJson({ credentials: { code: 42 } }), 'non-empty object under sensitive key must be detected')
    assert.equal(findSecretsInJson({ pin: null, apiKey: '', tokens: [], credentials: {} }), null, 'empty sensitive placeholders remain allowed')
    assert.equal(findSecretsInJson({ description: 'Helps audit API tokens safely', count: 42 }), null, 'benign text and non-sensitive numbers remain allowed')

    const f6Tpl = join(work, 'f6-num-pin-tpl')
    mkdirSync(join(f6Tpl, 'files'), { recursive: true })
    writeFileSync(join(f6Tpl, 'files', 'SOUL.md'), '# Pin\n', 'utf8')
    writeFileSync(
      join(f6Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'f6-pin',
        description: 'Numeric pin test',
        bot: {
          name: 'F6 Pin',
          defaultFolder: 'f6-pin',
          agent: 'claude',
          avatar: null,
          launch: { options: { pin: 123456 } }
        },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )
    assert.equal(validateBotTemplate(f6Tpl).ok, false, 'template.json with numeric pin must fail validation')

    const f6SetHost = makeFakeHost(join(work, 'f6-set-host'), {
      settings: { commitMessageAi: { pin: 123456, enabled: true }, theme: 'dark' }
    })
    const f6Out = join(work, 'f6-settings.json')
    const f6Exp = exportSettingsBundle(f6SetHost, f6Out, {}, activeDriver)
    assert.ok(f6Exp.skippedKeys.some((s) => s.key === 'commitMessageAi'), 'exportSettingsBundle must skip setting with numeric pin')

    const f6BadSet = join(work, 'f6-bad-settings.json')
    writeFileSync(
      f6BadSet,
      JSON.stringify({ formatVersion: 1, experimental: true, settings: { commitMessageAi: { passcode: 4321 } } }),
      'utf8'
    )
    assert.equal(validateSettingsBundle(f6BadSet).ok, false, 'validateSettingsBundle must reject numeric passcode')
    console.log('✓ Test 22 passed: F6 JSON leaf secret scan blocks numeric & non-empty sensitive fields')
  }

  // 23. Regression (F7): Bot required fields (avatar type & complete boolean notifications) match Orca BotSchema
  {
    const writeF7Tpl = (slug, botOverrides) => {
      const dir = join(work, `f7-${slug}`)
      mkdirSync(join(dir, 'files'), { recursive: true })
      writeFileSync(join(dir, 'files', 'SOUL.md'), '# F7\n', 'utf8')
      writeFileSync(
        join(dir, 'template.json'),
        JSON.stringify({
          formatVersion: 3,
          slug,
          description: 'F7 schema test',
          bot: { name: `Bot ${slug}`, defaultFolder: slug, agent: 'claude', avatar: null, ...botOverrides },
          variables: [],
          requirements: { agents: ['claude'], clis: [], notes: [] },
          tools: [],
          schedules: [],
          hasAvatarFile: false,
          hasMemorySeed: false
        }),
        'utf8'
      )
      return dir
    }

    for (const badAvatar of [12345, true, {}, []]) {
      const dir = writeF7Tpl(`bad-avatar-${typeof badAvatar}-${Array.isArray(badAvatar) ? 'arr' : 'v'}`, { avatar: badAvatar })
      const v = validateBotTemplate(dir)
      assert.equal(v.ok, false, `non-string/non-null avatar (${JSON.stringify(badAvatar)}) must fail validation`)
      assert.ok(v.errors.some((e) => /avatar/i.test(e)))
    }

    const badNotifs = [
      null,
      {},
      [],
      { needsPermission: true },
      { needsPermission: true, taskComplete: true },
      { needsPermission: 'yes', taskComplete: true, couldNotFinish: true }
    ]
    for (let i = 0; i < badNotifs.length; i += 1) {
      const dir = writeF7Tpl(`bad-notif-${i}`, { notifications: badNotifs[i] })
      const v = validateBotTemplate(dir)
      assert.equal(v.ok, false, `invalid notifications (${JSON.stringify(badNotifs[i])}) must fail validation`)
      assert.ok(v.errors.some((e) => /notifications/i.test(e)))
    }

    const goodDir = writeF7Tpl('valid-schema', {
      avatar: 'mascot:N1',
      notifications: { needsPermission: false, taskComplete: true, couldNotFinish: true }
    })
    assert.equal(validateBotTemplate(goodDir).ok, true)
    const f7Host = makeFakeHost(join(work, 'f7-host'))
    applyBotTemplateToProfile(f7Host, goodDir, {}, activeDriver)
    const saved = activeDriver.readDocuments(f7Host.dbPath, ['bots']).values.bots[0]
    assert.equal(typeof saved.avatar, 'string')
    assert.equal(typeof saved.notifications.needsPermission, 'boolean')
    assert.equal(typeof saved.notifications.taskComplete, 'boolean')
    assert.equal(typeof saved.notifications.couldNotFinish, 'boolean')
    assert.equal(saved.notifications.needsPermission, false)
    console.log('✓ Test 23 passed: F7 Bot required avatar & notifications schema validation')
  }

  // 24. Regression (F8): avatar PNG square 512-2000 px contract (Orca Pge) & upload:<sha256_16> tag normalization
  {
    assert.equal(validatePngAvatarBuffer(makeTestPng(512, 600)).ok, false, 'non-square 512x600 PNG must fail')
    assert.equal(validatePngAvatarBuffer(makeTestPng(1024, 512)).ok, false, 'non-square 1024x512 PNG must fail')
    assert.equal(validatePngAvatarBuffer(makeTestPng(511, 511)).ok, false, '511x511 PNG below 512px min must fail')
    assert.equal(validatePngAvatarBuffer(makeTestPng(2001, 2001)).ok, false, '2001x2001 PNG above 2000px max must fail')
    assert.equal(validatePngAvatarBuffer(makeTestPng(512, 512)).ok, true, '512x512 square PNG must pass')
    assert.equal(validatePngAvatarBuffer(makeTestPng(2000, 2000)).ok, true, '2000x2000 square PNG must pass')

    // Export skips invalid-dimension avatar.png
    const f8SrcHost = makeFakeHost(join(work, 'f8-src'), {
      bots: [
        {
          id: 'f8-src-1',
          name: 'F8 Src',
          hostId: 'local',
          folder: 'f8-src-bot',
          folderWorkspaceId: 'fw-f8-1',
          agent: 'claude',
          avatar: null
        }
      ]
    })
    mkdirSync(join(f8SrcHost.botsRoot, 'f8-src-bot'), { recursive: true })
    writeFileSync(join(f8SrcHost.botsRoot, 'f8-src-bot', 'SOUL.md'), '# F8\n', 'utf8')
    writeFileSync(join(f8SrcHost.botsRoot, 'f8-src-bot', 'avatar.png'), makeTestPng(256, 256))
    const f8Exp = exportBotTemplate(f8SrcHost, 'f8-src-bot', join(work, 'f8-exp-out'), {}, activeDriver)
    assert.equal(f8Exp.hasAvatarFile, false, 'export must skip avatar.png outside 512-2000px square rule')
    assert.ok(f8Exp.skippedFiles.some((s) => s.file === 'avatar.png'))

    // Stale upload:<hash> tag in template.json must be normalized to actual avatar.png sha256 on create AND update
    const f8DstHost = makeFakeHost(join(work, 'f8-dst'))
    const png1 = makeTestPng(512, 512)
    const tag1 = `upload:${createHash('sha256').update(png1).digest('hex').slice(0, 16)}`
    const f8Tpl = join(work, 'f8-tpl')
    mkdirSync(join(f8Tpl, 'files'), { recursive: true })
    writeFileSync(join(f8Tpl, 'files', 'SOUL.md'), '# F8\n', 'utf8')
    writeFileSync(join(f8Tpl, 'avatar.png'), png1)
    writeFileSync(
      join(f8Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'f8-bot',
        description: 'F8 avatar tag test',
        bot: { name: 'F8 Bot', defaultFolder: 'f8-bot', agent: 'claude', avatar: 'upload:deadbeef00000000' },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: true,
        hasMemorySeed: false
      }),
      'utf8'
    )
    assert.equal(validateBotTemplate(f8Tpl).ok, true)
    applyBotTemplateToProfile(f8DstHost, f8Tpl, {}, activeDriver)
    const createdBot = activeDriver.readDocuments(f8DstHost.dbPath, ['bots']).values.bots[0]
    assert.equal(createdBot.avatar, tag1, 'create must normalize stale upload: tag to actual avatar.png sha256')
    assert.equal(JSON.parse(readFileSync(join(f8DstHost.botsRoot, 'f8-bot', 'bot.json'), 'utf8')).avatar, tag1)

    // Replace avatar.png with 2000x2000 square PNG and update -> tag must update to new digest
    const png2 = makeTestPng(2000, 2000)
    const tag2 = `upload:${createHash('sha256').update(png2).digest('hex').slice(0, 16)}`
    assert.notEqual(tag2, tag1)
    writeFileSync(join(f8Tpl, 'avatar.png'), png2)
    applyBotTemplateToProfile(f8DstHost, f8Tpl, { allowUpdate: true }, activeDriver)
    const updatedBot = activeDriver.readDocuments(f8DstHost.dbPath, ['bots']).values.bots[0]
    assert.equal(updatedBot.avatar, tag2, 'update must normalize stale upload: tag to updated avatar.png sha256')
    assert.equal(JSON.parse(readFileSync(join(f8DstHost.botsRoot, 'f8-bot', 'bot.json'), 'utf8')).avatar, tag2)
    console.log('✓ Test 24 passed: F8 avatar square 512-2000px rules & upload:<sha256_16> normalization')
  }

  // 25. Regression (F9): panel orphaned disk folder detection/overwrite & --update docs sync
  if (HAS_NODE_SQLITE) {
    assert.deepEqual(resolveTargetFolderState('orphan-bot', 'default-bot', [], ['orphan-bot']), {
      effectiveFolder: 'orphan-bot',
      existsLocally: true
    })
    assert.deepEqual(resolveTargetFolderState('', 'orphan-bot', [], ['orphan-bot']), {
      effectiveFolder: 'orphan-bot',
      existsLocally: true
    })

    const panelSrc = readFileSync(join(ROOT_DIR, 'src', 'panel.tsx'), 'utf8')
    assert.ok(panelSrc.includes('data.existingBotFolders'), 'panel.tsx must pass data.existingBotFolders to resolveTargetFolderState')

    const f9Home = join(work, 'f9-home')
    const f9SyncHome = join(f9Home, '.orca-profile-sync')
    const f9Repo = join(f9Home, 'tpl-repo')
    const f9Host = makeFakeHost(join(work, 'f9-host'))
    mkdirSync(join(f9Host.botsRoot, 'orphan-bot'), { recursive: true })
    writeFileSync(join(f9Host.botsRoot, 'orphan-bot', 'SOUL.md'), '# Orphan\n', 'utf8')
    mkdirSync(join(f9Repo, 'bots', 'orphan-bot', 'files'), { recursive: true })
    writeFileSync(join(f9Repo, 'bots', 'orphan-bot', 'files', 'SOUL.md'), '# Replaced\n', 'utf8')
    writeFileSync(
      join(f9Repo, 'bots', 'orphan-bot', 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'orphan-bot',
        description: 'Orphan disk overwrite test',
        bot: { name: 'Orphan Bot', defaultFolder: 'orphan-bot', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    const f9WorkerScript = `
      import activate from ${JSON.stringify(join(ROOT_DIR, 'worker', 'main.mjs'))};
      const handlers = new Map();
      await activate({
        settings: {
          async get(k) { return k === 'localRepoPath' ? ${JSON.stringify(f9Repo)} : k === 'autoRestartOnApply' ? false : 'main'; },
          async set() {}
        },
        host: { has: () => false, async call() {} },
        panels: { handle(n, f) { handlers.set(n, f); }, post() {} },
        commands: { register() {} }
      });
      const ov = await handlers.get('sync.overview')({});
      let refusedNoUpdate = false;
      try {
        await handlers.get('sync.instantiateTemplate')({
          slug: 'orphan-bot', vars: {}, targetFolder: 'orphan-bot', allowUpdate: false,
          includeMemorySeed: false, restoreAutomations: false, autoRestart: false
        });
      } catch {
        refusedNoUpdate = true;
      }
      const allowedRes = await handlers.get('sync.instantiateTemplate')({
        slug: 'orphan-bot', vars: {}, targetFolder: 'orphan-bot', allowUpdate: true,
        includeMemorySeed: false, restoreAutomations: false, autoRestart: false
      });
      console.log(JSON.stringify({
        existingBotFolders: ov.existingBotFolders,
        localBotsCount: ov.localBots.length,
        tplExistsLocally: ov.templates[0]?.existsLocally ?? false,
        refusedNoUpdate,
        armedWithAllowUpdate: Boolean(allowedRes?.armed)
      }));
    `
    const f9Out = JSON.parse(
      execFileSync(process.execPath, ['--input-type=module', '-e', f9WorkerScript], {
        encoding: 'utf8',
        env: {
          ...process.env,
          HOME: f9Home,
          ORCA_SYNC_HOME: f9SyncHome,
          ORCA_USER_DATA_PATH: f9Host.userDataPath
        }
      }).trim()
    )
    // Wait for detached helper spawned by armedWithAllowUpdate to finish overwriting orphan-bot end-to-end
    const f9Lock = join(f9SyncHome, 'apply.lock')
    const f9Receipt = join(f9SyncHome, 'last-apply-result.json')
    const f9Deadline = Date.now() + 5000
    while ((existsSync(f9Lock) || !existsSync(f9Receipt)) && Date.now() < f9Deadline) {
      await new Promise((r) => setTimeout(r, 40))
    }
    if (existsSync(f9Lock)) {
      try {
        const lk = JSON.parse(readFileSync(f9Lock, 'utf8'))
        if (lk?.pid && lk.pid !== process.pid && isPidAlive(lk.pid)) {
          process.kill(lk.pid, 'SIGTERM')
        }
      } catch {}
    }
    assert.equal(f9Out.localBotsCount, 0)
    assert.ok(f9Out.existingBotFolders.includes('orphan-bot'), 'SyncOverview.existingBotFolders must include orphaned disk folder')
    assert.equal(f9Out.tplExistsLocally, true)
    assert.equal(f9Out.refusedNoUpdate, true, 'worker must refuse overwriting orphan disk folder without allowUpdate')
    assert.equal(f9Out.armedWithAllowUpdate, true, 'worker must allow overwriting orphan disk folder with allowUpdate: true')
    assert.equal(JSON.parse(readFileSync(f9Receipt, 'utf8')).status, 'success', 'offline-apply should succeed overwriting orphan disk folder')
    assert.equal(readFileSync(join(f9Host.botsRoot, 'orphan-bot', 'SOUL.md'), 'utf8'), '# Replaced\n')
    assert.equal(listLocalBots(f9Host, activeDriver)[0]?.folder, 'orphan-bot')

    // Docs must mention --update consistently
    for (const relDoc of ['skills/orca-migrate/SKILL.md', 'README.md', 'skills/orca-migrate/references/template-spec.md']) {
      const content = readFileSync(join(ROOT_DIR, relDoc), 'utf8')
      assert.ok(content.includes('--update'), `${relDoc} must document --update`)
    }
    console.log('✓ Test 25 passed: F9 panel orphaned disk folder overwrite & --update documentation sync')
  }

  // 26. Regression (R1): non-Linux platforms fail closed as unverified & refuse exit signals
  if (HAS_NODE_SQLITE) {
    const r1Host = makeFakeHost(join(work, 'r1-host'))
    const r1SyncHome = join(work, 'r1-sync-home')
    const r1Repo = join(work, 'r1-repo')
    const r1Tpl = join(r1Repo, 'bots', 'r1-bot')
    mkdirSync(r1SyncHome, { recursive: true })
    mkdirSync(join(r1Tpl, 'files'), { recursive: true })
    writeFileSync(join(r1Tpl, 'files', 'SOUL.md'), '# R1\n', 'utf8')
    writeFileSync(
      join(r1Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'r1-bot',
        description: 'R1 non-Linux identity test',
        bot: { name: 'R1 Bot', defaultFolder: 'r1-bot', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    const r1Desktop = spawnFakeOrcaDesktop(work)
    const r1Orcad = spawnFakeOrcad(work)
    try {
      writeFileSync(
        join(r1Host.userDataPath, 'orca-runtime.json'),
        JSON.stringify({ ...r1Desktop.runtimeRecord, platform: 'darwin' }),
        'utf8'
      )

      for (const nonLinuxPlat of ['darwin', 'win32']) {
        const desktopSig = verifyProcessIdentityForSignal(r1Desktop.proc.pid, {
          kind: 'desktop',
          identity: { ...r1Desktop.runtimeRecord, platform: nonLinuxPlat },
          platform: nonLinuxPlat
        })
        assert.equal(desktopSig.ok, false, `${nonLinuxPlat} must NOT treat live desktop PID as verified`)
        assert.equal(desktopSig.verified, false)
        assert.equal(desktopSig.unverified, true)

        const orcadSig = verifyProcessIdentityForSignal(r1Orcad.proc.pid, {
          kind: 'orcad',
          identity: { ...r1Orcad.lockRecord, platform: nonLinuxPlat },
          platform: nonLinuxPlat
        })
        assert.equal(orcadSig.ok, false, `${nonLinuxPlat} must NOT treat live orcad PID as verified`)
        assert.equal(orcadSig.verified, false)
        assert.equal(orcadSig.unverified, true)

        const target = resolveOrcaHostTarget(r1Host.userDataPath, r1Desktop.proc.pid, { platform: nonLinuxPlat })
        assert.equal(target.verified, false, `${nonLinuxPlat} resolveOrcaHostTarget must return verified:false`)
        assert.equal(target.unverified, true)
        assert.equal(target.pid, null)
        assert.equal(target.identity, null)

        // Worker with autoRestart:true on simulated non-Linux platform must refuse to arm autoQuit and release lock
        const r1WorkerScript = `
          import activate from ${JSON.stringify(join(ROOT_DIR, 'worker', 'main.mjs'))};
          const handlers = new Map();
          await activate({
            settings: {
              async get(k) { return k === 'localRepoPath' ? ${JSON.stringify(r1Repo)} : k === 'autoRestartOnApply' ? true : 'main'; },
              async set() {}
            },
            host: { has: () => false, async call() {} },
            panels: { handle(n, f) { handlers.set(n, f); }, post() {} },
            commands: { register() {} }
          }, { platform: ${JSON.stringify(nonLinuxPlat)} });
          try {
            await handlers.get('sync.instantiateTemplate')({
              slug: 'r1-bot', vars: {}, includeMemorySeed: false, restoreAutomations: false, autoRestart: true
            });
            console.log(JSON.stringify({ rejected: false }));
          } catch (e) {
            console.log(JSON.stringify({ rejected: true, message: e instanceof Error ? e.message : String(e) }));
          }
        `
        const workerOut = JSON.parse(
          execFileSync(process.execPath, ['--input-type=module', '-e', r1WorkerScript], {
            encoding: 'utf8',
            env: {
              ...process.env,
              ORCA_APP_EXECUTABLE: '/usr/bin/orca-fake-app',
              ORCA_SYNC_HOME: r1SyncHome,
              ORCA_USER_DATA_PATH: r1Host.userDataPath
            }
          }).trim()
        )
        assert.equal(workerOut.rejected, true, `worker on ${nonLinuxPlat} must refuse autoRestart`)
        assert.match(workerOut.message, /主进程身份|拒绝/)
        assert.equal(existsSync(join(r1SyncHome, 'apply.lock')), false, `worker on ${nonLinuxPlat} must release apply.lock on rejection`)

        // offline-apply with autoQuit:true on simulated non-Linux platform must refuse without signaling
        const r1LockPath = join(work, `r1-${nonLinuxPlat}.lock`)
        const r1Lock = acquireApplyLockAtomic(r1LockPath)
        const r1PlanPath = join(work, `r1-${nonLinuxPlat}-plan.json`)
        writeFileSync(
          r1PlanPath,
          JSON.stringify({
            orcaPid: r1Desktop.proc.pid,
            orcaIdentity: { ...r1Desktop.runtimeRecord, platform: nonLinuxPlat },
            platform: nonLinuxPlat,
            relaunch: null,
            initialDelayMs: 0,
            autoQuit: true,
            autoRelaunch: false,
            lockPath: r1LockPath,
            lockToken: r1Lock.token,
            paths: r1Host,
            templateDir: r1Tpl,
            vars: {},
            receiptPath: join(work, `r1-${nonLinuxPlat}-receipt.json`)
          }),
          'utf8'
        )
        await assert.rejects(
          () => runOfflineApply(r1PlanPath, { driver: activeDriver, settleMs: 0, platform: nonLinuxPlat }),
          /Refusing to send quit signal|unsupported on platform/i
        )
        assert.equal(r1Desktop.exited, false, `offline-apply on ${nonLinuxPlat} must NOT send exit signal`)
        assert.equal(isPidAlive(r1Desktop.proc.pid), true)
        assert.equal(existsSync(r1LockPath), false, 'offline-apply must release apply.lock after signal refusal')
        assert.equal(listLocalBots(r1Host, activeDriver).length, 0)
      }

      // autoQuit:true with unverified null orcaPid must also refuse
      const r1NullPlan = join(work, 'r1-null-pid-plan.json')
      writeFileSync(
        r1NullPlan,
        JSON.stringify({
          orcaPid: null,
          platform: process.platform,
          relaunch: null,
          initialDelayMs: 0,
          autoQuit: true,
          autoRelaunch: false,
          paths: r1Host,
          templateDir: r1Tpl,
          vars: {},
          receiptPath: join(work, 'r1-null-pid-receipt.json')
        }),
        'utf8'
      )
      await assert.rejects(() => runOfflineApply(r1NullPlan, { driver: activeDriver, settleMs: 0 }), /not verified|Refusing auto-quit/i)
    } finally {
      for (const p of [r1Desktop, r1Orcad]) {
        if (!p.exited) {
          p.proc.kill('SIGTERM')
          await p.exitPromise
        }
      }
    }
    console.log('✓ Test 26 passed: R1 non-Linux platforms fail closed as unverified & refuse exit signals')
  }

  // 27. Regression (R2): manual flow waits read-only when host identity cannot be verified
  if (HAS_NODE_SQLITE) {
    const r2Home = join(work, 'r2-home')
    const r2SyncHome = join(r2Home, '.orca-profile-sync')
    const r2Repo = join(r2Home, 'tpl-repo')
    const r2Tpl = join(r2Repo, 'bots', 'r2-bot')
    mkdirSync(r2SyncHome, { recursive: true })
    mkdirSync(join(r2Tpl, 'files'), { recursive: true })
    writeFileSync(join(r2Tpl, 'files', 'SOUL.md'), '# R2 Manual Wait\n', 'utf8')
    writeFileSync(
      join(r2Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'r2-bot',
        description: 'R2 manual wait test',
        bot: { name: 'R2 Bot', defaultFolder: 'r2-bot', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    // (a) End-to-end worker manual flow with unverified running Orca (e.g. non-Linux or missing identity):
    // helper must NOT signal Orca, must keep waiting past initialDelayMs (400ms), then succeed once Orca exits manually.
    const r2Host1 = makeFakeHost(join(work, 'r2-host-1'))
    const r2UnverifiedProc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    let r2UnverifiedExited = false
    const r2UnverifiedExitPromise = new Promise((r) =>
      r2UnverifiedProc.once('exit', () => {
        r2UnverifiedExited = true
        r()
      })
    )
    writeFileSync(join(r2Host1.userDataPath, 'orca-runtime.json'), JSON.stringify({ pid: r2UnverifiedProc.pid }), 'utf8')
    const r2Lock1 = join(r2SyncHome, 'apply.lock')
    const r2Receipt1 = join(r2SyncHome, 'last-apply-result.json')
    try {
      const r2WorkerScript = `
        import activate from ${JSON.stringify(join(ROOT_DIR, 'worker', 'main.mjs'))};
        import { readFileSync } from 'node:fs';
        const handlers = new Map();
        await activate({
          settings: {
            async get(k) { return k === 'localRepoPath' ? ${JSON.stringify(r2Repo)} : k === 'autoRestartOnApply' ? false : 'main'; },
            async set() {}
          },
          host: { has: () => false, async call() {} },
          panels: { handle(n, f) { handlers.set(n, f); }, post() {} },
          commands: { register() {} }
        }, { platform: 'darwin' });
        const res = await handlers.get('sync.instantiateTemplate')({
          slug: 'r2-bot', vars: {}, includeMemorySeed: false, restoreAutomations: false, autoRestart: false
        });
        const plan = JSON.parse(readFileSync(res.planPath, 'utf8'));
        console.log(JSON.stringify({
          armed: res.armed,
          message: res.message,
          plan: {
            orcaPid: plan.orcaPid,
            autoQuit: plan.autoQuit,
            autoRelaunch: plan.autoRelaunch,
            waitForExit: plan.waitForExit,
            waitTimeoutMs: plan.waitTimeoutMs
          }
        }));
      `
      const r2Out = JSON.parse(
        execFileSync(process.execPath, ['--input-type=module', '-e', r2WorkerScript], {
          encoding: 'utf8',
          env: {
            ...process.env,
            HOME: r2Home,
            ORCA_SYNC_HOME: r2SyncHome,
            ORCA_USER_DATA_PATH: r2Host1.userDataPath
          }
        }).trim()
      )
      assert.equal(r2Out.armed, true)
      assert.match(r2Out.message, /10 分钟/)
      assert.match(r2Out.message, /手动退出/)
      assert.equal(r2Out.plan.orcaPid, null)
      assert.equal(r2Out.plan.autoQuit, false)
      assert.equal(r2Out.plan.autoRelaunch, false)
      assert.equal(r2Out.plan.waitForExit, true)
      assert.equal(r2Out.plan.waitTimeoutMs, 10 * 60 * 1000)

      // Wait past 400ms initialDelayMs: unverified Orca must NOT be signaled and helper must still be waiting (no error receipt)
      await new Promise((r) => setTimeout(r, 850))
      assert.equal(r2UnverifiedExited, false, 'manual wait must NOT signal unverified Orca')
      assert.equal(isPidAlive(r2UnverifiedProc.pid), true)
      assert.equal(existsSync(r2Lock1), true, 'waiting helper must still hold apply.lock while Orca is running')
      assert.equal(existsSync(r2Receipt1), false, 'helper must NOT fail prematurely while waiting for manual exit')

      // Simulate user manually quitting Orca
      r2UnverifiedProc.kill('SIGTERM')
      await r2UnverifiedExitPromise

      const waitDone = Date.now() + 6000
      while ((existsSync(r2Lock1) || !existsSync(r2Receipt1)) && Date.now() < waitDone) {
        await new Promise((r) => setTimeout(r, 40))
      }
      assert.equal(existsSync(r2Receipt1), true, 'helper should write success receipt after manual quit')
      assert.equal(JSON.parse(readFileSync(r2Receipt1, 'utf8')).status, 'success')
      assert.equal(existsSync(r2Lock1), false, 'helper must release apply.lock after completion')
      assert.equal(listLocalBots(r2Host1, activeDriver)[0]?.folder, 'r2-bot')
    } finally {
      if (existsSync(r2Lock1)) {
        try {
          const lk = JSON.parse(readFileSync(r2Lock1, 'utf8'))
          if (lk?.pid && lk.pid !== process.pid && isPidAlive(lk.pid)) {
            process.kill(lk.pid, 'SIGTERM')
          }
        } catch {}
      }
      if (!r2UnverifiedExited) {
        r2UnverifiedProc.kill('SIGTERM')
        await r2UnverifiedExitPromise
      }
    }

    // (b) Direct runOfflineApply: lock ownership lost during read-only manual wait aborts immediately without deleting foreign lock
    const r2Host2 = makeFakeHost(join(work, 'r2-host-2'))
    const r2StillRunning = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const r2StillExited = new Promise((r) => r2StillRunning.once('exit', r))
    writeFileSync(join(r2Host2.userDataPath, 'orca-runtime.json'), JSON.stringify({ pid: r2StillRunning.pid }), 'utf8')
    try {
      const r2Lock2Path = join(work, 'r2-stolen.lock')
      const r2Lock2 = acquireApplyLockAtomic(r2Lock2Path)
      const r2Plan2 = join(work, 'r2-stolen-plan.json')
      writeFileSync(
        r2Plan2,
        JSON.stringify({
          orcaPid: null,
          platform: process.platform,
          relaunch: null,
          initialDelayMs: 0,
          waitForExit: true,
          waitTimeoutMs: 5000,
          autoQuit: false,
          autoRelaunch: false,
          lockPath: r2Lock2Path,
          lockToken: r2Lock2.token,
          paths: r2Host2,
          templateDir: r2Tpl,
          vars: {},
          receiptPath: join(work, 'r2-stolen-receipt.json')
        }),
        'utf8'
      )
      const waitPromise = runOfflineApply(r2Plan2, { driver: activeDriver, settleMs: 0, pollIntervalMs: 30 })
      await new Promise((r) => setTimeout(r, 90))
      writeFileSync(r2Lock2Path, JSON.stringify({ pid: process.pid, token: 'foreign-during-wait' }), 'utf8')
      await assert.rejects(() => waitPromise, /Lost apply\.lock ownership while waiting for Orca to exit/i)
      assert.equal(JSON.parse(readFileSync(r2Lock2Path, 'utf8')).token, 'foreign-during-wait')
      assert.equal(isPidAlive(r2StillRunning.pid), true)
      assert.equal(listLocalBots(r2Host2, activeDriver).length, 0)

      // (c) Direct runOfflineApply: timeout while Orca stays running fails cleanly and releases own apply.lock
      const r2Lock3Path = join(work, 'r2-timeout.lock')
      const r2Lock3 = acquireApplyLockAtomic(r2Lock3Path)
      const r2Plan3 = join(work, 'r2-timeout-plan.json')
      writeFileSync(
        r2Plan3,
        JSON.stringify({
          orcaPid: null,
          platform: process.platform,
          relaunch: null,
          initialDelayMs: 0,
          waitForExit: true,
          waitTimeoutMs: 220,
          autoQuit: false,
          autoRelaunch: false,
          lockPath: r2Lock3Path,
          lockToken: r2Lock3.token,
          paths: r2Host2,
          templateDir: r2Tpl,
          vars: {},
          receiptPath: join(work, 'r2-timeout-receipt.json')
        }),
        'utf8'
      )
      await assert.rejects(
        () => runOfflineApply(r2Plan3, { driver: activeDriver, settleMs: 0, pollIntervalMs: 30 }),
        /Timed out waiting for Orca to exit/i
      )
      assert.equal(existsSync(r2Lock3Path), false, 'timed-out manual wait must release its own apply.lock')
      assert.equal(isPidAlive(r2StillRunning.pid), true, 'timed-out manual wait must NOT signal Orca')
      assert.equal(listLocalBots(r2Host2, activeDriver).length, 0)
    } finally {
      r2StillRunning.kill('SIGTERM')
      await r2StillExited
    }
    console.log('✓ Test 27 passed: R2 manual flow polls read-only without signaling, checks lock, and releases on timeout')
  }

  // 28. Regression (R3): apply.lock .op mutex verifies live owner & generation (never steals paused live holder after 5s)
  if (HAS_NODE_SQLITE) {
    const r3Dir = join(work, 'r3-op-mutex')
    mkdirSync(r3Dir, { recursive: true })
    const r3LockPath = join(r3Dir, 'apply.lock')
    const r3OpDir = `${r3LockPath}.op`

    // (a) Alive holder paused with SIGSTOP across the >5s mark must NOT be stolen; after SIGCONT it completes cleanly
    const heldLock = acquireApplyLockAtomic(r3LockPath, { stage: 'initial' })
    const stopFlagPath = join(r3Dir, 'release-holder.flag')
    const holderScript = `
      import { existsSync, writeFileSync } from 'node:fs';
      import { withApplyLockOpMutex } from ${JSON.stringify(join(ROOT_DIR, 'skills', 'orca-migrate', 'scripts', 'orca-store.mjs'))};
      const lockPath = process.argv[1];
      const flagPath = process.argv[2];
      const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
      const res = withApplyLockOpMutex(lockPath, (opLock) => {
        process.stdout.write(JSON.stringify({ entered: true, token: opLock.token, pid: process.pid }) + '\\n');
        while (!existsSync(flagPath)) {
          Atomics.wait(sleepBuf, 0, 0, 20);
        }
        return { stillActive: opLock.isActive(), token: opLock.token };
      });
      process.stdout.write(JSON.stringify({ finished: true, ...res }) + '\\n');
    `
    const holderProc = spawn(
      process.execPath,
      ['--input-type=module', '-e', holderScript, r3LockPath, stopFlagPath],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let holderOut = ''
    let holderErr = ''
    let holderExited = false
    const holderExitPromise = new Promise((r) =>
      holderProc.once('exit', (code) => {
        holderExited = true
        r(code)
      })
    )
    const holderEntered = new Promise((resolveEntered, rejectEntered) => {
      holderProc.stdout.on('data', (d) => {
        holderOut += d.toString()
        const nl = holderOut.indexOf('\n')
        if (nl !== -1) {
          try {
            resolveEntered(JSON.parse(holderOut.slice(0, nl)))
          } catch (e) {
            rejectEntered(e)
          }
        }
      })
      holderProc.stderr.on('data', (d) => (holderErr += d.toString()))
      holderProc.once('exit', () => rejectEntered(new Error(`holder exited early: ${holderErr}`)))
    })
    try {
      const entered = await holderEntered
      assert.equal(entered.entered, true)
      const ownerFilePath = join(r3OpDir, `${entered.token}.owner`)
      assert.equal(existsSync(ownerFilePath), true, '.op mutex must record owner token file')

      // Pause the live holder with SIGSTOP and also backdate mtime to prove age alone never triggers reclaim
      if (process.platform !== 'win32') {
        holderProc.kill('SIGSTOP')
      }
      const oldTime = new Date(Date.now() - 60_000)
      utimesSync(r3OpDir, oldTime, oldTime)
      utimesSync(ownerFilePath, oldTime, oldTime)

      // Hold the real SIGSTOP pause across >5s wall time while contenders attempt to acquire/update/release
      await new Promise((r) => setTimeout(r, 3200))
      assert.throws(
        () => acquireApplyLockAtomic(r3LockPath),
        (e) => e?.code === 'APPLY_LOCK_ACTIVE',
        'contender must NOT steal .op mutex from alive paused holder even across >5s pause'
      )
      assert.throws(
        () => withApplyLockOpMutex(r3LockPath, () => true, { waitMs: 120 }),
        (e) => e?.code === 'APPLY_LOCK_ACTIVE'
      )
      assert.throws(
        () => updateApplyLockOwned(r3LockPath, heldLock.token, { stage: 'stolen' }),
        (e) => e?.code === 'APPLY_LOCK_ACTIVE'
      )
      assert.throws(
        () => releaseApplyLockOwned(r3LockPath, { token: heldLock.token }),
        (e) => e?.code === 'APPLY_LOCK_ACTIVE'
      )
      assert.equal(existsSync(ownerFilePath), true, 'alive paused holder .owner file must remain intact')
      assert.equal(JSON.parse(readFileSync(r3LockPath, 'utf8')).stage, 'initial', 'apply.lock must remain untouched while holder is paused')

      // Resume holder and let it finish cleanly
      writeFileSync(stopFlagPath, 'go', 'utf8')
      if (process.platform !== 'win32') {
        holderProc.kill('SIGCONT')
      }
      const exitCode = await holderExitPromise
      assert.equal(exitCode, 0, `resumed holder should exit cleanly: ${holderErr}`)
      const lines = holderOut.trim().split('\n').map((l) => JSON.parse(l))
      assert.equal(lines[1]?.finished, true)
      assert.equal(lines[1]?.stillActive, true, 'resumed holder must confirm same .op generation remained active')
      assert.equal(existsSync(r3OpDir), false, 'holder must clean up .op after finishing')

      // Now update and release succeed
      assert.equal(updateApplyLockOwned(r3LockPath, heldLock.token, { stage: 'updated' }), true)
      assert.equal(JSON.parse(readFileSync(r3LockPath, 'utf8')).stage, 'updated')
      assert.equal(releaseApplyLockOwned(r3LockPath, { token: heldLock.token }), true)
      assert.equal(existsSync(r3LockPath), false)
    } finally {
      if (!holderExited) {
        try {
          holderProc.kill('SIGCONT')
        } catch {}
        try {
          holderProc.kill('SIGKILL')
        } catch {}
        await holderExitPromise
      }
    }

    // (b) Crashed holder (SIGKILL) leaves dead PID in .op -> promptly reclaimed without waiting 5s
    const deadScript = `
      import { withApplyLockOpMutex } from ${JSON.stringify(join(ROOT_DIR, 'skills', 'orca-migrate', 'scripts', 'orca-store.mjs'))};
      const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
      withApplyLockOpMutex(process.argv[1], (opLock) => {
        process.stdout.write(opLock.token + '\\n');
        Atomics.wait(sleepBuf, 0, 0, 30000);
      });
    `
    const deadProc = spawn(process.execPath, ['--input-type=module', '-e', deadScript, r3LockPath], {
      stdio: ['ignore', 'pipe', 'pipe']
    })
    const deadExit = new Promise((r) => deadProc.once('exit', r))
    const deadToken = await new Promise((resolveTok, rejectTok) => {
      let buf = ''
      deadProc.stdout.on('data', (d) => {
        buf += d.toString()
        if (buf.includes('\n')) resolveTok(buf.trim())
      })
      deadProc.once('exit', () => rejectTok(new Error('dead holder exited early')))
    })
    deadProc.kill('SIGKILL')
    await deadExit
    assert.equal(existsSync(join(r3OpDir, `${deadToken}.owner`)), true)
    const t0 = Date.now()
    const reclaimedAfterCrash = acquireApplyLockAtomic(r3LockPath)
    assert.ok(Date.now() - t0 < 2000, 'crashed .op holder must be reclaimed promptly without waiting 5s')
    assert.equal(releaseApplyLockOwned(r3LockPath, { token: reclaimedAfterCrash.token }), true)

    // (c) Linux reused-PID .op owner (same boot, live PID, mismatched start ticks) is also reclaimed promptly
    if (process.platform === 'linux') {
      const staleOpToken = randomUUID()
      mkdirSync(r3OpDir, { mode: 0o700 })
      writeFileSync(
        join(r3OpDir, `${staleOpToken}.owner`),
        JSON.stringify({
          token: staleOpToken,
          pid: process.pid,
          host: hostname(),
          platform: process.platform,
          pidNamespace: readCurrentPidNs(),
          bootIdentity: readCurrentBootId(),
          machineIdentity: readCurrentMachineId(),
          processStartIdentity: 'linux-start-ticks:1'
        }),
        'utf8'
      )
      const reclaimedReused = acquireApplyLockAtomic(r3LockPath)
      assert.equal(releaseApplyLockOwned(r3LockPath, { token: reclaimedReused.token }), true)
    }

    // (d) Replaced .op generation is detected by isActive()/assertActive() and finally does NOT delete the newer generation
    const newerToken = randomUUID()
    withApplyLockOpMutex(r3LockPath, (opLock) => {
      assert.equal(opLock.isActive(), true)
      rmSync(r3OpDir, { recursive: true, force: true })
      mkdirSync(r3OpDir, { mode: 0o700 })
      writeFileSync(
        join(r3OpDir, `${newerToken}.owner`),
        JSON.stringify({
          token: newerToken,
          pid: process.pid,
          host: hostname(),
          platform: process.platform,
          pidNamespace: readCurrentPidNs(),
          bootIdentity: readCurrentBootId(),
          machineIdentity: readCurrentMachineId(),
          processStartIdentity:
            process.platform === 'linux' ? `linux-start-ticks:${readCurrentStartTicks(process.pid)}` : null
        }),
        'utf8'
      )
      assert.equal(opLock.isActive(), false, 'replaced .op generation must fail isActive()')
      assert.throws(() => opLock.assertActive(), (e) => e?.code === 'APPLY_LOCK_MUTEX_LOST')
    })
    assert.equal(existsSync(join(r3OpDir, `${newerToken}.owner`)), true, 'old .op finally must NOT delete newer generation')
    rmSync(r3OpDir, { recursive: true, force: true })

    console.log('✓ Test 28 passed: R3 apply.lock .op mutex enforces owner liveness & generation safety')
  }

  // 29. Regression (R4): rollback preserves Bot root directory 0700 permissions (both restored dir & retained backup)
  if (process.platform !== 'win32') {
    const r4Host = makeFakeHost(join(work, 'r4-host'))
    const r4Tpl = join(work, 'r4-tpl')
    mkdirSync(join(r4Tpl, 'files'), { recursive: true })
    writeFileSync(join(r4Tpl, 'files', 'SOUL.md'), '# Updated R4\n', 'utf8')
    writeFileSync(
      join(r4Tpl, 'template.json'),
      JSON.stringify({
        formatVersion: 3,
        slug: 'r4-bot',
        description: 'R4 root permissions test',
        bot: { name: 'R4 Bot', defaultFolder: 'r4-bot', agent: 'claude', avatar: null },
        variables: [],
        requirements: { agents: ['claude'], clis: [], notes: [] },
        tools: [],
        schedules: [],
        hasAvatarFile: false,
        hasMemorySeed: false
      }),
      'utf8'
    )

    applyBotTemplateToProfile(r4Host, r4Tpl, {}, activeDriver)
    const r4BotDir = join(r4Host.botsRoot, 'r4-bot')
    writeFileSync(join(r4BotDir, 'SOUL.md'), '# Original R4\n', 'utf8')
    chmodSync(r4BotDir, 0o700)
    assert.equal(statSync(r4BotDir).mode & 0o777, 0o700)

    const failWriteDriver = {
      readDocuments: activeDriver.readDocuments,
      writeDocuments() {
        throw new Error('Simulated R4 DB write failure')
      }
    }
    assert.throws(
      () => applyBotTemplateToProfile(r4Host, r4Tpl, { allowUpdate: true }, failWriteDriver),
      /Simulated R4 DB write failure/
    )
    assert.equal(readFileSync(join(r4BotDir, 'SOUL.md'), 'utf8'), '# Original R4\n')
    assert.equal(statSync(r4BotDir).mode & 0o777, 0o700, 'Bot root directory must remain 0700 after rollback')

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const failRestoreDriver = {
        readDocuments: activeDriver.readDocuments,
        writeDocuments() {
          chmodSync(r4Host.botsRoot, 0o555)
          throw new Error('Simulated R4 restore failure')
        }
      }
      let r4BackupRoot = null
      try {
        let caught = null
        try {
          applyBotTemplateToProfile(r4Host, r4Tpl, { allowUpdate: true }, failRestoreDriver)
        } catch (err) {
          caught = err
        }
        assert.ok(caught?.rollbackBackupPath)
        assert.equal(
          statSync(caught.rollbackBackupPath).mode & 0o777,
          0o700,
          'retained rollback backup root must also preserve 0700 mode'
        )
        r4BackupRoot = dirname(caught.rollbackBackupPath)
      } finally {
        chmodSync(r4Host.botsRoot, 0o755)
        if (r4BackupRoot) {
          rmSync(r4BackupRoot, { recursive: true, force: true })
        }
      }

      // Updating existing writable files inside a 0555 Bot root must succeed, keep 0555 on target, and clean up temp backup
      const r4RoHost = makeFakeHost(join(work, 'r4-ro-host'))
      const createdRo = applyBotTemplateToProfile(r4RoHost, r4Tpl, {}, activeDriver)
      const r4RoBotDir = join(r4RoHost.botsRoot, 'r4-bot')
      writeFileSync(join(r4Tpl, 'files', 'SOUL.md'), '# Updated Inside 0555 Root\n', 'utf8')
      const beforeRollbackDirs = new Set(readdirSync(tmpdir()).filter((n) => n.startsWith('orca-bot-rollback-')))
      chmodSync(r4RoBotDir, 0o555)
      try {
        const updatedRo = applyBotTemplateToProfile(r4RoHost, r4Tpl, { allowUpdate: true }, activeDriver)
        assert.equal(updatedRo.action, 'update')
        assert.equal(updatedRo.revision, createdRo.revision + 1, 'DB revision must advance on 0555 root update')
        assert.equal(readFileSync(join(r4RoBotDir, 'SOUL.md'), 'utf8'), '# Updated Inside 0555 Root\n')
        assert.equal(statSync(r4RoBotDir).mode & 0o777, 0o555, 'target Bot root must remain 0555 after update')
        const leakedRollbackDirs = readdirSync(tmpdir()).filter(
          (n) => n.startsWith('orca-bot-rollback-') && !beforeRollbackDirs.has(n)
        )
        assert.deepEqual(leakedRollbackDirs, [], 'temporary rollback backup must be cleaned up after 0555 root update')
      } finally {
        chmodSync(r4RoBotDir, 0o755)
      }
    }
    console.log('✓ Test 29 passed: R4 rollback preserves Bot root directory 0700 permissions & cleans 0555 backup')
  }

  // 30. Regression (R5 + R6): Linux Node entry script matching rejects trailing data args & template-spec optional fields
  {
    if (process.platform === 'linux') {
      const r5Dir = join(work, 'r5-node-entry')
      mkdirSync(r5Dir, { recursive: true })
      const normalScript = join(r5Dir, 'normal-worker.js')
      const preloadNamedOrcad = join(r5Dir, 'orcad-server.js')
      writeFileSync(normalScript, 'setInterval(() => {}, 1000);\n', 'utf8')
      writeFileSync(preloadNamedOrcad, '/* preload or server fixture */\n', 'utf8')
      const realEntryOrcad = join(r5Dir, 'sub', 'orcad-server.js')
      mkdirSync(dirname(realEntryOrcad), { recursive: true })
      writeFileSync(realEntryOrcad, 'setInterval(() => {}, 1000);\n', 'utf8')

      const spawnAndCheck = async (args, expectedOk, desc) => {
        const p = spawn(process.execPath, args, { stdio: 'ignore' })
        const exited = new Promise((r) => p.once('exit', r))
        try {
          const id = { bootId: readCurrentBootId(), linuxStartTicks: readCurrentStartTicks(p.pid) }
          const check = verifyProcessIdentityForSignal(p.pid, { kind: 'orcad', identity: id })
          assert.equal(check.ok, expectedOk, desc)
        } finally {
          p.kill('SIGTERM')
          await exited
        }
      }

      // Must reject: normal entry script with orcad-server.js passed as trailing data arg
      await spawnAndCheck(
        [normalScript, '/opt/orca/orcad-server.js'],
        false,
        'normal node entry script with trailing orcad-server.js data arg must be rejected'
      )
      await spawnAndCheck(
        ['-e', 'setInterval(() => {}, 1000)', 'orcad-server.js'],
        false,
        'node -e with trailing orcad-server.js arg must be rejected'
      )
      await spawnAndCheck(
        ['-r', preloadNamedOrcad, normalScript],
        false,
        'node -r orcad-server.js normal-worker.js must be rejected because entry is normal-worker.js'
      )

      // Must accept: recognized Node options followed by real orcad-server.js entry script
      await spawnAndCheck(
        ['--enable-source-maps', '--max-old-space-size=512', realEntryOrcad, '--flag', 'data'],
        true,
        'node with recognized options before orcad-server.js entry must be accepted'
      )
      await spawnAndCheck(
        ['--', realEntryOrcad, 'extra-data'],
        true,
        'node with -- terminator before orcad-server.js entry must be accepted'
      )
    }

    // Fail closed on unrecognized / non-file / malformed argv forms (including inline = and underscore aliases)
    assert.equal(isExpectedOrcaArgv(['node', 'normal.js', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--unknown-opt', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--unknown-opt=x', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--unknown_opt=x', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--build-snapshot-config=/x.json', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--build_snapshot_config=/x.json', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--experimental_sea_config=/x.json', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--experimental_config_file=/x.json', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--entry_url', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--enable-source-maps=true', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--max-old-space-size', '512', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '-pe', '1', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--eval=1', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '-', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '-c', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--test', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--require', '/opt/orca/orcad-server.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['node', '--require=/opt/orca/orcad-server.js', 'normal.js'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['orca', 'chat', 'serve'], 'orcad'), false)
    assert.equal(isExpectedOrcaArgv(['electron', '/opt/other-app', '/opt/orca'], 'desktop'), false)
    // Recognized inline / underscore options still identify a real orcad-server.js entry
    assert.equal(isExpectedOrcaArgv(['node', '-r', '/opt/preload.js', '/opt/orca/orcad-server.js'], 'orcad'), true)
    assert.equal(isExpectedOrcaArgv(['node', '--max-old-space-size=512', '/opt/orca/orcad-server.js'], 'orcad'), true)
    assert.equal(isExpectedOrcaArgv(['node', '--max_old_space_size=512', '--enable_source_maps', '--require=/opt/preload.js', '/opt/orca/orcad-server.js'], 'orcad'), true)
    assert.equal(isExpectedOrcaArgv(['node', '--inspect=0', '/opt/orca/orcad-server.js'], 'orcad'), true)

    // R6: template-spec.md must describe sidebarOrder and permissionMode as optional fields, not required fields
    const specDoc = readFileSync(join(ROOT_DIR, 'skills', 'orca-migrate', 'references', 'template-spec.md'), 'utf8')
    assert.equal(/required(?: stored)? fields \([^)]*sidebarOrder[^)]*\)/i.test(specDoc), false)
    assert.equal(/required(?: stored)? fields \([^)]*permissionMode[^)]*\)/i.test(specDoc), false)
    assert.match(specDoc, /optional fields \([^)]*sidebarOrder[^)]*permissionMode[^)]*\)/i)

    console.log('✓ Test 30 passed: R5 strict Linux Node entry matching & R6 template-spec optional fields')
  }

  console.log('\nALL TESTS PASSED')
} finally {
  rmSync(work, { recursive: true, force: true })
}
