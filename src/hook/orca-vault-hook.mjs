#!/usr/bin/env node
// Orca Vault hook for Claude Code: brings vault injection and the leak guard to Orca chat agents,
// which Orca's own plugin hooks do not reach. It talks to the Vault worker over a 0600 unix
// socket and never writes a secret value to disk.
//
//   session-start  (SessionStart hook)  appends one `eval "$(… env …)"` line to $CLAUDE_ENV_FILE,
//                                       which Claude Code sources before every Bash command
//   env            (run by that line)   prints `export KEY='value'` for the session's secrets
//   pre-tool-use   (PreToolUse hook)    asks the worker's leak guard; prints a deny decision
//
// Active only inside Orca chat sessions (CLAUDE_CODE_ENTRYPOINT=orca). It always exits 0: when
// the vault is unreachable the agent simply runs without it.
import { appendFileSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'

export const TIMEOUT_MS = 1500
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export function isActive(env = process.env) {
  return env.CLAUDE_CODE_ENTRYPOINT === 'orca'
}

export function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`
}

/** `export` lines for keys the shell does not already have. */
export function exportLines(exports, env = process.env) {
  let out = ''
  for (const key of Object.keys(exports ?? {}).sort()) {
    const value = exports[key]
    if (!KEY_RE.test(key) || typeof value !== 'string' || env[key] !== undefined) continue
    out += `export ${key}=${shellQuote(value)}\n`
  }
  return out
}

export function denyOutput(reason) {
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason }
  })
}

/** One request, one JSON answer; null on any failure or timeout. */
export function request(socketPath, payload, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve) => {
    let buffer = ''
    let settled = false
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(value)
    }
    const socket = connect(socketPath)
    const timer = setTimeout(() => finish(null), timeoutMs)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(`${JSON.stringify(payload)}\n`))
    socket.on('data', (chunk) => {
      buffer += chunk
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      try {
        const answer = JSON.parse(buffer.slice(0, newline))
        finish(answer && typeof answer === 'object' && !answer.error ? answer : null)
      } catch {
        finish(null)
      }
    })
    socket.on('error', () => finish(null))
    socket.on('close', () => finish(null))
  })
}

async function readStdinJson() {
  if (process.stdin.isTTY) return {}
  let raw = ''
  for await (const chunk of process.stdin) raw += chunk
  try {
    const value = JSON.parse(raw || '{}')
    return value && typeof value === 'object' ? value : {}
  } catch {
    return {}
  }
}

function option(args, name) {
  const index = args.indexOf(`--${name}`)
  return index >= 0 ? args[index + 1] : undefined
}

export async function run(args, env = process.env, io = { stdout: process.stdout }) {
  if (!isActive(env)) return
  const socketPath = option(args, 'socket')
  if (!socketPath) return
  const command = args[0]

  if (command === 'session-start') {
    const input = await readStdinJson()
    const file = env.CLAUDE_ENV_FILE
    if (!file) return
    const script = fileURLToPath(import.meta.url)
    const session = typeof input.session_id === 'string' ? input.session_id : ''
    const line =
      `eval "$(${shellQuote(process.execPath)} ${shellQuote(script)} env` +
      ` --socket ${shellQuote(socketPath)} --session ${shellQuote(session)} 2>/dev/null)"\n`
    appendFileSync(file, line)
    return
  }

  if (command === 'env') {
    const answer = await request(socketPath, { op: 'env', cwd: process.cwd(), session: option(args, 'session') })
    if (answer?.exports) io.stdout.write(exportLines(answer.exports, env))
    return
  }

  if (command === 'pre-tool-use') {
    const input = await readStdinJson()
    const answer = await request(socketPath, {
      op: 'guard',
      cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd(),
      session: input.session_id,
      tool: input.tool_name,
      input: input.tool_input
    })
    if (answer?.deny) io.stdout.write(denyOutput(answer.deny))
  }
}

function invokedDirectly() {
  try {
    return realpathSync(process.argv[1] ?? '') === realpathSync(fileURLToPath(import.meta.url))
  } catch {
    return false
  }
}

if (invokedDirectly()) {
  run(process.argv.slice(2))
    .catch(() => undefined)
    .finally(() => process.exit(0))
}
