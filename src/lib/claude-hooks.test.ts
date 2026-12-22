import { mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import {
  hasVaultHooks,
  installHooks,
  removeHooks,
  withoutVaultHooks,
  withVaultHooks,
  type ClaudeSettings
} from './claude-hooks.ts'

const PATHS = { scriptPath: '/data/orca-vault/orca-vault-hook.mjs', socketPath: '/run/user/1000/orca-vault/agent.sock' }

const USER_SETTINGS: ClaudeSettings = {
  model: 'opus',
  permissions: { allow: ['Bash(git status)'] },
  hooks: {
    SessionStart: [{ hooks: [{ type: 'command', command: 'echo hello' }] }],
    PreToolUse: [{ matcher: 'Edit', hooks: [{ type: 'command', command: 'lint.sh' }] }]
  }
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'orca-vault-claude-'))
  try {
    await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('claude hooks: adds Vault groups next to the user’s own, idempotently', () => {
  const once = withVaultHooks(USER_SETTINGS, PATHS)
  const twice = withVaultHooks(once, PATHS)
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
  const { settings, removed } = withoutVaultHooks(withVaultHooks(USER_SETTINGS, PATHS))
  assert.equal(removed, 2)
  assert.deepEqual(settings, USER_SETTINGS)
  const bare = withoutVaultHooks(withVaultHooks({}, PATHS))
  assert.deepEqual(bare.settings, {}, 'an emptied hooks object is dropped')
})

test('claude hooks: install copies the script, backs up and writes settings', () =>
  withDir(async (dir) => {
    const settingsPath = join(dir, '.claude', 'settings.json')
    const source = join(dir, 'source.mjs')
    await writeFile(source, '// hook')
    const paths = { scriptPath: join(dir, 'share', 'orca-vault', 'orca-vault-hook.mjs'), socketPath: PATHS.socketPath }

    // First install: no settings file yet, so no backup.
    const first = await installHooks({ settingsPath, scriptSource: source, paths, now: () => 1 })
    assert.equal(first.backup, null)
    assert.equal(await readFile(paths.scriptPath, 'utf8'), '// hook')
    assert.equal((await stat(paths.scriptPath)).mode & 0o777, 0o700)
    assert.ok(hasVaultHooks(JSON.parse(await readFile(settingsPath, 'utf8'))))

    const second = await installHooks({ settingsPath, scriptSource: source, paths, now: () => 2 })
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
      installHooks({ settingsPath, scriptSource: source, paths: { ...PATHS, scriptPath: join(dir, 'hook.mjs') } })
    )
    assert.equal(await readFile(settingsPath, 'utf8'), '{ "model": "opus", // comment\n}')
    assert.deepEqual((await readdir(dir)).sort(), ['settings.json', 'source.mjs'], 'nothing else written')
  }))
