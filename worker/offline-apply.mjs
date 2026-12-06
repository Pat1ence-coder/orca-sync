import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPidAlive } from '../skills/orca-migrate/scripts/orca-store.mjs'
import { applyBotTemplateToProfile } from '../skills/orca-migrate/scripts/template-core.mjs'

const DEFAULT_AUTO_QUIT_TIMEOUT_MS = 60_000
const POLL_INTERVAL_MS = 300
const POST_EXIT_SETTLE_MS = 600

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
}

export { isPidAlive }

/**
 * Resolves the GUI relaunch command from the Electron worker's execPath & env.
 * Returns null on headless Node runtimes (e.g. remote orcad) where spawning bare `node` would be broken.
 */
export function resolveRelaunchTarget(execPath, env = process.env, plat = process.platform) {
  if (env.ORCA_APP_EXECUTABLE?.trim()) {
    return { command: env.ORCA_APP_EXECUTABLE.trim(), args: [] }
  }
  if (plat === 'darwin') {
    const match = execPath.match(/^(.*?\.app)(?:\/|$)/)
    if (match?.[1]) {
      return { command: 'open', args: ['-a', match[1]] }
    }
  }
  if (plat === 'linux' && env.APPIMAGE?.trim()) {
    return { command: env.APPIMAGE.trim(), args: [] }
  }
  const exeName = execPath.split(/[\\/]/).pop() ?? ''
  if (/^node(?:\.exe)?$/i.test(exeName)) {
    return null
  }
  return { command: execPath, args: [] }
}

function requestGracefulQuit(pid, plat = process.platform) {
  if (!isPidAlive(pid)) {
    return
  }
  if (plat === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid)], { stdio: 'ignore', windowsHide: true })
  } else {
    process.kill(pid, 'SIGTERM')
  }
}

function relaunchOrca(relaunch) {
  if (!relaunch?.command) {
    return
  }
  const cleanEnv = { ...process.env }
  delete cleanEnv.ELECTRON_RUN_AS_NODE
  const child = spawn(relaunch.command, relaunch.args ?? [], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: cleanEnv
  })
  child.unref()
  console.log(`[orca-bot-templates] Relaunched Orca via ${relaunch.command}`)
}

function writeReceipt(receiptPath, receipt) {
  mkdirSync(dirname(receiptPath), { recursive: true })
  writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
}

export async function runOfflineApply(planPath, options = {}) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const timeoutMs = options.timeoutMs ?? plan.waitTimeoutMs ?? DEFAULT_AUTO_QUIT_TIMEOUT_MS
  const settleMs = options.settleMs ?? POST_EXIT_SETTLE_MS
  let didQuit = false

  try {
    if (plan.initialDelayMs > 0) {
      await sleep(plan.initialDelayMs)
    }

    if (plan.autoQuit && plan.orcaPid) {
      console.log(`[orca-bot-templates] Requesting graceful quit for Orca PID ${plan.orcaPid}`)
      try {
        requestGracefulQuit(plan.orcaPid, plan.platform)
      } catch (error) {
        console.warn(`[orca-bot-templates] Quit signal note: ${error.message}`)
      }
    }

    if (plan.orcaPid) {
      const deadline = Date.now() + timeoutMs
      while (isPidAlive(plan.orcaPid)) {
        if (Date.now() > deadline) {
          throw new Error(
            `Timed out waiting for Orca (PID ${plan.orcaPid}) to exit; database was left untouched.`
          )
        }
        await sleep(POLL_INTERVAL_MS)
      }
      didQuit = true
      if (settleMs > 0) {
        await sleep(settleMs)
      }
    }

    console.log(`[orca-bot-templates] Instantiating template ${plan.templateDir} into ${plan.paths.dbPath}`)
    const result = applyBotTemplateToProfile(
      plan.paths,
      plan.templateDir,
      {
        vars: plan.vars ?? {},
        targetFolder: plan.targetFolder,
        targetName: plan.targetName,
        targetAgent: plan.targetAgent,
        includeMemorySeed: Boolean(plan.includeMemorySeed),
        restoreAutomations: Boolean(plan.restoreAutomations)
      },
      options.driver
    )

    const extras = []
    if (result.injectedMemorySeed) {
      extras.push('memory-seed injected')
    }
    if (result.restoredAutomations > 0) {
      extras.push(`${result.restoredAutomations} schedule(s) added (paused)`)
    }
    const receipt = {
      status: 'success',
      timestamp: new Date().toISOString(),
      message: `${result.action === 'update' ? 'Updated' : 'Created'} Bot "${result.name}" (${result.folder})${extras.length > 0 ? `: ${extras.join(', ')}` : ''}.`,
      ...(result.backupPath ? { backupPath: result.backupPath } : {}),
      folder: result.folder,
      name: result.name,
      injectedMemorySeed: result.injectedMemorySeed,
      restoredAutomations: result.restoredAutomations
    }
    writeReceipt(plan.receiptPath, receipt)
    console.log(`[orca-bot-templates] ${receipt.message}${result.backupPath ? ` Backup: ${result.backupPath}` : ''}`)

    if (plan.autoRelaunch && plan.relaunch?.command) {
      relaunchOrca(plan.relaunch)
    }
    return receipt
  } catch (error) {
    const receipt = {
      status: 'error',
      timestamp: new Date().toISOString(),
      message: error instanceof Error ? error.message : String(error)
    }
    if (plan.receiptPath) {
      writeReceipt(plan.receiptPath, receipt)
    }
    console.error(`[orca-bot-templates] Offline apply failed: ${receipt.message}`)
    // Relaunch Orca if we already quit it so the user immediately sees the error receipt in the panel.
    if (didQuit && plan.autoRelaunch && plan.relaunch?.command) {
      try {
        relaunchOrca(plan.relaunch)
      } catch (relaunchError) {
        console.error(`[orca-bot-templates] Failed to relaunch Orca after error: ${relaunchError.message}`)
      }
    }
    throw error
  } finally {
    try {
      rmSync(planPath, { force: true })
    } catch {
      // Best-effort cleanup of temp plan file.
    }
    if (plan.lockPath && existsSync(plan.lockPath)) {
      try {
        rmSync(plan.lockPath, { force: true })
      } catch {
        // Best-effort cleanup of lock file.
      }
    }
  }
}

function isDirectScriptEntry() {
  if (!process.argv[1]) {
    return false
  }
  try {
    const selfPath = realpathSync(fileURLToPath(import.meta.url))
    const argPath = realpathSync(resolve(process.argv[1]))
    return process.platform === 'win32'
      ? selfPath.toLowerCase() === argPath.toLowerCase()
      : selfPath === argPath
  } catch {
    return false
  }
}

if (isDirectScriptEntry()) {
  const planPath = process.argv[2]
  if (!planPath) {
    console.error('Usage: node offline-apply.mjs <plan.json>')
    process.exit(1)
  }
  runOfflineApply(planPath).catch(() => process.exit(1))
}
