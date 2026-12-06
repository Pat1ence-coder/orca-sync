import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isPidAlive, resolveOrcaPaths } from '../skills/orca-migrate/scripts/orca-store.mjs'
import {
  buildExportGitCommands,
  buildPullGitCommands,
  expandLocalPath,
  exportBotTemplate,
  inspectTemplatesFolder,
  listLocalBots,
  VALID_BOT_FOLDER,
  validateBotTemplate
} from '../skills/orca-migrate/scripts/template-core.mjs'
import { resolveRelaunchTarget } from './offline-apply.mjs'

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

  const inspected = inspectTemplatesFolder(
    config.localRepoPath,
    localBots.map((b) => b.folder)
  )

  let pullCommands = ''
  let templatesError = inspected.error
  try {
    pullCommands = buildPullGitCommands({
      repoDir: config.localRepoPath,
      repoUrl: config.repoUrl,
      branch: config.branch,
      hasGitDir
    })
  } catch (error) {
    templatesError = templatesError
      ? `${templatesError}；${error instanceof Error ? error.message : String(error)}`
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
    templates: inspected.templates,
    templatesError,
    lastApply: readLastReceipt()
  }
}

/** @type {import('orca/worker').Activate} */
export default async function activate(orca) {
  async function handleExportTemplate(input = {}) {
    const paths = resolveOrcaPaths()
    const config = await readPluginConfig(orca)
    const repoDir = config.localRepoPath
    const botFolder = String(input?.botFolder ?? '').trim()
    const slug = String(input?.slug ?? botFolder).trim()
    if (!VALID_BOT_FOLDER.test(slug)) {
      throw new Error(`模板标识不合法："${slug}"（仅支持小写字母、数字和连字符）`)
    }

    const templateDir = join(repoDir, 'bots', slug)
    const result = exportBotTemplate(paths, botFolder, templateDir, {
      slug,
      description: input?.description ?? '',
      withMemorySeed: Boolean(input?.withMemorySeed)
    })

    const gitCommands = buildExportGitCommands({
      repoDir,
      repoUrl: config.repoUrl,
      branch: config.branch,
      commitMessage: input?.commitMessage ?? `Add ${slug} Orca Bot template`
    })

    const notes = []
    if (result.skippedFiles.length > 0) {
      notes.push(`跳过 ${result.skippedFiles.length} 个敏感/受限项`)
    }
    if (result.hardcodedPaths.length > 0) {
      notes.push(`发现 ${result.hardcodedPaths.length} 处硬编码路径`)
    }
    const level = notes.length > 0 ? 'warning' : 'success'
    const message = `已导出模板 ${slug} 到 ${templateDir}${notes.length > 0 ? `（${notes.join('，')}）` : ''}，请在终端执行下方 Git 命令。`
    orca.panels.post('sync.status', { level, message })
    await notify(orca, 'Orca Bot Templates', message)

    return {
      repoDir,
      slug,
      templateDir,
      hasMemorySeed: result.hasMemorySeed,
      skippedFiles: result.skippedFiles,
      hardcodedPaths: result.hardcodedPaths,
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

  orca.panels.handle('sync.exportTemplate', async (input) => handleExportTemplate(input))

  orca.panels.handle('sync.instantiateTemplate', async (input) => {
    const activePid = checkActiveApplyLock()
    if (activePid !== null) {
      throw new Error(`已有离线创建任务正在等待执行（PID ${activePid}），请勿重复触发。`)
    }

    const paths = resolveOrcaPaths()
    const config = await readPluginConfig(orca)
    const slug = String(input?.slug ?? '').trim()
    if (!VALID_BOT_FOLDER.test(slug)) {
      throw new Error(`模板标识不合法："${slug}"`)
    }
    const templateDir = join(config.localRepoPath, 'bots', slug)
    const vars = input?.vars && typeof input.vars === 'object' ? input.vars : {}
    const includeMemorySeed = Boolean(input?.includeMemorySeed)

    // Pre-validate template & required variables BEFORE asking Orca to quit.
    const check = validateBotTemplate(templateDir, { vars, includeMemorySeed })
    if (!check.ok) {
      throw new Error(`模板校验未通过：${check.errors.join('；')}`)
    }

    const targetFolder = input?.targetFolder?.trim() || undefined
    if (targetFolder && !VALID_BOT_FOLDER.test(targetFolder)) {
      throw new Error(`目标目录名不合法："${targetFolder}"（仅支持小写字母、数字和连字符）`)
    }

    const relaunch = resolveRelaunchTarget(process.execPath, process.env, process.platform)
    const requestedAutoRestart = input?.autoRestart ?? config.autoRestartOnApply
    if (requestedAutoRestart && relaunch === null) {
      throw new Error('当前为无头 Runtime，不支持自动重启桌面客户端；请关闭自动重启，或在远端使用 orca-migrate Agent Skill。')
    }
    const autoRestart = Boolean(requestedAutoRestart && relaunch !== null)

    const planPath = join(tmpdir(), `orca-bot-template-plan-${randomUUID()}.json`)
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
      templateDir,
      vars,
      targetFolder,
      targetName: input?.targetName?.trim() || undefined,
      includeMemorySeed,
      restoreAutomations: Boolean(input?.restoreAutomations),
      receiptPath: RECEIPT_PATH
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
      ? '离线创建已就绪：Orca 即将安全退出、备份原库并自动重启…'
      : '离线创建已待命（有效期 10 分钟）：请手动退出 Orca，脚本会在退出后自动备份并创建 Bot。'
    orca.panels.post('sync.status', { level: 'info', message })
    return { armed: true, logPath: APPLY_LOG_PATH, planPath, message }
  })

  orca.commands.register('scanTemplates', async () => {
    const overview = await buildOverview(orca)
    const msg =
      overview.templates.length > 0
        ? `发现 ${overview.templates.length} 个本地 Bot 模板`
        : overview.templatesError || '本地模板目录尚无模板，请先拉取私有仓库'
    await notify(orca, 'Orca Bot Templates', msg)
    return overview
  })

  orca.commands.register('exportAllTemplates', async () => {
    const overview = await buildOverview(orca)
    const results = []
    for (const bot of overview.localBots) {
      results.push(
        await handleExportTemplate({
          botFolder: bot.folder,
          slug: bot.folder,
          withMemorySeed: false
        })
      )
    }
    return results
  })
}
