# Orca Vault

> An encrypted secret vault for coding agents in [Orca](https://orca.dev).
> Store a credential once. Agents get it in their environment at launch, or through a private
> file that expires. A leak guard stops them from printing it into the transcript.

![Orca](https://img.shields.io/badge/Orca-%E2%89%A51.4.248-6f42c1)
![Plugin API](https://img.shields.io/badge/plugin%20API-1-blue)
![Execution](https://img.shields.io/badge/execution-trusted--worker-orange)
![Tests](https://img.shields.io/badge/tests-38%20passing-brightgreen)
![License](https://img.shields.io/badge/license-MIT-green)

---

## Contents

- [Why](#why)
- [Features](#features)
- [How it works](#how-it-works)
- [Requirements](#requirements)
- [Installation](#installation)
- [Usage](#usage)
- [Configuration](#configuration)
- [Commands](#commands)
- [Security model](#security-model)
- [Performance](#performance)
- [Architecture](#architecture)
- [Development](#development)
- [Troubleshooting](#troubleshooting)
- [FAQ](#faq)
- [Roadmap](#roadmap)
- [License](#license)

---

## Why

A token pasted into an agent chat stays in that transcript. It gets synced, logged and sometimes
written into a `.env` that ends up in git. Agents also print secrets by accident: `printenv` while
debugging, `echo $TOKEN` to "check it is set", `cat` on the file you gave them.

Orca Vault keeps credentials out of the conversation at every step:

| Step | Without a vault | With Orca Vault |
|---|---|---|
| Giving the agent a token | Paste it into chat | Injected into the agent's environment at launch |
| A one-off secret | Paste it into chat | Private `0600` file that expires, used through `$(cat …)` |
| Agent "checks" the token | `echo $TOKEN` prints it into the transcript | Refused by the leak guard, with a safe alternative |
| Rotating a token | Hunt through `.env` files | Edit it once in the panel |
| Work vs personal accounts | Remember to switch | Workspace-scoped secret overrides the global one |

## Features

- 🔐 **Encrypted at rest.** Values live in Orca's per-plugin secrets store, which the OS keyring
  protects (macOS Keychain, Windows DPAPI, libsecret/KWallet). When there is no keyring, it
  **fails closed** and refuses to store values. It never falls back to plaintext.
- 💉 **Inject at launch.** Secrets marked *inject* are added to the agent process environment by the
  `agent.launch.before` hook. The value never appears in a file, a command line or the transcript.
  The hook never overwrites a variable the launch already has.
- 🎯 **Workspace scoping with overrides.** A secret can apply everywhere or to one workspace. A
  workspace secret overrides a global one with the same key, so `GITHUB_TOKEN` can be your work
  token in the work repo and your personal token everywhere else.
- 🌍 **Env references.** Point at a variable instead of storing a copy, for example
  `${env:OPENAI_API_KEY}`. It is read when needed and never written anywhere. A **Verify** button
  checks that it resolves and shows only the length.
- 🤝 **Private hand-offs.** Writes the value to a `0600` file in a `0700` per-user directory and
  gives you a ready message for the agent that *substitutes* the file into a command, so the value
  is never printed. The file expires after 60 minutes by default and can be revoked at any time.
- 🛡️ **Leak guard.** The `agent.tool.before` hook refuses tool calls that would print a secret:
  `cat` on a hand-off file, `printenv`, bare `env`, `echo $TOKEN`, `/proc/*/environ`, or reading a
  hand-off file with a file tool. The agent sees the reason and a safe way to do the same thing.
- 📜 **Activity log.** Every create, update, delete, reveal, hand-off, injection and blocked leak
  is recorded with the key names only, never values. The log keeps the newest 200 entries.
- ⚡ **Fast launches.** The index lives in memory, secrets resolve in parallel under a 1.5 s
  budget, concurrent launches share one keyring read, and a short cache is optional (see
  [Performance](#performance)).
- 🧪 **Tested.** 38 tests run against Orca's own mock host: unit tests per module, worker
  integration tests that fire the real hooks, and panel tests that drive the UI.

## How it works

```mermaid
flowchart LR
  subgraph Panel["Vault panel (sandboxed)"]
    UI[Secrets · Hand-offs · Activity]
  end
  subgraph Worker["Vault worker (Node.js)"]
    RPC[Request handlers]
    Store[(Secret index<br/>in memory)]
    Resolver[Resolver<br/>cache + de-dupe]
    Handoff[Hand-off manager]
    Guard[Leak guard]
    Audit[Activity log]
  end
  Keyring[(Orca secrets<br/>OS keyring)]
  Storage[(Orca storage<br/>metadata only)]
  Files[/0600 hand-off files/]
  Agent[[Agent CLI]]

  UI -- plugin.request --> RPC
  RPC --> Store & Resolver & Handoff & Audit
  Store <--> Storage
  Resolver --> Keyring
  Handoff --> Files
  Orca{{Orca}} -- agent.launch.before --> Resolver
  Resolver -- env --> Agent
  Orca -- agent.tool.before --> Guard
  Guard -- deny + reason --> Agent
```

**Launching an agent.** Orca calls `agent.launch.before`. The worker looks up the secrets that apply
in that workspace (precomputed, with no I/O), resolves them in parallel, and returns the launch with
the extra environment variables. A secret that cannot resolve within 1.5 s is skipped and logged,
and the launch goes ahead without it.

**Handing off.** The worker writes the value to
`$XDG_RUNTIME_DIR/orca-vault-handoffs/<KEY>-<random>.secret` and gives you a message such as:

```text
The GITHUB_TOKEN secret is in a private file that expires in about 60 minutes.
Use it without printing it, by substituting it into the command that needs it, for example:
  GITHUB_TOKEN="$(cat '/run/user/1000/orca-vault-handoffs/GITHUB_TOKEN-3f9c….secret')" <command that needs GITHUB_TOKEN>
Never cat, echo or print the file or the variable, and never write the value into files or this chat.
```

**Guarding.** Before Claude Code runs a tool, Orca calls `agent.tool.before`. The guard checks the
command or path against the active hand-off files and the keys injected in that workspace, and
refuses calls that would print them.

## Requirements

| | |
|---|---|
| Orca | **1.4.248** or newer (developed against 1.4.316) |
| OS keyring | Needed for stored values: macOS Keychain, Windows Credential Manager, or a Secret Service such as GNOME Keyring or KWallet on Linux. Env references work without one. |
| Leak guard | Claude Code. Other agents only *report* tool calls to Orca, so the guard cannot stop them. |

## Installation

Orca Vault is a **full-access (`trusted-worker`) plugin**: its worker runs as your user. Read the
source first. It is about 1,900 lines without tests, makes **no network calls** and has **no
runtime dependencies**.

**From a local folder** (development or personal use):

```sh
git clone <your-repo-url> ~/workspace/code/mine/orca-vault
orca plugin dev load ~/workspace/code/mine/orca-vault
# Orca prints an approval fingerprint the first time; re-run with it:
orca plugin dev load ~/workspace/code/mine/orca-vault --approve <fingerprint>
```

You can also use **Settings → Plugins → Development folders…** and approve it there.

**From a Git repository** (after pushing it):

```sh
orca plugin install <owner>/orca-vault
```

## Usage

### 1. Add a secret

Open the **Vault** panel in the right sidebar (database icon) and click **New secret**:

| Field | Meaning |
|---|---|
| **Key** | The environment variable name the agent will see, e.g. `GITHUB_TOKEN` |
| **Source** | **Stored value** (encrypted in the keyring) or **Env reference** (`${env:NAME}`, `${NAME}` or `env:NAME`) |
| **Scope** | **All workspaces**, or **This workspace**, which overrides a global secret with the same key |
| **Inject into agent launches** | Add it to every agent launched where it applies |
| **Note** | Optional reminder, such as "expires 2027-03, read-only scope" |

### 2. Give it to an agent

- **Everyday tokens:** turn on *Inject*. Agents launched from then on have the variable. Agents that
  are already running keep the environment they started with.
- **One-off secrets:** click **Hand off**, then paste the generated message to the agent. Revoke it
  from the result card or the **Hand-offs** tab when you are done, or let it expire.

### 3. Manage

Each secret has **Reveal** (hidden again after 30 s), **Hand off**, **Edit** and **Delete**.
Delete asks for confirmation, and deleting a secret also removes its hand-off files.

| Badge | Meaning |
|---|---|
| `inject` | Added to agent launches |
| `env` | Env reference; shown in amber when the variable is not set in Orca's environment |
| `this workspace` / `other workspace` | Scoped secret, relative to the focused workspace |
| `overridden here` | A global secret that a workspace secret replaces in the focused workspace |

The **Activity** tab shows what happened to which secret, and when.

## Configuration

Under **Settings → Plugins → Vault**:

| Setting | Default | Description |
|---|---|---|
| `injectByDefault` | `false` | New secrets start with *Inject into agent launches* turned on |
| `leakGuard` | `true` | Refuse agent tool calls that would print a vault secret |
| `handoffTtlMinutes` | `60` | Lifetime of a hand-off file (1 to 1440) |
| `cacheTtlSeconds` | `120` | How long a decrypted value stays in worker memory (0 to 3600; `0` turns the cache off) |
| `prewarm` | `false` | Decrypt injected secrets ahead of time so the first launch is instant |

Changes apply immediately; the worker does not need a restart.

## Commands

From the command palette:

| Command | What it does |
|---|---|
| **Vault: Show status** | Secret count, injections, active hand-offs, cached values and keyring status. The Vault status-bar item runs it too. |
| **Vault: Clean up expired hand-offs** | Deletes expired and orphaned hand-off files now |
| **Vault: Clear cached values from memory** | Drops every decrypted value from the worker's cache ("lock") |

## Security model

### What is protected, and where

| Data | Where it lives | Protection |
|---|---|---|
| Stored values | Orca plugin secrets (`secrets:own`) | Encrypted by the OS keyring; refused when no keyring is available |
| Metadata (key, scope, ref, note) | Orca plugin storage (`storage:own`) | Private to the plugin; **never contains values** |
| Env reference values | Orca's process environment | Read on demand; never cached or written |
| Hand-off files | `$XDG_RUNTIME_DIR/orca-vault-handoffs/` (falls back to Orca's user-data dir, then `/tmp/orca-vault-handoffs-<uid>`) | `0600` files created with `O_EXCL`; `0700` directory checked to be a real directory owned by you; deleted on expiry, revoke or secret deletion |
| Decrypted cache | Worker memory | Expires after `cacheTtlSeconds` (swept every 30 s), cleared on demand and on shutdown |
| Activity log | Orca plugin storage | Key names and actions only |

### Guarantees

- No network code and no telemetry. The worker imports only `node:fs/promises`, `node:path`,
  `node:os` and `node:crypto`. You can check this yourself:

  ```sh
  grep -rnE "fetch\(|WebSocket|XMLHttpRequest|node:https?|node:net" src --include='*.ts' --include='*.tsx' | grep -v test
  ```

- Values are never logged, never posted to panels except through **Reveal**, and never included
  in errors.
- Writes are atomic in order. A new value is stored before the index points to it, and stale
  material is deleted only after the index is saved, so a failed write never loses a working
  secret.

### Limits (read this)

- **A secret an agent can use is a secret it can print.** Injection and hand-offs keep values out
  of *your* chat. The leak guard catches common accidents. None of this stops a deliberately
  malicious agent or prompt injection from exfiltrating a token. Scope tokens narrowly and rotate
  them.
- The leak guard is pattern-based and best effort, and it only *blocks* for Claude Code.
- Injected values are visible to the agent process and its children, as any environment variable is.
- Revealing a value puts it on your screen. It disappears after 30 s or when the panel closes.

See [SECURITY.md](SECURITY.md) for the threat model and how to report a vulnerability.

## Performance

The launch hook is on the critical path of every agent start, so it does as little as possible:

| Technique | Effect |
|---|---|
| In-memory index loaded once at activation | No storage I/O per launch |
| Effective secrets per workspace cached and rebuilt only on change | Hook lookup is O(1) plus a filter over injectable keys |
| Parallel resolution with a shared 1.5 s deadline | Latency is the slowest secret, not the sum; Orca's 2 s hook limit is never reached |
| In-flight de-duplication | N agents launching together make one keyring read per secret |
| Optional TTL cache keyed by version | Warm launches skip the keyring; an edit can never serve a stale value |
| Optional prewarm | Even the first launch after a change is served from memory |
| Batched activity log (≤ 1 write/s) | Recording an injection costs nothing on the hot path |
| One timer for the soonest hand-off expiry | No polling and no directory scans while idle |
| Debounced status-bar updates | Bursts of changes cost one host call |

Trade-off: a longer `cacheTtlSeconds` or `prewarm` makes launches faster but keeps plaintext in
worker memory longer. The defaults (120 s, no prewarm) favour security while still making repeated
launches fast.

## Architecture

```
orca-vault/
├── orca-plugin.json          # Manifest v2: panel, hooks, commands, settings, capabilities
├── src/
│   ├── protocol.ts           # Typed panel ↔ worker contract (requests and events)
│   ├── worker.ts             # Activation: wires modules, request handlers, hooks, commands
│   ├── panel.tsx             # Components panel UI (Secrets · Hand-offs · Activity)
│   ├── panel.check.ts        # Scenarios rendered by `orca plugin check`
│   └── lib/
│       ├── store.ts          # In-memory index, write-through storage, scope resolution
│       ├── resolver.ts       # Providers (stored, env), TTL cache, in-flight de-dupe
│       ├── handoff.ts        # Private expiring files, expiry timer, orphan sweep
│       ├── guard.ts          # Leak-guard rules (pure function)
│       ├── audit.ts          # Ring-buffer activity log with batched writes
│       ├── mutex.ts          # Promise-chain mutex for read-modify-write
│       └── validate.ts       # Input rules and coded errors
├── SECURITY.md
├── CHANGELOG.md
└── LICENSE
```

**Design decisions**

- **TypeScript without a build step.** Orca transpiles `.ts`/`.tsx` when it loads them, so the
  repository is the plugin, and a Git tag is a release.
- **Providers behind one interface** (`Provider` in `resolver.ts`). Adding a backend such as
  HashiCorp Vault or `op read` means adding a provider; hooks and UI do not change.
- **Secrets have opaque ids.** Keys can repeat across scopes, renames are free, and the keyring
  entry (`v:<id>`) never depends on a name.
- **Every read-modify-write goes through a mutex**, so concurrent saves from two panels cannot drop
  each other's change.
- **Persisted shapes are versioned** (`schemaVersion`) and loaded defensively: a broken record is
  dropped, not fatal.

### Storage layout

| Store | Key | Shape |
|---|---|---|
| storage | `vault.secrets` | `{ schemaVersion: 1, secrets: SecretEntry[] }` |
| storage | `vault.handoffs` | `HandoffRecord[]` |
| storage | `vault.audit` | `AuditRecord[]` (newest 200) |
| secrets | `v:<secret id>` | the value |

## Development

```sh
cd ~/workspace/code/mine/orca-vault
npm install            # dev-only: typescript and @types/node
npm run types          # writes Orca's typings to .orca/types (git-ignored)
npm run verify         # validate + typecheck + tests + render check
npm run dev            # load into Orca, stream logs, hot-reload on save (Ctrl-C unloads)
```

| Script | Runs |
|---|---|
| `npm run validate` | `orca plugin validate .`: manifest and contributions, as Orca loads them |
| `npm run typecheck` | `tsc -p .` against Orca's typings and Node's |
| `npm test` | `orca plugin test .`: every `*.test.ts(x)` on Orca's mock host |
| `npm run check` | `orca plugin check .`: renders the panel with the real worker per scenario |

Exercise a loaded development plugin from the terminal:

```sh
orca plugin dev request . vault.list --data '{}'
orca plugin dev hook . agent.launch.before \
  --data '{"agent":"claude","workspaceId":null,"workspaceKind":null,"command":"claude","env":{}}'
orca plugin dev hook . agent.tool.before \
  --data '{"agent":"claude","workspaceId":null,"tool":"Bash","input":{"command":"printenv"}}'
orca plugin logs local.orca-vault
```

**Conventions:** one responsibility per `lib/` module. Pure logic (guard, validation) has no I/O.
Every new request is declared in `protocol.ts` first. Every bug fix comes with a test.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Panel says **OS keyring unavailable** | On Linux, Orca found no Secret Service (or uses `basic_text`). Install and unlock GNOME Keyring or KWallet, then restart Orca. Env references keep working in the meantime. |
| Agent doesn't have the variable | Only agents launched *after* turning on *Inject* get it. Check the secret applies in that workspace (look for an `overridden here` badge) and that the launch didn't already set the variable. `orca plugin logs local.orca-vault` shows `inject … skipped: <reason>`. |
| `env` badge is amber | The variable isn't in **Orca's** environment. Variables exported in `~/.zshrc` are missing when Orca starts from a desktop launcher. Start Orca from a shell, or store the value instead. |
| Agent says "Vault leak guard: …" | Working as intended. The message tells the agent how to use the secret without printing it. If it is a false positive, report it, or turn off `leakGuard` temporarily. |
| Hand-off file is gone | It expired, was revoked, or its secret was deleted. Hand it off again. |

## FAQ

**Is this the same as HashiCorp Vault?** No. It is a local vault for your Orca agents. A HashiCorp
Vault *provider* is on the roadmap.

**Can other plugins read my secrets?** No. `secrets:own` and `storage:own` are scoped to this plugin.

**Does it work over SSH workspaces?** Injection happens where Orca launches the agent. The leak
guard does not cover agents on SSH or WSL hosts yet (an Orca limitation).

**Why can't I copy a value?** Orca's components panels have no clipboard API. Use **Reveal**, or
better, **Hand off**, so the value never passes through your clipboard history.

## Roadmap

- [ ] HashiCorp Vault (KV v2) and 1Password (`op read`) providers
- [ ] Leak *detection* in tool output (`agent.tool.after`), with a "rotate this token" prompt
- [ ] Per-agent injection rules (e.g. only for `claude`)
- [ ] Expiry reminders for secrets with a known rotation date
- [ ] Import from a `.env` file (and offer to delete it)

## License

[MIT](LICENSE) © 2026 Phong Do Minh
