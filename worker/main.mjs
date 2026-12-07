import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  acquireApplyLockAtomic,
  releaseApplyLockOwned,
  resolveApplyLockPath,
  resolveOrcaHostTarget,
  resolveOrcaPaths,
  resolveSyncHome,
  updateApplyLockOwned
} from '../skills/orca-migrate/scripts/orca-store.mjs'
import {
  assertValidTargetBotHome,
  buildExportGitCommands,
  buildPullGitCommands,
  expandLocalPath,
  exportBotTemplate,
  inspectTemplatesFolder,
  listLocalBots,
  VALID_BOT_AGENTS,
  VALID_BOT_FOLDER,
  validateBotName,
  validateBotTemplate
} from '../skills/orca-migrate/scripts/template-core.mjs'
import { resolveRelaunchTarget } from './offline-apply.mjs'

const WORKER_DIR = dirname(fileURLToPath(import.meta.url))
const MANUAL_QUIT_TIMEOUT_MS = 10 * 60 * 1000

function getSyncPaths() {
  const syncHome = resolveSyncHome()
  return {
    syncHome,
    receiptPath: join(syncHome, 'last-apply-result.json'),
    applyLogPath: join(syncHome, 'offline-apply.log'),
    applyLockPath: resolveApplyLockPath()
  }
}

function readLastReceipt() {
  const { receiptPath } = getSyncPaths()
  if (!existsSync(receiptPath)) {
    return null
  }
  try {
    return JSON.parse(readFileSync(receiptPath, 'utf8'))
  } catch {
    return null
  }
}

async function readPluginConfig(orca) {
  const repoUrl = String((await orca.settings.get('repoUrl')) ?? '').trim()
  const branch = String((await orca.settings.get('branch')) ?? 'main').trim() || 'main'
  const rawLocalRepoPath = String((await orca.settings.get('localRepoPath')) ?? '').trim()
  const localRepoPath = expandLocalPath(rawLocalRepoPath)
  const autoRestartOnApply = (await orca.settings.get('autoRestartOnApply')) !== false
  return { repoUrl, branch, localRepoPathSetting: rawLocalRepoPath, localRepoPath, autoRestartOnApply }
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

async function buildOverview(orca, platform = process.platform) {
  const paths = resolveOrcaPaths()
  const config = await readPluginConfig(orca)
  const localBots = listLocalBots(paths)
  let existingBotFolders = []
  if (existsSync(paths.botsRoot)) {
    try {
      const botsRootStat = lstatSync(paths.botsRoot)
      if (!botsRootStat.isSymbolicLink() && botsRootStat.isDirectory()) {
        existingBotFolders = readdirSync(paths.botsRoot).sort()
      }
    } catch {
      // Ignore unreadable botsRoot during overview scan; instantiate validates strictly.
    }
  }
  const hasGitDir = existsSync(join(config.localRepoPath, '.git'))
  const relaunch = resolveRelaunchTarget(process.execPath, process.env, platform)

  const inspected = inspectTemplatesFolder(
    config.localRepoPath,
    Array.from(new Set([...localBots.map((b) => b.folder), ...existingBotFolders]))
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
    localRepoPathSetting: config.localRepoPathSetting,
    hasGitDir,
    autoRestartOnApply: config.autoRestartOnApply,
    canAutoRestart: relaunch !== null,
    localBots,
    existingBotFolders,
    pullCommands,
    templates: inspected.templates,
    templatesError,
    lastApply: readLastReceipt()
  }
}

/** @type {import('orca/worker').Activate} */
export default async function activate(orca, runtimeOptions = {}) {
  const platform = runtimeOptions?.platform ?? process.platform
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

  orca.panels.handle('sync.overview', async () => buildOverview(orca, platform))

  orca.panels.handle('sync.saveRepoConfig', async (input) => {
    await orca.settings.set('repoUrl', String(input?.repoUrl ?? '').trim())
    await orca.settings.set('branch', String(input?.branch ?? 'main').trim() || 'main')
    if (input?.localRepoPath !== undefined) {
      await orca.settings.set('localRepoPath', String(input.localRepoPath).trim())
    }
    const overview = await buildOverview(orca, platform)
    orca.panels.post('sync.status', { level: 'success', message: '仓库设置已保存，Git 命令已更新' })
    return overview
  })

  orca.panels.handle('sync.exportTemplate', async (input) => handleExportTemplate(input))

  orca.panels.handle('sync.instantiateTemplate', async (input) => {
    const { syncHome, receiptPath, applyLogPath, applyLockPath } = getSyncPaths()
    // Acquire apply.lock atomically BEFORE any async work so concurrent clicks/RPC calls cannot race.
    const lock = acquireApplyLockAtomic(applyLockPath, { pid: process.pid, stage: 'preparing' })

    try {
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
      const effectiveFolder = targetFolder || check.template.bot.defaultFolder || check.template.slug
      const rawTargetName = input?.targetName !== undefined ? input.targetName : check.template.bot.name
      const nameErr = validateBotName(rawTargetName)
      if (nameErr) {
        throw new Error(`Bot 名称不合法：${nameErr}`)
      }
      const effectiveName = rawTargetName.trim()
      const targetAgent = input?.targetAgent?.trim() || undefined
      if (targetAgent && !VALID_BOT_AGENTS.has(targetAgent)) {
        throw new Error(`目标 Agent 不受支持："${targetAgent}"`)
      }
      const targetHomeStat = assertValidTargetBotHome(join(paths.botsRoot, effectiveFolder))
      const localBots = listLocalBots(paths)
      const existingBot = localBots.find((b) => b.folder === effectiveFolder)
      const nameConflict = localBots.find(
        (b) => b.id !== existingBot?.id && b.name.trim().toLowerCase() === effectiveName.toLowerCase()
      )
      if (nameConflict) {
        throw new Error(`Bot 名称 "${effectiveName}" 与已有 Bot "${nameConflict.name}" 重名，请修改名称。`)
      }
      const allowUpdate = Boolean(input?.allowUpdate)
      if ((existingBot || targetHomeStat) && !allowUpdate) {
        throw new Error(`目标目录 "${effectiveFolder}" 已存在，请勾选确认覆盖，或改用新的目标目录名。`)
      }

      const relaunch = resolveRelaunchTarget(process.execPath, process.env, platform)
      const requestedAutoRestart = input?.autoRestart ?? config.autoRestartOnApply
      if (requestedAutoRestart && relaunch === null) {
        throw new Error('当前为无头 Runtime，不支持自动重启桌面客户端；请关闭自动重启，或在远端使用 orca-migrate Agent Skill。')
      }
      const autoRestart = Boolean(requestedAutoRestart && relaunch !== null)

      const hostTarget = resolveOrcaHostTarget(paths.userDataPath, process.ppid, { platform })
      if (autoRestart && (!hostTarget.verified || !hostTarget.pid)) {
        throw new Error(
          `无法验证 Orca 桌面主进程身份（${hostTarget.reason ?? 'unknown'}），已拒绝自动发送退出信号；请关闭自动重启并手动退出 Orca。`
        )
      }
      const planPath = join(tmpdir(), `orca-bot-template-plan-${randomUUID()}.json`)
      const plan = {
        orcaPid: hostTarget.verified ? hostTarget.pid : null,
        orcaPidSource: hostTarget.verified ? hostTarget.source : null,
        orcaIdentity: hostTarget.verified ? hostTarget.identity : null,
        platform,
        relaunch,
        initialDelayMs: 400,
        waitForExit: true,
        waitTimeoutMs: autoRestart ? 60_000 : MANUAL_QUIT_TIMEOUT_MS,
        autoQuit: autoRestart,
        autoRelaunch: autoRestart,
        lockPath: applyLockPath,
        lockToken: lock.token,
        paths,
        templateDir,
        vars,
        targetFolder,
        targetName: input?.targetName?.trim() || undefined,
        targetAgent,
        allowUpdate,
        includeMemorySeed,
        restoreAutomations: Boolean(input?.restoreAutomations),
        receiptPath
      }
      writeFileSync(planPath, JSON.stringify(plan, null, 2), 'utf8')

      mkdirSync(syncHome, { recursive: true })
      const logFd = openSync(applyLogPath, 'a')
      try {
        const helperScript = join(WORKER_DIR, 'offline-apply.mjs')
        const child = spawn(process.execPath, [helperScript, planPath], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
          windowsHide: true,
          env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
        })
        if (!child.pid) {
          throw new Error('无法启动离线执行脚本（offline-apply.mjs）。')
        }
        if (!updateApplyLockOwned(applyLockPath, lock.token, { pid: child.pid, stage: 'waiting' })) {
          try {
            process.kill(child.pid, 'SIGTERM')
          } catch {
            // Ignore if helper already exited.
          }
          throw new Error('离线应用锁所有权已丢失，已中止启动。')
        }
        child.unref()
      } finally {
        closeSync(logFd)
      }

      const message = autoRestart
        ? '离线创建已就绪：Orca 即将安全退出、备份原库并自动重启…'
        : '离线创建已待命（有效期 10 分钟）：请手动退出 Orca，脚本会在退出后自动备份并创建 Bot。'
      orca.panels.post('sync.status', { level: 'info', message })
      return { armed: true, logPath: applyLogPath, planPath, message }
    } catch (error) {
      releaseApplyLockOwned(applyLockPath, { token: lock.token })
      throw error
    }
  })

  orca.commands.register('scanTemplates', async () => {
    const overview = await buildOverview(orca, platform)
    const msg =
      overview.templates.length > 0
        ? `发现 ${overview.templates.length} 个本地 Bot 模板`
        : overview.templatesError || '本地模板目录尚无模板，请先拉取私有仓库'
    await notify(orca, 'Orca Bot Templates', msg)
    return overview
  })

  orca.commands.register('exportAllTemplates', async () => {
    const overview = await buildOverview(orca, platform)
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
