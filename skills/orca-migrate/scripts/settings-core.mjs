import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import {
  acquireProfileStateMaintenanceLock,
  backupProfileDatabase,
  nodeSqliteDriver,
  readProfileSnapshot
} from './orca-store.mjs'
import { assertNoSymlinkAncestors, findHardcodedPathsInText, findSecretsInJson } from './template-core.mjs'

export const SETTINGS_FORMAT_VERSION = 1

/**
 * Curated portable Orca settings grouped by concern.
 * Keeps machine paths, managed accounts, credentials, and one-time migration flags out by default.
 */
export const SETTINGS_CATEGORIES = {
  agent: [
    'agentBrowserUseEnabled',
    'agentDefaultArgs',
    'agentDefaultSurface',
    'agentHibernationIdleMs',
    'agentLaunchChoices',
    'agentPermissionDefault',
    'agentPermissionOverrides',
    'agentSkillSharingEnabled',
    'agentStatusHooksEnabled',
    'agentWorkspaceTrustEnabled',
    'botsEnabled',
    'claudeAgentTeamsMode',
    'claudeCodeThemeSync',
    'claudeSubagentNavigationEnabled',
    'codexTerminalServerIsolation',
    'defaultTuiAgent',
    'disabledTuiAgents',
    'nativeChatAutoContinueAfterUsageLimit',
    'nativeChatComposerDetails',
    'nativeChatIdleCompaction',
    'nativeChatIdleStopMinutes',
    'nativeChatInheritShellEnvironment',
    'nativeChatInlineVisuals',
    'nativeChatLinkPreviews',
    'nativeChatMarkNewMessages',
    'nativeChatOpenedPullRequests',
    'nativeChatPermissionMode',
    'nativeChatQueueFollowUps',
    'nativeChatResumeWorkOnRestart',
    'nativeChatScrollToLatestOnSend',
    'nativeChatSessionOptions',
    'nativeChatTurnDiffSummary',
    'nestedWorkerMaxDepth',
    'orchestrationCoordinatorApprovalsEnabled',
    'orchestrationWorkerAutoReleaseEnabled',
    'promptCacheTimerEnabled',
    'promptCacheTtlMs'
  ],
  appearance: [
    'appFontFamily',
    'appIcon',
    'compactWorktreeCards',
    'leftSidebarAppearanceMode',
    'leftSidebarTintColor',
    'leftSidebarTintOpacity',
    'minimizeToTrayOnClose',
    'nestWorkspaces',
    'pluginAppTheme',
    'pluginAppThemeDark',
    'pluginAppThemeLight',
    'pluginIconTheme',
    'reduceVisualEffects',
    'rightSidebarOpenByDefault',
    'showArtifactsButton',
    'showAutomationsButton',
    'showGitIgnoredFiles',
    'showMenuBarIcon',
    'showMobileButton',
    'showPinnedWorktreesInGroups',
    'showPluginsButton',
    'showSkillsButton',
    'showTasksButton',
    'showTitlebarAppName',
    'theme',
    'uiLanguage',
    'windowBackgroundBlur',
    'worktreeCardStyleInSettings'
  ],
  editor: [
    'combinedDiffFileTreeVisibleByDefault',
    'diffCollapseUnchangedRegions',
    'diffDefaultView',
    'diffFileEncoding',
    'diffGuessFileEncoding',
    'diffShowWhitespace',
    'diffWordWrap',
    'editorAutoSave',
    'editorAutoSaveDelayMs',
    'editorEndOfLine',
    'editorFontFamily',
    'editorFormatOnSave',
    'editorInlineBlame',
    'editorInsertFinalNewline',
    'editorMinimapEnabled',
    'editorPreviewTabsEnabled',
    'editorThemeDark',
    'editorThemeLight',
    'editorWordWrap',
    'markdownDefaultViewMode',
    'markdownReviewToolsEnabled',
    'richMarkdownSpellcheckEnabled'
  ],
  terminal: [
    'terminalActivePaneOpacity',
    'terminalAllowOsc52Clipboard',
    'terminalClipboardOnSelect',
    'terminalColorOverridesSplit',
    'terminalCopyTrimsGutter',
    'terminalCursorBlink',
    'terminalCursorStyle',
    'terminalCustomThemes',
    'terminalDividerColorDark',
    'terminalDividerColorLight',
    'terminalDividerThicknessPx',
    'terminalDroppedImagesPreview',
    'terminalFastScrollSensitivity',
    'terminalFocusFollowsMouse',
    'terminalFontFamily',
    'terminalFontSize',
    'terminalFontWeight',
    'terminalFontWeightBold',
    'terminalGpuAcceleration',
    'terminalInactivePaneOpacity',
    'terminalInlineImages',
    'terminalJISYenToBackslash',
    'terminalLigatures',
    'terminalLineHeight',
    'terminalLinkActionPopoverEnabled',
    'terminalLinkClickBehavior',
    'terminalMacOptionAsAlt',
    'terminalMouseHideWhileTyping',
    'terminalPaneOpacityTransitionMs',
    'terminalQuickCommands',
    'terminalRightClickToPaste',
    'terminalScopeHistoryByWorktree',
    'terminalScrollOnUserInput',
    'terminalScrollSensitivity',
    'terminalScrollbackRows',
    'terminalShortcutPolicy',
    'terminalThemeDark',
    'terminalThemeLight',
    'terminalTuiScrollSensitivity',
    'terminalUrlMiddleClickBehavior',
    'terminalUseSeparateLightTheme'
  ],
  git: [
    'alwaysForceDeletePreservedBranches',
    'alwaysForceDeleteWorktrees',
    'autoRenameBranchFromWork',
    'branchPrefix',
    'branchPrefixCustom',
    'commitMessageAi',
    'confirmClosePinnedTab',
    'ctrlTabOrderMode',
    'defaultTaskSource',
    'defaultTaskViewPreset',
    'deleteAgentTranscriptsWithWorkspace',
    'deleteChatHistoryWithWorkspace',
    'deleteOrcaChatsWithWorkspace',
    'followSymlinkedDirectories',
    'openLinksInApp',
    'openLinksInAppInBackground',
    'openLinksInAppModifierInverts',
    'prAutoRefresh',
    'prBotAuthorOverrides',
    'refreshLocalBaseRefOnWorktreeCreate',
    'skipCloseTerminalWithRunningProcessConfirm',
    'skipCodexRateLimitResetConfirm',
    'skipDeleteArtifactConfirm',
    'skipDeleteAutomationConfirm',
    'skipDeleteChatConfirm',
    'skipDeleteWorktreeConfirm',
    'sourceControlAi',
    'sourceControlCompareAgainstUpstream',
    'sourceControlGroupOrder',
    'sourceControlViewMode',
    'tabAutoGenerateTitle',
    'visibleTaskProviders',
    'workspaceCleanupPolicy',
    'worktreeVisibilityDefaults'
  ],
  notifications: [
    'notifications',
    'artifactsEnabled',
    'keepComputerAwakeWhileAgentsRun',
    'experimentalActivity',
    'experimentalAgentHibernation',
    'experimentalAppRail',
    'experimentalNewWorktreeCardStyle',
    'experimentalOrchestrationPanel',
    'experimentalWorktreeCardV2'
  ]
}

export const ALL_SETTINGS_CATEGORIES = Object.keys(SETTINGS_CATEGORIES)

/** Keys that MUST NEVER be exported or overwritten (accounts, tokens, host paths, device IDs, OS-specific shells). */
export const BLOCKED_SETTINGS_KEYS = new Set([
  'activeClaudeManagedAccountId',
  'activeClaudeManagedAccountIdsByRuntime',
  'activeCodexManagedAccountId',
  'activeCodexManagedAccountIdsByRuntime',
  'activeRuntimeEnvironmentId',
  'agentCmdOverrides',
  'agentDefaultEnv',
  'androidSdkPath',
  'automaticAccountSwitchFloors',
  'claudeManagedAccounts',
  'codexManagedAccounts',
  'defaultLinearTeamSelection',
  'defaultRepoSelection',
  'devPluginPaths',
  'floatingTerminalCwd',
  'floatingTerminalTrustedCwds',
  'githubProjects',
  'httpProxyBypassRules',
  'httpProxyUrl',
  'localAccountRuntime',
  'localAccountWslDistro',
  'localWindowsRuntimeDefault',
  'machineName',
  'minimaxGroupId',
  'mobileEmulatorDefaultDeviceUdid',
  'mobilePairingCustomAddress',
  'mobilePairingCustomAddresses',
  'nativeChatShellEnvironmentVariables',
  'opencodeSessionCookie',
  'opencodeWorkspaceId',
  'pluginConsents',
  'providerAccountOrder',
  'telemetry',
  'terminalDefaultShell',
  'terminalWindowsPowerShellImplementation',
  'terminalWindowsShell',
  'terminalWindowsWslDistro',
  'workspaceDir',
  'workspaceDirHistory',
  'wslDriveLegacyGitRepoIds'
])

// Internal one-time Orca migration/defaulted flags should stay machine-local.
const INTERNAL_FLAG_KEY_PATTERN =
  /(?:Migrated|Defaulted|Prompted|Dismissed|EverEnabled|KeybindingSeed|MigrationApplied|Warning|Offer)$/u

const KEY_TO_CATEGORY = new Map()
for (const [cat, keys] of Object.entries(SETTINGS_CATEGORIES)) {
  for (const key of keys) {
    KEY_TO_CATEGORY.set(key, cat)
  }
}

function sanitizeSettingValue(key, value) {
  if (key === 'notifications' && value && typeof value === 'object' && !Array.isArray(value)) {
    const copy = structuredClone(value)
    delete copy.customSoundPath
    return copy
  }
  if (key === 'voice' && value && typeof value === 'object' && !Array.isArray(value)) {
    const copy = structuredClone(value)
    delete copy.modelsDir
    return copy
  }
  return structuredClone(value)
}

export function isBlockedSettingsKey(key) {
  return BLOCKED_SETTINGS_KEYS.has(key) || INTERNAL_FLAG_KEY_PATTERN.test(key)
}

/**
 * [EXPERIMENTAL] Exports curated portable Orca global settings into a standalone JSON file.
 * Reports unknown/unclassified non-blocked keys so an Agent can ask the user before including them.
 */
export function exportSettingsBundle(paths, outPath, options = {}, driver = nodeSqliteDriver) {
  const requestedCategories =
    Array.isArray(options.categories) && options.categories.length > 0 ? options.categories : ALL_SETTINGS_CATEGORIES
  for (const cat of requestedCategories) {
    if (!Object.prototype.hasOwnProperty.call(SETTINGS_CATEGORIES, cat)) {
      throw new Error(`Unknown settings category "${cat}" (allowed: ${ALL_SETTINGS_CATEGORIES.join(', ')})`)
    }
  }
  const selectedCategorySet = new Set(requestedCategories)
  const extraKeys = new Set(Array.isArray(options.includeKeys) ? options.includeKeys : [])

  const snap = readProfileSnapshot(paths.dbPath, ['schemaVersion', 'settings'], driver)
  const rawSettings = snap.values.settings
  if (!rawSettings || typeof rawSettings !== 'object' || Array.isArray(rawSettings)) {
    throw new Error(`No settings document found in ${paths.dbPath}`)
  }

  const exported = {}
  const skippedKeys = []
  const unclassifiedKeys = []
  const hardcodedPaths = []

  for (const key of Object.keys(rawSettings).sort()) {
    if (isBlockedSettingsKey(key)) {
      if (extraKeys.has(key)) {
        skippedKeys.push({ key, reason: 'Blocked machine/account/internal key cannot be exported' })
      }
      continue
    }

    const category = KEY_TO_CATEGORY.get(key)
    const shouldInclude = (category && selectedCategorySet.has(category)) || extraKeys.has(key)
    if (!shouldInclude) {
      if (!category) {
        unclassifiedKeys.push(key)
      }
      continue
    }

    const cleanValue = sanitizeSettingValue(key, rawSettings[key])
    const secretHit = findSecretsInJson({ [key]: cleanValue })
    if (secretHit) {
      skippedKeys.push({ key, reason: `Potential secret detected (${secretHit})` })
      continue
    }
    for (const hit of findHardcodedPathsInText(JSON.stringify(cleanValue))) {
      hardcodedPaths.push({ key, match: hit.match })
    }
    exported[key] = cleanValue
  }

  const bundle = {
    formatVersion: SETTINGS_FORMAT_VERSION,
    experimental: true,
    categories: requestedCategories,
    exportedAt: new Date().toISOString(),
    settings: exported
  }

  mkdirSync(dirname(outPath), { recursive: true })
  writeFileSync(outPath, JSON.stringify(bundle, null, 2) + '\n', 'utf8')

  return {
    outPath,
    categories: requestedCategories,
    exportedKeyCount: Object.keys(exported).length,
    skippedKeys,
    unclassifiedKeys,
    hardcodedPaths
  }
}

/** Validates an experimental Orca settings bundle before commit or apply. */
export function validateSettingsBundle(bundlePath) {
  const errors = []
  const warnings = []
  const hardcodedPaths = []

  try {
    assertNoSymlinkAncestors(bundlePath, 'Settings file')
  } catch (error) {
    return {
      ok: false,
      errors: [error instanceof Error ? error.message : String(error)],
      warnings,
      hardcodedPaths,
      bundle: null
    }
  }

  let bundleStat
  try {
    bundleStat = lstatSync(bundlePath)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return { ok: false, errors: [`Settings file not found: ${bundlePath}`], warnings, hardcodedPaths, bundle: null }
    }
    throw error
  }
  if (bundleStat.isSymbolicLink()) {
    return { ok: false, errors: ['Settings file must not be a symlink'], warnings, hardcodedPaths, bundle: null }
  }

  let bundle
  try {
    bundle = JSON.parse(readFileSync(bundlePath, 'utf8'))
  } catch (error) {
    return {
      ok: false,
      errors: [`Invalid JSON in ${bundlePath}: ${error instanceof Error ? error.message : String(error)}`],
      warnings,
      hardcodedPaths,
      bundle: null
    }
  }

  if (bundle?.formatVersion !== SETTINGS_FORMAT_VERSION) {
    errors.push(`Unsupported settings formatVersion: expected ${SETTINGS_FORMAT_VERSION}`)
  }
  if (!bundle?.settings || typeof bundle.settings !== 'object' || Array.isArray(bundle.settings)) {
    errors.push('settings bundle must contain a "settings" object')
    return { ok: false, errors, warnings, hardcodedPaths, bundle: null }
  }

  for (const [key, value] of Object.entries(bundle.settings)) {
    if (isBlockedSettingsKey(key)) {
      errors.push(`Blocked host/account/internal key is not allowed in settings bundle: "${key}"`)
      continue
    }
    const secretHit = findSecretsInJson({ [key]: value })
    if (secretHit) {
      errors.push(`Potential secret detected in settings.${key} (${secretHit})`)
    }
    for (const hit of findHardcodedPathsInText(JSON.stringify(value))) {
      hardcodedPaths.push({ key, match: hit.match })
    }
  }

  if (hardcodedPaths.length > 0) {
    warnings.push(`Found ${hardcodedPaths.length} hardcoded host path(s) inside settings values; review before applying`)
  }

  return { ok: errors.length === 0, errors, warnings, hardcodedPaths, bundle }
}

/**
 * [EXPERIMENTAL] Merges portable settings from a validated bundle into the target Orca profile.
 * Never replaces the full settings object; preserves all local machine/account/OS-specific keys.
 * MUST only be called when Orca / orcad is NOT running (unless `dryRun: true`).
 */
export function applySettingsBundleToProfile(paths, bundlePath, options = {}, driver = nodeSqliteDriver) {
  const { categories = null, dryRun = false } = options
  const validation = validateSettingsBundle(bundlePath)
  if (!validation.ok) {
    throw new Error(`Settings validation failed: ${validation.errors.join('; ')}`)
  }

  let selectedCategorySet = null
  if (Array.isArray(categories) && categories.length > 0) {
    for (const cat of categories) {
      if (!Object.prototype.hasOwnProperty.call(SETTINGS_CATEGORIES, cat)) {
        throw new Error(`Unknown settings category "${cat}" (allowed: ${ALL_SETTINGS_CATEGORIES.join(', ')})`)
      }
    }
    selectedCategorySet = new Set(categories)
  }

  const accessLock =
    !dryRun && paths.userDataPath && existsSync(paths.userDataPath)
      ? acquireProfileStateMaintenanceLock(paths.userDataPath)
      : null

  try {
    const snap = readProfileSnapshot(paths.dbPath, ['settings'], driver)
    const existing =
      snap.values.settings && typeof snap.values.settings === 'object' && !Array.isArray(snap.values.settings)
        ? structuredClone(snap.values.settings)
        : {}

    const changedKeys = []
    const unchangedKeys = []
    const skippedByCategory = []
    const nextSettings = structuredClone(existing)

    for (const [key, value] of Object.entries(validation.bundle.settings)) {
      const cat = KEY_TO_CATEGORY.get(key)
      if (selectedCategorySet && (!cat || !selectedCategorySet.has(cat))) {
        skippedByCategory.push(key)
        continue
      }
      const cleanValue = sanitizeSettingValue(key, value)
      // For nested objects with local path fields (notifications/voice), preserve target host's local path subfields.
      let mergedValue = cleanValue
      if (key === 'notifications' && existing.notifications?.customSoundPath !== undefined) {
        mergedValue = { ...cleanValue, customSoundPath: existing.notifications.customSoundPath }
      } else if (key === 'voice' && existing.voice?.modelsDir !== undefined) {
        mergedValue = { ...cleanValue, modelsDir: existing.voice.modelsDir }
      }

      if (JSON.stringify(existing[key]) === JSON.stringify(mergedValue)) {
        unchangedKeys.push(key)
      } else {
        changedKeys.push(key)
        nextSettings[key] = mergedValue
      }
    }

    if (dryRun) {
      return {
        dryRun: true,
        dbPath: paths.dbPath,
        changedKeys,
        unchangedKeys,
        skippedByCategory,
        warnings: validation.warnings
      }
    }

    if (changedKeys.length === 0) {
      return {
        dryRun: false,
        changedKeys: [],
        unchangedKeys,
        skippedByCategory,
        backupPath: null,
        revision: snap.revision
      }
    }

    let backupPath = null
    if (existsSync(paths.dbPath)) {
      const { backupDir, backupDb } = backupProfileDatabase(paths.dbPath, paths.profileDir)
      mkdirSync(backupDir, { recursive: true })
      copyFileSync(paths.dbPath, backupDb)
      for (const suffix of ['-wal', '-shm']) {
        if (existsSync(`${paths.dbPath}${suffix}`)) {
          copyFileSync(`${paths.dbPath}${suffix}`, `${backupDb}${suffix}`)
        }
      }
      backupPath = backupDb
    }

    accessLock?.assertActive()
    const { revision } = driver.writeDocuments(
      paths.dbPath,
      { settings: nextSettings },
      { expectedRevision: snap.revision }
    )

    return {
      dryRun: false,
      changedKeys,
      unchangedKeys,
      skippedByCategory,
      backupPath,
      revision
    }
  } finally {
    accessLock?.release()
  }
}
