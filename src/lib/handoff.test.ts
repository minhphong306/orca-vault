import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import type { StorageApi } from 'orca/host'
import { HANDOFF_SUFFIX, HandoffManager, handoffMessage, shellQuote } from './handoff.ts'

function memoryStorage(): StorageApi {
  const data: Record<string, unknown> = {}
  return {
    async get(key) {
      return (data[key] ?? null) as never
    },
    async set(key, value) {
      data[key] = value
    },
    async delete(key) {
      delete data[key]
    },
    async keys() {
      return Object.keys(data)
    },
    onDidChange() {
      return { dispose() {} }
    }
  }
}

async function withDir(run: (dir: string) => Promise<void>): Promise<void> {
  const base = await mkdtemp(join(tmpdir(), 'orca-vault-test-'))
  try {
    await run(join(base, 'handoffs'))
  } finally {
    await rm(base, { recursive: true, force: true })
  }
}

test('handoff: writes a 0600 file in a 0700 directory', () =>
  withDir(async (dir) => {
    const manager = new HandoffManager(memoryStorage(), dir, () => {}, () => {})
    const record = await manager.create({ id: 's1', key: 'TOKEN' }, 'hunter2', 60_000)
    assert.equal(await readFile(record.path, 'utf8'), 'hunter2')
    assert.equal((await stat(record.path)).mode & 0o777, 0o600)
    assert.equal((await stat(dir)).mode & 0o777, 0o700)
    assert.ok(record.path.endsWith(HANDOFF_SUFFIX))
    manager.dispose()
  }))

test('handoff: revoke and revokeForSecret delete the files', () =>
  withDir(async (dir) => {
    const manager = new HandoffManager(memoryStorage(), dir, () => {}, () => {})
    const a = await manager.create({ id: 's1', key: 'A' }, 'a', 60_000)
    const b = await manager.create({ id: 's2', key: 'B' }, 'b', 60_000)
    const c = await manager.create({ id: 's2', key: 'B' }, 'b', 60_000)
    assert.equal(await manager.revoke(a.id), true)
    assert.equal(await manager.revokeForSecret('s2'), 2)
    for (const path of [a.path, b.path, c.path]) await assert.rejects(stat(path))
    assert.deepEqual(manager.list(), [])
    manager.dispose()
  }))

test('handoff: sweep removes expired and orphaned files only', () =>
  withDir(async (dir) => {
    let now = 1_000_000
    const manager = new HandoffManager(memoryStorage(), dir, () => {}, () => {}, () => now)
    const short = await manager.create({ id: 's1', key: 'A' }, 'a', 1000)
    const long = await manager.create({ id: 's2', key: 'B' }, 'b', 60_000)
    const orphan = join(dir, `X-deadbeef${HANDOFF_SUFFIX}`)
    const unrelated = join(dir, 'notes.txt')
    await writeFile(orphan, 'x')
    await writeFile(unrelated, 'keep')
    now += 5000
    assert.equal(await manager.sweep({ orphans: true }), 2)
    await assert.rejects(stat(short.path))
    await assert.rejects(stat(orphan))
    await stat(long.path)
    await stat(unrelated)
    assert.deepEqual(manager.list().map((r) => r.id), [long.id])
    manager.dispose()
  }))

test('handoff: the expiry timer deletes the file without a sweep call', () =>
  withDir(async (dir) => {
    const manager = new HandoffManager(memoryStorage(), dir, () => {}, () => {})
    const record = await manager.create({ id: 's1', key: 'A' }, 'a', 30)
    await new Promise((r) => setTimeout(r, 200))
    await assert.rejects(stat(record.path))
    assert.deepEqual(manager.list(), [])
    manager.dispose()
  }))

test('handoff: the message substitutes the file and never prints it', () => {
  const message = handoffMessage('TOKEN', "/tmp/it's here/T.secret", 3_600_000, 0)
  assert.match(message, /TOKEN="\$\(cat '\/tmp\/it'\\''s here\/T\.secret'\)"/)
  assert.match(message, /about 60 minutes/)
  assert.equal(shellQuote("a'b"), `'a'\\''b'`)
})
