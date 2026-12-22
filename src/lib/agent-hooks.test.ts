import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  devinEnvCommand,
  devinEnvPrefix,
  hasVaultHooks,
  installHooks,
  removeHooks,
  settingsPathFor,
  shellWord,
  vaultAllowRules,
  withoutVaultHooks,
  withVaultHooks,
  type AgentSettings
} from './agent-hooks.ts'
// @ts-expect-error plain JS module without typings
import { devinEnvPrefix as hookPrefix } from '../hook/orca-vault-hook.mjs'

const PATHS = { scriptPath: '/data/orca-vault/orca-vault-hook.mjs', socketPath: '/run/user/1000/orca-vault/agent.sock' }

const USER_SETTINGS: AgentSettings = {
  model: 'opus',
  permissions: { allow: ['Bash(git status)'] },
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello' }] }],
    PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'lint.sh' }] }]
  }
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-vault-hooks-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('claude hooks: adds Vault groups next to the user’s own, idempotently', () => {
  const once = withVaultHooks('claude', USER_SETTINGS, PATHS)
  const twice = withVaultHooks('claude', once, PATHS)
  assert.deepEqual(twice, once)
  assert.equal(once.hooks?.SessionStart.length, 2)
  assert.equal(once.hooks?.PreToolUse.length, 2)
  assert.equal(once.hooks?.PreToolUse[1].matcher, 'Bash|Read')
  assert.match(once.hooks?.SessionStart[1].hooks[0].command ?? '', /orca-vault-hook\.mjs' session-start --socket '/)
  assert.equal(once.model, 'opus')
  assert.ok(hasVaultHooks(once))
  assert.ok(!hasVaultHooks(USER_SETTINGS))
})

test('claude hooks: removal restores the user’s settings exactly', () => {
  const { settings, removed } = withoutVaultHooks(withVaultHooks('claude', USER_SETTINGS, PATHS))
  assert.equal(removed, 2)
  assert.deepEqual(settings, USER_SETTINGS)
  const bare = withoutVaultHooks(withVaultHooks('claude', {}, PATHS))
  assert.deepEqual(bare.settings, {}, 'an emptied hooks object is dropped')
})

test('claude hooks: install copies the script, backs up and writes settings', () =>
  withDir(async (dir) => {
    const settingsPath = join(dir, '.claude', 'settings.json')
    const source = join(dir, 'source.mjs')
    await writeFile(source, '// hook')
    const paths = { scriptPath: join(dir, 'share', 'orca-vault', 'orca-vault-hook.mjs'), socketPath: PATHS.socketPath }

    // First install: no settings file yet, so no backup.
    const first = await installHooks({ agent: 'claude', settingsPath, scriptSource: source, paths, now: () => 1 })
    assert.equal(first.backup, null)
    assert.equal(await readFile(paths.scriptPath, 'utf8'), '// hook')
    assert.equal((await stat(paths.scriptPath)).mode & 0o777, 0o700)
    assert.ok(hasVaultHooks(JSON.parse(await readFile(settingsPath, 'utf8'))))

    const second = await installHooks({ agent: 'claude', settingsPath, scriptSource: source, paths, now: () => 2 })
    assert.ok(second.backup?.endsWith('.orca-vault-backup-2'))

    const removed = await removeHooks({ settingsPath, now: () => 3 })
    assert.equal(removed.removed, 2)
    assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {})
    assert.deepEqual(await removeHooks({ settingsPath }), { removed: 0, backup: null })
  }))

test('claude hooks: refuses to rewrite a settings file that is not valid JSON', () =>
  withDir(async (dir) => {
    const settingsPath = join(dir, 'settings.json')
    await writeFile(settingsPath, '{ "model": "opus", // comment\n}')
    const source = join(dir, 'source.mjs')
    await writeFile(source, '// hook')
    await assert.rejects(
      installHooks({ agent: 'claude', settingsPath, scriptSource: source, paths: { ...PATHS, scriptPath: join(dir, 'hook.mjs') } })
    )
    assert.equal(await readFile(settingsPath, 'utf8'), '{ "model": "opus", // comment\n}')
    assert.deepEqual((await readdir(dir)).sort(), ['settings.json', 'source.mjs'], 'nothing else written')
  }))

const DEVIN_USER: AgentSettings = {
  version: 1,
  permissions: { allow: ['Exec(ls)', 'Exec(git status)'], deny: ['Exec(rm -rf)'] },
  hooks: { PreToolUse: [{ matcher: '^edit$', hooks: [{ type: 'command', command: 'fmt.sh' }] }] }
}

test('devin hooks: one guard hook plus two exact permission rules, idempotently', () => {
  const once = withVaultHooks('devin', DEVIN_USER, PATHS)
  assert.deepEqual(withVaultHooks('devin', once, PATHS), once)
  assert.equal(once.hooks?.PreToolUse.length, 2)
  assert.equal(once.hooks?.PreToolUse[1].matcher, '^(exec|read)$')
  assert.equal(once.hooks?.SessionStart, undefined, 'Devin has no env file to fill')
  assert.deepEqual(once.permissions, {
    allow: ['Exec(ls)', 'Exec(git status)', ...vaultAllowRules('devin', PATHS)],
    deny: ['Exec(rm -rf)']
  })
  assert.deepEqual(vaultAllowRules('devin', PATHS), [
    'Exec(eval "$(node /data/orca-vault/orca-vault-hook.mjs env --agent devin --socket /run/user/1000/orca-vault/agent.sock)")',
    'Exec(node /data/orca-vault/orca-vault-hook.mjs env --agent devin --socket /run/user/1000/orca-vault/agent.sock)'
  ])
  assert.deepEqual(vaultAllowRules('claude', PATHS), [])
})

test('devin hooks: removal restores the user’s config exactly', () => {
  const { settings, removed } = withoutVaultHooks(withVaultHooks('devin', DEVIN_USER, PATHS))
  assert.equal(removed, 3)
  assert.deepEqual(settings, DEVIN_USER)
  assert.deepEqual(withoutVaultHooks(withVaultHooks('devin', {}, PATHS)).settings, {})
})

test('devin hooks: the rule text and the hook script’s prefix are the same string', () => {
  for (const paths of [PATHS, { scriptPath: "/home/a b/it's/orca-vault-hook.mjs", socketPath: '/run/x y/agent.sock' }]) {
    assert.equal(hookPrefix(paths.scriptPath, paths.socketPath), devinEnvPrefix(paths))
    assert.ok(devinEnvPrefix(paths).includes(devinEnvCommand(paths)))
  }
  assert.equal(shellWord('/plain/path.mjs'), '/plain/path.mjs')
  assert.equal(shellWord('/with space'), "'/with space'")
})

test('agent hooks: each agent has its own settings file', () => {
  const env = { CLAUDE_CONFIG_DIR: '/c', XDG_CONFIG_HOME: '/x' }
  assert.equal(settingsPathFor('claude', env), '/c/settings.json')
  assert.equal(settingsPathFor('devin', env), '/x/devin/config.json')
})

test('devin hooks: install writes the config; remove takes only Vault’s entries back', () =>
  withDir(async (dir) => {
    const settingsPath = join(dir, 'devin', 'config.json')
    const source = join(dir, 'source.mjs')
    await writeFile(source, '// hook')
    const paths = { scriptPath: join(dir, 'share', 'orca-vault-hook.mjs'), socketPath: PATHS.socketPath }
    await installHooks({ agent: 'devin', settingsPath, scriptSource: source, paths })
    await installHooks({ agent: 'devin', settingsPath, scriptSource: source, paths })
    const written = JSON.parse(await readFile(settingsPath, 'utf8'))
    assert.equal(written.permissions.allow.length, 2, 'reinstall does not duplicate rules')
    assert.equal((await removeHooks({ settingsPath })).removed, 3)
    assert.deepEqual(JSON.parse(await readFile(settingsPath, 'utf8')), {})
  }))
