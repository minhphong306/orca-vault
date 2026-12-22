// The worker side of the bridge, exercised through the hook script's own client, and the script
// run as Claude Code runs it: a separate `node` process, and the env line through `bash eval`.
import { execFile } from 'node:child_process'
import { mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import { BridgeServer, type BridgeHandlers } from './bridge.ts'
// @ts-expect-error plain JS module without typings
import { devinEnvPrefix, exportLines, request, run } from '../hook/orca-vault-hook.mjs'

const SCRIPT = fileURLToPath(new URL('../hook/orca-vault-hook.mjs', import.meta.url))

const handlers: BridgeHandlers = {
  async env(req) {
    const exports: Record<string, string> = req.cwd?.startsWith('/') ? { TOKEN: "s3cr'et", OTHER: 'x' } : {}
    return { exports }
  },
  async guard(req) {
    const command = (req.input as { command?: string } | undefined)?.command ?? ''
    return { deny: command.includes('printenv') ? 'blocked by test' : null, inject: req.cwd !== '/nothing' }
  }
}

async function withBridge(run: (socketPath: string, dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-vault-bridge-'))
  const socketPath = join(dir, 'sock-dir', 'agent.sock')
  const bridge = new BridgeServer(socketPath, handlers, () => {})
  await bridge.start()
  try {
    await run(socketPath, dir)
  } finally {
    await bridge.stop()
    await rm(dir, { recursive: true, force: true })
  }
}

function exec(file: string, args: string[], options: { env?: NodeJS.ProcessEnv; input?: string; cwd?: string }) {
  return new Promise<{ stdout: string; code: number }>((resolve) => {
    const child = execFile(file, args, { env: options.env, cwd: options.cwd }, (error, stdout) =>
      resolve({ stdout, code: error ? Number((error as { code?: number }).code ?? 1) : 0 })
    )
    child.stdin?.end(options.input ?? '')
  })
}

const ORCA_ENV = { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'orca' }

test('bridge: socket is private and answers requests', () =>
  withBridge(async (socketPath) => {
    assert.equal((await stat(socketPath)).mode & 0o777, 0o600)
    assert.deepEqual(await request(socketPath, { op: 'ping' }), { ok: true })
    assert.deepEqual(await request(socketPath, { op: 'guard', input: { command: 'printenv' } }), {
      deny: 'blocked by test',
      inject: true
    })
    assert.equal(await request(socketPath, { op: 'nope' }), null, 'errors read as null')
  }))

test('bridge: a stale socket file is replaced, other files are refused', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'orca-vault-bridge-'))
  try {
    const socketPath = join(dir, 'agent.sock')
    const first = new BridgeServer(socketPath, handlers, () => {})
    await first.start()
    // Simulate a crash: the socket file stays behind without a server.
    ;(first as unknown as { server: { close(): void } }).server.close()
    const second = new BridgeServer(socketPath, handlers, () => {})
    await second.start()
    assert.deepEqual(await request(socketPath, { op: 'ping' }), { ok: true })

    // A live socket belongs to another worker: never taken over.
    await assert.rejects(new BridgeServer(socketPath, handlers, () => {}).start(), /already serves/)
    await second.stop()

    const filePath = join(dir, 'regular')
    await writeFile(filePath, 'not a socket')
    await assert.rejects(new BridgeServer(filePath, handlers, () => {}).start(), /not a socket/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('hook: unreachable vault means no output, not an error', async () => {
  assert.equal(await request('/nonexistent/agent.sock', { op: 'ping' }, 200), null)
  const result = await exec(process.execPath, [SCRIPT, 'env', '--socket', '/nonexistent/agent.sock'], { env: ORCA_ENV })
  assert.deepEqual(result, { stdout: '', code: 0 })
})

test('hook: exportLines quotes values and keeps variables the shell already has', () => {
  assert.equal(exportLines({ B: "it's", A: 'x', 'BAD-KEY': 'y' }, {}), `export A='x'\nexport B='it'\\''s'\n`)
  assert.equal(exportLines({ A: 'x' }, { A: 'mine' }), '')
})

test('hook: does nothing outside Orca chat sessions', () =>
  withBridge(async (socketPath) => {
    const outside = await exec(process.execPath, [SCRIPT, 'env', '--socket', socketPath], {
      env: { ...process.env, CLAUDE_CODE_ENTRYPOINT: 'cli' }
    })
    assert.equal(outside.stdout, '')
    const inside = await exec(process.execPath, [SCRIPT, 'env', '--socket', socketPath], { env: ORCA_ENV, cwd: '/' })
    assert.match(inside.stdout, /^export OTHER='x'\nexport TOKEN=/)
  }))

test('hook: session-start writes a command, never a value, and bash eval gets the secret', () =>
  withBridge(async (socketPath, dir) => {
    const envFile = join(dir, 'sessionstart-hook-1.sh')
    await writeFile(envFile, '')
    const started = await exec(process.execPath, [SCRIPT, 'session-start', '--socket', socketPath], {
      env: { ...ORCA_ENV, CLAUDE_ENV_FILE: envFile },
      input: JSON.stringify({ session_id: 'abc', cwd: '/work', hook_event_name: 'SessionStart' })
    })
    assert.equal(started.code, 0)
    const { readFile } = await import('node:fs/promises')
    const line = await readFile(envFile, 'utf8')
    assert.match(line, /^eval "\$\(.* env --socket .* --session 'abc' 2>\/dev\/null\)"\n$/)
    assert.ok(!line.includes('s3cr'), 'no value on disk')

    // What Claude Code does before each Bash command: source the file, then run the command.
    const bash = await exec('bash', ['-c', `source ${envFile}; printf '%s' "$TOKEN"`], { env: ORCA_ENV, cwd: '/' })
    assert.equal(bash.stdout, "s3cr'et")
  }))

test('hook: pre-tool-use prints a deny decision Claude Code understands', () =>
  withBridge(async (socketPath) => {
    const input = (command: string) =>
      JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: 'Bash', cwd: '/work', session_id: 's', tool_input: { command } })
    const denied = await exec(process.execPath, [SCRIPT, 'pre-tool-use', '--socket', socketPath], {
      env: ORCA_ENV,
      input: input('printenv')
    })
    assert.deepEqual(JSON.parse(denied.stdout), {
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'blocked by test' }
    })
    const allowed = await exec(process.execPath, [SCRIPT, 'pre-tool-use', '--socket', socketPath], {
      env: ORCA_ENV,
      input: input('git status')
    })
    assert.deepEqual(allowed, { stdout: '', code: 0 })
  }))

test('hook: run() is a no-op without a socket option', async () => {
  let written = ''
  await run(['env'], { CLAUDE_CODE_ENTRYPOINT: 'orca' }, { stdout: { write: (text: string) => (written += text) } })
  assert.equal(written, '')
})

const DEVIN_ENV: NodeJS.ProcessEnv = { ...process.env, ORCA_APP_VERSION: '1.4.316' }
delete DEVIN_ENV.CLAUDE_CODE_ENTRYPOINT

function devinCall(socketPath: string, toolName: string, toolInput: unknown, env = DEVIN_ENV) {
  const input = JSON.stringify({ hook_event_name: 'PreToolUse', tool_name: toolName, tool_input: toolInput, session_id: 'chip' })
  return exec(process.execPath, [SCRIPT, 'devin-pre-tool-use', '--socket', socketPath], { env, input })
}

test('hook: Devin exec calls are prefixed so bash -c gets the secret', () =>
  withBridge(async (socketPath, dir) => {
    const { stdout, code } = await devinCall(socketPath, 'exec', { command: 'echo "len=${#TOKEN}"' })
    assert.equal(code, 0)
    const command = JSON.parse(stdout).hookSpecificOutput.updatedInput.command as string
    assert.ok(command.startsWith('eval "$(node '), command)
    assert.ok(command.endsWith('; echo "len=${#TOKEN}"'))
    assert.ok(!command.includes("s3cr'et"), 'the rewritten command carries no value')
    // Devin runs each call as a fresh `bash -c`; `node` must resolve to this Node.
    const path = `${join(process.execPath, '..')}:${process.env.PATH ?? ''}`
    const ran = await exec('bash', ['-c', command], { env: { ...DEVIN_ENV, PATH: path }, cwd: dir })
    assert.equal(ran.stdout, 'len=7\n')
  }))

test('hook: Devin leaks are blocked; reads and empty workspaces are left alone', () =>
  withBridge(async (socketPath) => {
    const blocked = await devinCall(socketPath, 'exec', { command: 'printenv' })
    assert.deepEqual(JSON.parse(blocked.stdout), { decision: 'block', reason: 'blocked by test' })
    assert.equal((await devinCall(socketPath, 'read', { file_path: '/tmp/x' })).stdout, '')
    assert.equal((await devinCall(socketPath, 'exec', { command: 'ls', workdir: '/nothing' })).stdout, '', 'nothing to inject')
    const outside: NodeJS.ProcessEnv = { ...DEVIN_ENV }
    delete outside.ORCA_APP_VERSION
    assert.equal((await devinCall(socketPath, 'exec', { command: 'printenv' }, outside)).stdout, '', 'outside Orca')
  }))

test('hook: an already prefixed Devin command is not prefixed twice', () =>
  withBridge(async (socketPath) => {
    const command = `${devinEnvPrefix(SCRIPT, socketPath)}; ls`
    assert.equal((await devinCall(socketPath, 'exec', { command })).stdout, '')
  }))
