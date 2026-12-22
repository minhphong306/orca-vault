/**
 * Orca names one workspace several ways: panels and `workspace.list` say
 * `identity:wt2:local:<uuid>`, while launch hooks may say `<repoId>::<path>`, and a chat session
 * only knows its working directory. This index maps all of them to the `workspace.list` id, which
 * is what secrets store.
 */

export type WorkspaceRow = { id: string; path: string }

const TTL_MS = 30_000
/** A path matching nothing triggers at most one early refresh per this interval. */
const MISS_REFRESH_MS = 5_000

function trimSlash(path: string): string {
  return path.length > 1 && /[\\/]$/.test(path) ? path.slice(0, -1) : path
}

export class WorkspaceIndex {
  private rows: WorkspaceRow[] = []
  private loadedAt = -Infinity
  private loading: Promise<void> | null = null

  constructor(
    private readonly list: () => Promise<WorkspaceRow[]>,
    private readonly now: () => number = Date.now
  ) {}

  /** The canonical id for an id in any form, or a path inside a workspace; null when unknown. */
  async canonical(ref: string | null | undefined): Promise<string | null> {
    if (!ref) return null
    if (ref.startsWith('identity:')) return ref
    const separator = ref.indexOf('::')
    if (separator >= 0) return this.forPath(ref.slice(separator + 2))
    if (ref.startsWith('/') || /^[A-Za-z]:[\\/]/.test(ref)) return this.forPath(ref)
    return ref
  }

  /** The workspace whose path contains `path`; the deepest one wins, for nested checkouts. */
  async forPath(path: string): Promise<string | null> {
    const target = trimSlash(path)
    if (this.now() - this.loadedAt > TTL_MS) await this.refresh()
    let hit = this.find(target)
    // A workspace created since the last refresh: look once more, but not on every call.
    if (!hit && this.now() - this.loadedAt > MISS_REFRESH_MS) {
      await this.refresh()
      hit = this.find(target)
    }
    return hit
  }

  private find(target: string): string | null {
    let best: { id: string; length: number } | null = null
    for (const row of this.rows) {
      const root = trimSlash(row.path)
      const inside = target === root || target.startsWith(`${root}/`) || target.startsWith(`${root}\\`)
      if (inside && (!best || root.length > best.length)) best = { id: row.id, length: root.length }
    }
    return best ? best.id : null
  }

  private refresh(): Promise<void> {
    if (!this.loading) {
      this.loading = this.list()
        .then((rows) => {
          this.rows = rows
          this.loadedAt = this.now()
        })
        .finally(() => {
          this.loading = null
        })
    }
    return this.loading
  }
}
