import { existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { detectRunningOrca, isPidAlive, resolveOrcaPaths } from './orca-store.mjs'
import {
  ALL_SETTINGS_CATEGORIES,
  applySettingsBundleToProfile,
  exportSettingsBundle,
  validateSettingsBundle
} from './settings-core.mjs'
import {
  applyBotTemplateToProfile,
  assertValidTargetBotHome,
  exportBotTemplate,
  listLocalBots,
  VALID_BOT_FOLDER,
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
    throw new Error(
      `Orca Desktop is running (PID ${proc.pid}). Quit Orca Desktop completely before running apply.`
    )
  }

  if (proc.kind !== 'orcad') {
    throw new Error(
      `--stop-orcad only stops headless remote orcad; Orca Desktop (PID ${proc.pid}) must be quit cleanly before running apply.`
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
      '        [--include-memory-seed] [--restore-automations] [--stop-orcad] [--dry-run] [--user-data <dir>] [--json]',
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
      assertValidTargetBotHome(join(paths.botsRoot, folder))
      await ensureOrcaStopped(paths, { stopOrcad: Boolean(flags['stop-orcad']) })
    }
    const result = applyBotTemplateToProfile(paths, resolvedTemplateDir, {
      vars,
      targetFolder: flags.folder,
      targetName: flags.name,
      targetAgent: flags.agent,
      includeMemorySeed,
      restoreAutomations: Boolean(flags['restore-automations']),
      dryRun: Boolean(flags['dry-run'])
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
      await ensureOrcaStopped(paths, { stopOrcad: Boolean(flags['stop-orcad']) })
    }
    const result = applySettingsBundleToProfile(paths, resolvedBundlePath, {
      categories: categories.length > 0 ? categories : null,
      dryRun: Boolean(flags['dry-run'])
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
