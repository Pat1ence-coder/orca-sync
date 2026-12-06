import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { hashPayload, nodeSqliteDriver, resolveOrcaPaths } from '../worker/orca-store.mjs'
import { resolveRelaunchTarget, runOfflineApply } from '../worker/offline-apply.mjs'
import {
  applyBotPlanToProfile,
  buildExportGitCommands,
  buildPullGitCommands,
  expandLocalPath,
  exportBotsToFolder,
  findSecretsInText,
  inspectBackupFolder,
  listLocalBots,
  sanitizeScheduleForExport
} from '../worker/sync-core.mjs'

const hasNativeSqlite = (() => {
  try {
    const mod = typeof process.getBuiltinModule === 'function' ? process.getBuiltinModule('node:sqlite') : null
    return Boolean(mod && typeof mod.DatabaseSync === 'function')
  } catch {
    return false
  }
})()

const pythonHelper = {
  _py(script, payload) {
    const out = execFileSync('python3', ['-c', script], {
      input: JSON.stringify(payload),
      encoding: 'utf8'
    })
    return JSON.parse(out)
  },

  initDb(dbPath, profileId, revision, documents) {
    this._py(
      `
import hashlib, json, sqlite3, sys, time
req = json.loads(sys.stdin.read())
conn = sqlite3.connect(req["dbPath"])
conn.execute("PRAGMA journal_mode=WAL")
conn.executescript("""
CREATE TABLE IF NOT EXISTS profile_state_meta (
  key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS profile_state_documents (
  domain TEXT PRIMARY KEY NOT NULL, payload TEXT NOT NULL,
  domain_version INTEGER NOT NULL, revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, content_hash TEXT NOT NULL
);
""")
conn.execute("INSERT OR REPLACE INTO profile_state_meta (key, value) VALUES ('profile_id', ?)", (req["profileId"],))
conn.execute("INSERT OR REPLACE INTO profile_state_meta (key, value) VALUES ('revision', ?)", (str(req["revision"]),))
now = int(time.time() * 1000)
for domain, val in req["documents"].items():
    payload = json.dumps(val, separators=(",", ":"))
    h = hashlib.sha256(payload.encode("utf-8")).hexdigest()
    conn.execute(
        "INSERT OR REPLACE INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash) VALUES (?, ?, 1, ?, ?, ?)",
        (domain, payload, req["revision"], now, h),
    )
conn.commit()
conn.close()
print("{}")
`,
      { dbPath, profileId, revision, documents }
    )
  },

  inspectAllRows(dbPath) {
    return this._py(
      `
import json, sqlite3, sys
req = json.loads(sys.stdin.read())
conn = sqlite3.connect(f"file:{req['dbPath']}?mode=ro", uri=True)
meta = dict(conn.execute("SELECT key, value FROM profile_state_meta").fetchall())
docs = {
    d: {"payload": p, "domainVersion": dv, "revision": r, "updatedAt": u, "contentHash": h}
    for d, p, dv, r, u, h in conn.execute(
        "SELECT domain, payload, domain_version, revision, updated_at, content_hash FROM profile_state_documents"
    ).fetchall()
}
conn.close()
print(json.dumps({"meta": meta, "docs": docs}))
`,
      { dbPath }
    )
  },

  readDocuments(dbPath, domains) {
    return this._py(
      `
import json, sqlite3, sys
req = json.loads(sys.stdin.read())
conn = sqlite3.connect(f"file:{req['dbPath']}?mode=ro", uri=True)
row = conn.execute("SELECT value FROM profile_state_meta WHERE key = 'revision'").fetchone()
rev = int(row[0]) if row else 0
placeholders = ",".join("?" for _ in req["domains"])
rows = conn.execute(f"SELECT domain, payload FROM profile_state_documents WHERE domain IN ({placeholders})", req["domains"]).fetchall()
conn.close()
print(json.dumps({"revision": rev, "values": {d: json.loads(p) for d, p in rows}}))
`,
      { dbPath, domains }
    )
  },

  writeDocuments(dbPath, entries) {
    return this._py(
      `
import hashlib, json, sqlite3, sys, time
req = json.loads(sys.stdin.read())
conn = sqlite3.connect(req["dbPath"], timeout=5.0)
conn.execute("BEGIN IMMEDIATE")
row = conn.execute("SELECT value FROM profile_state_meta WHERE key = 'revision'").fetchone()
next_rev = (int(row[0]) if row else 0) + 1
now = int(time.time() * 1000)
for domain, val in req["entries"].items():
    if val is None:
        conn.execute("DELETE FROM profile_state_documents WHERE domain = ?", (domain,))
    else:
        payload = json.dumps(val, separators=(",", ":"))
        h = hashlib.sha256(payload.encode("utf-8")).hexdigest()
        conn.execute(
            """INSERT INTO profile_state_documents (domain, payload, domain_version, revision, updated_at, content_hash)
               VALUES (?, ?, 1, ?, ?, ?)
               ON CONFLICT(domain) DO UPDATE SET
                 payload = excluded.payload,
                 domain_version = excluded.domain_version,
                 revision = excluded.revision,
                 updated_at = excluded.updated_at,
                 content_hash = excluded.content_hash""",
            (domain, payload, next_rev, now, h),
        )
conn.execute(
    "INSERT INTO profile_state_meta (key, value) VALUES ('revision', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    (str(next_rev),),
)
conn.commit()
conn.execute("PRAGMA wal_checkpoint(TRUNCATE)")
conn.close()
print(json.dumps({"revision": next_rev}))
`,
      { dbPath, entries }
    )
  }
}

const activeDriver = hasNativeSqlite ? nodeSqliteDriver : pythonHelper
console.log(`Running tests with SQLite driver: ${hasNativeSqlite ? 'native node:sqlite' : 'python3 sqlite3 fallback'}`)

async function testSecretScannerAndSchedules() {
  assert.ok(findSecretsInText('Authorization: Bearer some-secret-token'))
  assert.ok(findSecretsInText('accessToken = abcdef123456'))
  assert.ok(findSecretsInText('eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signature123'))
  assert.ok(findSecretsInText('https://user:pass123@example.com/mcp'))
  assert.equal(findSecretsInText('# Scout\nAlways verify claims with experiments.'), null)

  // Real recurring schedule preserved; one-shot and event-triggered automations dropped.
  const ok = sanitizeScheduleForExport({
    name: 'Morning Digest',
    prompt: 'Summarize overnight issues',
    rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0',
    timezone: 'Asia/Shanghai',
    timezoneExplicit: true,
    agentId: 'antigravity',
    bot: { botId: 'b1', chat: { sessionId: 'secret-sess' }, resultsTo: { kind: 'slack-channel', channelId: 'C123' } }
  })
  assert.equal(ok.rrule, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0')
  assert.equal(ok.timezone, 'Asia/Shanghai')
  assert.equal('bot' in ok, false)
  assert.equal(sanitizeScheduleForExport({ name: 'Wait', prompt: 'x', rrule: 'FREQ=DAILY;COUNT=0', once: { by: 123 } }), null)
  assert.equal(
    sanitizeScheduleForExport({ name: 'PR Hook', prompt: 'x', rrule: 'FREQ=DAILY', on: [{ source: 'github', event: 'pr.opened' }] }),
    null
  )
  console.log('PASS: bot-text-scan rules & Orca schedule sanitization')
}

async function testGitCommandGeneratorsAndPathResolution() {
  // PowerShell single-quote safety against $var, $(...), backticks, and newlines
  const winExport = buildExportGitCommands({
    repoDir: 'C:\\Users\\alice\\.orca-profile-sync\\repo',
    repoUrl: 'git@github.com:alice/my-orca-bots.git',
    branch: 'main',
    commitMessage: "fix `$HOME $(whoami)\nline2",
    hasGitDir: true,
    plat: 'win32'
  })
  assert.ok(winExport.includes("git commit -m 'fix `$HOME $(whoami) line2'"), 'PowerShell must single-quote literals')
  assert.ok(winExport.includes("git checkout -B 'main'"))
  assert.ok(winExport.includes('if ($LASTEXITCODE -ne 0)'))

  // Reject leading-dash option injection
  assert.throws(() =>
    buildPullGitCommands({ repoDir: '/tmp/r', repoUrl: '--upload-pack=evil', branch: 'main', hasGitDir: false })
  )
  assert.throws(() =>
    buildExportGitCommands({ repoDir: '/tmp/r', repoUrl: 'git@x:y.git', branch: '-evil', hasGitDir: false })
  )

  // Tilde expansion
  assert.equal(expandLocalPath('~/my-bots', '/home/alice'), '/home/alice/my-bots')

  // Custom ORCA_USER_DATA_PATH derives botsRoot under userData/bots
  const customPaths = resolveOrcaPaths({
    env: { ORCA_USER_DATA_PATH: '/opt/custom-orca-data' },
    platform: 'linux',
    home: '/home/alice'
  })
  assert.equal(customPaths.botsRoot, '/opt/custom-orca-data/bots')

  // Linux empty ~/.config/Orca must not shadow ~/.orca that actually holds profiles
  const tmpHome = mkdtempSync(join(tmpdir(), 'orca-path-test-'))
  try {
    mkdirSync(join(tmpHome, '.config', 'Orca'), { recursive: true })
    mkdirSync(join(tmpHome, '.orca', 'profiles'), { recursive: true })
    const resolved = resolveOrcaPaths({
      home: tmpHome,
      platform: 'linux',
      env: { XDG_CONFIG_HOME: join(tmpHome, '.config') }
    })
    assert.equal(resolved.userDataPath, join(tmpHome, '.orca'))
    assert.equal(resolved.botsRoot, join(tmpHome, '.orca', 'bots'))
  } finally {
    rmSync(tmpHome, { recursive: true, force: true })
  }

  // Relaunch target: returns null for bare node (headless orcad)
  assert.equal(resolveRelaunchTarget('/home/u/.orca-remote/runtimes/node-x/bin/node', {}, 'linux'), null)
  assert.equal(resolveRelaunchTarget('C:\\Program Files\\nodejs\\node.exe', {}, 'win32'), null)
  assert.deepEqual(
    resolveRelaunchTarget('/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper', {}, 'darwin'),
    { command: 'open', args: ['-a', '/Applications/Orca.app'] }
  )
  assert.deepEqual(
    resolveRelaunchTarget('/tmp/.mount_Orca/orca-ide', { APPIMAGE: '/home/u/Orca.AppImage' }, 'linux'),
    { command: '/home/u/Orca.AppImage', args: [] }
  )
  console.log('PASS: shell quoting, path/botsRoot discovery & relaunch resolution')
}

async function testEndToEndBotSyncAndEdgeCases() {
  const root = mkdtempSync(join(tmpdir(), 'orca-bot-sync-e2e-'))
  try {
    const remoteBare = join(root, 'remote.git')
    mkdirSync(remoteBare, { recursive: true })
    execFileSync('git', ['init', '--bare', '-b', 'main', remoteBare], { stdio: 'ignore' })

    const gitConfigHome = join(root, 'git-home')
    mkdirSync(gitConfigHome, { recursive: true })
    writeFileSync(
      join(gitConfigHome, '.gitconfig'),
      '[user]\n  name = Orca Bot Sync Test\n  email = test@example.com\n',
      'utf8'
    )
    const gitEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(gitConfigHome, '.gitconfig') }

    // 1. Setup Machine A with BOTH a legacy bot (`antigravity` in `bots`) and a newer-agent bot (`cursor` in `botsNewerAgents`)
    const homeA = join(root, 'machine-a')
    const userDataA = join(homeA, '.orca')
    const profileDirA = join(userDataA, 'profiles', 'local-default')
    const dbA = join(profileDirA, 'profile-state.db')
    const botsRootA = join(userDataA, 'bots')
    mkdirSync(profileDirA, { recursive: true })
    mkdirSync(join(botsRootA, 'scout', 'memory'), { recursive: true })
    mkdirSync(join(botsRootA, 'scout', 'skills', 'triage'), { recursive: true })
    mkdirSync(join(botsRootA, 'scout', '.orca'), { recursive: true })
    mkdirSync(join(botsRootA, 'cursor-bot'), { recursive: true })

    writeFileSync(
      join(userDataA, 'orca-profile-index.json'),
      JSON.stringify({ schemaVersion: 1, activeProfileId: 'local-default', profiles: [] }),
      'utf8'
    )

    const scoutDirA = join(botsRootA, 'scout')
    writeFileSync(join(scoutDirA, 'SOUL.md'), '# Scout\nYou triage bugs carefully.\n', 'utf8')
    writeFileSync(join(scoutDirA, 'MEMORY.md'), '- 2026-12-01: Checkout uses Stripe.\n', 'utf8')
    writeFileSync(join(scoutDirA, 'memory', 'deploy.md'), 'Deploy runs via GitHub Actions.\n', 'utf8')
    writeFileSync(join(scoutDirA, 'skills', 'triage', 'SKILL.md'), '---\nname: triage\n---\nSteps...\n', 'utf8')
    writeFileSync(join(scoutDirA, 'avatar.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))
    // HTTP MCP tool (with query/auth that must be stripped) + command MCP tool (must be skipped)
    writeFileSync(
      join(scoutDirA, '.orca', 'bot-tools.json'),
      JSON.stringify({
        servers: [
          { name: 'linear-mcp', url: 'https://user:secret@mcp.example.com/v1?api_key=123#frag', headers: { Authorization: 'Bearer x' } },
          { name: 'local-cmd', command: 'npx', args: ['some-mcp'] }
        ]
      }),
      'utf8'
    )
    // Sensitive & unsafe files that MUST be skipped
    writeFileSync(join(scoutDirA, '.env'), 'SECRET=123\n', 'utf8')
    writeFileSync(join(scoutDirA, 'memory', 'leaked.md'), 'token=ghp_1234567890abcdefghijklmnopqrstuvwxyz1234\n', 'utf8')
    const outsideSecret = join(root, 'outside.txt')
    writeFileSync(outsideSecret, 'outside secret', 'utf8')
    symlinkSync(outsideSecret, join(scoutDirA, 'skills', 'triage', 'escape.md'))

    writeFileSync(join(botsRootA, 'cursor-bot', 'SOUL.md'), '# Cursor Bot\nReviews PRs.\n', 'utf8')

    const botIdA = '11111111-1111-4111-8111-111111111111'
    const botIdCursor = '22222222-2222-4222-8222-222222222222'
    pythonHelper.initDb(dbA, 'local-default', 7, {
      schemaVersion: 1,
      settings: { theme: 'machine-a-theme' },
      bots: [
        {
          id: botIdA,
          name: 'Scout',
          hostId: 'local',
          folder: 'scout',
          folderWorkspaceId: 'fw-old',
          agent: 'antigravity',
          avatar: 'upload:avatar.png',
          launch: { model: 'gemini-4-neon', options: { effort: 'xhigh' } },
          sidebarOrder: 0,
          paused: false,
          notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
          members: [{ id: 'm1', name: 'Alice' }],
          slack: { workspaceId: 'T123' },
          linear: { orgId: 'L123' },
          github: { installationId: 'G123' },
          chatSessionId: 'sess-old',
          createdAt: 1000,
          updatedAt: 2000
        }
      ],
      botsNewerAgents: [
        {
          id: botIdCursor,
          name: 'Cursor Bot',
          hostId: 'local',
          folder: 'cursor-bot',
          folderWorkspaceId: 'fw-cursor',
          agent: 'cursor',
          avatar: 'mascot:A1',
          sidebarOrder: 1,
          paused: false,
          notifications: { needsPermission: true, taskComplete: true, couldNotFinish: true },
          members: [],
          slack: null,
          linear: null,
          github: null,
          chatSessionId: null,
          createdAt: 1000,
          updatedAt: 2000
        }
      ],
      botOrder: [botIdA, botIdCursor],
      automations: [
        {
          id: 'auto-old-1',
          name: 'Morning Digest',
          prompt: 'Summarize overnight issues',
          precheck: { command: 'test -f /old/host', timeoutSeconds: 10 },
          agentId: 'antigravity',
          rrule: 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0',
          dtstart: 1000,
          timezone: 'UTC',
          timezoneExplicit: true,
          bot: { botId: botIdA, chat: { sessionId: 'old-chat' }, resultsTo: { kind: 'slack-channel', channelId: 'C1' } },
          projectId: '',
          executionTargetType: 'local',
          executionTargetId: 'local',
          schedulerOwner: 'local_host_service',
          workspaceMode: 'existing',
          workspaceId: 'folder:fw-old',
          baseBranch: null,
          reuseSession: false,
          enabled: true,
          nextRunAt: 2000,
          missedRunPolicy: 'run_once_within_grace',
          missedRunGraceMinutes: 720,
          createdAt: 1000,
          updatedAt: 1000
        },
        {
          id: 'auto-event-only',
          name: 'Slack Watcher',
          prompt: 'Watch #eng',
          agentId: 'antigravity',
          rrule: 'FREQ=DAILY',
          on: [{ source: 'slack', event: 'message' }],
          bot: { botId: botIdA },
          enabled: true
        }
      ]
    })

    const pathsA = resolveOrcaPaths({ home: homeA, platform: 'linux', env: { XDG_CONFIG_HOME: join(homeA, '.config') } })
    const listedA = listLocalBots(pathsA, activeDriver)
    assert.equal(listedA.length, 2, 'must list both legacy bots and botsNewerAgents')
    assert.equal(listedA[0].toolCount, 1)
    assert.equal(listedA[0].automationCount, 1, 'event-triggered automation must not be counted as portable schedule')

    // 2. Export both Bots, then execute generated Git commands in bash
    const repoA = join(root, 'machine-a', 'sync-repo')
    const exp = exportBotsToFolder(
      pathsA,
      repoA,
      { includeMemory: true, includeAutomations: true, botFolders: ['scout', 'cursor-bot'] },
      activeDriver
    )
    assert.deepEqual(exp.exportedBots, ['scout', 'cursor-bot'])
    assert.equal(exp.exportedAutomations, 1)
    assert.ok(exp.skippedFiles.some((f) => f.file.includes('leaked.md')))
    assert.ok(exp.skippedFiles.some((f) => f.file.includes('escape.md')))
    assert.ok(exp.skippedFiles.some((f) => f.file.includes('local-cmd')))

    const exportedScoutMeta = JSON.parse(readFileSync(join(repoA, 'bots', 'scout', 'meta.json'), 'utf8'))
    assert.deepEqual(exportedScoutMeta.tools, [{ name: 'linear-mcp', url: 'https://mcp.example.com/v1' }])
    assert.equal(exportedScoutMeta.schedules.length, 1)
    assert.equal(exportedScoutMeta.schedules[0].rrule, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0')

    const exportCmds = buildExportGitCommands({
      repoDir: repoA,
      repoUrl: remoteBare,
      branch: 'main',
      commitMessage: 'initial bot backup'
    })
    execFileSync('bash', ['-euo', 'pipefail', '-c', exportCmds], { env: gitEnv, stdio: 'ignore' })

    // 3. Setup fresh Machine B & execute generated git clone command
    const userDataB = join(root, 'machine-b', 'Orca')
    const profileDirB = join(userDataB, 'profiles', 'local')
    const dbB = join(profileDirB, 'profile-state.db')
    const botsRootB = join(root, 'machine-b', '.orca', 'bots')
    mkdirSync(profileDirB, { recursive: true })
    writeFileSync(
      join(userDataB, 'orca-profile-index.json'),
      JSON.stringify({ schemaVersion: 1, activeProfileId: 'local', profiles: [] }),
      'utf8'
    )
    pythonHelper.initDb(dbB, 'local', 3, {
      schemaVersion: 1,
      settings: { theme: 'machine-b-untouched' }
    })

    const pathsB = resolveOrcaPaths({ userDataPath: userDataB, botsRoot: botsRootB })
    const repoB = join(root, 'machine-b', 'sync-repo')
    const pullCmds = buildPullGitCommands({ repoDir: repoB, repoUrl: remoteBare, branch: 'main' })
    execFileSync('bash', ['-euo', 'pipefail', '-c', pullCmds], { env: gitEnv, stdio: 'ignore' })

    const inspectedB = inspectBackupFolder(repoB, [])
    assert.equal(inspectedB.error, null)
    assert.equal(inspectedB.manifest.bots.length, 2)

    // Verify corrupt manifest returns error instead of throwing
    const badRepo = join(root, 'bad-repo')
    mkdirSync(badRepo, { recursive: true })
    writeFileSync(join(badRepo, 'manifest.json'), '<<<<<<< HEAD\n{bad', 'utf8')
    const badInspected = inspectBackupFolder(badRepo, [])
    assert.equal(badInspected.manifest, null)
    assert.ok(badInspected.error.includes('manifest.json'))

    // 4. Test real offline-apply CLI entry invoked through a SYMLINK (if Node 24 is running, tests real nodeSqliteDriver via CLI!)
    const fakeOrca = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    })
    const planPath = join(root, 'plan.json')
    const receiptPath = join(root, 'receipt.json')
    const lockPath = join(root, 'apply.lock')
    writeFileSync(
      planPath,
      JSON.stringify({
        orcaPid: fakeOrca.pid,
        platform: process.platform,
        initialDelayMs: 50,
        autoQuit: true,
        autoRelaunch: false,
        lockPath,
        paths: pathsB,
        repoDir: repoB,
        receiptPath,
        restoreAutomations: true,
        botFolders: ['scout', 'cursor-bot']
      }),
      'utf8'
    )
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid }), 'utf8')

    if (hasNativeSqlite) {
      const symlinkedScript = join(root, 'symlink-offline-apply.mjs')
      symlinkSync(join(process.cwd(), 'worker', 'offline-apply.mjs'), symlinkedScript)
      // Use async spawn (not execFileSync) so our event loop reaps fakeOrca as soon as it exits on SIGTERM.
      await new Promise((resolveExit, rejectExit) => {
        const helper = spawn(process.execPath, [symlinkedScript, planPath], { stdio: 'inherit' })
        helper.on('error', rejectExit)
        helper.on('exit', (code) =>
          code === 0 ? resolveExit() : rejectExit(new Error(`offline-apply exited with code ${code}`))
        )
      })
    } else {
      await runOfflineApply(planPath, { driver: activeDriver, timeoutMs: 10_000, settleMs: 50 })
    }

    assert.equal(existsSync(lockPath), false, 'lockfile must be cleaned after offline-apply')
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8'))
    assert.equal(receipt.status, 'success')
    assert.deepEqual(receipt.restoredBots, ['scout', 'cursor-bot'])
    assert.equal(receipt.restoredAutomations, 1)
    assert.equal(existsSync(join(receipt.backupPath, 'profile-state.db')), true)

    // 5. Verify Machine B SQLite: settings untouched, bots/botsNewerAgents partitioned, NO firstRun:false, real Automation schema
    const rawB = pythonHelper.inspectAllRows(dbB)
    assert.equal(rawB.meta.revision, '4')
    assert.equal(rawB.docs.settings.revision, 3)

    for (const domain of ['bots', 'botsNewerAgents', 'botOrder', 'projectGroups', 'folderWorkspaces', 'automations']) {
      const doc = rawB.docs[domain]
      assert.ok(doc, `domain ${domain} must exist`)
      assert.equal(doc.revision, 4)
      assert.equal(doc.contentHash, hashPayload(doc.payload))
    }

    const legacyBotsB = JSON.parse(rawB.docs.bots.payload)
    const newerBotsB = JSON.parse(rawB.docs.botsNewerAgents.payload)
    assert.equal(legacyBotsB.length, 1)
    assert.equal(newerBotsB.length, 1)
    const restoredScout = legacyBotsB[0]
    assert.equal('firstRun' in restoredScout, false, 'P0: firstRun must be omitted, never false')
    assert.equal(restoredScout.sidebarOrder, 0)
    assert.equal(newerBotsB[0].agent, 'cursor')
    assert.equal('firstRun' in newerBotsB[0], false)

    const automationsB = JSON.parse(rawB.docs.automations.payload)
    assert.equal(automationsB.length, 1)
    assert.equal(automationsB[0].rrule, 'FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR;BYHOUR=9;BYMINUTE=0')
    assert.equal(automationsB[0].agentId, 'antigravity')
    assert.equal(automationsB[0].workspaceMode, 'existing')
    assert.equal(automationsB[0].workspaceId, `folder:${restoredScout.folderWorkspaceId}`)
    assert.equal(automationsB[0].enabled, false)
    assert.equal(automationsB[0].missedRunPolicy, 'run_once_within_grace')
    assert.deepEqual(automationsB[0].bot, { botId: restoredScout.id })

    // Verify restored HTTP MCP tools
    const restoredTools = JSON.parse(readFileSync(join(botsRootB, 'scout', '.orca', 'bot-tools.json'), 'utf8'))
    assert.deepEqual(restoredTools.servers, [{ name: 'linear-mcp', url: 'https://mcp.example.com/v1' }])

    // 6. Test update edge cases: deleted skill, removed avatar.png, cleared launch, renamed bot, preserved members, symlink target
    rmSync(join(repoB, 'bots', 'scout', 'files', 'skills'), { recursive: true, force: true })
    rmSync(join(repoB, 'bots', 'scout', 'avatar.png'), { force: true })
    const updatedMeta = JSON.parse(readFileSync(join(repoB, 'bots', 'scout', 'meta.json'), 'utf8'))
    updatedMeta.bot.name = 'Scout Renamed'
    updatedMeta.bot.avatar = 'mascot:B1'
    delete updatedMeta.bot.launch
    updatedMeta.hasAvatarFile = false
    writeFileSync(join(repoB, 'bots', 'scout', 'meta.json'), JSON.stringify(updatedMeta, null, 2), 'utf8')

    // Inject local credential into bot-tools.json to confirm update preserves it for same URL
    writeFileSync(
      join(botsRootB, 'scout', '.orca', 'bot-tools.json'),
      JSON.stringify({ servers: [{ name: 'linear-mcp', url: 'https://mcp.example.com/v1', credential: 'cred-local-1' }] }),
      'utf8'
    )
    // Inject a symlink at target SOUL.md to confirm copyTreeSafe unlinks instead of writing through it
    const innocentTarget = join(root, 'innocent.txt')
    writeFileSync(innocentTarget, 'do-not-overwrite', 'utf8')
    rmSync(join(botsRootB, 'scout', 'SOUL.md'), { force: true })
    symlinkSync(innocentTarget, join(botsRootB, 'scout', 'SOUL.md'))

    const secondApply = applyBotPlanToProfile(
      pathsB,
      repoB,
      { restoreAutomations: true, botFolders: ['scout'] },
      activeDriver
    )
    assert.equal(secondApply.restoredAutomations, 0, 'duplicate schedule must not be added')
    assert.equal(readFileSync(innocentTarget, 'utf8'), 'do-not-overwrite', 'symlink target must never be written through')
    assert.equal(lstatSync(join(botsRootB, 'scout', 'SOUL.md')).isSymbolicLink(), false)
    assert.equal(existsSync(join(botsRootB, 'scout', 'skills', 'triage', 'SKILL.md')), false, 'stale skill must be removed')
    assert.equal(existsSync(join(botsRootB, 'scout', 'avatar.png')), false, 'stale avatar.png must be removed')
    const keptTools = JSON.parse(readFileSync(join(botsRootB, 'scout', '.orca', 'bot-tools.json'), 'utf8'))
    assert.equal(keptTools.servers[0].credential, 'cred-local-1', 'local tool credential must be preserved')

    const afterUpdate = pythonHelper.inspectAllRows(dbB)
    const scoutAfter = JSON.parse(afterUpdate.docs.bots.payload)[0]
    assert.equal(scoutAfter.id, restoredScout.id)
    assert.equal(scoutAfter.name, 'Scout Renamed')
    assert.equal('launch' in scoutAfter, false, 'cleared launch field must be removed on update')
    const fwAfter = JSON.parse(afterUpdate.docs.folderWorkspaces.payload).find((w) => w.id === scoutAfter.folderWorkspaceId)
    assert.equal(fwAfter.name, 'Scout Renamed', 'folderWorkspace.name must sync with renamed Bot')

    // 7. Test filesystem rollback when DB write fails mid-apply
    writeFileSync(join(botsRootB, 'scout', 'SOUL.md'), '# Original Before Failed Apply\n', 'utf8')
    const failingDriver = {
      readDocuments: (...args) => activeDriver.readDocuments(...args),
      writeDocuments: () => {
        throw new Error('simulated sqlite write error')
      }
    }
    assert.throws(
      () => applyBotPlanToProfile(pathsB, repoB, { restoreAutomations: false, botFolders: ['scout'] }, failingDriver),
      /simulated sqlite write error/
    )
    assert.equal(
      readFileSync(join(botsRootB, 'scout', 'SOUL.md'), 'utf8'),
      '# Original Before Failed Apply\n',
      'filesystem changes must roll back on DB write error'
    )

    // 8. Test post-quit failure in runOfflineApply still relaunches Orca
    const relaunchMarker = join(root, 'relaunched.txt')
    const fakeOrca2 = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000)'], {
      stdio: 'ignore'
    })
    const failPlanPath = join(root, 'fail-plan.json')
    const failReceiptPath = join(root, 'fail-receipt.json')
    writeFileSync(
      failPlanPath,
      JSON.stringify({
        orcaPid: fakeOrca2.pid,
        platform: process.platform,
        relaunch: {
          command: process.execPath,
          args: ['-e', `require("node:fs").writeFileSync(${JSON.stringify(relaunchMarker)}, "ok")`]
        },
        initialDelayMs: 30,
        autoQuit: true,
        autoRelaunch: true,
        paths: pathsB,
        repoDir: repoB,
        receiptPath: failReceiptPath,
        restoreAutomations: false,
        botFolders: ['nonexistent-bot']
      }),
      'utf8'
    )
    await assert.rejects(() => runOfflineApply(failPlanPath, { driver: activeDriver, timeoutMs: 10_000, settleMs: 30 }))
    // Wait briefly for detached relaunch command to write marker
    for (let i = 0; i < 30 && !existsSync(relaunchMarker); i++) {
      await new Promise((r) => setTimeout(r, 50))
    }
    assert.equal(existsSync(relaunchMarker), true, 'Orca must still be relaunched after post-quit apply failure')
    assert.equal(JSON.parse(readFileSync(failReceiptPath, 'utf8')).status, 'error')

    console.log('PASS: end-to-end Bot-only sync, botsNewerAgents, real Automation schema, MCP tools, rollback & error relaunch')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

await testSecretScannerAndSchedules()
await testGitCommandGeneratorsAndPathResolution()
await testEndToEndBotSyncAndEdgeCases()
console.log('ALL TESTS PASSED')
