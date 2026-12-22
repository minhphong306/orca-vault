import { chmod, lstat, mkdir, readdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import type { StorageApi } from 'orca/host'
import type { HandoffView } from '../protocol.ts'
import { Mutex } from './mutex.ts'

export const HANDOFFS_KEY = 'vault.handoffs'
export const HANDOFF_SUFFIX = '.secret'
/** setTimeout's ceiling; later expiries are re-armed when this one fires. */
const MAX_TIMER_MS = 2_147_483_647

export type HandoffRecord = HandoffView

function isRecord(value: unknown): value is HandoffRecord {
  if (!value || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.id === 'string' &&
    typeof record.path === 'string' &&
    typeof record.key === 'string' &&
    typeof record.expiresAt === 'number'
  )
}

/** Quotes a string for a POSIX shell. */
export function shellQuote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

export function handoffMessage(key: string, path: string, expiresAt: number, now: number): string {
  const minutes = Math.max(1, Math.round((expiresAt - now) / 60_000))
  const lifetime = minutes >= 120 ? `${Math.round(minutes / 60)} hours` : `${minutes} minutes`
  return [
    `The ${key} secret is in a private file that expires in about ${lifetime}.`,
    'Use it without printing it, by substituting it into the command that needs it, for example:',
    `  ${key}="$(cat ${shellQuote(path)})" <command that needs ${key}>`,
    'Never cat, echo or print the file or the variable, and never write the value into files or this chat.'
  ].join('\n')
}

/**
 * Private hand-off files: one 0600 file per hand-off in a 0700 directory, removed when it expires
 * (one timer armed for the soonest expiry, no polling), when revoked, or when its secret is deleted.
 */
export class HandoffManager {
  private records: HandoffRecord[] = []
  private loading: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private readonly mutex = new Mutex()

  constructor(
    private readonly storage: StorageApi,
    readonly dir: string,
    private readonly onChange: () => void,
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now
  ) {}

  ready(): Promise<void> {
    if (!this.loading) {
      this.loading = this.storage.get(HANDOFFS_KEY).then(
        (raw) => {
          this.records = Array.isArray(raw) ? raw.filter(isRecord) : []
        },
        (error: unknown) => {
          this.loading = null
          throw error
        }
      )
    }
    return this.loading
  }

  list(): HandoffRecord[] {
    return this.records.slice()
  }

  /** Paths of live hand-off files, for the leak guard. */
  activePaths(): string[] {
    const now = this.now()
    return this.records.filter((record) => record.expiresAt > now).map((record) => record.path)
  }

  async create(secret: { id: string; key: string }, value: string, ttlMs: number): Promise<HandoffRecord> {
    await this.ready()
    return this.mutex.run(async () => {
      await this.ensureDir()
      const id = randomBytes(8).toString('hex')
      const path = join(this.dir, `${secret.key}-${id}${HANDOFF_SUFFIX}`)
      // `wx`: never follow or overwrite something already at the path.
      await writeFile(path, value, { mode: 0o600, flag: 'wx' })
      const createdAt = this.now()
      const record: HandoffRecord = {
        id,
        secretId: secret.id,
        key: secret.key,
        path,
        createdAt,
        expiresAt: createdAt + ttlMs
      }
      await this.persist([...this.records, record])
      return record
    })
  }

  async revoke(id: string): Promise<boolean> {
    return this.removeWhere((record) => record.id === id)
  }

  async revokeForSecret(secretId: string): Promise<number> {
    const before = this.records.length
    await this.removeWhere((record) => record.secretId === secretId)
    return before - this.records.length
  }

  /** Removes expired hand-offs; with `orphans`, also files in the directory nothing tracks. */
  async sweep(options: { orphans?: boolean } = {}): Promise<number> {
    await this.ready()
    const now = this.now()
    let removed = 0
    await this.mutex.run(async () => {
      const keep: HandoffRecord[] = []
      for (const record of this.records) {
        if (record.expiresAt > now) {
          keep.push(record)
        } else {
          await this.unlinkQuietly(record.path)
          removed++
        }
      }
      if (options.orphans) {
        const tracked = new Set(keep.map((record) => record.path))
        let names: string[] = []
        try {
          names = await readdir(this.dir)
        } catch {
          // No directory yet: nothing to sweep.
        }
        for (const name of names) {
          const path = join(this.dir, name)
          if (name.endsWith(HANDOFF_SUFFIX) && !tracked.has(path)) {
            await this.unlinkQuietly(path)
            removed++
          }
        }
      }
      if (keep.length !== this.records.length) await this.persist(keep)
      else this.arm()
    })
    return removed
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
  }

  private async removeWhere(match: (record: HandoffRecord) => boolean): Promise<boolean> {
    await this.ready()
    return this.mutex.run(async () => {
      const doomed = this.records.filter(match)
      if (!doomed.length) return false
      for (const record of doomed) await this.unlinkQuietly(record.path)
      await this.persist(this.records.filter((record) => !match(record)))
      return true
    })
  }

  private async persist(next: HandoffRecord[]): Promise<void> {
    await this.storage.set(HANDOFFS_KEY, next)
    this.records = next
    this.arm()
    this.onChange()
  }

  /** One timer for the soonest expiry. */
  private arm(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    if (!this.records.length) return
    const soonest = Math.min(...this.records.map((record) => record.expiresAt))
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, soonest - this.now()) + 50)
    this.timer = setTimeout(() => {
      this.timer = null
      this.sweep().catch((error: unknown) => this.log(`hand-off sweep failed: ${String(error)}`))
    }, delay)
    // Never keep the worker alive just to delete a file; the startup sweep catches up.
    this.timer.unref?.()
  }

  /** Creates the directory 0700, refusing a symlink or a directory someone else owns. */
  private async ensureDir(): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const info = await lstat(this.dir)
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`hand-off directory ${this.dir} is not a plain directory`)
    }
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
    if (uid !== undefined && info.uid !== uid) {
      throw new Error(`hand-off directory ${this.dir} belongs to another user`)
    }
    if ((info.mode & 0o777) !== 0o700) await chmod(this.dir, 0o700)
  }

  private async unlinkQuietly(path: string): Promise<boolean> {
    try {
      await unlink(path)
      return true
    } catch {
      return false
    }
  }
}
