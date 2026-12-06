import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectRunningOrca,
  hashPayload,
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
  validateBotTemplate
} from '../skills/orca-migrate/scripts/template-core.mjs'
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
    writeFileSync(join(botDirA, 'avatar.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]))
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
      () => applyBotTemplateToProfile(hostB, tplDir, { vars: { papers_dir: '/should-rollback' } }, failingDriver),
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

  console.log('\nALL TESTS PASSED')
} finally {
  rmSync(work, { recursive: true, force: true })
}
