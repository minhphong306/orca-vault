/**
 * Leak guard: refuses agent tool calls that would print a vault secret into the transcript.
 *
 * Best effort by design. It catches the common accidents (an agent running `cat` on a hand-off
 * file, `printenv`, `echo $TOKEN`), not a determined attempt to exfiltrate: a secret an agent can
 * use is a secret it can print. Pure function, so it is cheap and easy to test.
 */

export type GuardContext = {
  /** Keys injected into this agent's environment (or any agent's, when unknown). */
  injectedKeys: readonly string[]
  /** Paths of live hand-off files. */
  handoffPaths: readonly string[]
  /** The bridge socket; a command that talks to it directly could ask for every secret. */
  socketPath?: string
}

const COMMAND_FIELDS = ['command', 'cmd', 'script']
const PATH_FIELDS = ['file_path', 'filePath', 'path', 'notebook_path']

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function basename(path: string): string {
  const index = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'))
  return index >= 0 ? path.slice(index + 1) : path
}

function stringFields(input: unknown, fields: readonly string[]): string[] {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return []
  const record = input as Record<string, unknown>
  return fields.map((field) => record[field]).filter((value): value is string => typeof value === 'string')
}

/** Commands that print the whole environment, in command position (not `echo set`). */
const ENV_DUMP =
  /(?:^|[;&|(`\n])\s*(?:sudo\s+)?(?:printenv|env|set|export\s+-p|declare\s+-[a-zA-Z]*[px][a-zA-Z]*)\s*(?:$|[;&|)>`\n])/
const PROC_ENVIRON = /\/proc\/[^\s/]+\/environ\b/
/** Running the hook script's `env` command, which prints the secrets as `export` lines. */
const HOOK_ENV = /orca-vault-hook(?:\.mjs)?['"]?\s+env\b/
/** The prefix the Devin hook adds. `eval` consumes its output, so it prints nothing. */
const DEVIN_PREFIX = /^eval "\$\(node [^"]*?orca-vault-hook\.mjs'? env --agent devin --socket [^"]*\)"; /

function printsVariable(command: string, key: string): boolean {
  const k = escapeRegExp(key)
  return (
    new RegExp(`\\bprintenv\\b[^;&|\\n]*\\b${k}\\b`).test(command) ||
    new RegExp(`\\b(?:echo|printf|print)\\b[^;&|\\n]*\\$\\{?${k}\\b`).test(command)
  )
}

/** Whether every mention of the hand-off file is a `$(cat file)` / `$(< file)` substitution. */
function readsHandoffSafely(command: string, path: string): boolean {
  const name = basename(path)
  if (!command.includes(name)) return true
  const safe = new RegExp(
    `\\$\\(\\s*(?:cat\\s+|<\\s*)(['"]?)[^'"()\\s]*${escapeRegExp(name)}\\1\\s*\\)`,
    'g'
  )
  return !command.replace(safe, '').includes(name)
}

const HOW_TO =
  'Use secrets without printing them: substitute them into the command that needs them, e.g. ' +
  'TOKEN="$(cat \'<hand-off file>\')" <command>, or rely on the variable already in the environment.'

/** A deny reason, or null to let the call through. */
export function checkToolCall(input: unknown, context: GuardContext): string | null {
  for (const path of stringFields(input, PATH_FIELDS)) {
    if (context.handoffPaths.some((handoff) => handoff === path || basename(handoff) === basename(path))) {
      return `Vault leak guard: reading a hand-off file with a file tool would put the secret into the transcript. ${HOW_TO}`
    }
  }

  for (const field of stringFields(input, COMMAND_FIELDS)) {
    const command = field.replace(DEVIN_PREFIX, '')
    if (HOOK_ENV.test(command) || (context.socketPath && command.includes(context.socketPath))) {
      return 'Vault leak guard: calling the Vault hook or its socket directly would print secrets. Secrets are already in the environment of every command; use them by name.'
    }
    for (const path of context.handoffPaths) {
      if (!readsHandoffSafely(command, path)) {
        return `Vault leak guard: this command would print a hand-off file into the transcript. ${HOW_TO}`
      }
    }
    if (!context.injectedKeys.length) continue
    if (ENV_DUMP.test(command) || PROC_ENVIRON.test(command)) {
      return `Vault leak guard: dumping the environment would print injected secrets (${context.injectedKeys.join(', ')}). Ask for the variables you need by name, without their values.`
    }
    const printed = context.injectedKeys.find((key) => printsVariable(command, key))
    if (printed) {
      return `Vault leak guard: this command would print ${printed}. To check it is set, use: test -n "$${printed}" && echo set. ${HOW_TO}`
    }
  }
  return null
}
