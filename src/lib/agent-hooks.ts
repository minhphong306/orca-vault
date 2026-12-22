/**
 * Installs the bridge's hooks into a chat agent's user config, and removes them:
 *
 *   claude  ~/.claude/settings.json        SessionStart (env file) + PreToolUse (leak guard)
 *   devin   ~/.config/devin/config.json    PreToolUse (leak guard + command prefix) + two
 *                                          permission rules that let that exact prefix run
 *
 * Only entries that mention HOOK_MARKER are ever touched; the file is backed up first and
 * replaced atomically, and a file that is not valid JSON is never rewritten.
 */
import { chmod, copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const HOOK_MARKER = 'orca-vault-hook'
export const SCRIPT_NAME = 'orca-vault-hook.mjs'

export type AgentId = 'claude' | 'devin'
export const AGENTS: readonly AgentId[] = ['claude', 'devin']
export const AGENT_LABELS: Record<AgentId, string> = { claude: 'Claude Code', devin: 'Devin' }

type HookCommand = { type: 'command'; command: string; timeout?: number }
type HookGroup = { matcher?: string; hooks: HookCommand[] }
export type AgentSettings = Record<string, unknown> & {
  hooks?: Record<string, HookGroup[]>
  permissions?: Record<string, unknown> & { allow?: unknown }
}

export type HookPaths = { scriptPath: string; socketPath: string }

export function isAgentId(value: unknown): value is AgentId {
  return value === 'claude' || value === 'devin'
}

export function settingsPathFor(agent: AgentId, env: NodeJS.ProcessEnv = process.env): string {
  if (agent === 'devin') return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'devin', 'config.json')
  return join(env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json')
}

/** A stable home for the hook script, outside the plugin folder (which moves on updates). */
export function defaultScriptPath(env: NodeJS.ProcessEnv = process.env): string {
  const base = env.XDG_DATA_HOME || join(homedir(), '.local', 'share')
  return join(base, 'orca-vault', SCRIPT_NAME)
}

function quote(text: string): string {
  return `'${text.replace(/'/g, `'\\''`)}'`
}

/** A shell word: bare when it is plainly safe, so permission rules stay readable. */
export function shellWord(text: string): string {
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(text) ? text : quote(text)
}

/**
 * The command Devin's rewritten `exec` calls run first. Kept byte-for-byte equal to
 * `devinEnvPrefix` in the hook script: Devin's permission rules match it literally.
 */
export function devinEnvCommand(paths: HookPaths): string {
  return `node ${shellWord(paths.scriptPath)} env --agent devin --socket ${shellWord(paths.socketPath)}`
}

export function devinEnvPrefix(paths: HookPaths): string {
  return `eval "$(${devinEnvCommand(paths)})"`
}

/** The hook groups Vault adds. `node` comes from PATH, as the agents run hooks in a shell. */
export function vaultHookGroups(agent: AgentId, paths: HookPaths): Record<string, HookGroup> {
  if (agent === 'devin') {
    return {
      PreToolUse: {
        matcher: '^(exec|read)$',
        hooks: [
          {
            type: 'command',
            command: `node ${shellWord(paths.scriptPath)} devin-pre-tool-use --socket ${shellWord(paths.socketPath)}`,
            timeout: 5
          }
        ]
      }
    }
  }
  const base = `node ${quote(paths.scriptPath)}`
  const socket = `--socket ${quote(paths.socketPath)}`
  return {
    SessionStart: { hooks: [{ type: 'command', command: `${base} session-start ${socket}`, timeout: 5 }] },
    PreToolUse: {
      matcher: 'Bash|Read',
      hooks: [{ type: 'command', command: `${base} pre-tool-use ${socket}`, timeout: 5 }]
    }
  }
}

/**
 * Permission rules Vault adds. Devin checks each part of a compound command on its own, so
 * these let exactly the Vault prefix run while the agent's own command still goes through the
 * user's rules unchanged.
 */
export function vaultAllowRules(agent: AgentId, paths: HookPaths): string[] {
  if (agent !== 'devin') return []
  return [`Exec(${devinEnvPrefix(paths)})`, `Exec(${devinEnvCommand(paths)})`]
}

/** What Install adds, for the panel to show before anything is written. */
export function installPreview(agent: AgentId, paths: HookPaths): string {
  const groups = Object.entries(vaultHookGroups(agent, paths)).map(([event, group]) => [event, [group]])
  const preview: Record<string, unknown> = { hooks: Object.fromEntries(groups) }
  const allow = vaultAllowRules(agent, paths)
  if (allow.length) preview.permissions = { allow }
  return JSON.stringify(preview, null, 2)
}

function isVaultGroup(group: unknown): boolean {
  if (!group || typeof group !== 'object') return false
  const hooks = (group as { hooks?: unknown }).hooks
  return (
    Array.isArray(hooks) &&
    hooks.some((hook) => typeof hook?.command === 'string' && (hook.command as string).includes(HOOK_MARKER))
  )
}

function isVaultRule(rule: unknown): boolean {
  return typeof rule === 'string' && rule.includes(HOOK_MARKER)
}

/** Settings without any Vault hook group or rule; containers Vault emptied are dropped. */
export function withoutVaultHooks(settings: AgentSettings): { settings: AgentSettings; removed: number } {
  const next: AgentSettings = { ...settings }
  let removed = 0

  if (settings.hooks && typeof settings.hooks === 'object') {
    const hooks: Record<string, HookGroup[]> = {}
    for (const [event, groups] of Object.entries(settings.hooks)) {
      if (!Array.isArray(groups)) {
        hooks[event] = groups
        continue
      }
      const kept = groups.filter((group) => !isVaultGroup(group))
      removed += groups.length - kept.length
      if (kept.length) hooks[event] = kept
    }
    if (Object.keys(hooks).length) next.hooks = hooks
    else delete next.hooks
  }

  const allow = settings.permissions?.allow
  if (Array.isArray(allow) && allow.some(isVaultRule)) {
    const kept = allow.filter((rule) => !isVaultRule(rule))
    removed += allow.length - kept.length
    const permissions: Record<string, unknown> = { ...settings.permissions, allow: kept }
    if (!kept.length) delete permissions.allow
    if (Object.keys(permissions).length) next.permissions = permissions
    else delete next.permissions
  }
  return { settings: next, removed }
}

export function withVaultHooks(agent: AgentId, settings: AgentSettings, paths: HookPaths): AgentSettings {
  const base = withoutVaultHooks(settings).settings
  const hooks: Record<string, HookGroup[]> = { ...(base.hooks ?? {}) }
  for (const [event, group] of Object.entries(vaultHookGroups(agent, paths))) {
    hooks[event] = [...(hooks[event] ?? []), group]
  }
  const next: AgentSettings = { ...base, hooks }
  const rules = vaultAllowRules(agent, paths)
  if (rules.length) {
    const allow = Array.isArray(base.permissions?.allow) ? (base.permissions.allow as unknown[]) : []
    next.permissions = { ...(base.permissions ?? {}), allow: [...allow, ...rules] }
  }
  return next
}

export function hasVaultHooks(settings: AgentSettings): boolean {
  return Object.values(settings.hooks ?? {}).some((groups) => Array.isArray(groups) && groups.some(isVaultGroup))
}

export async function readAgentSettings(path: string): Promise<AgentSettings> {
  let raw: string
  try {
    raw = await readFile(path, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {}
    throw error
  }
  if (!raw.trim()) return {}
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path} is not a JSON object`)
  }
  return value as AgentSettings
}

/** Backs up `path`, then replaces it atomically keeping its mode. Answers the backup path. */
async function writeSettings(path: string, settings: AgentSettings, now: () => number): Promise<string | null> {
  await mkdir(dirname(path), { recursive: true })
  let mode = 0o600
  let backup: string | null = null
  try {
    mode = (await stat(path)).mode & 0o777
    backup = `${path}.orca-vault-backup-${now()}`
    await copyFile(path, backup)
    await chmod(backup, mode)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
  }
  const temp = `${path}.orca-vault-${process.pid}.tmp`
  await writeFile(temp, `${JSON.stringify(settings, null, 2)}\n`, { mode })
  await rename(temp, path)
  return backup
}

export async function installHooks(options: {
  agent: AgentId
  settingsPath: string
  scriptSource: string
  paths: HookPaths
  now?: () => number
}): Promise<{ backup: string | null }> {
  // Parse first: a broken settings file stops the install before anything changes.
  const current = await readAgentSettings(options.settingsPath)
  await installScript(options.scriptSource, options.paths.scriptPath)
  const next = withVaultHooks(options.agent, current, options.paths)
  const backup = await writeSettings(options.settingsPath, next, options.now ?? Date.now)
  return { backup }
}

export async function removeHooks(options: {
  settingsPath: string
  now?: () => number
}): Promise<{ removed: number; backup: string | null }> {
  const current = await readAgentSettings(options.settingsPath)
  const { settings, removed } = withoutVaultHooks(current)
  if (!removed) return { removed, backup: null }
  const backup = await writeSettings(options.settingsPath, settings, options.now ?? Date.now)
  return { removed, backup }
}

/** Copies the hook script to its stable home (0700 dir, 0700 file). */
export async function installScript(source: string, destination: string): Promise<void> {
  await mkdir(dirname(destination), { recursive: true, mode: 0o700 })
  await chmod(dirname(destination), 0o700)
  const temp = `${destination}.${process.pid}.tmp`
  await copyFile(source, temp)
  await chmod(temp, 0o700)
  await rename(temp, destination)
}
