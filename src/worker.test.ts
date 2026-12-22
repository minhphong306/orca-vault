// Runs src/worker.ts's activate(orca) over Orca's mock host: requests, hooks and commands go
// through the same checks Orca applies.
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, assert, beforeEach, hostError, mockHost, mountWorker, test } from 'orca/testing'
import type { SaveInput } from './protocol.ts'
import * as main from './worker.ts'

let runtimeDir = ''
const savedRuntimeDir = process.env.XDG_RUNTIME_DIR

beforeEach(async () => {
  runtimeDir = await mkdtemp(join(tmpdir(), 'orca-vault-worker-'))
  process.env.XDG_RUNTIME_DIR = runtimeDir
})

afterEach(async () => {
  if (savedRuntimeDir === undefined) delete process.env.XDG_RUNTIME_DIR
  else process.env.XDG_RUNTIME_DIR = savedRuntimeDir
  await rm(runtimeDir, { recursive: true, force: true })
})

const KEYRING = { 'secrets.protection': { status: 'os-keyring' } }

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
