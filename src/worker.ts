// Vault worker: the secret index, value resolution, private hand-offs, env injection into agent
// launches (`agent.launch.before`) and the leak guard (`agent.tool.before`).
// Orca transpiles this file when it loads: there is no build step.
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { HookContinue, OrcaWorkerApi } from 'orca/worker'
import type { Protection, SaveInput, SecretView, VaultList } from './protocol.ts'
import { AuditLog } from './lib/audit.ts'
import { checkToolCall } from './lib/guard.ts'
import { HandoffManager, handoffMessage } from './lib/handoff.ts'
import { envProvider, resolveEnvRef, Resolver, storedProvider, valueKey } from './lib/resolver.ts'
import { type SecretEntry, SecretStore } from './lib/store.ts'
import {
  canonicalEnvRef,
  conflict,
  errorMessage,
  invalid,
  KEY_RE,
  MAX_NOTE_LENGTH,
  MAX_VALUE_LENGTH,
  parseEnvRef,
  unavailable
} from './lib/validate.ts'

/** Under Orca's 2 s hook deadline, with room for the rest of the chain. */
export const HOOK_BUDGET_MS = 1500
const CACHE_SWEEP_MS = 30_000
const STATUS_DEBOUNCE_MS = 200

export type Settings = {
  injectByDefault: boolean
  cacheTtlSeconds: number
  prewarm: boolean
  handoffTtlMinutes: number
  leakGuard: boolean
}

export const DEFAULT_SETTINGS: Settings = {
  injectByDefault: false,
  cacheTtlSeconds: 120,
  prewarm: false,
  handoffTtlMinutes: 60,
  leakGuard: true
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

export function readSettings(raw: Record<string, unknown>): Settings {
  const number = (key: keyof Settings, min: number, max: number): number => {
    const value = raw[key]
    return typeof value === 'number' && Number.isFinite(value)
      ? clamp(value, min, max)
      : (DEFAULT_SETTINGS[key] as number)
  }
  const flag = (key: keyof Settings): boolean =>
    typeof raw[key] === 'boolean' ? (raw[key] as boolean) : (DEFAULT_SETTINGS[key] as boolean)
  return {
    injectByDefault: flag('injectByDefault'),
    cacheTtlSeconds: number('cacheTtlSeconds', 0, 3600),
    prewarm: flag('prewarm'),
    handoffTtlMinutes: number('handoffTtlMinutes', 1, 24 * 60),
    leakGuard: flag('leakGuard')
  }
}

/** A per-user directory nobody else can list: the runtime dir when there is one. */
export function defaultHandoffDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_RUNTIME_DIR) return join(env.XDG_RUNTIME_DIR, 'orca-vault-handoffs')
  if (env.ORCA_USER_DATA_PATH) return join(env.ORCA_USER_DATA_PATH, 'orca-vault-handoffs')
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return join(tmpdir(), `orca-vault-handoffs${uid}`)
}

type Disposer = () => void | Promise<void>
let disposers: Disposer[] = []

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  const log = (message: string): void => orca.log(message)
  let settings = DEFAULT_SETTINGS
  let protection: Protection = 'unknown'

  const post = (what: 'secrets' | 'handoffs' | 'audit'): void => {
    try {
      orca.panels.post('vault.changed', { what })
    } catch (error) {
      log(`post failed: ${errorMessage(error)}`)
    }
  }

  const store = new SecretStore(orca.storage)
  const resolver = new Resolver(
    [storedProvider(orca.secrets), envProvider()],
    () => settings.cacheTtlSeconds * 1000
  )
  const handoffs = new HandoffManager(orca.storage, defaultHandoffDir(), () => post('handoffs'), log)
  const audit = new AuditLog(orca.storage, () => post('audit'), log)

  // ---------- background state ----------

  async function refreshSettings(): Promise<void> {
    try {
      settings = readSettings(await orca.settings.get())
    } catch (error) {
      log(`settings read failed, using defaults: ${errorMessage(error)}`)
    }
  }

  async function refreshProtection(): Promise<Protection> {
    try {
      protection = (await orca.host.call('secrets.protection')).status
    } catch {
      protection = 'unknown'
    }
    return protection
  }

  let statusTimer: ReturnType<typeof setTimeout> | null = null
  function scheduleStatus(): void {
    if (statusTimer) return
    statusTimer = setTimeout(() => {
      statusTimer = null
      const count = store.all().length
      const noKeyring = protection === 'unavailable'
      orca.host
        .call('statusBar.update', {
          id: 'vault',
          text: noKeyring ? 'vault: no keyring' : `${count} secret${count === 1 ? '' : 's'}`,
          tone: noKeyring ? 'warning' : 'neutral',
          tooltip: noKeyring
            ? 'Vault: the OS keyring is unavailable, so values cannot be stored'
            : `Vault: ${store.injectable(null).length} injected globally, ${handoffs.list().length} active hand-off(s)`,
          visible: true
        })
        .catch((error: unknown) => log(`status bar update failed: ${errorMessage(error)}`))
    }, STATUS_DEBOUNCE_MS)
    statusTimer.unref?.()
  }

  function prewarm(): void {
    if (!settings.prewarm || settings.cacheTtlSeconds <= 0) return
    for (const entry of store.all()) {
      if (entry.inject && entry.source === 'value') resolver.resolve(entry).catch(() => undefined)
    }
  }

  store.onChange(() => {
    scheduleStatus()
    prewarm()
  })

  const sweepTimer = setInterval(() => resolver.sweep(), CACHE_SWEEP_MS)
  sweepTimer.unref?.()
  const settingsSub = orca.settings.onDidChange(() => {
    void refreshSettings().then(() => {
      resolver.sweep()
      prewarm()
    })
  })

  disposers = [
    () => clearInterval(sweepTimer),
    () => {
      if (statusTimer) clearTimeout(statusTimer)
    },
    () => settingsSub.dispose(),
    () => handoffs.dispose(),
    () => resolver.forget(),
    () => audit.flush()
  ]

  // ---------- views ----------

  function toView(entry: SecretEntry, effective: Map<string, SecretEntry> | null): SecretView {
    const view: SecretView = {
      id: entry.id,
      key: entry.key,
      source: entry.source,
      inject: entry.inject,
      scope: entry.scope,
      createdAt: entry.createdAt,
      updatedAt: entry.updatedAt
    }
    if (entry.ref) view.ref = entry.ref
    if (entry.workspaceId) view.workspaceId = entry.workspaceId
    if (entry.note) view.note = entry.note
    if (entry.source === 'env' && entry.ref) {
      const name = parseEnvRef(entry.ref)
      view.available = Boolean(name && process.env[name])
    }
    if (effective && entry.scope === 'global' && effective.get(entry.key) !== entry) view.shadowed = true
    return view
  }

  function requireEntry(id: unknown): SecretEntry {
    if (typeof id !== 'string' || !id) throw invalid('a secret id is required')
    const entry = store.get(id)
    if (!entry) throw invalid('no such secret')
    return entry
  }

  // ---------- panel requests ----------

  orca.panels.handle('vault.list', async (input) => {
    await Promise.all([store.ready(), handoffs.ready()])
    const workspaceId = typeof input?.workspaceId === 'string' ? input.workspaceId : undefined
    const effective = workspaceId ? store.effective(workspaceId) : null
    const secrets = store
      .all()
      .sort((a, b) => a.key.localeCompare(b.key) || a.scope.localeCompare(b.scope))
      .map((entry) => toView(entry, effective))
    const list: VaultList = {
      secrets,
      handoffs: handoffs.list().sort((a, b) => a.expiresAt - b.expiresAt),
      protection,
      defaults: { inject: settings.injectByDefault }
    }
    return list
  })

  orca.panels.handle('vault.save', async (input: SaveInput) => {
    const key = typeof input?.key === 'string' ? input.key.trim() : ''
    if (!KEY_RE.test(key)) {
      throw invalid('the key must be an environment variable name: letters, digits and _, not starting with a digit')
    }
    const source = input.source === 'env' ? 'env' : 'value'
    const scope = input.scope === 'workspace' ? 'workspace' : 'global'
    const workspaceId = scope === 'workspace' ? String(input.workspaceId ?? '').trim() : undefined
    if (scope === 'workspace' && !workspaceId) throw invalid('open a workspace to scope a secret to it')
    const note = typeof input.note === 'string' ? input.note.trim().slice(0, MAX_NOTE_LENGTH) : ''
    const value = typeof input.value === 'string' ? input.value : ''
    if (value.length > MAX_VALUE_LENGTH) throw invalid(`the value is longer than ${MAX_VALUE_LENGTH} characters`)

    let ref: string | undefined
    if (source === 'env') {
      const name = parseEnvRef(String(input.ref ?? ''))
      if (!name) throw invalid('the reference must look like ${env:NAME}')
      ref = canonicalEnvRef(name)
    }
    if (source === 'value' && value && (await refreshProtection()) === 'unavailable') {
      throw unavailable('the OS keyring is unavailable, so the value cannot be stored encrypted')
    }

    let dropStoredValue = false
    let created = false
    const id = await store.mutate(async (draft) => {
      const existing = input.id ? draft.get(input.id) : undefined
      if (input.id && !existing) throw invalid('no such secret')
      for (const other of draft.values()) {
        if (other.id !== existing?.id && other.key === key && other.scope === scope && other.workspaceId === workspaceId) {
          throw conflict(`${key} already exists ${scope === 'global' ? 'globally' : 'in this workspace'}`)
        }
      }
      const entryId = existing?.id ?? globalThis.crypto.randomUUID()
      if (source === 'value') {
        if (value) await orca.secrets.set(valueKey(entryId), value)
        else if (existing?.source !== 'value') throw invalid('a value is required')
      } else if (existing?.source === 'value') {
        dropStoredValue = true
      }
      const now = Date.now()
      const entry: SecretEntry = {
        id: entryId,
        key,
        source,
        inject: Boolean(input.inject),
        scope,
        createdAt: existing?.createdAt ?? now,
        // Strictly increasing, so a cached value of the old version is never served.
        updatedAt: Math.max(now, (existing?.updatedAt ?? 0) + 1)
      }
      if (ref) entry.ref = ref
      if (workspaceId) entry.workspaceId = workspaceId
      if (note) entry.note = note
      draft.set(entryId, entry)
      created = !existing
      return entryId
    })

    // Stale material goes last, so a failed write never loses the old value.
    if (dropStoredValue) await orca.secrets.delete(valueKey(id)).catch(() => undefined)
    resolver.forget(id)
    audit.record(created ? 'create' : 'update', [key], scope === 'workspace' ? `workspace ${workspaceId}` : 'global')
    post('secrets')
    return { id }
  })

  orca.panels.handle('vault.remove', async (input) => {
    await store.ready()
    const entry = store.get(String(input?.id ?? ''))
    if (!entry) return { removed: false }
    await store.mutate((draft) => {
      draft.delete(entry.id)
    })
    resolver.forget(entry.id)
    await orca.secrets.delete(valueKey(entry.id)).catch(() => undefined)
    // A deleted secret must not leave a live copy on disk.
    await handoffs.revokeForSecret(entry.id)
    audit.record('delete', [entry.key])
    post('secrets')
    return { removed: true }
  })

  orca.panels.handle('vault.reveal', async (input) => {
    await store.ready()
    const entry = requireEntry(input?.id)
    const value = await resolver.resolve(entry)
    audit.record('reveal', [entry.key])
    return { value }
  })

  orca.panels.handle('vault.verify', async (input) => {
    try {
      return { ok: true as const, length: resolveEnvRef(String(input?.ref ?? '')).length }
    } catch (error) {
      return { ok: false as const, error: errorMessage(error) }
    }
  })

  orca.panels.handle('vault.handoff', async (input) => {
    await store.ready()
    const entry = requireEntry(input?.id)
    const value = await resolver.resolve(entry)
    const record = await handoffs.create(entry, value, settings.handoffTtlMinutes * 60_000)
    audit.record('handoff', [entry.key], `expires ${new Date(record.expiresAt).toISOString()}`)
    scheduleStatus()
    return { ...record, message: handoffMessage(entry.key, record.path, record.expiresAt, Date.now()) }
  })

  orca.panels.handle('vault.revokeHandoff', async (input) => {
    const target = handoffs.list().find((record) => record.id === input?.id)
    const revoked = await handoffs.revoke(String(input?.id ?? ''))
    if (revoked && target) audit.record('handoff.revoke', [target.key])
    scheduleStatus()
    return { revoked }
  })

  orca.panels.handle('vault.audit', async () => ({ records: await audit.list() }))

  orca.panels.handle('vault.clearAudit', async () => {
    await audit.clear()
    return { ok: true as const }
  })

  // ---------- commands ----------

  orca.commands.register('vault.status', async () => {
    await Promise.all([store.ready(), handoffs.ready()])
    const status = await refreshProtection()
    const all = store.all()
    const line =
      `${all.length} secret(s), ${all.filter((entry) => entry.inject).length} injected into agent launches, ` +
      `${handoffs.list().length} active hand-off(s), ${resolver.size} cached value(s), keyring: ${status}`
    await orca.host.call('notifications.show', { title: 'Vault', body: line }).catch(() => undefined)
    scheduleStatus()
    return line
  })

  orca.commands.register('vault.cleanup', async () => {
    const removed = await handoffs.sweep({ orphans: true })
    scheduleStatus()
    return removed ? `Removed ${removed} expired hand-off file(s).` : 'No expired hand-offs.'
  })

  orca.commands.register('vault.lock', async () => {
    const count = resolver.size
    resolver.forget()
    return `Cleared ${count} cached value(s) from memory.`
  })

  // ---------- hooks ----------

  orca.hooks.on('agent.launch.before', async (event, next): Promise<HookContinue> => {
    await store.ready()
    const where = `agent=${event.agent} workspace=${event.workspaceId ?? 'none'}`
    const todo = store.injectable(event.workspaceId).filter((entry) => event.env[entry.key] === undefined)
    if (!todo.length) {
      log(`launch ${where}: nothing to inject`)
      return next(event)
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const deadline = new Promise<'timeout'>((resolve) => {
      timer = setTimeout(() => resolve('timeout'), HOOK_BUDGET_MS)
    })
    // In parallel: the slowest secret bounds the launch, not the sum of them.
    const results = await Promise.all(
      todo.map((entry) =>
        Promise.race([
          resolver.resolve(entry).then(
            (value) => ({ ok: true as const, value }),
            (error: unknown) => ({ ok: false as const, error: errorMessage(error) })
          ),
          deadline
        ])
      )
    )
    clearTimeout(timer)

    const env = { ...event.env }
    const injected: string[] = []
    results.forEach((result, index) => {
      const key = todo[index].key
      if (result === 'timeout') log(`inject ${key} skipped: over the ${HOOK_BUDGET_MS} ms budget`)
      else if (!result.ok) log(`inject ${key} skipped: ${result.error}`)
      else if (result.value) {
        env[key] = result.value
        injected.push(key)
      }
    })
    log(`launch ${where}: injected [${injected.join(', ')}]`)
    if (!injected.length) return next(event)
    audit.record('inject', injected, `${event.agent}${event.workspaceId ? ` in ${event.workspaceId}` : ''}`)
    return next({ ...event, env })
  })

  orca.hooks.on('agent.tool.before', async (event, next) => {
    if (!settings.leakGuard) return next(event)
    const injectedKeys = store.injectable(event.workspaceId).map((entry) => entry.key)
    const reason = checkToolCall(event.input, { injectedKeys, handoffPaths: handoffs.activePaths() })
    if (!reason) return next(event)
    audit.record('guard.deny', injectedKeys, `${event.agent} ${event.tool}`)
    return { deny: reason }
  })

  // ---------- startup ----------

  await refreshSettings()
  await Promise.all([store.ready(), handoffs.ready(), refreshProtection()]).catch((error: unknown) =>
    log(`startup load failed: ${errorMessage(error)}`)
  )
  handoffs.sweep({ orphans: true }).catch((error: unknown) => log(`startup sweep failed: ${errorMessage(error)}`))
  scheduleStatus()
  prewarm()
}

export async function deactivate(): Promise<void> {
  const pending = disposers
  disposers = []
  for (const dispose of pending) {
    try {
      await dispose()
    } catch {
      // Best effort: Orca stops the worker regardless.
    }
  }
}
