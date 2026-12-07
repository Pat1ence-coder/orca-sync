import './protocol'
import {
  atom,
  Badge,
  Box,
  Button,
  CodeView,
  Collapsible,
  Field,
  Heading,
  Input,
  plugin,
  read,
  Row,
  set,
  Stack,
  Switch,
  Tab,
  Tabs,
  Text,
  type PanelContext
} from 'orca'
import type {
  BotTemplateSummary,
  HardcodedPathFinding,
  SkippedFinding,
  SyncOverview
} from './protocol'
import { resolveTargetFolderState, syncTemplateVarsOnRescan } from './panel-state'

const activeTab = atom('sync.tab', 'templates', { persist: 'plugin' })
const overview = atom<SyncOverview | null>(null)
const busy = atom(false)
const banner = atom<{ level: 'info' | 'success' | 'warning' | 'danger'; message: string } | null>(null)

// Template instantiation state
const selectedSlug = atom<string>('')
const lastSyncedTemplate = atom<BotTemplateSummary | null>(null)
const varDrafts = atom<Record<string, string>>({})
const targetFolderDraft = atom('')
const targetNameDraft = atom('')
const confirmOverwrite = atom(false)
const includeMemorySeed = atom(false)
const restoreAutomations = atom(true)
const autoRestart = atom(true)
const autoRestartInitialized = atom(false)

// Export-as-template state
const exportBotFolder = atom('')
const exportSlugDraft = atom('')
const exportDescDraft = atom('')
const exportWithMemorySeed = atom(false)
const commitMessage = atom('')
const skippedFiles = atom<SkippedFinding[]>([])
const hardcodedPaths = atom<HardcodedPathFinding[]>([])
const exportCommands = atom('')

// Repo settings form
const repoUrlDraft = atom('')
const branchDraft = atom('main')
const localRepoPathDraft = atom('')

function selectTemplate(tpl: BotTemplateSummary): void {
  set(selectedSlug, tpl.slug)
  set(lastSyncedTemplate, tpl)
  set(targetFolderDraft, tpl.defaultFolder)
  set(targetNameDraft, tpl.name)
  set(confirmOverwrite, false)
  set(includeMemorySeed, false)
  set(restoreAutomations, tpl.scheduleCount > 0)
  const nextVars: Record<string, string> = {}
  for (const v of tpl.variables) {
    nextVars[v.key] = v.default ?? ''
  }
  set(varDrafts, nextVars)
}

function hydrateOverview(data: SyncOverview): void {
  set(overview, data)
  set(repoUrlDraft, data.repoUrl)
  set(branchDraft, data.branch || 'main')
  set(localRepoPathDraft, data.localRepoPathSetting ?? '')

  if (!read(autoRestartInitialized)) {
    set(autoRestart, data.autoRestartOnApply && data.canAutoRestart)
    set(autoRestartInitialized, true)
  }

  const currentSlug = read(selectedSlug)
  const matchedTpl = data.templates.find((t) => t.slug === currentSlug)
  if (!matchedTpl) {
    if (data.templates.length > 0) {
      selectTemplate(data.templates[0])
    } else {
      set(selectedSlug, '')
      set(lastSyncedTemplate, null)
      set(confirmOverwrite, false)
      set(varDrafts, {})
    }
  } else {
    const prevTpl = read(lastSyncedTemplate)
    set(varDrafts, syncTemplateVarsOnRescan(prevTpl, matchedTpl, read(varDrafts)))
    if (prevTpl && read(targetFolderDraft) === prevTpl.defaultFolder && matchedTpl.defaultFolder !== prevTpl.defaultFolder) {
      set(targetFolderDraft, matchedTpl.defaultFolder)
      set(confirmOverwrite, false)
    }
    if (prevTpl && read(targetNameDraft) === prevTpl.name) {
      set(targetNameDraft, matchedTpl.name)
    }
    if (!matchedTpl.hasMemorySeed) {
      set(includeMemorySeed, false)
    }
    if (matchedTpl.scheduleCount === 0) {
      set(restoreAutomations, false)
    } else if (prevTpl && prevTpl.scheduleCount === 0) {
      set(restoreAutomations, true)
    }
    set(lastSyncedTemplate, matchedTpl)
  }

  const currentExportFolder = read(exportBotFolder)
  if (!data.localBots.some((b) => b.folder === currentExportFolder)) {
    const first = data.localBots[0]
    set(exportBotFolder, first?.folder ?? '')
    set(exportSlugDraft, first?.folder ?? '')
  }
}

async function loadOverview(announceScan = false): Promise<void> {
  set(busy, true)
  set(banner, null)
  try {
    const data = await plugin.request('sync.overview', {})
    hydrateOverview(data)
    if (announceScan) {
      set(banner, {
        level: data.templatesError ? 'warning' : data.templates.length > 0 ? 'success' : 'warning',
        message: data.templatesError
          ? data.templatesError
          : data.templates.length > 0
            ? `已扫描本地模板库：发现 ${data.templates.length} 个 Bot 模板`
            : `未在 ${data.localRepoPath}/bots 发现模板，请先在终端拉取仓库或导出本地 Bot`
      })
    }
  } catch (error) {
    set(banner, {
      level: 'danger',
      message: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busy, false)
  }
}

async function runInstantiate(tpl: BotTemplateSummary, targetExists: boolean): Promise<void> {
  set(busy, true)
  set(banner, null)
  try {
    const res = await plugin.request('sync.instantiateTemplate', {
      slug: tpl.slug,
      vars: read(varDrafts),
      targetFolder: read(targetFolderDraft).trim() || undefined,
      targetName: read(targetNameDraft).trim() || undefined,
      allowUpdate: targetExists ? read(confirmOverwrite) : false,
      includeMemorySeed: tpl.hasMemorySeed && read(includeMemorySeed),
      restoreAutomations: tpl.scheduleCount > 0 && read(restoreAutomations),
      autoRestart: read(autoRestart)
    })
    set(banner, { level: 'info', message: res.message })
  } catch (error) {
    set(banner, {
      level: 'danger',
      message: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busy, false)
  }
}

async function runExportTemplate(): Promise<void> {
  const botFolder = read(exportBotFolder)
  if (!botFolder) {
    return
  }
  set(busy, true)
  set(banner, null)
  set(skippedFiles, [])
  set(hardcodedPaths, [])
  try {
    const res = await plugin.request('sync.exportTemplate', {
      botFolder,
      slug: read(exportSlugDraft).trim() || botFolder,
      description: read(exportDescDraft).trim() || undefined,
      withMemorySeed: read(exportWithMemorySeed),
      commitMessage: read(commitMessage).trim() || undefined
    })
    set(skippedFiles, res.skippedFiles)
    set(hardcodedPaths, res.hardcodedPaths)
    set(exportCommands, res.gitCommands)
    set(commitMessage, '')
    set(banner, {
      level: res.skippedFiles.length > 0 || res.hardcodedPaths.length > 0 ? 'warning' : 'success',
      message: res.message
    })
    const refreshed = await plugin.request('sync.overview', {})
    hydrateOverview(refreshed)
  } catch (error) {
    set(banner, {
      level: 'danger',
      message: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busy, false)
  }
}

async function saveRepoConfig(): Promise<void> {
  set(busy, true)
  set(banner, null)
  try {
    const data = await plugin.request('sync.saveRepoConfig', {
      repoUrl: read(repoUrlDraft),
      branch: read(branchDraft),
      localRepoPath: read(localRepoPathDraft)
    })
    hydrateOverview(data)
    set(banner, { level: 'success', message: '仓库设置已保存，Git 命令已更新' })
  } catch (error) {
    set(banner, {
      level: 'danger',
      message: error instanceof Error ? error.message : String(error)
    })
  } finally {
    set(busy, false)
  }
}

export function setup(ctx: PanelContext): void {
  ctx.subscriptions.push(plugin.on('sync.status', (payload) => set(banner, payload)))
  void loadOverview(false)
}

function TemplatesTab({ data }: { data: SyncOverview }) {
  const isBusy = read(busy)
  const currentSlug = read(selectedSlug)
  const currentVars = read(varDrafts)
  const selectedTpl = data.templates.find((t) => t.slug === currentSlug) ?? null
  const folderState = selectedTpl
    ? resolveTargetFolderState(
        read(targetFolderDraft),
        selectedTpl.defaultFolder,
        data.localBots,
        data.existingBotFolders ?? []
      )
    : null
  const targetExists = folderState?.existsLocally ?? false
  const effectiveTargetFolder = folderState?.effectiveFolder ?? ''
  const willAutoRestart = read(autoRestart) && data.canAutoRestart

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading level={3}>私有 Bot 模板库 ({data.templates.length})</Heading>
        <Button size="sm" variant="outline" icon="refresh" disabled={isBusy} onPress={() => void loadOverview(true)}>
          扫描模板库
        </Button>
      </Row>

      {data.pullCommands ? (
        <Collapsible title="拉取 / 更新私有模板仓库" description="在终端执行 Git 拉取后再点「扫描模板库」">
          <CodeView code={data.pullCommands} language="bash" label={data.hasGitDir ? 'git pull' : 'git clone'} />
        </Collapsible>
      ) : null}

      {data.templatesError ? (
        <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
          <Text size="xs">{data.templatesError}</Text>
        </Box>
      ) : null}

      {data.templates.length === 0 ? (
        <Box gap="xs" padding="sm" border radius="md" background="muted">
          <Text size="sm">
            未在 {data.localRepoPath}/bots 发现模板。你可以先拉取私有模板仓库，或在「存为模板」页导出本机 Bot。
          </Text>
        </Box>
      ) : (
        <Stack gap="sm">
          {data.templates.map((tpl, idx) => {
            const isSelected = tpl.slug === currentSlug
            return (
              <Box
                key={`tpl-${idx}-${tpl.slug}`}
                gap="xs"
                padding="sm"
                border={isSelected ? 'accent' : !tpl.valid ? 'danger' : true}
                radius="md"
                background="card"
              >
                <Row justify="between">
                  <Text weight="semibold" size="sm">
                    {tpl.name}
                  </Text>
                  <Row gap="xs">
                    <Badge tone="accent">{tpl.agent}</Badge>
                    {tpl.hasMemorySeed ? <Badge tone="success">memory-seed</Badge> : null}
                    {!tpl.valid ? <Badge tone="danger">校验异常</Badge> : null}
                  </Row>
                </Row>
                {tpl.description ? (
                  <Text muted size="xs">
                    {tpl.description}
                  </Text>
                ) : null}
                <Row justify="between">
                  <Text muted size="xs">
                    {tpl.variables.length} 变量 · {tpl.skillCount} skills · {tpl.toolCount} MCP · {tpl.scheduleCount}{' '}
                    schedules
                  </Text>
                  <Button
                    size="sm"
                    variant={isSelected ? 'solid' : 'outline'}
                    tone={isSelected ? 'accent' : undefined}
                    onPress={() => selectTemplate(tpl)}
                  >
                    {isSelected ? '已选中' : '使用模板'}
                  </Button>
                </Row>
              </Box>
            )
          })}
        </Stack>
      )}

      {selectedTpl ? (
        <Box gap="sm" padding="sm" border="accent" radius="md" background="card">
          <Row justify="between">
            <Heading level={3}>
              {targetExists ? `覆盖更新：${selectedTpl.name}` : `从模板创建：${selectedTpl.name}`}
            </Heading>
            <Badge tone={targetExists ? 'warning' : 'success'}>
              {targetExists ? '目标目录已存在（将覆盖）' : '新 Bot'}
            </Badge>
          </Row>

          {selectedTpl.errors.length > 0 ? (
            <Box gap="xs" padding="sm" border="danger" radius="md" background="danger">
              {selectedTpl.errors.map((err, idx) => (
                <Text key={`err-${idx}`} size="xs">
                  {err}
                </Text>
              ))}
            </Box>
          ) : null}

          {selectedTpl.warnings.length > 0 ? (
            <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
              {selectedTpl.warnings.map((warn, idx) => (
                <Text key={`warn-${idx}`} size="xs">
                  {warn}
                </Text>
              ))}
            </Box>
          ) : null}

          {selectedTpl.requirements.clis.length > 0 || selectedTpl.requirements.notes.length > 0 ? (
            <Box gap="xs" padding="sm" border radius="md" background="muted">
              <Text weight="semibold" size="xs">
                目标机前置依赖
              </Text>
              {selectedTpl.requirements.clis.length > 0 ? (
                <Text muted size="xs">
                  CLI：{selectedTpl.requirements.clis.join(', ')}
                </Text>
              ) : null}
              {selectedTpl.requirements.notes.map((note, idx) => (
                <Text key={`note-${idx}`} muted size="xs">
                  • {note}
                </Text>
              ))}
            </Box>
          ) : null}

          <Field label="Bot 名称" description="可自定义名称，支持同一模板在本机创建多个实例">
            <Input
              label="Bot Name"
              labelHidden
              value={read(targetNameDraft)}
              onChange={(v) => set(targetNameDraft, v)}
            />
          </Field>

          <Field label="目标目录名（folder）" description="小写字母/数字/连字符；改名即可新建独立实例，不覆盖已有 Bot">
            <Input
              label="Target Folder"
              labelHidden
              value={read(targetFolderDraft)}
              onChange={(v) => {
                set(targetFolderDraft, v)
                set(confirmOverwrite, false)
              }}
            />
          </Field>

          {selectedTpl.variables.length > 0 ? (
            <Stack gap="xs">
              <Text weight="semibold" size="sm">
                模板变量
              </Text>
              {selectedTpl.variables.map((v, idx) => (
                <Field
                  key={`var-${idx}-${v.key}`}
                  label={v.key}
                  required={v.required !== false}
                  description={v.description || (v.example ? `示例：${v.example}` : undefined)}
                >
                  <Input
                    label={v.key}
                    labelHidden
                    placeholder={v.example || v.default || ''}
                    value={currentVars[v.key] ?? ''}
                    onChange={(val) => set(varDrafts, { ...currentVars, [v.key]: val })}
                  />
                </Field>
              ))}
            </Stack>
          ) : null}

          {selectedTpl.hasMemorySeed ? (
            <Switch
              label="注入 memory-seed 可移植记忆（默认关闭，仅按纯模板创建空白记忆）"
              checked={read(includeMemorySeed)}
              onChange={(v) => set(includeMemorySeed, v)}
            />
          ) : null}

          {selectedTpl.scheduleCount > 0 ? (
            <Switch
              label="导入周期定时任务（默认保持暂停，避免重复运行）"
              checked={read(restoreAutomations)}
              onChange={(v) => set(restoreAutomations, v)}
            />
          ) : null}

          {data.canAutoRestart ? (
            <Switch
              label="自动退出并重启 Orca（关闭则需在 10 分钟内手动退出触发离线写入）"
              checked={read(autoRestart)}
              onChange={(v) => set(autoRestart, v)}
            />
          ) : (
            <Text muted size="xs">
              检测到无头 Runtime，已禁用自动重启；远端 SSH 主机推荐使用仓库自带的 orca-migrate Agent Skill。
            </Text>
          )}

          {targetExists ? (
            <Switch
              label={`确认覆盖已有目录「${effectiveTargetFolder}」（将替换 SOUL.md 与 skills/）`}
              checked={read(confirmOverwrite)}
              onChange={(v) => set(confirmOverwrite, v)}
            />
          ) : null}

          <Row justify="end">
            <Button
              variant="solid"
              tone={targetExists ? 'warning' : 'accent'}
              disabled={isBusy || !selectedTpl.valid || (targetExists && !read(confirmOverwrite))}
              onPress={() => void runInstantiate(selectedTpl, targetExists)}
            >
              {isBusy
                ? '准备中…'
                : targetExists
                  ? willAutoRestart
                    ? '覆盖更新 Bot 并重启 Orca'
                    : '准备离线覆盖更新（待手动退出）'
                  : willAutoRestart
                    ? '从模板创建 Bot 并重启 Orca'
                    : '准备离线创建（待手动退出）'}
            </Button>
          </Row>
        </Box>
      ) : null}
    </Stack>
  )
}

function ExportTab({ data }: { data: SyncOverview }) {
  const pickedFolder = read(exportBotFolder)
  const skipped = read(skippedFiles)
  const pathsFound = read(hardcodedPaths)
  const cmds = read(exportCommands)
  const isBusy = read(busy)

  return (
    <Stack gap="md">
      <Box gap="xs" padding="sm" border radius="md" background="card">
        <Row justify="between">
          <Heading level={3}>选择要存为模板的本机 Bot ({data.localBots.length})</Heading>
          <Button size="sm" variant="ghost" icon="refresh" disabled={isBusy} onPress={() => void loadOverview(false)}>
            刷新
          </Button>
        </Row>
        {data.localBots.length === 0 ? (
          <Text muted size="sm">
            当前 Profile 还没有创建 Bot。
          </Text>
        ) : (
          data.localBots.map((bot, idx) => {
            const isPicked = bot.folder === pickedFolder
            return (
              <Box
                key={`bot-${idx}-${bot.folder}`}
                gap="xs"
                padding="sm"
                border={isPicked ? 'accent' : true}
                radius="md"
                background={isPicked ? 'muted' : 'card'}
              >
                <Row justify="between">
                  <Text weight="semibold" size="sm">
                    {bot.name} ({bot.agent})
                  </Text>
                  <Button
                    size="sm"
                    variant={isPicked ? 'solid' : 'outline'}
                    tone={isPicked ? 'accent' : undefined}
                    onPress={() => {
                      set(exportBotFolder, bot.folder)
                      set(exportSlugDraft, bot.folder)
                    }}
                  >
                    {isPicked ? '已选中' : '选择'}
                  </Button>
                </Row>
                <Text muted size="xs">
                  ~/.orca/bots/{bot.folder} · {bot.skillCount} skills · {bot.toolCount} MCP · {bot.automationCount}{' '}
                  schedules{bot.hasMemory ? ' · 含记忆' : ''}
                </Text>
              </Box>
            )
          })
        )}
      </Box>

      {pickedFolder ? (
        <Box gap="sm" padding="sm" border radius="md" background="card">
          <Field label="模板标识（slug）" description="将写入 <repo>/bots/<slug>/template.json">
            <Input
              label="Template Slug"
              labelHidden
              value={read(exportSlugDraft)}
              onChange={(v) => set(exportSlugDraft, v)}
            />
          </Field>
          <Field label="模板简介（可选）">
            <Input
              label="Description"
              labelHidden
              placeholder="例如：Research assistant template"
              value={read(exportDescDraft)}
              onChange={(v) => set(exportDescDraft, v)}
            />
          </Field>
          <Switch
            label="附带导出 memory-seed（默认关闭，仅导出纯模板；建议随后用 Agent Skill 提炼脱敏）"
            checked={read(exportWithMemorySeed)}
            onChange={(v) => set(exportWithMemorySeed, v)}
          />
          <Input
            label="Git 提交说明（可选）"
            placeholder="例如：add research-assistant bot template"
            value={read(commitMessage)}
            onChange={(v) => set(commitMessage, v)}
          />
          <Row justify="end">
            <Button variant="solid" tone="accent" disabled={isBusy} onPress={() => void runExportTemplate()}>
              {isBusy ? '导出中…' : '导出模板骨架并生成 Git 命令'}
            </Button>
          </Row>
        </Box>
      ) : null}

      {skipped.length > 0 ? (
        <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
          <Text weight="semibold" tone="warning">
            已自动跳过 {skipped.length} 个敏感/受限项：
          </Text>
          {skipped.map((item, idx) => (
            <Text key={`skip-${idx}`} size="xs">
              {item.file} — {item.reason}
            </Text>
          ))}
        </Box>
      ) : null}

      {pathsFound.length > 0 ? (
        <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
          <Text weight="semibold" tone="warning">
            检测到 {pathsFound.length} 处硬编码绝对路径（建议运行 orca-migrate Agent Skill 参数化为 {'{{var}}'}）：
          </Text>
          {pathsFound.slice(0, 8).map((item, idx) => (
            <Text key={`path-${idx}`} size="xs">
              {item.file}:{item.line} — {item.match}
            </Text>
          ))}
        </Box>
      ) : null}

      {cmds ? (
        <Stack gap="xs">
          <Heading level={3}>在终端执行以下 Git 命令提交模板</Heading>
          <CodeView code={cmds} language="bash" label="commit & push" />
        </Stack>
      ) : null}
    </Stack>
  )
}

function RepoTab({ data }: { data: SyncOverview }) {
  const isBusy = read(busy)
  return (
    <Stack gap="md">
      <Field
        label="私有 Git 模板仓库地址"
        description="仅用于生成可复制的 git clone / pull / push 命令，插件不会后台执行 git"
      >
        <Input
          label="Repo URL"
          labelHidden
          placeholder="git@github.com:yourname/my-orca-bots.git"
          value={read(repoUrlDraft)}
          onChange={(v) => set(repoUrlDraft, v)}
        />
      </Field>
      <Field label="同步分支">
        <Input
          label="Branch"
          labelHidden
          placeholder="main"
          value={read(branchDraft)}
          onChange={(v) => set(branchDraft, v)}
        />
      </Field>
      <Field label="本地模板仓库目录（可选）" description="支持 ~/ 缩写，留空默认使用 ~/.orca-profile-sync/repo">
        <Input
          label="Local Path"
          labelHidden
          placeholder="~/.orca-profile-sync/repo"
          value={read(localRepoPathDraft)}
          onChange={(v) => set(localRepoPathDraft, v)}
        />
      </Field>
      <Row justify="end">
        <Button variant="solid" tone="accent" disabled={isBusy} onPress={() => void saveRepoConfig()}>
          保存仓库设置
        </Button>
      </Row>

      <Box gap="xs" padding="sm" border radius="md" background="muted">
        <Text weight="semibold" size="xs">
          远端 SSH 服务器 & 实验性通用设置迁移
        </Text>
        <Text muted size="xs">
          远端无头 orcad 主机、记忆语义提炼或实验性 Orca 通用设置迁移，请在对应机器使用同仓库内置的 orca-migrate Agent Skill。
        </Text>
      </Box>

      <Collapsible title="本机检测路径" description="用于排查多 Profile 或自定义目录问题">
        <Stack gap="xs">
          <Text muted size="xs">
            Profile ID: {data.profileId}
          </Text>
          <Text muted size="xs">
            DB: {data.dbPath}
          </Text>
          <Text muted size="xs">
            Bots Root: {data.botsRoot}
          </Text>
          <Text muted size="xs">
            Template Repo: {data.localRepoPath} ({data.hasGitDir ? '已初始化 .git' : '未初始化 .git'})
          </Text>
        </Stack>
      </Collapsible>
    </Stack>
  )
}

export default function Panel() {
  const data = read(overview)
  const status = read(banner)
  const receipt = data?.lastApply ?? null

  return (
    <Stack gap="md">
      <Row justify="between">
        <Heading>Bot Templates</Heading>
        {data ? (
          <Badge tone={data.hasGitDir ? 'success' : 'warning'}>{data.hasGitDir ? data.branch : '待执行 Git'}</Badge>
        ) : null}
      </Row>

      {status ? (
        <Box
          padding="sm"
          border={status.level === 'info' ? 'accent' : status.level}
          radius="md"
          background={status.level === 'info' ? 'accent' : status.level}
        >
          <Text size="sm">{status.message}</Text>
        </Box>
      ) : null}

      {receipt ? (
        <Box
          gap="xs"
          padding="sm"
          border={receipt.status === 'success' ? 'success' : 'danger'}
          radius="md"
          background={receipt.status === 'success' ? 'success' : 'danger'}
        >
          <Text weight="semibold" size="xs">
            上次离线创建（{receipt.timestamp}）：{receipt.message}
          </Text>
          {receipt.backupPath ? (
            <Text muted size="xs">
              原库备份：{receipt.backupPath}
            </Text>
          ) : null}
        </Box>
      ) : null}

      {!data ? (
        <Stack gap="sm">
          <Text muted size="sm">
            正在读取本机 Orca Bots 与模板库…
          </Text>
          <Row justify="start">
            <Button size="sm" variant="outline" icon="refresh" disabled={read(busy)} onPress={() => void loadOverview(false)}>
              重试读取
            </Button>
          </Row>
        </Stack>
      ) : (
        <Tabs label="Template sections" value={read(activeTab)} onChange={(v) => set(activeTab, v)}>
          <Tab value="templates" label="模板库" icon="download">
            <TemplatesTab data={data} />
          </Tab>
          <Tab value="export" label="存为模板" icon="upload">
            <ExportTab data={data} />
          </Tab>
          <Tab value="repo" label="仓库" icon="settings">
            <RepoTab data={data} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
