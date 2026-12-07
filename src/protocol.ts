// Shared Panel <-> Worker RPC contract for the Bot Templates panel.
export {}

export interface LocalBotSummary {
  id: string
  name: string
  folder: string
  agent: string
  model: string | null
  hasMemory: boolean
  skillCount: number
  toolCount: number
  automationCount: number
}

export interface TemplateVariableDef {
  key: string
  description?: string
  required?: boolean
  default?: string
  example?: string
}

export interface BotTemplateSummary {
  slug: string
  templateDir: string
  name: string
  description: string
  defaultFolder: string
  agent: string
  model: string | null
  variables: TemplateVariableDef[]
  requirements: {
    agents: string[]
    clis: string[]
    notes: string[]
  }
  hasMemorySeed: boolean
  hasAvatarFile: boolean
  skillCount: number
  toolCount: number
  scheduleCount: number
  existsLocally: boolean
  valid: boolean
  errors: string[]
  warnings: string[]
}

export interface SkippedFinding {
  file: string
  reason: string
}

export interface HardcodedPathFinding {
  file: string
  line: number
  match: string
}

export interface ApplyReceipt {
  status: 'success' | 'error'
  timestamp: string
  message: string
  backupPath?: string
  folder?: string
  name?: string
  injectedMemorySeed?: boolean
  restoredAutomations?: number
}

export interface SyncOverview {
  userDataPath: string
  profileId: string
  dbPath: string
  botsRoot: string
  repoUrl: string
  branch: string
  localRepoPath: string
  localRepoPathSetting: string
  hasGitDir: boolean
  autoRestartOnApply: boolean
  canAutoRestart: boolean
  localBots: LocalBotSummary[]
  existingBotFolders?: string[]
  pullCommands: string
  templates: BotTemplateSummary[]
  templatesError: string | null
  lastApply: ApplyReceipt | null
}

export interface ExportTemplateRequest {
  botFolder: string
  slug?: string
  description?: string
  withMemorySeed: boolean
  commitMessage?: string
}

export interface ExportTemplateResponse {
  repoDir: string
  slug: string
  templateDir: string
  hasMemorySeed: boolean
  skippedFiles: SkippedFinding[]
  hardcodedPaths: HardcodedPathFinding[]
  gitCommands: string
  message: string
}

export interface InstantiateTemplateRequest {
  slug: string
  vars: Record<string, string>
  targetFolder?: string
  targetName?: string
  allowUpdate?: boolean
  includeMemorySeed: boolean
  restoreAutomations: boolean
  autoRestart: boolean
}

export interface InstantiateTemplateResponse {
  armed: boolean
  logPath: string
  planPath: string
  message: string
}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    'sync.overview': { input: Record<string, never>; output: SyncOverview }
    'sync.exportTemplate': { input: ExportTemplateRequest; output: ExportTemplateResponse }
    'sync.instantiateTemplate': { input: InstantiateTemplateRequest; output: InstantiateTemplateResponse }
    'sync.saveRepoConfig': {
      input: { repoUrl: string; branch: string; localRepoPath?: string }
      output: SyncOverview
    }
  }
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginPanelEvents {
    'sync.status': { level: 'info' | 'success' | 'warning' | 'danger'; message: string }
  }
}
