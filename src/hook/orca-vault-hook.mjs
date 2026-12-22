#!/usr/bin/env node
// Orca Vault hook for Claude Code and Devin: brings vault injection and the leak guard to Orca
// chat agents, which Orca's own plugin hooks do not reach. It talks to the Vault worker over a
// 0600 unix socket and never writes a secret value to disk.
//
// Claude Code
//   session-start       (SessionStart)  appends one `eval "$(… env …)"` line to $CLAUDE_ENV_FILE,
//                                       which Claude Code sources before every Bash command
//   pre-tool-use        (PreToolUse)    asks the worker's leak guard; prints a deny decision
// Devin (no env file: each `exec` runs in a fresh `bash -c`)
//   devin-pre-tool-use  (PreToolUse)    asks the leak guard; blocks, or prefixes the command with
//                                       `eval "$(… env …)"` so it runs with the vault's secrets
// Both
//   env                 (run by the eval) prints `export KEY='value'` for the working directory
//
// Active only inside Orca: Claude when CLAUDE_CODE_ENTRYPOINT=orca, Devin when Orca started it
// (ORCA_APP_VERSION is set). It always exits 0: when the vault is unreachable the agent simply
// runs without it.
import { appendFileSync, realpathSync } from 'node:fs'
import { connect } from 'node:net'
import { fileURLToPath } from 'node:url'

export const TIMEOUT_MS = 1500
const KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/

export function isActive(env = process.env, agent = 'claude') {
  if (agent === 'devin') return Boolean(env.ORCA_APP_VERSION)
  return env.CLAUDE_CODE_ENTRYPOINT === 'orca'
}

export function shellQuote(text) {
  return `'${String(text).replace(/'/g, `'\\''`)}'`
}

/** A shell word: bare when it is plainly safe. Mirrors `shellWord` in src/lib/agent-hooks.ts. */
export function shellWord(text) {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : shellQuote(text)
}

/**
 * Must stay byte-for-byte equal to `devinEnvPrefix` in src/lib/agent-hooks.ts: the permission
 * rules Install writes match this exact text.
 */
export function devinEnvPrefix(scriptPath, socketPath) {
  return `eval "$(node ${shellWord(scriptPath)} env --agent devin --socket ${shellWord(socketPath)})"`
}

export function blockOutput(reason) {
  return JSON.stringify({ decision: 'block', reason })
}

export function rewriteOutput(command) {
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', updatedInput: { command } } })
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

/** The agent a command serves: Devin's commands say so, everything else is Claude Code. */
function agentOf(command, args) {
  if (command === 'devin-pre-tool-use') return 'devin'
  return option(args, 'agent') === 'devin' ? 'devin' : 'claude'
}

/** Where a Devin tool call runs: its `workdir` when absolute, else the hook's own directory. */
function devinCwd(toolInput) {
  const workdir = toolInput && typeof toolInput === 'object' ? toolInput.workdir : undefined
  return typeof workdir === 'string' && workdir.startsWith('/') ? workdir : process.cwd()
}

/**
 * @param {string[]} args
 * @param {Record<string, string | undefined>} env
 * @param {{ stdout: { write(text: string): unknown }, script?: string }} io  `script` is the path
 *   the agent ran this file by; Devin's prefix must repeat it exactly.
 */
export async function run(args, env = process.env, io = { stdout: process.stdout }) {
  const command = args[0]
  const agent = agentOf(command, args)
  if (!isActive(env, agent)) return
  const socketPath = option(args, 'socket')
  if (!socketPath) return
  const script = io.script ?? fileURLToPath(import.meta.url)

  if (command === 'session-start') {
    const input = await readStdinJson()
    const file = env.CLAUDE_ENV_FILE
    if (!file) return
    const session = typeof input.session_id === 'string' ? input.session_id : ''
    const line =
      `eval "$(${shellQuote(process.execPath)} ${shellQuote(script)} env` +
      ` --socket ${shellQuote(socketPath)} --session ${shellQuote(session)} 2>/dev/null)"\n`
    appendFileSync(file, line)
    return
  }

  if (command === 'env') {
    const answer = await request(socketPath, {
      op: 'env',
      agent,
      cwd: process.cwd(),
      session: option(args, 'session')
    })
    if (answer?.exports) io.stdout.write(exportLines(answer.exports, env))
    return
  }

  if (command === 'pre-tool-use') {
    const input = await readStdinJson()
    const answer = await request(socketPath, {
      op: 'guard',
      agent,
      cwd: typeof input.cwd === 'string' ? input.cwd : process.cwd(),
      session: input.session_id,
      tool: input.tool_name,
      input: input.tool_input
    })
    if (answer?.deny) io.stdout.write(denyOutput(answer.deny))
    return
  }

  if (command === 'devin-pre-tool-use') {
    const input = await readStdinJson()
    const toolInput = input.tool_input
    const answer = await request(socketPath, {
      op: 'guard',
      agent,
      cwd: devinCwd(toolInput),
      session: input.session_id,
      tool: input.tool_name,
      input: toolInput
    })
    if (!answer) return
    if (answer.deny) {
      io.stdout.write(blockOutput(answer.deny))
      return
    }
    const original = toolInput && typeof toolInput === 'object' ? toolInput.command : undefined
    if (input.tool_name !== 'exec' || !answer.inject || typeof original !== 'string' || !original.trim()) return
    const prefix = devinEnvPrefix(script, socketPath)
    if (original.startsWith(prefix)) return
    io.stdout.write(rewriteOutput(`${prefix}; ${original}`))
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
  run(process.argv.slice(2), process.env, { stdout: process.stdout, script: process.argv[1] })
    .catch(() => undefined)
    .finally(() => process.exit(0))
}
