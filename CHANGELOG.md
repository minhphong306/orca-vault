# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.3.0] - 2026-12-22

### Added

- Agent bridge for **Devin** chats. Devin has no env file and runs each `exec` call in a fresh
  `bash -c`, so one `PreToolUse` hook (on `exec` and `read`) applies the leak guard
  (`{"decision": "block"}`) and otherwise prefixes the command with
  `eval "$(node …/orca-vault-hook.mjs env --agent devin --socket …)"`. Active only when Orca
  started Devin (`ORCA_APP_VERSION` set); no prefix when the workspace has nothing to inject.
- Install writes the hook and two permission rules matching exactly that prefix to
  `~/.config/devin/config.json`, so Devin does not ask for approval on every command while the
  agent's own command still goes through the user's rules. Verified with a real Devin run.
- **Agents** tab shows one card per agent; commands `vault.installDevin` / `vault.removeDevin`.
- Leak guard refuses commands that run the hook's `env` command or talk to the bridge socket
  directly.

### Changed

- `claude-hooks.ts` is now `agent-hooks.ts`, one installer for both agents. Panel requests
  `vault.installClaude` / `vault.removeClaude` became `vault.installHooks` / `vault.removeHooks`
  with an `{ agent }` input; `vault.integration` answers one entry per agent.
- Chat injections are recorded once per Claude session, and once per workspace every 10 minutes
  for Devin (whose prefix carries no session id).

## [0.2.0] - 2026-12-22

### Added

- Agent bridge for Orca **chat** agents, which Orca's plugin hooks do not reach: a unix-socket
  server in the worker (`0600`, `0700` dir) and a dependency-free Claude Code hook script.
  `SessionStart` writes only an `eval "$(…)"` line to `$CLAUDE_ENV_FILE`, so secrets are fetched
  per Bash command and never written to disk; `PreToolUse` applies the leak guard. Active only when
  `CLAUDE_CODE_ENTRYPOINT=orca`.
- **Agents** tab and commands to install/remove the hooks in `~/.claude/settings.json`, with a
  preview, a backup on every change, atomic writes, and refusal to rewrite invalid JSON.
- `chatBridge` setting.
- A `launch agent=… workspace=…` log line per hooked launch, for diagnosis.

### Fixed

- Workspace-scoped secrets never matched in terminal launches: Orca's launch hook names workspaces
  `<repoId>::<path>` while panels use `identity:wt2:…`. All forms now map to one canonical id.
- The bridge refuses to take over a socket another worker still serves (for example while
  `orca plugin check` runs next to the loaded plugin).

## [0.1.0] - 2026-12-21

### Added

- Encrypted secret vault backed by Orca's per-plugin secrets store (OS keyring); fails closed
  without a keyring.
- Stored-value and `${env:NAME}` reference sources, with reference verification.
- Global and workspace scopes; a workspace secret overrides a global one with the same key.
- Env injection into agent launches (`agent.launch.before`) with parallel resolution under a 1.5 s
  budget, in-flight de-duplication, an optional TTL cache and optional prewarm.
- Private hand-off files (`0600` in a `0700` per-user directory) with a configurable lifetime,
  revoke, timer-based expiry and an orphan sweep.
- Leak guard (`agent.tool.before`) that refuses commands which would print a vault secret.
- Activity log (key names only, newest 200) with batched writes.
- Vault panel (Secrets, Hand-offs, Activity), status-bar item, and three commands.
- 38 tests on Orca's mock host, plus `orca plugin check` render scenarios.
