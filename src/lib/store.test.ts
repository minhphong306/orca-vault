import { assert, test } from 'orca/testing'
import type { StorageApi } from 'orca/host'
import { migrate, SECRETS_KEY, type SecretEntry, SecretStore } from './store.ts'

function memoryStorage(initial: Record<string, unknown> = {}, delayMs = 0): StorageApi & { data: Record<string, unknown>; writes: number } {
  const storage = {
    data: { ...initial },
    writes: 0,
    async get(key: string) {
      return (storage.data[key] ?? null) as never
    },
    async set(key: string, value: unknown) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
      storage.writes++
      storage.data[key] = structuredClone(value)
    },
    async delete(key: string) {
      delete storage.data[key]
    },
    async keys() {
      return Object.keys(storage.data)
    },
    onDidChange() {
      return { dispose() {} }
    }
  }
  return storage
}

function secret(id: string, key: string, patch: Partial<SecretEntry> = {}): SecretEntry {
  return { id, key, source: 'value', inject: true, scope: 'global', createdAt: 1, updatedAt: 1, ...patch }
}

test('store: workspace secrets override global ones with the same key', async () => {
  const storage = memoryStorage({
    [SECRETS_KEY]: {
      schemaVersion: 1,
      secrets: [
        secret('g', 'GITHUB_TOKEN'),
        secret('w', 'GITHUB_TOKEN', { scope: 'workspace', workspaceId: 'ws-1' }),
        secret('n', 'NPM_TOKEN', { inject: false })
      ]
    }
  })
  const store = new SecretStore(storage)
  await store.ready()
  assert.deepEqual(store.injectable(null).map((e) => e.id), ['g'])
  assert.deepEqual(store.injectable('ws-1').map((e) => e.id), ['w'])
  assert.deepEqual(store.injectable('ws-2').map((e) => e.id), ['g'])
})

test('store: concurrent mutations never lose each other', async () => {
  const storage = memoryStorage({}, 5)
  const store = new SecretStore(storage)
  await Promise.all(
    Array.from({ length: 10 }, (_, i) =>
      store.mutate((draft) => {
        draft.set(`id${i}`, secret(`id${i}`, `KEY_${i}`))
      })
    )
  )
  assert.equal(store.all().length, 10)
  const persisted = storage.data[SECRETS_KEY] as { secrets: unknown[] }
  assert.equal(persisted.secrets.length, 10)
})

test('store: a failed write leaves memory unchanged', async () => {
  const storage = memoryStorage()
  const store = new SecretStore(storage)
  await store.mutate((draft) => void draft.set('a', secret('a', 'A')))
  storage.set = async () => {
    throw new Error('disk full')
  }
  await assert.rejects(store.mutate((draft) => void draft.set('b', secret('b', 'B'))), /disk full/)
  assert.deepEqual(store.all().map((e) => e.id), ['a'])
})

test('store: migrate drops broken records instead of failing', () => {
  assert.deepEqual(migrate(null), [])
  assert.deepEqual(migrate({ secrets: 'nope' }), [])
  const kept = migrate({ secrets: [secret('a', 'A'), { id: 1 }, null, { ...secret('b', 'B'), source: 'ftp' }] })
  assert.deepEqual(kept.map((e) => e.id), ['a'])
})
