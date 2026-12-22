import type { SecretsApi } from 'orca/host'
import type { SecretSource } from '../protocol.ts'
import type { SecretEntry } from './store.ts'
import { parseEnvRef } from './validate.ts'

/** Where a stored value lives in the plugin's encrypted secrets store. */
export function valueKey(id: string): string {
  return `v:${id}`
}

/** Turns a secret's metadata into its value. Add a backend by adding a provider. */
export type Provider = {
  source: SecretSource
  /** Whether values may sit in the in-memory cache. Cheap local providers say no. */
  cacheable: boolean
  resolve(entry: SecretEntry): Promise<string>
}

export function storedProvider(secrets: SecretsApi): Provider {
  return {
    source: 'value',
    cacheable: true,
    async resolve(entry) {
      const value = await secrets.get(valueKey(entry.id))
      if (value === null || value === '') throw new Error(`no stored value for ${entry.key}`)
      return value
    }
  }
}

export function resolveEnvRef(ref: string, env: NodeJS.ProcessEnv = process.env): string {
  const name = parseEnvRef(ref)
  if (!name) throw new Error('unsupported reference; use ${env:NAME}')
  const value = env[name]
  if (value === undefined || value === '') throw new Error(`environment variable ${name} is not set`)
  return value
}

export function envProvider(env: NodeJS.ProcessEnv = process.env): Provider {
  return {
    source: 'env',
    // A process.env read costs nothing; caching it would only keep a copy around longer.
    cacheable: false,
    async resolve(entry) {
      if (!entry.ref) throw new Error(`no reference stored for ${entry.key}`)
      return resolveEnvRef(entry.ref, env)
    }
  }
}

type CacheSlot = { value: string; at: number; version: number }

/**
 * Resolves secrets with a short in-memory cache and in-flight de-duplication: several agents
 * launching at once share one keyring read per secret. A cached value is keyed by the entry's
 * `updatedAt`, so an edit can never serve the old value.
 */
export class Resolver {
  private readonly providers = new Map<SecretSource, Provider>()
  private readonly cache = new Map<string, CacheSlot>()
  private readonly inflight = new Map<string, Promise<string>>()

  constructor(
    providers: Provider[],
    private readonly ttlMs: () => number,
    private readonly now: () => number = Date.now
  ) {
    for (const provider of providers) this.providers.set(provider.source, provider)
  }

  resolve(entry: SecretEntry): Promise<string> {
    const provider = this.providers.get(entry.source)
    if (!provider) return Promise.reject(new Error(`no provider for source ${entry.source}`))

    const ttl = provider.cacheable ? this.ttlMs() : 0
    if (ttl > 0) {
      const slot = this.cache.get(entry.id)
      if (slot && slot.version === entry.updatedAt && this.now() - slot.at < ttl) {
        return Promise.resolve(slot.value)
      }
    }

    const flightKey = `${entry.id}@${entry.updatedAt}`
    const pending = this.inflight.get(flightKey)
    if (pending) return pending

    const started = provider
      .resolve(entry)
      .then((value) => {
        if (ttl > 0) this.cache.set(entry.id, { value, at: this.now(), version: entry.updatedAt })
        return value
      })
      .finally(() => this.inflight.delete(flightKey))
    this.inflight.set(flightKey, started)
    return started
  }

  /** Drops one cached value, or all of them. */
  forget(id?: string): void {
    if (id === undefined) this.cache.clear()
    else this.cache.delete(id)
  }

  /** Drops values older than the TTL; called on a timer so plaintext does not linger. */
  sweep(): void {
    const ttl = this.ttlMs()
    const now = this.now()
    for (const [id, slot] of this.cache) {
      if (ttl <= 0 || now - slot.at >= ttl) this.cache.delete(id)
    }
  }

  get size(): number {
    return this.cache.size
  }
}
