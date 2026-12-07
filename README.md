# Orca Sync

Private Git-backed **Bot Templates & Migration Toolkit** for [Orca](https://orca.dev/), built around a single zero-dependency core with two entry points:

1. **Orca Bot Templates Panel (Desktop Plugin)**: Browse your private Git Bot template cards directly inside Orca's sidebar, fill template variables, instantiate one or multiple Bots from a template, and export pure template skeletons with copy-ready `git` commands.
2. **Self-Contained Agent Skill (`skills/orca-migrate`)**: Works on both local Desktop hosts and headless remote SSH `orcad` servers. An Agent drives semantic templatization (parameterizing hardcoded paths, distilling optional `memory-seed/`), target environment checks, safe offline instantiation, and an **opt-in experimental** Orca global settings merge.

> **Design principles**:
> - **Pure template by default + optional `memory-seed/`**: Reusable blueprints stay machine-agnostic; distilled personal knowledge is opt-in.
> - **Never executes `git` automatically**: Always writes local files and prints copyable `git` commands.
> - **Never lets an Agent hand-edit `profile-state.db`**: All SQLite reads (WAL MVCC snapshots) and offline writes (timestamped DB backup, SHA-256 `content_hash`, atomic transaction + rollback) go through the shared deterministic core.
> - **Experimental global settings require explicit confirmation**: General Orca settings migration is off by default and gated behind `--experimental-settings` plus user confirmation.

---

## Repository Layout

```text
orca-sync/
├── orca-plugin.json                        # Orca Desktop Plugin Manifest v2 (Bot Templates panel)
├── tsconfig.json
├── src/
│   ├── protocol.ts                         # Typed Panel <-> Worker RPC contract
│   └── panel.tsx                           # Native Orca components UI (Templates / Export / Repo)
├── worker/
│   ├── main.mjs                            # Desktop plugin worker (reuses shared core below)
│   └── offline-apply.mjs                   # Detached quit -> backup -> apply -> relaunch helper
├── skills/
│   └── orca-migrate/                       # Self-contained Agent Skill (Desktop + remote SSH orcad)
│       ├── SKILL.md                        # Agent workflow & safety protocol
│       ├── references/template-spec.md     # Bot Template v3 & experimental settings specification
│       └── scripts/
│           ├── orca-bot-sync               # POSIX wrapper (auto-uses Node >= 22.5 or Orca Node 24)
│           ├── cli.mjs                     # Deterministic CLI (status/list/export/validate/apply/settings)
│           ├── orca-store.mjs              # Cross-platform paths, live Orca/orcad check, SQLite I/O
│           ├── template-core.mjs           # Template v3 export, validation, {{var}} rendering & rollback
│           └── settings-core.mjs           # [Experimental] Curated portable global settings merge
└── tests/
    └── run-tests.mjs                       # End-to-end & invariant regression suite
```

---

## Private Git Template Repository Format

Each Bot template lives in its own self-contained folder under `bots/<slug>/` so multiple machines (Desktop + remote servers) can share one repository without manifest merge conflicts:

```text
<your-private-repo>/
├── bots/
│   └── <template-slug>/
│       ├── template.json       # Bot metadata, variables[], requirements, HTTP MCP tools, schedules
│       ├── avatar.png          # Optional custom avatar
│       ├── files/              # Pure template: SOUL.md + skills/** (supports {{var_name}})
│       └── memory-seed/        # Optional distilled portable memory: MEMORY.md + memory/**
└── settings/                   # Optional (EXPERIMENTAL)
    └── orca-settings.json      # Curated portable Orca global settings
```

### Aligned with Orca Contracts
- **Bot domains**: Respects Orca's `bots` (legacy 7 agents) vs `botsNewerAgents` + `botOrder` split, and omits `firstRun` (`BotSchema` accepts only `true` or omitted).
- **Security**: Enforces Orca `bot-text-scan` secret rules, symlink blocking, 2 MB file size limits, HTTP-only MCP URL sanitization, and paused-by-default recurring `rrule` `Automation` records.
- **No host junk**: Never exports `repos`, `worktreeMeta`, `sshTargets`, chat transcripts, connectors (Slack/Linear/GitHub/Google), CLI logins, or local command MCP servers.

---

## Usage

### Mode 1: Orca Desktop Panel ("Bot Templates")

Validate and load the plugin into Orca Desktop:

```bash
orca plugin validate .
orca plugin dev load .
# Approve the printed fingerprint:
orca plugin dev load . --approve <fingerprint>
```

Open the **Bot Templates** sidebar panel in Orca:
- **模板库**: Pull your private template repo, scan templates, fill declared template variables, optionally override folder/name (multi-instance) or enable `memory-seed`, confirm overwrite if the target folder already exists, and click **从模板创建 Bot**.
- **存为模板**: Pick a local Bot, export a pure template skeleton (or include `memory-seed`), review any secret or hardcoded-path warnings, and run the generated `git` commands.
- **仓库**: Configure your private Git repository URL, branch, and local directory (`~/` supported).

### Mode 2: Agent Skill & Headless CLI (Local + Remote SSH `orcad`)

Install the self-contained skill (`skills/orca-migrate/`) into your agent's skills directory (e.g. `~/.agents/skills/orca-migrate` or `.agents/skills/orca-migrate`), or invoke the CLI directly on any macOS / Linux / remote SSH `orcad` host:

```bash
# 1. Inspect host paths & check whether Orca / orcad is running
./skills/orca-migrate/scripts/orca-bot-sync status --json

# 2. List local Bots (safe while Orca / orcad is running via WAL MVCC)
./skills/orca-migrate/scripts/orca-bot-sync list --json

# 3. Export a pure Bot template skeleton (+ optional --with-memory-seed)
./skills/orca-migrate/scripts/orca-bot-sync export my-bot \
  --out ~/.orca-profile-sync/repo/bots/my-bot --json

# 4. Validate template before commit or apply
./skills/orca-migrate/scripts/orca-bot-sync validate \
  ~/.orca-profile-sync/repo/bots/my-bot --json

# 5. Dry-run instantiation on a new machine (supports multi-instance --folder / --name)
./skills/orca-migrate/scripts/orca-bot-sync apply \
  ~/.orca-profile-sync/repo/bots/my-bot \
  --vars /tmp/vars.json --dry-run --json

# 6. Offline apply (on remote SSH hosts: disconnect Desktop SSH first, then pass --stop-orcad;
#    pass --update only when intentionally overwriting an existing Bot folder in DB or on disk)
./skills/orca-migrate/scripts/orca-bot-sync apply \
  ~/.orca-profile-sync/repo/bots/my-bot \
  --vars /tmp/vars.json [--update] --stop-orcad --json
```

> On remote Linux servers where system `node` is older than 22.5 (or absent), `orca-bot-sync` automatically locates and executes Orca's bundled Node 24 runtime (`~/.orca-remote/runtimes/node-*/bin/node`). On Windows, run `node skills/orca-migrate/scripts/cli.mjs ...`.

### Experimental: Orca Global Settings Migration

Off by default and gated behind `--experimental-settings` (and explicit user confirmation in `SKILL.md`). Exports only 6 curated portable categories (`agent`, `appearance`, `editor`, `terminal`, `git`, `notifications`), blocks host paths / managed accounts / tokens / internal migration flags, and merges non-destructively onto the target host's `settings`:

```bash
# Export (online read-only)
./skills/orca-migrate/scripts/orca-bot-sync export-settings \
  --out ~/.orca-profile-sync/repo/settings/orca-settings.json \
  --experimental-settings --json

# Preview merge on a remote headless host (e.g. only agent + git preferences)
./skills/orca-migrate/scripts/orca-bot-sync apply-settings \
  ~/.orca-profile-sync/repo/settings/orca-settings.json \
  --experimental-settings --categories agent,git --dry-run --json
```

---

## Testing

Runs natively on Node 22.5+ (`node:sqlite`), or falls back to Python `sqlite3` when invoked on older Node versions:

```bash
node tests/run-tests.mjs
# Or with Orca's bundled Node 24 runtime:
~/.orca-remote/runtimes/node-*/bin/node tests/run-tests.mjs
```
