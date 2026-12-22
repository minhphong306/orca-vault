import type { StorageApi } from 'orca/host'
import type { SecretScope, SecretSource } from '../protocol.ts'
import { Mutex } from './mutex.ts'

/** A secret's persisted metadata. The value itself lives in the encrypted secrets store. */
export type SecretEntry = {
  id: string
  key: string
  source: SecretSource
  ref?: string
  inject: boolean
  scope: SecretScope
  workspaceId?: string
  note?: string
  createdAt: number
  updatedAt: number
}

export const SECRETS_KEY = 'vault.secrets'
export const SCHEMA_VERSION = 1

type Persisted = { schemaVersion: number; secrets: SecretEntry[] }

function isEntry(value: unknown): value is SecretEntry {
  if (!value || typeof value !== 'object') return false
  const entry = value as Record<string, unknown>
  return (
    typeof entry.id === 'string' &&
    typeof entry.key === 'string' &&
    (entry.source === 'value' || entry.source === 'env') &&
    (entry.scope === 'global' || entry.scope === 'workspace')
  )
}

/** Reads any shape this plugin ever wrote; unknown or broken records are dropped, not fatal. */
export function migrate(raw: unknown): SecretEntry[] {
  if (!raw || typeof raw !== 'object') return []
  const persisted = raw as Partial<Persisted>
  const list = Array.isArray(persisted.secrets) ? persisted.secrets : []
  return list.filter(isEntry).map((entry) => ({ ...entry, inject: Boolean(entry.inject) }))
}

/**
 * The secret index, held in memory and written through to `orca.storage` on every change.
 *
 * Reads are synchronous after `ready()`, so the launch hook never waits on storage. Writes are
 * serialized by a mutex and only replace the in-memory copy once storage accepted them.
 */
export class SecretStore {
  private entries = new Map<string, SecretEntry>()
  private loading: Promise<void> | null = null
  private readonly mutex = new Mutex()
  private readonly listeners = new Set<() => void>()
  /** Effective entries per workspace (`''` = no workspace); rebuilt lazily after a change. */
  private effectiveCache = new Map<string, Map<string, SecretEntry>>()

  constructor(private readonly storage: StorageApi) {}

  ready(): Promise<void> {
    if (!this.loading) {
      this.loading = this.storage.get(SECRETS_KEY).then(
        (raw) => {
          this.entries = new Map(migrate(raw).map((entry) => [entry.id, entry]))
          this.changed()
        },
        (error: unknown) => {
          // Let the next call try again instead of serving an empty vault forever.
          this.loading = null
          throw error
        }
      )
    }
    return this.loading
  }

  all(): SecretEntry[] {
    return [...this.entries.values()]
  }

  get(id: string): SecretEntry | undefined {
    return this.entries.get(id)
  }

  /** The secret named `key` in exactly this scope (`workspaceId` undefined = global). */
  findExact(key: string, workspaceId: string | undefined): SecretEntry | undefined {
    for (const entry of this.entries.values()) {
      if (entry.key !== key) continue
      if (workspaceId === undefined ? entry.scope === 'global' : entry.workspaceId === workspaceId) {
        return entry
      }
    }
    return undefined
  }

  /**
   * What applies in a workspace, by key: global secrets, overridden key by key by the workspace's
   * own. Cached until the next change, so the launch hook does no filtering.
   */
  effective(workspaceId: string | null | undefined): Map<string, SecretEntry> {
    const cacheKey = workspaceId ?? ''
    let result = this.effectiveCache.get(cacheKey)
    if (!result) {
      result = new Map()
      for (const entry of this.entries.values()) {
        if (entry.scope === 'global' && !result.has(entry.key)) result.set(entry.key, entry)
      }
      if (workspaceId) {
        for (const entry of this.entries.values()) {
          if (entry.scope === 'workspace' && entry.workspaceId === workspaceId) {
            result.set(entry.key, entry)
          }
        }
      }
      this.effectiveCache.set(cacheKey, result)
    }
    return result
  }

  /** Secrets to inject into an agent launched in `workspaceId`. */
  injectable(workspaceId: string | null | undefined): SecretEntry[] {
    return [...this.effective(workspaceId).values()].filter((entry) => entry.inject)
  }

  /**
   * Applies `change` to a copy of the index, persists it, then swaps it in. `change` may run side
   * effects (such as writing the keyring) before returning; they happen under the same lock.
   */
  async mutate<T>(change: (draft: Map<string, SecretEntry>) => Promise<T> | T): Promise<T> {
    await this.ready()
    return this.mutex.run(async () => {
      const draft = new Map(this.entries)
      const result = await change(draft)
      const persisted: Persisted = { schemaVersion: SCHEMA_VERSION, secrets: [...draft.values()] }
      await this.storage.set(SECRETS_KEY, persisted as unknown as Parameters<StorageApi['set']>[1])
      this.entries = draft
      this.changed()
      return result
    })
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private changed(): void {
    this.effectiveCache.clear()
    for (const listener of this.listeners) listener()
  }
}
