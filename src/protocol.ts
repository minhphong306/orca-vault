// The panel <-> worker contract, declared once: src/panel.tsx and src/worker.ts both read it.
// Nothing crossing this boundary carries a secret value, except `vault.reveal`'s answer.
export {}

/** Where a secret's value comes from. */
export type SecretSource = 'value' | 'env'
/** `global` applies in every workspace; `workspace` only in `workspaceId`, where it wins over a
 *  global secret with the same key. */
export type SecretScope = 'global' | 'workspace'

/** What the panel sees of a secret: metadata only. */
export type SecretView = {
  id: string
  key: string
  source: SecretSource
  /** `${env:NAME}` locator of an `env` secret. A pointer, not a secret. */
  ref?: string
  inject: boolean
  scope: SecretScope
  workspaceId?: string
  note?: string
  createdAt: number
  updatedAt: number
  /** `env` secrets: whether the variable is set in the worker's environment right now. */
  available?: boolean
  /** A global secret that a workspace secret with the same key overrides in the asked workspace. */
  shadowed?: boolean
}

export type HandoffView = {
  id: string
  secretId: string
  key: string
  path: string
  createdAt: number
  expiresAt: number
}

export type AuditAction =
  | 'create'
  | 'update'
  | 'delete'
  | 'reveal'
  | 'handoff'
  | 'handoff.revoke'
  | 'inject'
  | 'guard.deny'

export type AuditRecord = {
  at: number
  action: AuditAction
  /** Secret keys involved; never values. */
  keys: string[]
  detail?: string
}

export type Protection = 'os-keyring' | 'unavailable' | 'unknown'

export type SaveInput = {
  /** Present when editing an existing secret. */
  id?: string
  key: string
  source: SecretSource
  /** Required for a new `value` secret; empty when editing keeps the stored value. */
  value?: string
  ref?: string
  inject: boolean
  scope: SecretScope
  workspaceId?: string
  note?: string
}

export type VaultList = {
  secrets: SecretView[]
  handoffs: HandoffView[]
  protection: Protection
  defaults: { inject: boolean }
}

/** A chat agent Vault can install hooks for. */
export type AgentId = 'claude' | 'devin'

/** One agent's hooks: where they go and whether they are there. */
export type AgentIntegration = {
  agent: AgentId
  label: string
  installed: boolean
  settingsPath: string
  /** The entries Install adds, as JSON. */
  preview: string
  /** The settings file could not be read (e.g. it is not valid JSON); Install is refused. */
  error?: string
}

/** The agent bridge and the hooks that bring injection and the leak guard to Orca chat agents. */
export type IntegrationStatus = {
  bridgeEnabled: boolean
  listening: boolean
  scriptPath: string
  socketPath: string
  agents: AgentIntegration[]
}

export type VerifyResult = { ok: true; length: number } | { ok: false; error: string }

declare module 'orca' {
  interface PluginRequests {
    /** Metadata of every secret, the active hand-offs and the vault's health. */
    'vault.list': { input: { workspaceId?: string }; output: VaultList }
    /** Creates or updates a secret. */
    'vault.save': { input: SaveInput; output: { id: string } }
    'vault.remove': { input: { id: string }; output: { removed: boolean } }
    /** The plaintext value, for the panel to show on demand. */
    'vault.reveal': { input: { id: string }; output: { value: string } }
    /** Checks that a reference resolves; answers the value's length, never the value. */
    'vault.verify': { input: { ref: string }; output: VerifyResult }
    /** Writes the value to a private expiring file and answers the message to give the agent. */
    'vault.handoff': { input: { id: string }; output: HandoffView & { message: string } }
    'vault.revokeHandoff': { input: { id: string }; output: { revoked: boolean } }
    'vault.audit': { output: { records: AuditRecord[] } }
    'vault.clearAudit': { output: { ok: true } }
    'vault.integration': { output: IntegrationStatus }
    /** Writes the Vault hooks into the agent's user settings (backed up first). */
    'vault.installHooks': { input: { agent: AgentId }; output: { message: string } }
    'vault.removeHooks': { input: { agent: AgentId }; output: { message: string } }
  }
  interface PluginPanelEvents {
    /** Something the panel shows changed; it refetches that part. */
    'vault.changed': { what: 'secrets' | 'handoffs' | 'audit' }
  }
}
