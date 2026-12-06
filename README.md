# orca-sync (`pat1ence-coder.profile-bot-sync`)

An Orca Desktop plugin (Manifest v2, `trusted-worker`, zero external dependencies) that exports and restores **Orca Bots** (`SOUL.md`, `skills/`, `MEMORY.md` / `memory/`, `avatar.png`, HTTP MCP tools, model/agent launch options, and paused recurring schedules) through a local Git sync folder.

Aligned with Orca's official `bot-package`, `bot-text-scan`, and `bot-older-build-support` contracts:

- **Bot-only**: never touches your Orca global settings, repositories, or worktrees.
- **All 25 Bot agents supported**: reads and writes both `bots` (legacy 7) and `botsNewerAgents` (remaining 18) with exact `botOrder` invariants.
- **No background Git execution**: exports/reads clean files in your local sync folder and generates safely quoted `git` commands (POSIX & PowerShell) for you to review and run in your terminal.
- **Safe offline apply**: waits for Orca to exit cleanly, backs up `profile-state.db`, pre-validates bundles with filesystem rollback on failure, updates Bot domains atomically, and relaunches Orca (even if an apply error occurs after quit, so the error receipt is visible immediately).

## Features

- **Clean Bot Export**
  - Reads `profile-state.db` atomically via SQLite WAL MVCC read transactions (never locks live Orca writes).
  - Exports portable metadata (`name`, `folder`, `agent`, `launch`, `permissionMode`, `avatar`, `avatarColor`, `avatarOutfit`, `notifications`, `sidebarOrder`), `SOUL.md`, `skills/**`, optional `MEMORY.md` & `memory/**`, `avatar.png`, sanitized HTTP MCP tools from `.orca/bot-tools.json` (credentials/query/headers stripped; command MCP tools excluded), and recurring `rrule` schedules (always restored with `enabled: false`; one-shot waits and connector event triggers excluded).
  - Strips all machine/account-specific fields (Slack/Linear/GitHub connectors, members, project bindings, chat session IDs).
  - Scans text using Orca's `bot-text-scan` rules (API keys, GitHub/Slack/AWS/Google/Tavily tokens, JWTs, PEM private keys, `Bearer` headers, secret assignment lines, embedded URL credentials) and skips symlinks, files > 2 MB, and `.env*` / `.pem` / `.key` / `credentials.json` / `auth.json`.
- **Safe Offline Apply & Update**
  - Spawns a detached helper (`worker/offline-apply.mjs`) with an active-PID lockfile (`~/.orca-profile-sync/apply.lock`) using Orca's Node 24 runtime (`ELECTRON_RUN_AS_NODE=1` + built-in `node:sqlite`).
  - Pre-validates all selected `meta.json` bundles before mutating disk; rolls back Bot homes if any step or DB write fails.
  - On update: cleans stale `skills/`, clears removed `avatar.png` and cleared optional fields, syncs `folderWorkspace.name`, preserves local `members` and existing local HTTP MCP credentials, and deduplicates schedules.

## Sync Folder Layout

Default path: `~/.orca-profile-sync/repo` (supports `~/` expansion; configurable in the **仓库** tab).

```text
~/.orca-profile-sync/repo/
├── manifest.json          # Format v2, export timestamp, source OS/host, schemaVersion
└── bots/
    └── <bot-folder>/
        ├── meta.json      # Sanitized Bot record + HTTP tools + recurring schedules
        ├── avatar.png     # Optional custom uploaded avatar
        └── files/
            ├── SOUL.md
            ├── MEMORY.md
            ├── memory/*.md
            └── skills/**
```

## Install & Load in Orca

No build step or `npm install` is required.

```bash
# macOS / Windows (or inside an Orca terminal):
git clone https://github.com/Pat1ence-coder/orca-sync.git
cd orca-sync
orca plugin dev load .

# Linux outside an Orca terminal:
orca-ide plugin dev load .
```

Approve the `trusted-worker` prompt in Orca, then open the **Bot Sync** sidebar panel.

## Run Tests

```bash
# Runs with native node:sqlite on Node 22.5+/24 (or Python sqlite3 fallback on Node 18/20):
node tests/run-tests.mjs
```

## License

[Apache-2.0](LICENSE)
