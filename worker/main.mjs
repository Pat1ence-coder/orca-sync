import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveOrcaPaths } from './orca-store.mjs'
import { isPidAlive, resolveRelaunchTarget } from './offline-apply.mjs'
import {
  buildExportGitCommands,
  buildPullGitCommands,
  expandLocalPath,
  exportBotsToFolder,
  inspectBackupFolder,
  listLocalBots
} from './sync-core.mjs'

const WORKER_DIR = dirname(fileURLToPath(import.meta.url))
const SYNC_HOME = join(homedir(), '.orca-profile-sync')
const RECEIPT_PATH = join(SYNC_HOME, 'last-apply-result.json')
const APPLY_LOG_PATH = join(SYNC_HOME, 'offline-apply.log')
const APPLY_LOCK_PATH = join(SYNC_HOME, 'apply.lock')
const MANUAL_QUIT_TIMEOUT_MS = 10 * 60 * 1000

function readLastReceipt() {
  if (!existsSync(RECEIPT_PATH)) {
    return null
  }
  try {
    return JSON.parse(readFileSync(RECEIPT_PATH, 'utf8'))
  } catch {
    return null
  }
}

function checkActiveApplyLock() {
  if (!existsSync(APPLY_LOCK_PATH)) {
    return null
  }
  try {
    const lock = JSON.parse(readFileSync(APPLY_LOCK_PATH, 'utf8'))
    if (Number.isInteger(lock?.pid) && isPidAlive(lock.pid)) {
      return lock.pid
    }
  } catch {
    // Stale or corrupt lockfile.
  }
  rmSync(APPLY_LOCK_PATH, { force: true })
  return null
}

async function readPluginConfig(orca) {
  const repoUrl = String((await orca.settings.get('repoUrl')) ?? '').trim()
  const branch = String((await orca.settings.get('branch')) ?? 'main').trim() || 'main'
  const rawLocalRepoPath = String((await orca.settings.get('localRepoPath')) ?? '').trim()
  const localRepoPath = expandLocalPath(rawLocalRepoPath)
  const autoRestartOnApply = (await orca.settings.get('autoRestartOnApply')) !== false
  return { repoUrl, branch, localRepoPath, autoRestartOnApply }
}

async function notify(orca, title, body) {
  if (!orca.host.has('notifications.show')) {
    return
  }
  try {
    await orca.host.call('notifications.show', { title, body })
  } catch {
    // Notification consent is optional; panel banners already surface status.
  }
}

async function buildOverview(orca) {
  const paths = resolveOrcaPaths()
  const config = await readPluginConfig(orca)
  const localBots = listLocalBots(paths)
  const hasGitDir = existsSync(join(config.localRepoPath, '.git'))
  const relaunch = resolveRelaunchTarget(process.execPath, process.env, process.platform)

  const inspected = inspectBackupFolder(
    config.localRepoPath,
    localBots.map((b) => b.folder)
  )

  let pullCommands = ''
  let backupError = inspected.error
  try {
    pullCommands = buildPullGitCommands({
      repoDir: config.localRepoPath,
      repoUrl: config.repoUrl,
      branch: config.branch,
      hasGitDir
    })
  } catch (error) {
    backupError = backupError
      ? `${backupError}；${error instanceof Error ? error.message : String(error)}`
      : error instanceof Error
        ? error.message
        : String(error)
  }

  return {
    userDataPath: paths.userDataPath,
    profileId: paths.profileId,
    dbPath: paths.dbPath,
    botsRoot: paths.botsRoot,
    repoUrl: config.repoUrl,
    branch: config.branch,
    localRepoPath: config.localRepoPath,
    hasGitDir,
    autoRestartOnApply: config.autoRestartOnApply,
    canAutoRestart: relaunch !== null,
    localBots,
    pullCommands,
    backupManifest: inspected.manifest,
    backupError,
    lastApply: readLastReceipt()
  }
}

/** @type {import('orca/worker').Activate} */
export default async function activate(orca) {
  async function handleExport(input = {}) {
    const paths = resolveOrcaPaths()
    const config = await readPluginConfig(orca)
    const repoDir = config.localRepoPath

    const result = exportBotsToFolder(paths, repoDir, {
      includeMemory: input.includeMemory !== false,
      includeAutomations: input.includeAutomations !== false,
      botFolders: Array.isArray(input.botFolders) ? input.botFolders : []
    })

    const gitCommands = buildExportGitCommands({
      repoDir,
      repoUrl: config.repoUrl,
      branch: config.branch,
      commitMessage: input.commitMessage ?? ''
    })

    const level = result.skippedFiles.length > 0 ? 'warning' : 'success'
    const message =
      result.skippedFiles.length > 0
        ? `已导出 ${result.exportedBots.length} 个 Bot 到 ${repoDir}（跳过 ${result.skippedFiles.length} 个敏感/受限项），请在终端执行下方 Git 命令。`
        : `已导出 ${result.exportedBots.length} 个 Bot 到 ${repoDir}，请在终端执行下方 Git 命令提交推送。`
    orca.panels.post('sync.status', { level, message })
    await notify(orca, 'Orca Bot Sync', message)

    return {
      repoDir,
      exportedBots: result.exportedBots,
      exportedAutomations: result.exportedAutomations,
      skippedFiles: result.skippedFiles,
      gitCommands,
      message
    }
  }

  orca.panels.handle('sync.overview', async () => buildOverview(orca))

  orca.panels.handle('sync.saveRepoConfig', async (input) => {
    await orca.settings.set('repoUrl', String(input?.repoUrl ?? '').trim())
    await orca.settings.set('branch', String(input?.branch ?? 'main').trim() || 'main')
    if (input?.localRepoPath !== undefined) {
      await orca.settings.set('localRepoPath', String(input.localRepoPath).trim())
    }
    const overview = await buildOverview(orca)
    orca.panels.post('sync.status', { level: 'success', message: '仓库设置已保存，Git 命令已更新' })
    return overview
  })

  orca.panels.handle('sync.export', async (input) => handleExport(input))

  orca.panels.handle('sync.apply', async (input) => {
    const activePid = checkActiveApplyLock()
    if (activePid !== null) {
      throw new Error(`已有离线恢复任务正在等待执行（PID ${activePid}），请勿重复触发。`)
    }

    const paths = resolveOrcaPaths()
    const config = await readPluginConfig(orca)
    const repoDir = config.localRepoPath
    if (!existsSync(join(repoDir, 'manifest.json'))) {
      throw new Error(`未在 ${repoDir} 找到备份 manifest.json，请先在终端执行 Git 拉取命令后再扫描。`)
    }

    const relaunch = resolveRelaunchTarget(process.execPath, process.env, process.platform)
    const requestedAutoRestart = input?.autoRestart ?? config.autoRestartOnApply
    if (requestedAutoRestart && relaunch === null) {
      throw new Error('当前为无头 Runtime（如远程 orcad），不支持自动重启桌面客户端；请关闭「自动退出并重启」后手动停止服务触发恢复。')
    }
    const autoRestart = Boolean(requestedAutoRestart && relaunch !== null)

    const planPath = join(tmpdir(), `orca-bot-sync-plan-${randomUUID()}.json`)
    const plan = {
      orcaPid: process.ppid,
      platform: process.platform,
      relaunch,
      initialDelayMs: 400,
      waitTimeoutMs: autoRestart ? 60_000 : MANUAL_QUIT_TIMEOUT_MS,
      autoQuit: autoRestart,
      autoRelaunch: autoRestart,
      lockPath: APPLY_LOCK_PATH,
      paths,
      repoDir,
      receiptPath: RECEIPT_PATH,
      restoreAutomations: Boolean(input?.restoreAutomations),
      botFolders: Array.isArray(input?.botFolders) ? input.botFolders : []
    }
    writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8')

    mkdirSync(SYNC_HOME, { recursive: true })
    const logFd = openSync(APPLY_LOG_PATH, 'a')
    try {
      const helperScript = join(WORKER_DIR, 'offline-apply.mjs')
      const child = spawn(process.execPath, [helperScript, planPath], {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        windowsHide: true,
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
      })
      if (child.pid) {
        writeFileSync(
          APPLY_LOCK_PATH,
          JSON.stringify({ pid: child.pid, createdAt: new Date().toISOString() }),
          'utf8'
        )
      }
      child.unref()
    } finally {
      closeSync(logFd)
    }

    const message = autoRestart
      ? '离线恢复已就绪：Orca 即将安全退出、备份原库并自动重启…'
      : '离线恢复已待命（有效期 10 分钟）：请手动退出 Orca，脚本会在退出后自动备份并恢复 Bots。'
    orca.panels.post('sync.status', { level: 'info', message })
    return { armed: true, logPath: APPLY_LOG_PATH, planPath, message }
  })

  orca.commands.register('exportNow', async () => {
    const overview = await buildOverview(orca)
    return handleExport({
      includeMemory: true,
      includeAutomations: true,
      botFolders: overview.localBots.map((b) => b.folder)
    })
  })

  orca.commands.register('scanBackup', async () => {
    const overview = await buildOverview(orca)
    const msg = overview.backupManifest
      ? `发现本地备份：${overview.backupManifest.bots.length} 个 Bot`
      : overview.backupError || '本地同步目录尚无备份，请先在终端拉取仓库'
    await notify(orca, 'Orca Bot Sync', msg)
    return overview
  })
}
