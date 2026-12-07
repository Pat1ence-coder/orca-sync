---
name: orca-migrate
description: >-
  Migrate Orca Bots (as reusable pure templates plus optional distilled memory-seed)
  across local Orca Desktop and remote SSH orcad hosts, with an opt-in experimental
  workflow for portable Orca global settings. Use when exporting an Orca Bot into a
  private Git template repo, templatizing hardcoded paths and memories, instantiating
  a Bot on a new computer or remote Linux server, or migrating Orca settings after
  explicit user confirmation.
---

# Orca Bot Template & Migration Skill

## Core Safety Rules

1. **Never edit `profile-state.db` manually with SQL or ad-hoc scripts.** Always invoke the bundled deterministic CLI:
   - macOS / Linux / WSL / remote SSH `orcad`: `<skill-dir>/scripts/orca-bot-sync` (automatically picks Node >= 22.5 or Orca's bundled Node 24 runtime)
   - Windows: `node <skill-dir>/scripts/cli.mjs`
2. **Never run `git push` automatically.** Write to the user's local template repo, run `validate`, show the diff, and provide copy-ready `git` commands for the user to review and push.
3. **Never write `profile-state.db` while Orca Desktop or `orcad` is running.** Always check `status` first.
   - Desktop host: ask the user to quit Orca Desktop, then verify `status` shows `safeToApplyOffline: true`.
   - Remote SSH `orcad` host: instruct the user to **disconnect the SSH host in Orca Desktop first** (to prevent Desktop auto-reconnect from respawning `orcad` mid-write), then run `apply ... --stop-orcad`.
4. **Pure template by default.** Keep `files/` machine-agnostic; place distilled portable knowledge only in optional `memory-seed/`.
5. **General settings migration is EXPERIMENTAL and OFF by default.** Never run `export-settings` or `apply-settings` unless the user explicitly opts in after being warned it is experimental and reviewing the exact categories and diff.

See [references/template-spec.md](references/template-spec.md) for the exact `template.json` and `orca-settings.json` schemas.

---

## Workflow 1: Export & Templatize a Bot (Old Host -> Private Git Template)

Use this workflow on a Desktop host or directly over SSH on a remote `orcad` server. Export uses SQLite WAL MVCC snapshots and **does not require stopping Orca or `orcad`**.

1. **Discover local Bots**
   ```bash
   <skill-dir>/scripts/orca-bot-sync list --json
   ```
   Confirm with the user:
   - Which Bot(s) to export and the target private Git repo path (e.g. `~/.orca-profile-sync/repo`).
   - Whether to create a **pure template only** (default) or also include an optional distilled **`memory-seed/`**.

2. **Generate deterministic template skeleton + scan report**
   ```bash
   <skill-dir>/scripts/orca-bot-sync export <bot-folder> \
     --out <repo>/bots/<slug> \
     [--with-memory-seed] \
     --json
   ```
   Inspect `skippedFiles` (secrets / symlinks / command MCP tools excluded) and `hardcodedPaths`.

3. **Semantic Templatization (Agent value-add)**
   - Read `<repo>/bots/<slug>/template.json`, `files/SOUL.md`, and `files/skills/**`.
   - For every host-specific path or identifier (starting from `hardcodedPaths`):
     - Replace it with a `{{snake_case}}` placeholder (e.g. `{{workspace_root}}`, `{{repo_path}}`).
     - Declare each placeholder in `template.json` under `variables[]` with `key`, `description`, `required`, optional `default`, and `example`.
   - Fill in `template.json`:
     - `description`: concise role summary.
     - `requirements`: `agents`, `clis` referenced by `SOUL.md` / `skills/**`, and `notes` (include any command-based MCP tools reported in `skippedFiles` that must be reinstalled manually on target hosts).
   - If `--with-memory-seed` was used:
     - Read `memory-seed/MEMORY.md` and `memory-seed/memory/**`.
     - **Distill aggressively**: remove old-machine paths, temporary task notes, one-off error logs, and ephemeral state. Keep only durable user preferences, domain conventions, and reusable knowledge (parameterizing paths with `{{var}}` where helpful).
     - If nothing durable remains, remove `memory-seed/` and set `"hasMemorySeed": false` in `template.json`.

4. **Validate before handoff**
   ```bash
   <skill-dir>/scripts/orca-bot-sync validate <repo>/bots/<slug> --json
   ```
   Resolve all `errors` (secrets, schema, symlinks) and review all `warnings` (remaining hardcoded paths or undeclared/unused variables).

5. **Review & Git handoff**
   - Summarize the created template, declared variables, requirements, skipped items, and whether `memory-seed/` was included.
   - Show copy-ready `git status / git add / git commit / git push` commands for the user to run.

---

## Workflow 2: Instantiate / Migrate a Bot (Template -> New Desktop or Remote Host)

Use this workflow on the target machine (macOS/Windows/Linux Desktop or remote SSH `orcad`).

1. **Inspect target host & template**
   ```bash
   <skill-dir>/scripts/orca-bot-sync status --json
   ```
   Read `<repo>/bots/<slug>/template.json` (and scan `files/SOUL.md` / `memory-seed/` if present).

2. **Probe target environment & check requirements**
   - Check whether the required `agent` CLI and `requirements.clis` are installed on this host (e.g. `command -v <cli>`). Report missing prerequisites clearly.
   - Inspect local directories to suggest sensible values for each declared variable in `variables[]`.

3. **Single concise user confirmation**
   Ask the user to confirm in one turn:
   - Values for required variables (and any optional overrides: `--folder`, `--name`, `--agent` for multi-instance use).
   - If the target folder already exists in the profile DB or on disk under `botsRoot`: whether to overwrite it explicitly (`--update`, default refuses overwriting existing folders) or pick a new `--folder`.
   - Whether to inject `memory-seed/` (`--include-memory-seed`, default `false` = pure template).
   - Whether to restore recurring schedules (`--restore-automations`, always created paused).

4. **Dry-run preview**
   Write confirmed variables to a temporary JSON file (e.g. `/tmp/orca-vars.json`) and run:
   ```bash
   <skill-dir>/scripts/orca-bot-sync apply <repo>/bots/<slug> \
     --vars /tmp/orca-vars.json \
     [--folder <folder>] [--name <name>] [--agent <agent>] \
     [--update] [--include-memory-seed] [--restore-automations] \
     --dry-run --json
   ```
   Verify `errors` is empty and review the rendered plan.

5. **Safe offline apply**
   - Re-check `status --json`.
   - If Desktop is running: ask the user to quit Orca Desktop, then verify `safeToApplyOffline: true`.
   - If remote `orcad` is running: ask the user to **disconnect this SSH host in Orca Desktop first**, then run with `--stop-orcad` (add `--update` only when intentionally overwriting an existing Bot folder in DB or on disk):
     ```bash
     <skill-dir>/scripts/orca-bot-sync apply <repo>/bots/<slug> \
       --vars /tmp/orca-vars.json \
       [--folder <folder>] [--name <name>] [--agent <agent>] \
       [--update] [--include-memory-seed] [--restore-automations] \
       [--stop-orcad] --json
     ```
   - Remove the temporary `/tmp/orca-vars.json` file.

6. **Post-apply handoff**
   - Report the DB backup path, created/updated Bot directory, and restored paused schedules.
   - Remind the user to reopen Orca Desktop (or reconnect SSH in Orca Desktop to restart `orcad`), re-link local project repos / connectors / CLI logins if needed, and review paused schedules before enabling them.

---

## Workflow 3 (EXPERIMENTAL): Migrate Orca Global Settings

**Opt-in only.** Only propose or execute this workflow when the user explicitly asks to migrate Orca general settings, and **always warn that it is experimental and obtain explicit confirmation** before running `export-settings` or `apply-settings`.

Available portable categories: `agent`, `appearance`, `editor`, `terminal`, `git`, `notifications`.
- **Desktop -> Desktop**: all 6 categories are typically relevant.
- **Desktop / Remote -> Remote headless `orcad`**: recommend only `agent,git` (model choices, effort, permissions, branch prefix).

### Export settings (online read-only)
1. Confirm with user that experimental settings export is desired and which categories to include.
2. Run:
   ```bash
   <skill-dir>/scripts/orca-bot-sync export-settings \
     --out <repo>/settings/orca-settings.json \
     --experimental-settings \
     [--categories agent,appearance,editor,terminal,git,notifications] \
     --json
   ```
3. Review `unclassifiedKeys` (new Orca settings keys not in the default allowlist or blocklist) and `hardcodedPaths`. If the user explicitly wants any safe unclassified keys included, re-run with `--include-keys k1,k2`.
4. Run `validate-settings <repo>/settings/orca-settings.json --json` and review diff before giving the user `git` commands.

### Apply settings (offline merge — preserves target machine keys)
1. Run `validate-settings` and `--dry-run` first:
   ```bash
   <skill-dir>/scripts/orca-bot-sync apply-settings <repo>/settings/orca-settings.json \
     --experimental-settings \
     [--categories agent,git] \
     --dry-run --json
   ```
2. Show the exact `changedKeys` list to the user and get **explicit confirmation** to proceed with the experimental settings merge.
3. Ensure Orca / `orcad` is stopped (same rule as Workflow 2 step 5), then run without `--dry-run` (with `--stop-orcad` on headless remote hosts).
4. Report `backupPath` and `changedKeys`. Target host's local `workspaceDir`, managed accounts, `telemetry`, `pluginConsents`, and OS shell paths remain untouched.
