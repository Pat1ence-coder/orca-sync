import type { BotTemplateSummary, LocalBotSummary } from './protocol'

/**
 * Synchronizes variable drafts when the currently selected template is rescanned:
 * adds newly introduced variables, drops removed ones, and updates unmodified defaults
 * while preserving values explicitly edited by the user.
 */
export function syncTemplateVarsOnRescan(
  prevTpl: BotTemplateSummary | null,
  nextTpl: BotTemplateSummary,
  currentVars: Record<string, string>
): Record<string, string> {
  const prevDefaults = new Map<string, string>()
  if (prevTpl) {
    for (const v of prevTpl.variables) {
      prevDefaults.set(v.key, v.default ?? '')
    }
  }

  const nextVars: Record<string, string> = {}
  for (const v of nextTpl.variables) {
    const nextDefault = v.default ?? ''
    if (!Object.prototype.hasOwnProperty.call(currentVars, v.key)) {
      nextVars[v.key] = nextDefault
      continue
    }
    const existing = currentVars[v.key] ?? ''
    const prevDefault = prevDefaults.get(v.key)
    if (prevDefault !== undefined && existing === prevDefault) {
      nextVars[v.key] = nextDefault
    } else if (existing === '' && nextDefault !== '') {
      nextVars[v.key] = nextDefault
    } else {
      nextVars[v.key] = existing
    }
  }
  return nextVars
}

/** Computes effective target folder and whether it already exists in DB Bots or on disk under botsRoot. */
export function resolveTargetFolderState(
  targetFolderDraft: string,
  defaultFolder: string,
  localBots: Pick<LocalBotSummary, 'folder'>[],
  existingBotFolders: readonly string[] = []
): { effectiveFolder: string; existsLocally: boolean } {
  const effectiveFolder = targetFolderDraft.trim() || defaultFolder
  const existsLocally =
    localBots.some((b) => b.folder === effectiveFolder) || existingBotFolders.includes(effectiveFolder)
  return { effectiveFolder, existsLocally }
}
