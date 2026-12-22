import { assert, test } from 'orca/testing'
import { envProvider, type Provider, Resolver } from './resolver.ts'
import type { SecretEntry } from './store.ts'

function entry(patch: Partial<SecretEntry> = {}): SecretEntry {
  return { id: 'a', key: 'TOKEN', source: 'value', inject: true, scope: 'global', createdAt: 1, updatedAt: 1, ...patch }
}

function countingProvider(delayMs = 0): Provider & { calls: number } {
  const provider = {
    source: 'value' as const,
    cacheable: true,
    calls: 0,
    async resolve(e: SecretEntry) {
      provider.calls++
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs))
      return `value-${e.updatedAt}`
    }
  }
  return provider
}

test('resolver: caches within the TTL and expires after it', async () => {
  let now = 0
  const provider = countingProvider()
  const resolver = new Resolver([provider], () => 1000, () => now)
  assert.equal(await resolver.resolve(entry()), 'value-1')
  assert.equal(await resolver.resolve(entry()), 'value-1')
  assert.equal(provider.calls, 1)
  now = 1500
  await resolver.resolve(entry())
  assert.equal(provider.calls, 2)
})

test('resolver: an edit (new updatedAt) never serves the old value', async () => {
  const provider = countingProvider()
  const resolver = new Resolver([provider], () => 60_000)
  assert.equal(await resolver.resolve(entry()), 'value-1')
  assert.equal(await resolver.resolve(entry({ updatedAt: 2 })), 'value-2')
})

test('resolver: concurrent resolves share one provider call', async () => {
  const provider = countingProvider(20)
  const resolver = new Resolver([provider], () => 0)
  const values = await Promise.all([1, 2, 3, 4].map(() => resolver.resolve(entry())))
  assert.deepEqual(values, ['value-1', 'value-1', 'value-1', 'value-1'])
  assert.equal(provider.calls, 1)
  assert.equal(resolver.size, 0, 'TTL 0 keeps nothing')
})

test('resolver: sweep and forget drop plaintext', async () => {
  let now = 0
  const resolver = new Resolver([countingProvider()], () => 1000, () => now)
  await resolver.resolve(entry())
  assert.equal(resolver.size, 1)
  now = 2000
  resolver.sweep()
  assert.equal(resolver.size, 0)
  await resolver.resolve(entry())
  resolver.forget()
  assert.equal(resolver.size, 0)
})

test('resolver: env provider reads the environment and is never cached', async () => {
  const env: Record<string, string> = { MY_KEY: 'one' }
  const resolver = new Resolver([envProvider(env)], () => 60_000)
  const e = entry({ source: 'env', ref: '${env:MY_KEY}' })
  assert.equal(await resolver.resolve(e), 'one')
  env.MY_KEY = 'two'
  assert.equal(await resolver.resolve(e), 'two')
  delete env.MY_KEY
  await assert.rejects(resolver.resolve(e), /MY_KEY is not set/)
})
