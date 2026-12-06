import './protocol'
import {
  atom,
  Badge,
  Box,
  Button,
  Checkbox,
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
import type { SecretFinding, SyncOverview } from './protocol'

const activeTab = atom('sync.tab', 'export', { persist: 'plugin' })
const overview = atom<SyncOverview | null>(null)
const busy = atom(false)
const banner = atom<{ level: 'info' | 'success' | 'warning' | 'danger'; message: string } | null>(null)
const skippedFiles = atom<SecretFinding[]>([])
const exportCommands = atom<string>('')

// Export selections
const includeMemory = atom(true)
const includeAutomations = atom(true)
const commitMessage = atom('')
const selectedLocalBots = atom<string[]>([])
const localBotsInitialized = atom(false)

// Restore selections
const restoreAutomations = atom(true)
const autoRestart = atom(true)
const autoRestartInitialized = atom(false)
const selectedRemoteBots = atom<string[]>([])
const remoteBotsInitialized = atom(false)

// Repo settings form
const repoUrlDraft = atom('')
const branchDraft = atom('main')
const localRepoPathDraft = atom('')

function toggleInList(list: string[], value: string, checked: boolean): string[] {
  const next = new Set(list)
  if (checked) {
    next.add(value)
  } else {
    next.delete(value)
  }
  return [...next]
}

function hydrateOverview(data: SyncOverview): void {
  set(overview, data)
  set(repoUrlDraft, data.repoUrl)
  set(branchDraft, data.branch || 'main')
  set(localRepoPathDraft, data.localRepoPath)

  if (!read(autoRestartInitialized)) {
    set(autoRestart, data.autoRestartOnApply && data.canAutoRestart)
    set(autoRestartInitialized, true)
  }

  const validLocalFolders = new Set(data.localBots.map((b) => b.folder))
  if (!read(localBotsInitialized) && data.localBots.length > 0) {
    set(selectedLocalBots, [...validLocalFolders])
    set(localBotsInitialized, true)
  } else {
    set(
      selectedLocalBots,
      read(selectedLocalBots).filter((folder) => validLocalFolders.has(folder))
    )
  }

  if (!data.backupManifest) {
    set(selectedRemoteBots, [])
    set(remoteBotsInitialized, false)
  } else {
    const validRemoteFolders = new Set(data.backupManifest.bots.map((b) => b.folder))
    if (!read(remoteBotsInitialized) && data.backupManifest.bots.length > 0) {
      set(selectedRemoteBots, [...validRemoteFolders])
      set(remoteBotsInitialized, true)
    } else {
      set(
        selectedRemoteBots,
        read(selectedRemoteBots).filter((folder) => validRemoteFolders.has(folder))
      )
    }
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
        level: data.backupError ? 'warning' : data.backupManifest ? 'success' : 'warning',
        message: data.backupError
          ? data.backupError
          : data.backupManifest
            ? `已扫描本地同步目录：发现 ${data.backupManifest.bots.length} 个 Bot`
            : `未在 ${data.localRepoPath} 发现 manifest.json，请先在终端执行上方 Git 拉取命令`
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

async function runExport(): Promise<void> {
  set(busy, true)
  set(banner, null)
  set(skippedFiles, [])
  try {
    const res = await plugin.request('sync.export', {
      includeMemory: read(includeMemory),
      includeAutomations: read(includeAutomations),
      botFolders: read(selectedLocalBots),
      commitMessage: read(commitMessage).trim() || undefined
    })
    set(skippedFiles, res.skippedFiles)
    set(exportCommands, res.gitCommands)
    set(commitMessage, '')
    set(banner, {
      level: res.skippedFiles.length > 0 ? 'warning' : 'success',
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

async function runApply(): Promise<void> {
  set(busy, true)
  set(banner, null)
  try {
    const res = await plugin.request('sync.apply', {
      restoreAutomations: read(restoreAutomations),
      botFolders: read(selectedRemoteBots),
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

function ExportTab({ data }: { data: SyncOverview }) {
  const picked = read(selectedLocalBots)
  const skipped = read(skippedFiles)
  const cmds = read(exportCommands)
  const isBusy = read(busy)

  return (
    <Stack gap="md">
      <Box gap="xs" padding="sm" border radius="md" background="card">
        <Heading level={3}>第 1 步：选择 Bot 导出项</Heading>
        <Switch
          label="包含 Bot 记忆（MEMORY.md 与 memory/）"
          checked={read(includeMemory)}
          onChange={(v) => set(includeMemory, v)}
        />
        <Switch
          label="包含 Bot 周期定时任务（导出时统一暂停，不含外部连接器事件触发）"
          checked={read(includeAutomations)}
          onChange={(v) => set(includeAutomations, v)}
        />
      </Box>

      <Box gap="xs" padding="sm" border radius="md" background="card">
        <Row justify="between">
          <Heading level={3}>本机 Bots ({data.localBots.length})</Heading>
          <Button
            size="sm"
            variant="ghost"
            onPress={() =>
              set(
                selectedLocalBots,
                picked.length === data.localBots.length ? [] : data.localBots.map((b) => b.folder)
              )
            }
          >
            {picked.length === data.localBots.length ? '取消全选' : '全选'}
          </Button>
        </Row>
        {data.localBots.length === 0 ? (
          <Text muted size="sm">
            当前 Profile 还没有创建 Bot。
          </Text>
        ) : (
          data.localBots.map((bot) => (
            <Checkbox
              key={bot.folder}
              label={`${bot.name} (${bot.agent})`}
              description={`~/.orca/bots/${bot.folder} · ${bot.skillCount} skills · ${bot.toolCount} MCP · ${bot.automationCount} schedules${bot.hasMemory ? ' · 含记忆' : ''}`}
              checked={picked.includes(bot.folder)}
              onChange={(checked) => set(selectedLocalBots, toggleInList(picked, bot.folder, checked))}
            />
          ))
        )}
      </Box>

      <Input
        label="Git 提交说明（用于生成命令，可选）"
        placeholder="例如：backup research-assistant bot"
        value={read(commitMessage)}
        onChange={(v) => set(commitMessage, v)}
      />

      {skipped.length > 0 ? (
        <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
          <Text weight="semibold" tone="warning">
            已自动跳过 {skipped.length} 个敏感/受限项（未写入同步目录）：
          </Text>
          {skipped.map((item) => (
            <Text key={`${item.file}:${item.reason}`} size="xs">
              {item.file} — {item.reason}
            </Text>
          ))}
        </Box>
      ) : null}

      <Row justify="between">
        <Button variant="outline" icon="refresh" disabled={isBusy} onPress={() => void loadOverview(false)}>
          刷新列表
        </Button>
        <Button
          variant="solid"
          tone="accent"
          disabled={isBusy || picked.length === 0}
          onPress={() => void runExport()}
        >
          {isBusy ? '导出中…' : '导出 Bots 并生成 Git 命令'}
        </Button>
      </Row>

      {cmds ? (
        <Stack gap="xs">
          <Heading level={3}>第 2 步：在终端执行以下 Git 命令</Heading>
          <CodeView code={cmds} language="bash" label="commit & push" />
        </Stack>
      ) : null}
    </Stack>
  )
}

function RestoreTab({ data }: { data: SyncOverview }) {
  const backup = data.backupManifest
  const picked = read(selectedRemoteBots)
  const isBusy = read(busy)

  return (
    <Stack gap="md">
      {data.pullCommands ? (
        <Stack gap="xs">
          <Heading level={3}>第 1 步：在终端拉取私有备份仓库</Heading>
          <CodeView code={data.pullCommands} language="bash" label={data.hasGitDir ? 'git pull' : 'git clone'} />
        </Stack>
      ) : null}

      {data.backupError ? (
        <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
          <Text size="xs">{data.backupError}</Text>
        </Box>
      ) : null}

      <Row justify="between">
        <Text muted size="sm">
          终端拉取完成后，点击扫描读取本地目录中的 Bot 备份。
        </Text>
        <Button
          size="sm"
          variant="outline"
          icon="refresh"
          disabled={isBusy}
          onPress={() => void loadOverview(true)}
        >
          扫描本地备份
        </Button>
      </Row>

      {!backup ? (
        <Box gap="xs" padding="sm" border radius="md" background="muted">
          <Text size="sm">
            当前本地目录（{data.localRepoPath}）还没有有效的 manifest.json。请先在终端执行上方 Git 命令，再点击「扫描本地备份」。
          </Text>
        </Box>
      ) : (
        <Stack gap="md">
          <Box gap="xs" padding="sm" border radius="md" background="muted">
            <Row justify="between">
              <Text weight="semibold" size="sm">
                备份来源：{backup.hostname || backup.sourcePlatform}
              </Text>
              <Badge tone="accent">{backup.sourcePlatform}</Badge>
            </Row>
            <Text muted size="xs">
              导出时间：{backup.exportedAt}
            </Text>
          </Box>

          <Box gap="xs" padding="sm" border radius="md" background="card">
            <Heading level={3}>第 2 步：选择恢复项</Heading>
            <Switch
              label="恢复 Bot 周期定时任务（默认保持暂停，避免双机重复运行）"
              checked={read(restoreAutomations)}
              onChange={(v) => set(restoreAutomations, v)}
            />
            {data.canAutoRestart ? (
              <Switch
                label="自动退出并重启 Orca（关闭则需在 10 分钟内手动退出触发离线写入）"
                checked={read(autoRestart)}
                onChange={(v) => set(autoRestart, v)}
              />
            ) : (
              <Text muted size="xs">
                检测到无头 Runtime，已禁用自动重启：点击恢复后请在 10 分钟内手动停止服务以触发离线写入。
              </Text>
            )}
          </Box>

          <Box gap="xs" padding="sm" border radius="md" background="card">
            <Heading level={3}>可恢复的 Bots ({backup.bots.length})</Heading>
            {backup.bots.length === 0 ? (
              <Text muted size="sm">
                当前备份中没有 Bot。
              </Text>
            ) : (
              backup.bots.map((bot) => (
                <Checkbox
                  key={bot.folder}
                  label={`${bot.name} (${bot.agent}) — ${bot.existsLocally ? '更新已有' : '新建'}`}
                  description={`~/.orca/bots/${bot.folder} · ${bot.skillCount} skills · ${bot.toolCount} MCP · ${bot.automationCount} schedules${bot.hasMemory ? ' · 含记忆' : ''}`}
                  checked={picked.includes(bot.folder)}
                  onChange={(checked) => set(selectedRemoteBots, toggleInList(picked, bot.folder, checked))}
                />
              ))
            )}
          </Box>

          <Box gap="xs" padding="sm" border="warning" radius="md" background="warning">
            <Text size="xs">
              安全机制：仅写入 Bots 相关数据，不动你的 Orca 全局设置；写入前会校验全部备份文件并自动备份 profile-state.db，失败时自动回滚磁盘目录。
            </Text>
          </Box>

          <Row justify="end">
            <Button
              variant="solid"
              tone="accent"
              disabled={isBusy || picked.length === 0}
              onPress={() => void runApply()}
            >
              {isBusy
                ? '准备中…'
                : read(autoRestart) && data.canAutoRestart
                  ? '离线恢复 Bots 并重启 Orca'
                  : '准备离线恢复（待手动退出）'}
            </Button>
          </Row>
        </Stack>
      )}
    </Stack>
  )
}

function RepoTab({ data }: { data: SyncOverview }) {
  const isBusy = read(busy)
  return (
    <Stack gap="md">
      <Field
        label="私有 Git 仓库地址"
        description="仅用于生成可复制的 git clone / remote / push 命令，插件不会后台执行 git"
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
      <Field label="本地同步目录（可选）" description="支持 ~/ 缩写，留空默认使用 ~/.orca-profile-sync/repo">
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
            Sync Dir: {data.localRepoPath} ({data.hasGitDir ? '已初始化 .git' : '未初始化 .git'})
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
        <Heading>Bot Sync</Heading>
        {data ? <Badge tone={data.hasGitDir ? 'success' : 'warning'}>{data.hasGitDir ? data.branch : '待执行 Git'}</Badge> : null}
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
            上次离线恢复（{receipt.timestamp}）：{receipt.message}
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
            正在读取本机 Orca Bots…
          </Text>
          <Row justify="start">
            <Button size="sm" variant="outline" icon="refresh" disabled={read(busy)} onPress={() => void loadOverview(false)}>
              重试读取
            </Button>
          </Row>
        </Stack>
      ) : (
        <Tabs label="Sync sections" value={read(activeTab)} onChange={(v) => set(activeTab, v)}>
          <Tab value="export" label="备份" icon="upload">
            <ExportTab data={data} />
          </Tab>
          <Tab value="restore" label="恢复" icon="download">
            <RestoreTab data={data} />
          </Tab>
          <Tab value="repo" label="仓库" icon="settings">
            <RepoTab data={data} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
