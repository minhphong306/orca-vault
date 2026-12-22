import type { StorageApi } from 'orca/host'
import type { AuditAction, AuditRecord } from '../protocol.ts'

export const AUDIT_KEY = 'vault.audit'
export const AUDIT_LIMIT = 200
const FLUSH_DELAY_MS = 1000

/**
 * A ring buffer of what happened to which secret (never a value). Recording is synchronous and
 * free on the hot path; storage writes are batched into one per second at most.
 */
export class AuditLog {
  private records: AuditRecord[] = []
  private loading: Promise<void> | null = null
  private timer: ReturnType<typeof setTimeout> | null = null
  private flushing: Promise<void> = Promise.resolve()

  constructor(
    private readonly storage: StorageApi,
    private readonly onChange: () => void,
    private readonly log: (message: string) => void,
    private readonly now: () => number = Date.now
  ) {}

  ready(): Promise<void> {
    if (!this.loading) {
      this.loading = this.storage.get(AUDIT_KEY).then(
        (raw) => {
          const stored = Array.isArray(raw) ? (raw as AuditRecord[]) : []
          // Anything recorded before the load finished goes after what was stored.
          this.records = [...stored, ...this.records].slice(-AUDIT_LIMIT)
        },
        () => {
          this.loading = null
        }
      )
    }
    return this.loading
  }

  record(action: AuditAction, keys: string[], detail?: string): void {
    const entry: AuditRecord = { at: this.now(), action, keys }
    if (detail) entry.detail = detail
    this.records.push(entry)
    if (this.records.length > AUDIT_LIMIT) this.records.splice(0, this.records.length - AUDIT_LIMIT)
    this.schedule()
  }

  async list(): Promise<AuditRecord[]> {
    await this.ready()
    return this.records.slice().reverse()
  }

  async clear(): Promise<void> {
    await this.ready()
    this.records = []
    await this.flush()
  }

  /** Writes pending records now; awaited on deactivate. */
  flush(): Promise<void> {
    if (this.timer) clearTimeout(this.timer)
    this.timer = null
    this.flushing = this.flushing
      .then(() => this.ready())
      .then(() => this.storage.set(AUDIT_KEY, this.records))
      .then(() => this.onChange())
      .catch((error: unknown) => this.log(`audit flush failed: ${String(error)}`))
    return this.flushing
  }

  private schedule(): void {
    if (this.timer) return
    this.timer = setTimeout(() => {
      this.timer = null
      void this.flush()
    }, FLUSH_DELAY_MS)
    this.timer.unref?.()
  }
}
