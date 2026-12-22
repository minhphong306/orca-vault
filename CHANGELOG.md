# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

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
