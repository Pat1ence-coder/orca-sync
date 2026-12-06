// Shared Panel <-> Worker RPC contract.
export {}

export interface LocalBotSummary {
  id: string
  name: string
  folder: string
  agent: string
  hasMemory: boolean
  skillCount: number
  toolCount: number
  automationCount: number
}

export interface RemoteBotSummary {
  folder: string
  name: string
  agent: string
  hasMemory: boolean
  skillCount: number
  toolCount: number
  automationCount: number
  existsLocally: boolean
}

export interface SecretFinding {
  file: string
  reason: string
}

export interface ApplyReceipt {
  status: 'success' | 'error'
  timestamp: string
  message: string
  backupPath?: string
  restoredBots?: string[]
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
  hasGitDir: boolean
  autoRestartOnApply: boolean
  canAutoRestart: boolean
  localBots: LocalBotSummary[]
  pullCommands: string
  backupManifest: {
    exportedAt: string
    sourcePlatform: string
    hostname: string
    schemaVersion: number
    bots: RemoteBotSummary[]
  } | null
  backupError: string | null
  lastApply: ApplyReceipt | null
}

export interface ExportRequest {
  includeMemory: boolean
  includeAutomations: boolean
  botFolders: string[]
  commitMessage?: string
}

export interface ExportResponse {
  repoDir: string
  exportedBots: string[]
  exportedAutomations: number
  skippedFiles: SecretFinding[]
  gitCommands: string
  message: string
}

export interface ApplyRequest {
  restoreAutomations: boolean
  botFolders: string[]
  autoRestart: boolean
}

export interface ApplyResponse {
  armed: boolean
  logPath: string
  planPath: string
  message: string
}

declare module 'orca' {
  // oxlint-disable-next-line typescript/consistent-type-definitions -- declaration merging needs an interface
  interface PluginRequests {
    'sync.overview': { input: Record<string, never>; output: SyncOverview }
    'sync.export': { input: ExportRequest; output: ExportResponse }
    'sync.apply': { input: ApplyRequest; output: ApplyResponse }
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
