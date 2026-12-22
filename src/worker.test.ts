// Runs src/worker.ts's activate(orca) over Orca's mock host: requests, hooks and commands go
// through the same checks Orca applies.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { SaveInput } from './protocol.ts'
import * as main from './worker.ts'
// @ts-expect-error plain JS module without typings
import { request } from './hook/orca-vault-hook.mjs'

let runtimeDir = ''
// Every path the worker touches goes under one temp dir: never the real ~/.claude or runtime dir.
const ISOLATED = ['XDG_RUNTIME_DIR', 'CLAUDE_CONFIG_DIR', 'XDG_DATA_HOME', 'XDG_CONFIG_HOME'] as const
const saved = Object.fromEntries(ISOLATED.map((name) => [name, process.env[name]]))

beforeEach(async () => {
  runtimeDir = await mkdtemp(join(tmpdir(), 'orca-vault-worker-'))
  process.env.XDG_RUNTIME_DIR = runtimeDir
  process.env.CLAUDE_CONFIG_DIR = join(runtimeDir, 'claude')
  process.env.XDG_DATA_HOME = join(runtimeDir, 'share')
  process.env.XDG_CONFIG_HOME = join(runtimeDir, 'config')
})

afterEach(async () => {
  for (const name of ISOLATED) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  await rm(runtimeDir, { recursive: true, force: true })
})

const WORK_ID = 'identity:wt2:local:work'
const WORK_PATH = '/home/me/orca/workspaces/repo/work'
const KEYRING = {
  'secrets.protection': { status: 'os-keyring' },
  'workspace.list': {
    workspaces: [
      { id: WORK_ID, kind: 'worktree', name: 'work', path: WORK_PATH, branch: 'work', hostId: 'local' }
    ],
    truncated: false
  }
}

async function start(options: Parameters<typeof mockHost>[0] = {}) {
  const host = mockHost({ ...options, results: { ...KEYRING, ...options.results } })
  const worker = await mountWorker(main, { host })
  return { host, worker }
}

function launch(workspaceId: string | null, env: Record<string, string> = {}) {
  return {
    agent: 'claude',
    workspaceId,
    workspaceKind: workspaceId ? ('worktree' as const) : null,
    command: 'claude',
    env
  }
}

const save = (input: Partial<SaveInput>): SaveInput => ({
  key: 'GITHUB_TOKEN',
  source: 'value',
  value: 'ghp_global',
  inject: true,
  scope: 'global',
  ...input
})

test('worker: stores values in the encrypted store and metadata without them', async () => {
  const { host, worker } = await start()
  const { id } = await worker.request('vault.save', save({}))
  const data = host.data()
  assert.equal(data.secrets[`v:${id}`], 'ghp_global')
  assert.ok(!JSON.stringify(data.storage).includes('ghp_global'), 'no value in plain storage')

  const list = await worker.request('vault.list', {})
  assert.equal(list.secrets.length, 1)
  assert.equal(list.secrets[0].key, 'GITHUB_TOKEN')
  assert.ok(!JSON.stringify(list).includes('ghp_global'), 'no value in the list')
  assert.deepEqual(await worker.request('vault.reveal', { id }), { value: 'ghp_global' })
  assert.deepEqual(worker.refusals, [])
  await worker.deactivate()
})

test('worker: injects into launches, workspace secrets win, existing env is kept', async () => {
  const { worker } = await start()
  await worker.request('vault.save', save({}))
  await worker.request('vault.save', save({ value: 'ghp_work', scope: 'workspace', workspaceId: 'ws-work' }))
  await worker.request('vault.save', save({ key: 'NPM_TOKEN', value: 'npm_x', inject: false }))

  const global = await worker.hooks.fire('agent.launch.before', launch(null))
  assert.equal(global.kind, 'continue')
  if (global.kind === 'continue') assert.deepEqual(global.event.env, { GITHUB_TOKEN: 'ghp_global' })

  const work = await worker.hooks.fire('agent.launch.before', launch('ws-work'))
  if (work.kind === 'continue') assert.deepEqual(work.event.env, { GITHUB_TOKEN: 'ghp_work' })

  const preset = await worker.hooks.fire('agent.launch.before', launch(null, { GITHUB_TOKEN: 'mine' }))
  if (preset.kind === 'continue') assert.deepEqual(preset.event.env, { GITHUB_TOKEN: 'mine' })

  const records = (await worker.request('vault.audit')).records
  assert.ok(records.some((r) => r.action === 'inject' && r.keys.includes('GITHUB_TOKEN')))
  assert.ok(!JSON.stringify(records).includes('ghp_'), 'audit holds no values')
  await worker.deactivate()
})

test('worker: a slow keyring is skipped within the hook budget', async () => {
  const { worker } = await start({
    results: {
      'secrets.get': () => new Promise((resolve) => setTimeout(() => resolve({ value: 'late' }), 2500))
    }
  })
  await worker.request('vault.save', save({}))
  // The mock waits for the dangling keyring call before answering, so judge the hook by what it
  // decided: launched without the slow secret, and said why.
  const decision = await worker.hooks.fire('agent.launch.before', launch(null))
  assert.equal(decision.kind, 'continue')
  if (decision.kind === 'continue') assert.deepEqual(decision.event.env, {})
  assert.ok(worker.logs.some((line) => line.includes(`over the ${main.HOOK_BUDGET_MS} ms budget`)))
  await worker.deactivate()
})

test('worker: env references resolve from the worker environment', async () => {
  process.env.ORCA_VAULT_TEST_KEY = 'from-env'
  try {
    const { worker } = await start()
    assert.deepEqual(await worker.request('vault.verify', { ref: '${env:ORCA_VAULT_TEST_KEY}' }), {
      ok: true,
      length: 8
    })
    const missing = await worker.request('vault.verify', { ref: '${env:ORCA_VAULT_NOPE}' })
    assert.equal(missing.ok, false)
    await worker.request('vault.save', save({ key: 'API_KEY', source: 'env', ref: 'env:ORCA_VAULT_TEST_KEY' }))
    const list = await worker.request('vault.list', {})
    assert.equal(list.secrets[0].ref, '${env:ORCA_VAULT_TEST_KEY}', 'stored in canonical form')
    assert.equal(list.secrets[0].available, true)
    const decision = await worker.hooks.fire('agent.launch.before', launch(null))
    if (decision.kind === 'continue') assert.deepEqual(decision.event.env, { API_KEY: 'from-env' })
    await worker.deactivate()
  } finally {
    delete process.env.ORCA_VAULT_TEST_KEY
  }
})

test('worker: validates input and refuses duplicates', async () => {
  const { worker } = await start()
  await assert.rejects(worker.request('vault.save', save({ key: '1BAD' })), /environment variable name/)
  await assert.rejects(worker.request('vault.save', save({ value: '' })), /value is required/)
  await assert.rejects(worker.request('vault.save', save({ source: 'env', ref: 'nope' })), /\$\{env:NAME\}/)
  await assert.rejects(worker.request('vault.save', save({ scope: 'workspace' })), /open a workspace/)
  await worker.request('vault.save', save({}))
  await assert.rejects(worker.request('vault.save', save({})), /already exists/)
  // Same key in a workspace is not a duplicate.
  await worker.request('vault.save', save({ scope: 'workspace', workspaceId: 'ws-1' }))
  await worker.deactivate()
})

test('worker: editing keeps the stored value when none is given, and busts the cache', async () => {
  const { host, worker } = await start()
  const { id } = await worker.request('vault.save', save({}))
  await worker.hooks.fire('agent.launch.before', launch(null)) // warms the cache
  await worker.request('vault.save', save({ id, value: '', note: 'rotated soon' }))
  assert.equal(host.data().secrets[`v:${id}`], 'ghp_global')
  await worker.request('vault.save', save({ id, value: 'ghp_rotated' }))
  const decision = await worker.hooks.fire('agent.launch.before', launch(null))
  if (decision.kind === 'continue') assert.deepEqual(decision.event.env, { GITHUB_TOKEN: 'ghp_rotated' })
  // Switching to an env reference drops the stored value.
  await worker.request('vault.save', save({ id, source: 'env', ref: '${env:HOME}' }))
  assert.equal(host.data().secrets[`v:${id}`], undefined)
  await worker.deactivate()
})

test('worker: refuses stored values without an OS keyring', async () => {
  const { worker } = await start({ results: { 'secrets.protection': { status: 'unavailable' } } })
  await assert.rejects(worker.request('vault.save', save({})), /keyring is unavailable/)
  assert.equal((await worker.request('vault.list', {})).protection, 'unavailable')
  await worker.deactivate()
})

test('worker: hand-off writes a private file that delete removes', async () => {
  const { worker } = await start()
  const { id } = await worker.request('vault.save', save({}))
  const handoff = await worker.request('vault.handoff', { id })
  assert.ok(handoff.path.startsWith(runtimeDir))
  assert.equal(await readFile(handoff.path, 'utf8'), 'ghp_global')
  assert.equal((await stat(handoff.path)).mode & 0o777, 0o600)
  assert.match(handoff.message, /\$\(cat '/)
  assert.ok(!handoff.message.includes('ghp_global'))
  assert.equal((await worker.request('vault.list', {})).handoffs.length, 1)

  await worker.request('vault.remove', { id })
  await assert.rejects(stat(handoff.path))
  assert.equal((await worker.request('vault.list', {})).handoffs.length, 0)
  await worker.deactivate()
})

test('worker: leak guard refuses printing secrets and can be turned off', async () => {
  const { worker } = await start()
  const { id } = await worker.request('vault.save', save({}))
  const handoff = await worker.request('vault.handoff', { id })
  const tool = (input: Record<string, string>) => ({
    agent: 'claude',
    workspaceId: null,
    tool: 'Bash',
    input
  })
  const denied = await worker.hooks.fire('agent.tool.before', tool({ command: 'echo $GITHUB_TOKEN' }))
  assert.equal(denied.kind, 'deny')
  const cat = await worker.hooks.fire('agent.tool.before', tool({ command: `cat ${handoff.path}` }))
  assert.equal(cat.kind, 'deny')
  const fine = await worker.hooks.fire('agent.tool.before', tool({ command: 'git status' }))
  assert.equal(fine.kind, 'continue')
  await worker.deactivate()

  const off = await start({ settings: { leakGuard: false } })
  await off.worker.request('vault.save', save({}))
  const allowed = await off.worker.hooks.fire('agent.tool.before', tool({ command: 'printenv' }))
  assert.equal(allowed.kind, 'continue')
  await off.worker.deactivate()
})

test('worker: commands report status and clear the cache', async () => {
  const { worker } = await start()
  await worker.request('vault.save', save({}))
  await worker.hooks.fire('agent.launch.before', launch(null))
  assert.match(String(await worker.command('vault.status')), /1 secret\(s\), 1 injected.*1 cached value/)
  assert.equal(await worker.command('vault.lock'), 'Cleared 1 cached value(s) from memory.')
  assert.equal(await worker.command('vault.cleanup'), 'No expired hand-offs.')
  await worker.deactivate()
})

test('worker: a storage failure surfaces instead of half-saving', async () => {
  const { worker } = await start({
    results: {
      'storage.set': () => {
        throw hostError('action_failed', 'disk full')
      }
    }
  })
  await assert.rejects(worker.request('vault.save', save({})))
  assert.equal((await worker.request('vault.list', {})).secrets.length, 0)
  await worker.deactivate()
})

test('worker: launch hooks match workspace secrets whatever form the id takes', async () => {
  const { worker } = await start()
  await worker.request('vault.save', save({}))
  await worker.request('vault.save', save({ value: 'ghp_work', scope: 'workspace', workspaceId: WORK_ID }))
  for (const id of [WORK_ID, `3b55bc16::${WORK_PATH}`]) {
    const decision = await worker.hooks.fire('agent.launch.before', launch(id))
    if (decision.kind === 'continue') assert.deepEqual(decision.event.env, { GITHUB_TOKEN: 'ghp_work' }, id)
  }
  await worker.deactivate()
})

test('worker: the bridge serves chat agents by working directory', async () => {
  const { worker } = await start()
  await worker.request('vault.save', save({}))
  await worker.request('vault.save', save({ value: 'ghp_work', scope: 'workspace', workspaceId: WORK_ID }))
  await worker.request('vault.save', save({ key: 'OFF', value: 'nope', inject: false }))
  const status = await worker.request('vault.integration')
  assert.equal(status.listening, true)
  assert.ok(status.socketPath.startsWith(runtimeDir))

  const inWork = await request(status.socketPath, { op: 'env', cwd: `${WORK_PATH}/src`, session: 's1' })
  assert.deepEqual(inWork, { exports: { GITHUB_TOKEN: 'ghp_work' } })
  const elsewhere = await request(status.socketPath, { op: 'env', cwd: '/tmp', session: 's1' })
  assert.deepEqual(elsewhere, { exports: { GITHUB_TOKEN: 'ghp_global' } })
  const injections = (await worker.request('vault.audit')).records.filter((r) => r.action === 'inject')
  assert.equal(injections.length, 1, 'one activity line per chat session')

  const denied = await request(status.socketPath, { op: 'guard', cwd: WORK_PATH, tool: 'Bash', input: { command: 'echo $GITHUB_TOKEN' } })
  assert.match(denied.deny, /print GITHUB_TOKEN/)
  const allowed = await request(status.socketPath, { op: 'guard', cwd: WORK_PATH, tool: 'Bash', input: { command: 'ls' } })
  assert.deepEqual(allowed, { deny: null, inject: true })
  const direct = await request(status.socketPath, {
    op: 'guard',
    cwd: WORK_PATH,
    tool: 'exec',
    input: { command: `nc -U ${status.socketPath}` }
  })
  assert.match(direct.deny, /socket directly/)
  await worker.deactivate()
  assert.equal(await request(status.socketPath, { op: 'ping' }, 300), null, 'socket closed on deactivate')
})

test('worker: Devin chats get injection, logged per workspace, and know when to prefix', async () => {
  const { worker } = await start()
  const status = await worker.request('vault.integration')
  const empty = await request(status.socketPath, { op: 'guard', agent: 'devin', cwd: WORK_PATH, tool: 'exec', input: { command: 'ls' } })
  assert.deepEqual(empty, { deny: null, inject: false }, 'nothing to inject: no prefix')

  await worker.request('vault.save', save({}))
  for (let i = 0; i < 3; i++) {
    const answer = await request(status.socketPath, { op: 'env', agent: 'devin', cwd: WORK_PATH })
    assert.deepEqual(answer, { exports: { GITHUB_TOKEN: 'ghp_global' } })
  }
  const injections = (await worker.request('vault.audit')).records.filter((r) => r.action === 'inject')
  assert.equal(injections.length, 1, 'one line per workspace, not one per command')
  assert.match(injections[0].detail ?? '', /^devin chat in identity:wt2:local:work$/)

  const denied = await request(status.socketPath, { op: 'guard', agent: 'devin', cwd: WORK_PATH, tool: 'exec', input: { command: 'printenv' } })
  assert.match(denied.deny, /dumping the environment/)
  const audit = (await worker.request('vault.audit')).records
  assert.equal(audit[0].action, 'guard.deny')
  assert.equal(audit[0].detail, 'devin chat exec')
  await worker.deactivate()
  assert.equal(await request(status.socketPath, { op: 'ping' }, 300), null, 'socket closed on deactivate')
})

async function agentStatus(worker: Awaited<ReturnType<typeof start>>['worker'], agent: 'claude' | 'devin') {
  const status = await worker.request('vault.integration')
  const found = status.agents.find((entry) => entry.agent === agent)
  assert.ok(found, agent)
  return { status, agent: found }
}

test('worker: installs and removes the Claude Code hooks', async () => {
  const { worker } = await start()
  assert.equal((await agentStatus(worker, 'claude')).agent.installed, false)
  const installed = await worker.request('vault.installHooks', { agent: 'claude' })
  assert.match(installed.message, /Installed Vault hooks/)
  const { status, agent } = await agentStatus(worker, 'claude')
  assert.equal(agent.installed, true)
  assert.equal(agent.settingsPath, join(runtimeDir, 'claude', 'settings.json'))
  assert.equal((await stat(status.scriptPath)).mode & 0o777, 0o700)
  const settings = JSON.parse(await readFile(agent.settingsPath, 'utf8'))
  assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /pre-tool-use --socket/)
  assert.equal((await agentStatus(worker, 'devin')).agent.installed, false, 'agents are independent')
  assert.match((await worker.request('vault.removeHooks', { agent: 'claude' })).message, /Removed 2 Vault entries/)
  assert.equal((await agentStatus(worker, 'claude')).agent.installed, false)
  await worker.deactivate()
})

test('worker: installs and removes the Devin hooks and permission rules', async () => {
  const { worker } = await start()
  const installed = await worker.request('vault.installHooks', { agent: 'devin' })
  assert.match(installed.message, /Devin chat sessions/)
  const { agent } = await agentStatus(worker, 'devin')
  assert.equal(agent.settingsPath, join(runtimeDir, 'config', 'devin', 'config.json'))
  const settings = JSON.parse(await readFile(agent.settingsPath, 'utf8'))
  assert.equal(settings.hooks.PreToolUse[0].matcher, '^(exec|read)$')
  assert.equal(settings.permissions.allow.length, 2)
  assert.match((await worker.request('vault.removeHooks', { agent: 'devin' })).message, /Removed 3 Vault entries/)
  assert.deepEqual(JSON.parse(await readFile(agent.settingsPath, 'utf8')), {})
  await assert.rejects(worker.request('vault.installHooks', { agent: 'codex' as 'devin' }), /unknown agent/)
  await worker.deactivate()
})

test('worker: the bridge can be turned off', async () => {
  const { worker } = await start({ settings: { chatBridge: false } })
  assert.equal((await worker.request('vault.integration')).listening, false)
  await worker.deactivate()
})
