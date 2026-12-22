import { chmod, lstat, mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

/**
 * A per-user directory nobody else can list: the runtime dir when there is one (tmpfs, wiped at
 * logout), else Orca's user data, else a uid-suffixed temp dir.
 */
export function privateBaseDir(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_RUNTIME_DIR) return env.XDG_RUNTIME_DIR
  if (env.ORCA_USER_DATA_PATH) return env.ORCA_USER_DATA_PATH
  const uid = typeof process.getuid === 'function' ? `-${process.getuid()}` : ''
  return join(tmpdir(), `orca-vault${uid}`)
}

/** Creates `dir` 0700, refusing a symlink or a directory another user owns. */
export async function ensurePrivateDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true, mode: 0o700 })
  const info = await lstat(dir)
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`${dir} is not a plain directory`)
  }
  const uid = typeof process.getuid === 'function' ? process.getuid() : undefined
  if (uid !== undefined && info.uid !== uid) throw new Error(`${dir} belongs to another user`)
  if ((info.mode & 0o777) !== 0o700) await chmod(dir, 0o700)
}
