# Orca Vault

> An encrypted secret vault for coding agents in [Orca](https://orca.dev).
> Store a credential once. Agents get it in their environment at launch, or through a private
> file that expires. A leak guard stops them from printing it into the transcript.

![Orca](https://img.shields.io/badge/Orca-%E2%89%A51.4.248-6f42c1)
![Plugin API](https://img.shields.io/badge/plugin%20API-1-blue)
![Execution](https://img.shields.io/badge/execution-trusted--worker-orange)
![Tests](https://img.shields.io/badge/tests-69%20passing-brightgreen)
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
- 💬 **Chat agents too.** Orca does not hook chat agents, so Vault ships an *agent bridge* for
  **Claude Code** and **Devin**: the agents' own hooks fetch secrets and leak-guard verdicts from
  the worker over a private unix socket. Install them with one click per agent in the **Agents**
  tab. They act only inside Orca and never write a value to disk.
- 📜 **Activity log.** Every create, update, delete, reveal, hand-off, injection and blocked leak
  is recorded with the key names only, never values. The log keeps the newest 200 entries.
- ⚡ **Fast launches.** The index lives in memory, secrets resolve in parallel under a 1.5 s
  budget, concurrent launches share one keyring read, and a short cache is optional (see
  [Performance](#performance)).
- 🧪 **Tested.** 69 tests run against Orca's own mock host: unit tests per module, worker
  integration tests that fire the real hooks, the hook script run as the agents run it (a
  separate `node` process, the env line through `bash`), and panel tests that drive the UI.

## How it works

```mermaid
flowchart LR
  subgraph Panel["Vault panel (sandboxed)"]
    UI[Secrets · Hand-offs · Agents · Activity]
  end
  subgraph Worker["Vault worker (Node.js)"]
    RPC[Request handlers]
    Store[(Secret index<br/>in memory)]
    Resolver[Resolver<br/>cache + de-dupe]
    Handoff[Hand-off manager]
    Guard[Leak guard]
    Audit[Activity log]
    Bridge[Agent bridge<br/>unix socket 0600]
  end
  Keyring[(Orca secrets<br/>OS keyring)]
  Storage[(Orca storage<br/>metadata only)]
  Files[/0600 hand-off files/]
  Agent[[Terminal agent]]
  Chat[[Claude Code chat]]
  Devin[[Devin chat]]

  UI -- plugin.request --> RPC
  RPC --> Store & Resolver & Handoff & Audit
  Store <--> Storage
  Resolver --> Keyring
  Handoff --> Files
  Orca{{Orca}} -- agent.launch.before --> Resolver
  Resolver -- env --> Agent
  Orca -- agent.tool.before --> Guard
  Guard -- deny + reason --> Agent
  Chat -- SessionStart / PreToolUse hooks --> Bridge
  Devin -- PreToolUse hook + eval prefix --> Bridge
  Bridge --> Resolver & Guard
```

**Launching a terminal agent.** Orca calls `agent.launch.before`. The worker looks up the secrets that apply
in that workspace (precomputed, with no I/O), resolves them in parallel, and returns the launch with
the extra environment variables. A secret that cannot resolve within 1.5 s is skipped and logged,
and the launch goes ahead without it.

**Chat agents (agent bridge).** Orca starts chat agents without calling plugin hooks, but an Orca
chat still runs the real agent CLI (`claude`, `devin acp`), so the agent's own hooks run.

*Claude Code.* With the hooks installed:

1. `SessionStart` appends **one command line, never a value**, to `$CLAUDE_ENV_FILE`:
   `eval "$(node …/orca-vault-hook.mjs env --socket … --session …)"`.
2. Claude Code sources that file before **every** Bash command. The `env` call asks the worker over
   the socket for the secrets that apply to the command's working directory, and prints `export`
   lines that live only in that shell.
3. `PreToolUse` (Bash and Read) sends each tool call to the same leak guard and returns Claude
   Code's `deny` decision when it would print a secret.

*Devin.* Devin has no equivalent of `$CLAUDE_ENV_FILE`, and runs every `exec` call in a fresh
`bash -c`. So its one `PreToolUse` hook (on `exec` and `read`) does both jobs:

1. It sends the call to the leak guard. A leak is refused with `{"decision": "block", …}`.
2. Otherwise, when the workspace has secrets to inject, it rewrites the command to
   `eval "$(node …/orca-vault-hook.mjs env --agent devin --socket …)"; <the agent's command>`.
   The `eval` prints nothing and the value exists only in that shell.

Devin checks permissions on the *rewritten* command, and checks each part of a compound command
separately. Install therefore also adds two permission rules that match **exactly** the Vault
prefix and the `node` call inside it. The agent's own command still goes through your rules
unchanged: an `ls` you allowed runs without a prompt, an `rm` you did not allow still asks.

The hook script does nothing outside Orca: Claude only when `CLAUDE_CODE_ENTRYPOINT=orca`, Devin only
when Orca started it (`ORCA_APP_VERSION` is set). Claude Code or Devin elsewhere is unaffected. When
the vault is not running, the script prints nothing and exits 0: the command runs without the secret.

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
| Agent surface | **Terminal (CLI)** agents through Orca's plugin hooks. **Claude Code** and **Devin** chat agents through the agent bridge (install it per agent in the **Agents** tab). Other chat agents (Codex…) get hand-offs only, until their own hook systems are supported. |
| Node.js on `PATH` | For the agent bridge only: the agents run the hook script with `node`. |
| OS keyring | Needed for stored values: macOS Keychain, Windows Credential Manager, or a Secret Service such as GNOME Keyring or KWallet on Linux. Env references work without one. |
| Leak guard | Claude Code (terminal or chat) and Devin chat. Other terminal agents only *report* tool calls to Orca, so the guard cannot stop them. |

## Installation

Orca Vault is a **full-access (`trusted-worker`) plugin**: its worker runs as your user. Read the
source first. It is about 2,900 lines without tests, makes **no network calls** (the agent bridge is a
local unix socket) and has **no runtime dependencies**.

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
- **Claude Code and Devin chats:** open the **Agents** tab once and click **Install hooks** for
  the agent (see [Chat agents](#4-chat-agents-claude-code-devin)).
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

### 4. Chat agents (Claude Code, Devin)

Open the **Agents** tab. It has one card per agent, showing the entries Install will add; click
**Install hooks** on the card (or run **Vault: Install Claude Code hooks** / **Vault: Install Devin
hooks**). Vault then:

- backs up the agent's settings file to `<file>.orca-vault-backup-<timestamp>`,
- copies the hook script to `~/.local/share/orca-vault/orca-vault-hook.mjs` (`0700`), a stable path
  that survives plugin updates and is refreshed whenever the worker starts,
- adds its entries next to your own:

| Agent | Settings file | Entries |
|---|---|---|
| Claude Code | `~/.claude/settings.json` | `SessionStart` hook, `PreToolUse` hook on `Bash\|Read` |
| Devin | `~/.config/devin/config.json` | `PreToolUse` hook on `^(exec\|read)$`, and two `permissions.allow` rules matching exactly the Vault prefix |

**New** chat sessions are covered; sessions started earlier are not. **Remove hooks** removes
exactly those entries, again with a backup. A settings file that is not valid JSON is never
rewritten. The agents are independent: install one, both, or neither.

> Devin also reads hooks from `~/.claude/settings.json`. That is harmless: the Claude hooks do
> nothing unless `CLAUDE_CODE_ENTRYPOINT=orca`, which a Devin chat does not set.

## Configuration

Under **Settings → Plugins → Vault**:

| Setting | Default | Description |
|---|---|---|
| `injectByDefault` | `false` | New secrets start with *Inject into agent launches* turned on |
| `leakGuard` | `true` | Refuse agent tool calls that would print a vault secret |
| `handoffTtlMinutes` | `60` | Lifetime of a hand-off file (1 to 1440) |
| `cacheTtlSeconds` | `120` | How long a decrypted value stays in worker memory (0 to 3600; `0` turns the cache off) |
| `prewarm` | `false` | Decrypt injected secrets ahead of time so the first launch is instant |
| `chatBridge` | `true` | Serve the agent bridge socket for the Claude Code and Devin chat hooks |

Changes apply immediately; the worker does not need a restart.

## Commands

From the command palette:

| Command | What it does |
|---|---|
| **Vault: Show status** | Secret count, injections, active hand-offs, cached values and keyring status. The Vault status-bar item runs it too. |
| **Vault: Clean up expired hand-offs** | Deletes expired and orphaned hand-off files now |
| **Vault: Clear cached values from memory** | Drops every decrypted value from the worker's cache ("lock") |
| **Vault: Install Claude Code hooks (chat agents)** | Adds the agent-bridge hooks to `~/.claude/settings.json` (backed up first) |
| **Vault: Remove Claude Code hooks** | Removes them again (backed up first) |
| **Vault: Install Devin hooks (chat agents)** | Adds the agent-bridge hook and its two permission rules to `~/.config/devin/config.json` (backed up first) |
| **Vault: Remove Devin hooks** | Removes them again (backed up first) |

## Security model

### What is protected, and where

| Data | Where it lives | Protection |
|---|---|---|
| Stored values | Orca plugin secrets (`secrets:own`) | Encrypted by the OS keyring; refused when no keyring is available |
| Metadata (key, scope, ref, note) | Orca plugin storage (`storage:own`) | Private to the plugin; **never contains values** |
| Env reference values | Orca's process environment | Read on demand; never cached or written |
| Hand-off files | `$XDG_RUNTIME_DIR/orca-vault-handoffs/` (falls back to Orca's user-data dir, then `/tmp/orca-vault-<uid>/`) | `0600` files created with `O_EXCL`; `0700` directory checked to be a real directory owned by you; deleted on expiry, revoke or secret deletion |
| Decrypted cache | Worker memory | Expires after `cacheTtlSeconds` (swept every 30 s), cleared on demand and on shutdown |
| Activity log | Orca plugin storage | Key names and actions only |
| Agent bridge socket | `$XDG_RUNTIME_DIR/orca-vault/agent.sock` | Socket `0600` in a `0700` directory; one JSON request per connection, 256 KiB cap, 3 s timeout; refuses to take over a socket another worker still serves |
| Chat session env file | `~/.claude/session-env/<session>/…` (Claude Code's) | Holds only the `eval "$(…)"` command line; values exist only in each Bash command's shell. This matters: Claude Code creates these files `0664` and never deletes them |
| Hook script | `~/.local/share/orca-vault/orca-vault-hook.mjs` | `0700`; contains no secrets |
| Devin permission rules | `~/.config/devin/config.json` | Match only the exact Vault prefix (`eval "$(node <script> env --agent devin --socket <sock>)"`), never a bare `eval` or `node`; the agent's own command is still checked against your rules |

### Guarantees

- No network code and no telemetry. The only socket is the agent bridge's **unix** socket; nothing
  listens on or connects to TCP. You can check this yourself:

  ```sh
  grep -rnE "fetch\(|WebSocket|XMLHttpRequest|node:https?|listen\([0-9]|\.connect\([0-9]" src | grep -v test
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
- The leak guard is pattern-based and best effort, and it only *blocks* for Claude Code and Devin
  chats. It also refuses commands that run the hook's `env` command or talk to the bridge socket
  directly.
- Injected values are visible to the agent process and its children, as any environment variable is.
- The agent bridge trusts your user account: any process running as you can ask the socket for
  the secrets that apply to a directory, the same trust boundary as your keyring session and
  hand-off files. Turn off `chatBridge` if you do not use chat agents.
- Devin shows the rewritten command, `eval "$(…)"; <command>`, in its transcript. It contains the
  script and socket paths, never a value.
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
| Workspace lookup cached (30 s), early refresh at most every 5 s on a miss | The bridge maps a directory to a workspace without a host call per Bash command |
| One activity line per chat session (Claude) or per workspace every 10 min (Devin) | Chat injections run before every shell command but log once |
| Devin: no prefix when the workspace has nothing to inject | The command runs exactly as the agent wrote it |

Measured on the reference machine: the agent bridge adds about **35 ms per Bash command** in a
Claude chat (Node start-up plus one socket round trip with a warm cache). A Devin `exec` call pays
that twice, once for the hook and once for the prefix, so about 70 ms.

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
│   ├── panel.tsx             # Components panel UI (Secrets · Hand-offs · Agents · Activity)
│   ├── panel.check.ts        # Scenarios rendered by `orca plugin check`
│   ├── hook/
│   │   └── orca-vault-hook.mjs # Claude Code and Devin hook script (plain JS, no dependencies)
│   └── lib/
│       ├── store.ts          # In-memory index, write-through storage, scope resolution
│       ├── resolver.ts       # Providers (stored, env), TTL cache, in-flight de-dupe
│       ├── handoff.ts        # Private expiring files, expiry timer, orphan sweep
│       ├── guard.ts          # Leak-guard rules (pure function)
│       ├── audit.ts          # Ring-buffer activity log with batched writes
│       ├── bridge.ts         # Agent bridge: unix-socket server for the hook script
│       ├── agent-hooks.ts    # Install/remove hooks per agent (Claude Code, Devin)
│       ├── workspaces.ts     # Maps any workspace id form, or a path, to one canonical id
│       ├── fsutil.ts         # Private per-user directories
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
- **One canonical workspace id.** Orca names a workspace `identity:wt2:…` in panels and
  `workspace.list`, but `<repoId>::<path>` in launch hooks, and a chat session only has a directory.
  `WorkspaceIndex` maps all three to the `workspace.list` id, which is what secrets store.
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

# the agent bridge, as Claude Code would call it (prints only the length)
echo '{"session_id":"t","cwd":"/tmp"}' | CLAUDE_CODE_ENTRYPOINT=orca CLAUDE_ENV_FILE=/tmp/env.sh \
  node src/hook/orca-vault-hook.mjs session-start --socket "$XDG_RUNTIME_DIR/orca-vault/agent.sock"
CLAUDE_CODE_ENTRYPOINT=orca bash -c 'source /tmp/env.sh; echo ${#GITHUB_TOKEN}'

# the Devin hook: prints the rewritten command (or a block decision)
echo '{"tool_name":"exec","tool_input":{"command":"echo ${#GITHUB_TOKEN}"}}' | ORCA_APP_VERSION=dev \
  node src/hook/orca-vault-hook.mjs devin-pre-tool-use --socket "$XDG_RUNTIME_DIR/orca-vault/agent.sock"
```

**Conventions:** one responsibility per `lib/` module. Pure logic (guard, validation) has no I/O.
Every new request is declared in `protocol.ts` first. Every bug fix comes with a test.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Panel says **OS keyring unavailable** | On Linux, Orca found no Secret Service (or uses `basic_text`). Install and unlock GNOME Keyring or KWallet, then restart Orca. Env references keep working in the meantime. |
| Agent doesn't have the variable | Check the agent's surface with `orca agent list`. A `claude chat` or `devin chat` needs that agent's hooks from the **Agents** tab, and must be started *after* installing them; other chat agents are not covered. For terminal agents: only agents launched *after* turning on *Inject* get it. Check the secret applies in that workspace (look for an `overridden here` badge) and that the launch didn't already set the variable. `orca plugin logs local.orca-vault` shows one `launch agent=… workspace=…: …` line per hooked launch (no line means Orca did not call the hook) and `inject … skipped: <reason>` on failures. |
| `env` badge is amber | The variable isn't in **Orca's** environment. Variables exported in `~/.zshrc` are missing when Orca starts from a desktop launcher. Start Orca from a shell, or store the value instead. |
| Agent says "Vault leak guard: …" | Working as intended. The message tells the agent how to use the secret without printing it. If it is a false positive, report it, or turn off `leakGuard` temporarily. |
| Agents tab says **Hooks installed, bridge off** | Turn on the `chatBridge` setting. If it is on, `orca plugin logs local.orca-vault` shows `agent bridge unavailable: <reason>`. |
| Claude chat shows a hook error mentioning `node` | Node.js is not on the `PATH` Claude Code runs hooks with. Install Node or add it to your login shell's `PATH`. |
| Devin asks to approve every command, starting with `eval "$(node …` | The two Vault permission rules are missing or out of date (the hook script or socket path changed). Click **Remove hooks** then **Install hooks** on the Devin card. |
| Devin chat does not have the variable | Check the Devin card says *covered*, the chat was started after installing, and the workspace has an injected secret (the hook adds no prefix otherwise). |
| Hand-off file is gone | It expired, was revoked, or its secret was deleted. Hand it off again. |

## FAQ

**Is this the same as HashiCorp Vault?** No. It is a local vault for your Orca agents. A HashiCorp
Vault *provider* is on the roadmap.

**Can other plugins read my secrets?** No. `secrets:own` and `storage:own` are scoped to this plugin.

**Does it work over SSH workspaces?** Injection happens where Orca launches the agent. The leak
guard does not cover agents on SSH or WSL hosts yet (an Orca limitation).

**Does the agent bridge touch my other Claude Code or Devin settings?** No. It only adds and removes
the entries that contain `orca-vault-hook` (hooks, and for Devin the two permission rules), keeps
everything else as it was, and backs the file up each time.

**Why does Devin need permission rules and Claude Code does not?** Claude Code loads the secrets
from an env file it sources itself. Devin has no such file, so Vault prefixes the command instead,
and Devin asks permission for the command as rewritten. The rules allow only that exact prefix.

**Why can't I copy a value?** Orca's components panels have no clipboard API. Use **Reveal**, or
better, **Hand off**, so the value never passes through your clipboard history.

## Roadmap

- [ ] HashiCorp Vault (KV v2) and 1Password (`op read`) providers
- [ ] Leak *detection* in tool output (`agent.tool.after`), with a "rotate this token" prompt
- [x] Agent bridge for Devin
- [ ] Agent bridge for other chat agents with hook systems (Codex…)
- [ ] Per-agent injection rules (e.g. only for `claude`)
- [ ] Expiry reminders for secrets with a known rotation date
- [ ] Import from a `.env` file (and offer to delete it)

## License

[MIT](LICENSE) © 2026 Phong Do Minh
