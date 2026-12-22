/**
 * Installs the bridge's hooks into Claude Code's user settings (`~/.claude/settings.json`), and
 * removes them. Only entries whose command mentions HOOK_MARKER are ever touched; the file is
 * backed up first and replaced atomically, and a file that is not valid JSON is never rewritten.
 */
import { chmod, copyFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const HOOK_MARKER = 'orca-vault-hook'
export const SCRIPT_NAME = 'orca-vault-hook.mjs'

type HookCommand = { type: 'command'; command: string; timeout?: number }
type HookGroup = { matcher?: string; hooks: HookCommand[] }
export type ClaudeSettings = Record<string, unknown> & { hooks?: Record<string, HookGroup[]> }

export type HookPaths = { scriptPath: string; socketPath: string }

export function claudeSettingsPath(env: NodeJS.ProcessEnv = process.env): string {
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

/** The hook groups Vault adds. `node` comes from PATH, as Claude Code runs hooks in a shell. */
export function vaultHookGroups(paths: HookPaths): Record<'SessionStart' | 'PreToolUse', HookGroup> {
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

function isVaultGroup(group: unknown): boolean {
  if (!group || typeof group !== 'object') return false
  const hooks = (group as { hooks?: unknown }).hooks
  return (
    Array.isArray(hooks) &&
    hooks.some((hook) => typeof hook?.command === 'string' && (hook.command as string).includes(HOOK_MARKER))
  )
}

/** Settings without any Vault hook group; empty events and an empty `hooks` are dropped. */
export function withoutVaultHooks(settings: ClaudeSettings): { settings: ClaudeSettings; removed: number } {
  const next: ClaudeSettings = { ...settings }
  let removed = 0
  if (!settings.hooks || typeof settings.hooks !== 'object') return { settings: next, removed }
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
  return { settings: next, removed }
}

export function withVaultHooks(settings: ClaudeSettings, paths: HookPaths): ClaudeSettings {
  const base = withoutVaultHooks(settings).settings
  const hooks: Record<string, HookGroup[]> = { ...(base.hooks ?? {}) }
  for (const [event, group] of Object.entries(vaultHookGroups(paths))) {
    hooks[event] = [...(hooks[event] ?? []), group]
  }
  return { ...base, hooks }
}

export function hasVaultHooks(settings: ClaudeSettings): boolean {
  return Object.values(settings.hooks ?? {}).some((groups) => Array.isArray(groups) && groups.some(isVaultGroup))
}

export async function readClaudeSettings(path: string): Promise<ClaudeSettings> {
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
  return value as ClaudeSettings
}

/** Backs up `path`, then replaces it atomically keeping its mode. Answers the backup path. */
async function writeSettings(path: string, settings: ClaudeSettings, now: () => number): Promise<string | null> {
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
  settingsPath: string
  scriptSource: string
  paths: HookPaths
  now?: () => number
}): Promise<{ backup: string | null }> {
  // Parse first: a broken settings file stops the install before anything changes.
  const current = await readClaudeSettings(options.settingsPath)
  await installScript(options.scriptSource, options.paths.scriptPath)
  const backup = await writeSettings(options.settingsPath, withVaultHooks(current, options.paths), options.now ?? Date.now)
  return { backup }
}

export async function removeHooks(options: {
  settingsPath: string
  now?: () => number
}): Promise<{ removed: number; backup: string | null }> {
  const current = await readClaudeSettings(options.settingsPath)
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
