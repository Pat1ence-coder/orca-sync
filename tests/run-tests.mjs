import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectRunningOrca,
  hashPayload,
  isPidAlive,
  nodeSqliteDriver,
  resolveOrcaBotsRoot,
  resolveOrcaPaths,
  resolveOrcaUserDataPath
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
  findSecretsInText,
  inspectTemplatesFolder,
  listLocalBots,
  partitionStoredBots,
  renderTemplateText,
  VALID_BOT_FOLDER,
  validateBotTemplate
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
    const cliTplDir = join(work, 'cli-repo', 'bots', 'cli-bot')
    execFileSync(process.execPath, [CLI_SCRIPT, 'export', 'cli-bot', '--out', cliTplDir, '--user-data', cliHost.userDataPath, '--json'])
    const valOut = JSON.parse(execFileSync(process.execPath, [CLI_SCRIPT, 'validate', cliTplDir, '--json'], { encoding: 'utf8' }))
    assert.equal(valOut.ok, true)

    const targetCliHost = makeFakeHost(join(work, 'cli-target'))
    const fakeOrcad = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], {
      stdio: 'ignore'
    })
    const fakeExited = new Promise((resolveExit) => fakeOrcad.once('exit', resolveExit))
    writeFileSync(join(targetCliHost.userDataPath, 'orcad.lock'), JSON.stringify({ pid: fakeOrcad.pid, role: 'orcad' }), 'utf8')

    // Without --stop-orcad: must refuse
    assert.throws(
      () => execFileSync(process.execPath, [CLI_SCRIPT, 'apply', cliTplDir, '--user-data', targetCliHost.userDataPath], { stdio: 'pipe' }),
      /orcad is running/i
    )

    // With --stop-orcad: async spawn so parent can reap fakeOrcad after SIGTERM
    const applyProc = spawn(
      process.execPath,
      [CLI_SCRIPT, 'apply', cliTplDir, '--user-data', targetCliHost.userDataPath, '--stop-orcad', '--json'],
      { stdio: ['ignore', 'pipe', 'pipe'] }
    )
    let stdout = ''
    let stderr = ''
    applyProc.stdout.on('data', (d) => (stdout += d.toString()))
    applyProc.stderr.on('data', (d) => (stderr += d.toString()))
    const [code] = await Promise.all([new Promise((r) => applyProc.once('exit', r)), fakeExited])
    assert.equal(code, 0, `CLI apply --stop-orcad failed: ${stderr}`)
    const applyRes = JSON.parse(stdout)
    assert.equal(applyRes.folder, 'cli-bot')
    assert.equal(listLocalBots(targetCliHost, activeDriver).length, 1)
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
    const runCliAsync = (args) =>
      new Promise((resolveRun) => {
        const proc = spawn(process.execPath, [CLI_SCRIPT, ...args], { stdio: ['ignore', 'pipe', 'pipe'] })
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

    const fakeOrcad = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => process.exit(0)); setInterval(() => {}, 1000)"], {
      stdio: 'ignore'
    })
    let fakeOrcadExited = false
    const fakeExitPromise = new Promise((resolveExit) =>
      fakeOrcad.once('exit', () => {
        fakeOrcadExited = true
        resolveExit()
      })
    )
    writeFileSync(join(h7Host.userDataPath, 'orcad.lock'), JSON.stringify({ pid: fakeOrcad.pid, role: 'orcad' }), 'utf8')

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
        assert.equal(fakeOrcadExited, false, `${tc.label}: --stop-orcad must NOT stop orcad before validation fails`)
        assert.equal(isPidAlive(fakeOrcad.pid), true, `${tc.label}: fake orcad must still be alive`)
      }
    } finally {
      if (!fakeOrcadExited) {
        fakeOrcad.kill('SIGTERM')
        await fakeExitPromise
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
    const readCurrentStartTicks = (pid) => {
      if (process.platform !== 'linux') return null
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
        const idx = stat.lastIndexOf(')')
        return idx === -1 ? null : (stat.slice(idx + 1).trim().split(/\s+/)[19] ?? null)
      } catch {
        return null
      }
    }
    const readCurrentBootId = () => {
      if (process.platform !== 'linux') return null
      try {
        return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || null
      } catch {
        return null
      }
    }
    const readCurrentMachineId = () => {
      if (process.platform !== 'linux') return null
      try {
        return readFileSync('/etc/machine-id', 'utf8').trim() || null
      } catch {
        return null
      }
    }
    const readCurrentPidNs = () => {
      if (process.platform !== 'linux') return null
      try {
        return readlinkSync('/proc/self/ns/pid')
      } catch {
        return null
      }
    }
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
      writeFileSync(join(workerHost.userDataPath, 'orca-runtime.json'), JSON.stringify({ pid: process.pid }), 'utf8')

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
      const out = JSON.parse(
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
      // Clean up any spawned detached offline-apply waiting for parent PID
      const lockPath = join(workerSyncHome, 'apply.lock')
      if (existsSync(lockPath)) {
        try {
          const lk = JSON.parse(readFileSync(lockPath, 'utf8'))
          if (lk?.pid && lk.pid !== process.pid && isPidAlive(lk.pid)) {
            process.kill(lk.pid, 'SIGTERM')
          }
        } catch {}
      }
      assert.equal(out.r1Status, 'fulfilled', 'first worker instantiate call should succeed')
      assert.equal(out.r2Status, 'rejected', 'concurrent second worker instantiate call must fail atomic lock')
      assert.match(out.r2Reason, /正在等待执行|lock|重复触发/i)
      assert.equal(out.planOrcaPid, process.pid, 'worker plan must prefer alive PID from orca-runtime.json')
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
      await runOfflineApply(planForeign, { driver: activeDriver, settleMs: 0 })
      assert.equal(existsSync(foreignLockPath), true, 'offline-apply must NOT delete another owner lock file')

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

  console.log('\nALL TESTS PASSED')
} finally {
  rmSync(work, { recursive: true, force: true })
}
