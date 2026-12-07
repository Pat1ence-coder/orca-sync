import { execFileSync, spawn } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  detectRunningOrca,
  isPidAlive,
  releaseApplyLockOwned,
  updateApplyLockOwned,
  verifyApplyLockOwned,
  verifyProcessIdentityForSignal
} from '../skills/orca-migrate/scripts/orca-store.mjs'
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

function requestGracefulQuit(pid, plat = process.platform, identity = null) {
  if (!isPidAlive(pid)) {
    return
  }
  const identityCheck = verifyProcessIdentityForSignal(pid, { kind: 'desktop', identity, platform: plat })
  if (!identityCheck.ok) {
    throw new Error(`Refusing to send quit signal to PID ${pid}: ${identityCheck.reason}`)
  }
  if (plat === 'win32') {
    execFileSync('taskkill', ['/PID', String(pid)], { stdio: 'ignore', windowsHide: true })
  } else {
    try {
      process.kill(pid, 'SIGTERM')
    } catch (error) {
      if (error?.code !== 'ESRCH') {
        throw error
      }
    }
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
  child.on('error', (error) => {
    console.error(`[orca-bot-templates] Failed to relaunch Orca via ${relaunch.command}: ${error.message}`)
  })
  child.unref()
  console.log(`[orca-bot-templates] Relaunched Orca via ${relaunch.command}`)
}

function safeWriteReceipt(receiptPath, receipt) {
  if (!receiptPath) {
    return
  }
  try {
    mkdirSync(dirname(receiptPath), { recursive: true })
    writeFileSync(receiptPath, JSON.stringify(receipt, null, 2) + '\n', 'utf8')
  } catch (error) {
    console.error(
      `[orca-bot-templates] Failed to write receipt ${receiptPath}: ${error instanceof Error ? error.message : String(error)}`
    )
  }
}

function assertApplyLockOwned(plan, phase) {
  if (!plan.lockPath) {
    return
  }
  const check = verifyApplyLockOwned(plan.lockPath, {
    token: plan.lockToken ?? null,
    pid: process.pid
  })
  if (!check.ok) {
    throw new Error(`Lost apply.lock ownership ${phase}: ${check.reason}`)
  }
}

export async function runOfflineApply(planPath, options = {}) {
  const plan = JSON.parse(readFileSync(planPath, 'utf8'))
  const timeoutMs = options.timeoutMs ?? plan.waitTimeoutMs ?? DEFAULT_AUTO_QUIT_TIMEOUT_MS
  const settleMs = options.settleMs ?? POST_EXIT_SETTLE_MS
  const pollIntervalMs = options.pollIntervalMs ?? POLL_INTERVAL_MS
  const effectivePlatform = options.platform ?? plan.platform ?? process.platform
  let didQuit = false

  try {
    if (plan.lockPath) {
      if (plan.lockToken) {
        if (!updateApplyLockOwned(plan.lockPath, plan.lockToken, { pid: process.pid, stage: 'running' })) {
          throw new Error(`Lost apply.lock ownership before starting offline apply (${plan.lockPath})`)
        }
      } else {
        assertApplyLockOwned(plan, 'before starting offline apply')
      }
    }

    if (plan.initialDelayMs > 0) {
      await sleep(plan.initialDelayMs)
    }

    if (plan.autoQuit) {
      if (!plan.orcaPid) {
        throw new Error('Refusing auto-quit: Orca host process identity is not verified.')
      }
      assertApplyLockOwned(plan, 'before requesting Orca quit')
      console.log(`[orca-bot-templates] Requesting graceful quit for Orca PID ${plan.orcaPid}`)
      requestGracefulQuit(plan.orcaPid, effectivePlatform, plan.orcaIdentity ?? null)
    }

    // Separate read-only exit waiting from signal permission so manual quits still wait up to timeoutMs
    // even when the host PID cannot be verified for signaling.
    const shouldWaitForProfileExit = Boolean(plan.waitForExit && plan.paths?.userDataPath)
    if (plan.orcaPid || shouldWaitForProfileExit) {
      const deadline = Date.now() + timeoutMs
      let sawRunning = false
      while (true) {
        const pidAlive = Boolean(plan.orcaPid && isPidAlive(plan.orcaPid))
        if (plan.orcaPid && !pidAlive) {
          didQuit = true
        }
        const running = !pidAlive && shouldWaitForProfileExit ? detectRunningOrca(plan.paths.userDataPath) : null
        if (!pidAlive && !running?.running) {
          break
        }
        assertApplyLockOwned(plan, 'while waiting for Orca to exit')
        sawRunning = true
        if (Date.now() >= deadline) {
          if (pidAlive) {
            throw new Error(
              `Timed out waiting for Orca (PID ${plan.orcaPid}) to exit; database was left untouched.`
            )
          }
          throw new Error(
            `Timed out waiting for Orca to exit (${running.kind}${running.pid ? ` PID ${running.pid}` : ''}, ${running.source}); database was left untouched.`
          )
        }
        await sleep(pollIntervalMs)
      }
      if (plan.orcaPid || sawRunning) {
        if (settleMs > 0) {
          await sleep(settleMs)
        }
      }
    }

    // Re-check live Orca / orcad / restart / participant state right before touching the DB.
    if (plan.paths?.userDataPath) {
      const running = detectRunningOrca(plan.paths.userDataPath)
      if (running.running) {
        throw new Error(
          `Orca is still running (${running.kind}${running.pid ? ` PID ${running.pid}` : ''}, ${running.source}); database was left untouched.`
        )
      }
    }

    assertApplyLockOwned(plan, 'before writing profile database')

    console.log(`[orca-bot-templates] Instantiating template ${plan.templateDir} into ${plan.paths.dbPath}`)
    const result = applyBotTemplateToProfile(
      plan.paths,
      plan.templateDir,
      {
        vars: plan.vars ?? {},
        targetFolder: plan.targetFolder,
        targetName: plan.targetName,
        targetAgent: plan.targetAgent,
        allowUpdate: Boolean(plan.allowUpdate),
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
    safeWriteReceipt(plan.receiptPath, receipt)
    console.log(`[orca-bot-templates] ${receipt.message}${result.backupPath ? ` Backup: ${result.backupPath}` : ''}`)

    if (plan.autoRelaunch && plan.relaunch?.command) {
      try {
        relaunchOrca(plan.relaunch)
      } catch (relaunchError) {
        console.error(`[orca-bot-templates] Failed to relaunch Orca: ${relaunchError.message}`)
      }
    }
    return receipt
  } catch (error) {
    const receipt = {
      status: 'error',
      timestamp: new Date().toISOString(),
      message: error instanceof Error ? error.message : String(error)
    }
    safeWriteReceipt(plan.receiptPath, receipt)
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
    if (plan.lockPath) {
      try {
        releaseApplyLockOwned(plan.lockPath, { token: plan.lockToken ?? null, pid: process.pid })
      } catch {
        // Best-effort cleanup of own lock file.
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
