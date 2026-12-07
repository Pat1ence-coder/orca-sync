# Orca Migration Asset Specification

## Private Git Repository Layout

Each Bot template is stored in its own independent directory under `bots/<slug>/` so multiple machines can export different Bots into the same repository without manifest merge conflicts.

```text
<private-repo>/
├── bots/
│   └── <template-slug>/
│       ├── template.json       # Bot Template v3 metadata, variables, requirements, tools, schedules
│       ├── avatar.png          # Optional custom avatar
│       ├── files/              # Pure machine-agnostic template (SOUL.md, skills/**)
│       └── memory-seed/        # Optional distilled portable memory (MEMORY.md, memory/**)
└── settings/                   # Optional (EXPERIMENTAL)
    └── orca-settings.json      # Curated portable Orca global settings
```

## Bot Template v3 (`template.json`)

```json
{
  "formatVersion": 3,
  "slug": "research-assistant",
  "description": "Concise summary of the bot's role",
  "bot": {
    "name": "Research Assistant",
    "defaultFolder": "research-assistant",
    "agent": "claude",
    "avatar": "mascot:N1",
    "launch": { "model": "claude-sonnet-4-6", "options": { "effort": "high" } },
    "permissionMode": "auto",
    "notifications": {
      "needsPermission": true,
      "taskComplete": true,
      "couldNotFinish": true
    },
    "sidebarOrder": 0
  },
  "variables": [
    {
      "key": "workspace_root",
      "description": "Workspace directory path on the target host",
      "required": true,
      "default": "~/workspace",
      "example": "/home/user/workspace"
    }
  ],
  "requirements": {
    "agents": ["claude"],
    "clis": ["git", "gh"],
    "notes": ["Authenticate Claude CLI on the target machine before first run"]
  },
  "tools": [
    { "name": "docs-mcp", "url": "https://example.com/mcp" }
  ],
  "schedules": [
    {
      "name": "Weekly Digest",
      "prompt": "Review recent notes under {{workspace_root}}",
      "rrule": "FREQ=WEEKLY;BYDAY=MO;BYHOUR=9;BYMINUTE=0",
      "timezone": "UTC",
      "agentId": "claude"
    }
  ],
  "hasAvatarFile": false,
  "hasMemorySeed": false
}
```

### Template Rules & Orca Invariants

- **Pure template vs `memory-seed/`**:
  - `files/` holds only `SOUL.md` and `skills/**`. Never place raw machine-bound memory inside `files/`.
  - `memory-seed/` is optional and only injected during `apply` when `--include-memory-seed` is explicitly enabled.
- **Placeholders**:
  - Variable keys must match `^[a-z][a-z0-9_]*$`.
  - Only placeholders explicitly declared in `variables[]` are substituted (`{{key}}`) inside UTF-8 text files and `schedules[].prompt`. Binary files and undeclared syntax are untouched.
- **Security**:
  - Aligned with Orca `bot-text-scan` and `bot-package`: symlinks, files > 2 MB, sensitive filenames (`.env*`, `*.pem`, `*.key`, `credentials.json`, etc.), secret token shapes, secret assignments, and command-based MCP servers are excluded/rejected.
  - HTTP MCP URLs are stripped of username/password, query parameters, and fragments.
- **Explicit Overwrite (`--update`)**:
  - `apply` refuses to overwrite a target folder that already exists in `profile-state.db` or on disk under `botsRoot` unless `--update` (`allowUpdate: true`) is explicitly provided. Choose a distinct `--folder` to instantiate a separate Bot from the same template.
- **Orca Database Contracts (enforced by `scripts/template-core.mjs` & `scripts/orca-store.mjs`)**:
  - Legacy 7 agents (`claude`, `codex`, `grok`, `opencode`, `omp`, `pi`, `antigravity`) live in `bots`; newer agents live in `botsNewerAgents` with `botOrder` (both deleted when empty).
  - `firstRun` is omitted on created Bots (Orca's `BotSchema` accepts only `true` or `undefined`); required stored fields (`name`, `agent`, `avatar`, `notifications`) and optional fields (`sidebarOrder`, `permissionMode`, validated when provided) are checked before write.
  - Custom `avatar.png` must be a square PNG between `512x512` and `2000x2000` pixels and `<= 2 MB`, with `bot.avatar` normalized to `upload:<sha256_16>` from the written file bytes.
  - Local `Bots` `ProjectGroup` (`parentPath === botsRoot`, `connectionId: null`), `FolderWorkspace`, and generated `AGENTS.md` / `CLAUDE.md` / `bot.json` are created or updated with target-host metadata.
  - Restored `Automation` schedules use Orca's `rrule` schema (`workspaceMode: "existing"`, `workspaceId: "folder:<folderWorkspaceId>"`, `bot: { botId, runsIn: "new", resultsTo: "chat" }`) and are always created paused (`enabled: false`).

## Experimental Settings Bundle (`settings/orca-settings.json`)

```json
{
  "formatVersion": 1,
  "experimental": true,
  "categories": ["agent", "appearance", "editor", "terminal", "git", "notifications"],
  "exportedAt": "2026-01-01T00:00:00.000Z",
  "settings": {}
}
```

- Always merged onto target host `settings` (never replaces the whole object).
- Blocked keys (managed accounts, session cookies, `workspaceDir`, `devPluginPaths`, `agentDefaultEnv`, `nativeChatShellEnvironmentVariables`, `pluginConsents`, `telemetry`, `machineName`, OS shell paths, internal `*Migrated`/`*Defaulted` flags) are always rejected on both export and apply.
- Nested local path fields (`notifications.customSoundPath`, `voice.modelsDir`) are stripped on export and preserved on target hosts during merge.
