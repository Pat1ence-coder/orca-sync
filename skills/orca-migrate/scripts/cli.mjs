import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import {
  acquireApplyLockAtomic,
  detectRunningOrca,
  isPidAlive,
  readProfileSnapshot,
  releaseApplyLockOwned,
  resolveApplyLockPath,
  resolveOrcaPaths,
  verifyProcessIdentityForSignal
} from './orca-store.mjs'
import {
  ALL_SETTINGS_CATEGORIES,
  applySettingsBundleToProfile,
  exportSettingsBundle,
  validateSettingsBundle
} from './settings-core.mjs'
import {
  APPLY_DOMAINS,
  applyBotTemplateToProfile,
  assertValidTargetBotHome,
  exportBotTemplate,
  listLocalBots,
  mergeStoredBots,
  VALID_BOT_AGENTS,
  VALID_BOT_FOLDER,
  validateBotName,
  validateBotTemplate
} from './template-core.mjs'

const STOP_ORCAD_TIMEOUT_MS = 30_000
const POLL_INTERVAL_MS = 250
const POST_EXIT_SETTLE_MS = 600

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

function readVarsFile(varsPath) {
  if (!varsPath) {
    return {}
  }
  const abs = resolve(varsPath)
  if (!existsSync(abs)) {
    throw new Error(`Variables file not found: ${abs}`)
  }
  const parsed = JSON.parse(readFileSync(abs, 'utf8'))
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Variables file must contain a JSON object: ${abs}`)
  }
  return parsed
}

function parseCsvList(raw) {
  if (!raw) {
    return []
  }
  return String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

function acquireCliApplyLock(command) {
  const lockPath = resolveApplyLockPath()
  try {
    return acquireApplyLockAtomic(lockPath, { source: 'cli', command })
  } catch (error) {
    if (error?.code === 'APPLY_LOCK_ACTIVE') {
      throw new Error(
        `Another offline apply task is active (${error.activePid ? `PID ${error.activePid}, ` : ''}lock ${lockPath}); aborting to avoid concurrent DB writes.`
      )
    }
    throw error
  }
}

/** Ensures Orca / orcad is not holding profile-state.db before any offline write. */
async function ensureOrcaStopped(paths, { stopOrcad = false } = {}) {
  const proc = detectRunningOrca(paths.userDataPath)
  if (!proc.running) {
    return { stoppedOrcadPid: null }
  }

  if (!stopOrcad) {
    if (proc.kind === 'orcad') {
      throw new Error(
        `Remote orcad is running (PID ${proc.pid}). Disconnect Orca Desktop from this SSH host first, then stop orcad or re-run with --stop-orcad.`
      )
    }
    if (proc.kind === 'restarting') {
      throw new Error(
        `Orca runtime is currently restarting (${proc.source}). Wait for restart to finish and stop Orca before running apply.`
      )
    }
    if (proc.kind === 'participant' || proc.kind === 'maintenance') {
      throw new Error(
        `Profile state is currently held by an active ${proc.kind} (${proc.pid ? `PID ${proc.pid}, ` : ''}${proc.source}). Stop Orca/orcad before running apply.`
      )
    }
    throw new Error(
      `Orca Desktop is running (PID ${proc.pid}). Quit Orca Desktop completely before running apply.`
    )
  }

  if (proc.kind !== 'orcad') {
    throw new Error(
      `--stop-orcad only stops headless remote orcad; detected ${proc.kind}${proc.pid ? ` (PID ${proc.pid})` : ''} (${proc.source}) which must stop cleanly before running apply.`
    )
  }

  const identityCheck = verifyProcessIdentityForSignal(proc.pid, proc)
  if (!identityCheck.ok) {
    throw new Error(
      `Refusing to send SIGTERM to PID ${proc.pid}: ${identityCheck.reason}. Verify orcad is not running and remove stale ${proc.source} if appropriate.`
    )
  }

  try {
    process.kill(proc.pid, 'SIGTERM')
  } catch (error) {
    if (error?.code !== 'ESRCH') {
      throw error
    }
  }

  const deadline = Date.now() + STOP_ORCAD_TIMEOUT_MS
  while (isPidAlive(proc.pid)) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for orcad (PID ${proc.pid}) to exit; database was left untouched.`)
    }
    await sleep(POLL_INTERVAL_MS)
  }

  await sleep(POST_EXIT_SETTLE_MS)

  // Guard against Orca Desktop auto-reconnecting over SSH and respawning a brand-new orcad PID.
  const recheck = detectRunningOrca(paths.userDataPath)
  if (recheck.running) {
    throw new Error(
      `A new orcad process (PID ${recheck.pid}) started immediately after stopping PID ${proc.pid} (likely Desktop SSH auto-reconnect). Disconnect the SSH host in Orca Desktop first and retry.`
    )
  }

  return { stoppedOrcadPid: proc.pid }
}

function printResult(result, asJson) {
  if (asJson) {
    console.log(JSON.stringify(result, null, 2))
    return
  }
  console.log(JSON.stringify(result, null, 2))
}

function printUsage() {
  console.log(
    [
      'Usage: orca-bot-sync <command> [args] [options]',
      '',
      'Bot Template commands:',
      '  status [--user-data <dir>] [--json]',
      '  list [--user-data <dir>] [--json]',
      '  export <bot-folder> --out <template-dir> [--slug <slug>] [--description <text>] [--with-memory-seed] [--user-data <dir>] [--json]',
      '  validate <template-dir> [--vars <vars.json>] [--include-memory-seed] [--json]',
      '  apply <template-dir> [--vars <vars.json>] [--folder <folder>] [--name <name>] [--agent <agent>]',
      '        [--update] [--include-memory-seed] [--restore-automations] [--stop-orcad] [--dry-run] [--user-data <dir>] [--json]',
      '',
      'Experimental General Settings commands (requires --experimental-settings + user confirmation):',
      `  export-settings --out <file> --experimental-settings [--categories ${ALL_SETTINGS_CATEGORIES.join(',')}] [--include-keys k1,k2] [--user-data <dir>] [--json]`,
      '  validate-settings <file> [--json]',
      '  apply-settings <file> --experimental-settings [--categories a,b] [--stop-orcad] [--dry-run] [--user-data <dir>] [--json]'
    ].join('\n')
  )
}

async function main() {
  const argv = process.argv.slice(2)
  const command = argv[0]
  if (!command || command === '-h' || command === '--help') {
    printUsage()
    return
  }

  const parsed = parseArgs({
    args: argv.slice(1),
    allowPositionals: true,
    options: {
      'user-data': { type: 'string' },
      out: { type: 'string' },
      slug: { type: 'string' },
      description: { type: 'string' },
      vars: { type: 'string' },
      folder: { type: 'string' },
      name: { type: 'string' },
      agent: { type: 'string' },
      categories: { type: 'string' },
      'include-keys': { type: 'string' },
      'with-memory-seed': { type: 'boolean', default: false },
      'include-memory-seed': { type: 'boolean', default: false },
      'restore-automations': { type: 'boolean', default: false },
      update: { type: 'boolean', default: false },
      'stop-orcad': { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      'experimental-settings': { type: 'boolean', default: false },
      json: { type: 'boolean', default: false }
    }
  })

  const flags = parsed.values
  const positionals = parsed.positionals
  const paths = resolveOrcaPaths(flags['user-data'] ? { userDataPath: resolve(flags['user-data']) } : {})

  if (command === 'status') {
    const running = detectRunningOrca(paths.userDataPath)
    printResult(
      {
        platform: process.platform,
        nodeVersion: process.version,
        paths,
        dbExists: existsSync(paths.dbPath),
        orcaProcess: running,
        safeToApplyOffline: !running.running
      },
      flags.json
    )
    return
  }

  if (command === 'list') {
    const bots = listLocalBots(paths)
    printResult({ paths, bots }, flags.json)
    return
  }

  if (command === 'export') {
    const botFolder = positionals[0]
    if (!botFolder) {
      throw new Error('Missing <bot-folder>. Example: orca-bot-sync export my-bot --out ./bots/my-bot')
    }
    if (!flags.out) {
      throw new Error('Missing --out <template-dir>.')
    }
    const result = exportBotTemplate(paths, botFolder, resolve(flags.out), {
      slug: flags.slug || botFolder,
      description: flags.description || '',
      withMemorySeed: Boolean(flags['with-memory-seed'])
    })
    printResult(result, flags.json)
    return
  }

  if (command === 'validate') {
    const templateDir = positionals[0]
    if (!templateDir) {
      throw new Error('Missing <template-dir>.')
    }
    const vars = flags.vars ? readVarsFile(flags.vars) : null
    const result = validateBotTemplate(resolve(templateDir), {
      vars,
      includeMemorySeed: Boolean(flags['include-memory-seed'])
    })
    printResult(
      {
        ok: result.ok,
        errors: result.errors,
        warnings: result.warnings,
        hardcodedPaths: result.hardcodedPaths,
        declaredKeys: result.declaredKeys,
        ...(vars !== null ? { resolvedVars: result.resolvedVars } : {})
      },
      flags.json
    )
    if (!result.ok) {
      process.exitCode = 1
    }
    return
  }

  if (command === 'apply') {
    const templateDir = positionals[0]
    if (!templateDir) {
      throw new Error('Missing <template-dir>.')
    }
    const resolvedTemplateDir = resolve(templateDir)
    const vars = readVarsFile(flags.vars)
    const includeMemorySeed = Boolean(flags['include-memory-seed'])
    if (!flags['dry-run']) {
      const validation = validateBotTemplate(resolvedTemplateDir, { vars, includeMemorySeed })
      if (!validation.ok) {
        throw new Error(`Template validation failed: ${validation.errors.join('; ')}`)
      }
      const folder = flags.folder?.trim() || validation.template.bot.defaultFolder || validation.template.slug
      if (!VALID_BOT_FOLDER.test(folder)) {
        throw new Error(`Invalid target bot folder "${folder}" (must match ${VALID_BOT_FOLDER})`)
      }
      const rawName = flags.name !== undefined ? flags.name : validation.template.bot.name
      const nameErr = validateBotName(rawName)
      if (nameErr) {
        throw new Error(`Invalid target bot name: ${nameErr}`)
      }
      const targetName = rawName.trim()
      const agent = flags.agent !== undefined ? String(flags.agent).trim() : validation.template.bot.agent || 'claude'
      if (!VALID_BOT_AGENTS.has(agent)) {
        throw new Error(`Invalid target agent "${agent}" (not a supported Orca agent)`)
      }
      const targetHomeStat = assertValidTargetBotHome(join(paths.botsRoot, folder))
      const snap = readProfileSnapshot(paths.dbPath, APPLY_DOMAINS)
      const allBots = mergeStoredBots(snap.values)
      const existingIdx = allBots.findIndex((b) => b.folder === folder)
      const selfBotId = existingIdx >= 0 ? allBots[existingIdx].id : null
      const nameConflict = allBots.find(
        (b) => b.id !== selfBotId && typeof b?.name === 'string' && b.name.trim().toLowerCase() === targetName.toLowerCase()
      )
      if (nameConflict) {
        throw new Error(
          `Bot name "${targetName}" is already used by "${nameConflict.name}" (${nameConflict.folder}). Pass --name <unique-name> to choose a distinct name.`
        )
      }
      if ((existingIdx >= 0 || Boolean(targetHomeStat)) && !flags.update) {
        throw new Error(
          `Target bot folder "${folder}" already exists. Pass --update to overwrite it, or pass --folder <new-folder> to create a separate instance.`
        )
      }
      const applyLock = acquireCliApplyLock('apply')
      try {
        await ensureOrcaStopped(paths, { stopOrcad: Boolean(flags['stop-orcad']) })
        const result = applyBotTemplateToProfile(paths, resolvedTemplateDir, {
          vars,
          targetFolder: flags.folder,
          targetName: flags.name,
          targetAgent: flags.agent,
          includeMemorySeed,
          restoreAutomations: Boolean(flags['restore-automations']),
          allowUpdate: Boolean(flags.update),
          dryRun: false
        })
        printResult(result, flags.json)
      } finally {
        releaseApplyLockOwned(applyLock.lockPath, { token: applyLock.token })
      }
      return
    }
    const result = applyBotTemplateToProfile(paths, resolvedTemplateDir, {
      vars,
      targetFolder: flags.folder,
      targetName: flags.name,
      targetAgent: flags.agent,
      includeMemorySeed,
      restoreAutomations: Boolean(flags['restore-automations']),
      allowUpdate: Boolean(flags.update),
      dryRun: true
    })
    printResult(result, flags.json)
    return
  }

  if (command === 'export-settings') {
    if (!flags['experimental-settings']) {
      throw new Error(
        'General settings migration is EXPERIMENTAL. Confirm with the user first and pass --experimental-settings.'
      )
    }
    if (!flags.out) {
      throw new Error('Missing --out <file>. Example: --out ./settings/orca-settings.json')
    }
    const result = exportSettingsBundle(paths, resolve(flags.out), {
      categories: parseCsvList(flags.categories),
      includeKeys: parseCsvList(flags['include-keys'])
    })
    printResult(result, flags.json)
    return
  }

  if (command === 'validate-settings') {
    const bundlePath = positionals[0]
    if (!bundlePath) {
      throw new Error('Missing <file>.')
    }
    const result = validateSettingsBundle(resolve(bundlePath))
    printResult(
      {
        ok: result.ok,
        errors: result.errors,
        warnings: result.warnings,
        hardcodedPaths: result.hardcodedPaths
      },
      flags.json
    )
    if (!result.ok) {
      process.exitCode = 1
    }
    return
  }

  if (command === 'apply-settings') {
    if (!flags['experimental-settings']) {
      throw new Error(
        'General settings migration is EXPERIMENTAL. Confirm with the user first and pass --experimental-settings.'
      )
    }
    const bundlePath = positionals[0]
    if (!bundlePath) {
      throw new Error('Missing <file>.')
    }
    const resolvedBundlePath = resolve(bundlePath)
    const categories = parseCsvList(flags.categories)
    if (!flags['dry-run']) {
      const validation = validateSettingsBundle(resolvedBundlePath)
      if (!validation.ok) {
        throw new Error(`Settings validation failed: ${validation.errors.join('; ')}`)
      }
      for (const cat of categories) {
        if (!ALL_SETTINGS_CATEGORIES.includes(cat)) {
          throw new Error(`Unknown settings category "${cat}" (allowed: ${ALL_SETTINGS_CATEGORIES.join(', ')})`)
        }
      }
      const applyLock = acquireCliApplyLock('apply-settings')
      try {
        await ensureOrcaStopped(paths, { stopOrcad: Boolean(flags['stop-orcad']) })
        const result = applySettingsBundleToProfile(paths, resolvedBundlePath, {
          categories: categories.length > 0 ? categories : null,
          dryRun: false
        })
        printResult(result, flags.json)
      } finally {
        releaseApplyLockOwned(applyLock.lockPath, { token: applyLock.token })
      }
      return
    }
    const result = applySettingsBundleToProfile(paths, resolvedBundlePath, {
      categories: categories.length > 0 ? categories : null,
      dryRun: true
    })
    printResult(result, flags.json)
    return
  }

  throw new Error(`Unknown command "${command}". Run with --help for usage.`)
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
