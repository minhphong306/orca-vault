# Security policy

## Threat model

Orca Vault is built to keep credentials **out of agent transcripts, chat history, launch
commands and repositories**, and encrypted at rest.

| Threat | Mitigation |
|---|---|
| A secret pasted into chat is kept in transcripts or synced logs | Injection and hand-offs mean the value is never typed into chat |
| An agent writes a secret into `.env` and commits it | Values reach agents through the environment or substitution, never as text to copy |
| An agent prints a secret while debugging (`printenv`, `echo $TOKEN`, `cat file`) | Leak guard refuses the tool call (Claude Code, Devin chat) and explains the safe alternative |
| Secrets readable on disk | OS-keyring encryption; hand-off files are `0600`, short-lived and swept |
| Another local user reads hand-off files | Per-user runtime directory, `0700`, ownership and symlink checks, `O_EXCL` creates |
| Secrets written into Claude Code's session env files (`0664`, never cleaned) | The chat bridge writes only a command line there; values exist only in each Bash shell |
| An agent asks the bridge for secrets directly (runs the hook's `env` command, or connects to the socket) | Leak guard refuses commands that do either |
| Devin's permission rules for the Vault prefix widen what agents may run | The rules match only the exact `eval "$(node <script> env --agent devin --socket <sock>)"` text; Devin checks the agent's own command separately against your rules |
| Another process takes over the bridge socket | `0700` directory, `0600` socket, stale-socket removal only when nothing answers |
| Stale secret served after rotation | Cache entries are tied to the secret's version; edits invalidate them |
| Partial writes lose a working secret | New material is written first; stale material is removed only after the index is saved |

### Out of scope

- A **malicious or prompt-injected agent**. Any secret an agent can use, it can exfiltrate. The
  leak guard is pattern-based and stops accidents, not adversaries.
- Other processes running as your user asking the bridge socket for secrets: the bridge trusts
  your user account, like your keyring session does. Turn off `chatBridge` if you do not need it.
- Malware running as your user. It can read Orca's process memory, your keyring session and your
  environment.
- Terminal agents other than Claude Code for the leak guard: Orca only lets Claude Code's tool
  calls be refused. Devin is covered in chat, through its own hooks.

## Recommendations

- Use narrowly scoped, short-lived tokens (fine-grained GitHub PATs, restricted API keys).
- Prefer injection for tokens agents always need, and hand-offs for one-off secrets.
- Keep `cacheTtlSeconds` low and `prewarm` off unless launch latency matters to you.
- Rotate any token that ever appeared in a transcript.

## Reporting a vulnerability

Please do not open a public issue for a security problem. Email the maintainer with a
description, steps to reproduce and the affected version. You can expect an acknowledgement within
7 days.
