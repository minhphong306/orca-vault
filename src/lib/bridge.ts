/**
 * Agent bridge: a unix socket the hook script (Claude Code, Devin) talks to, so chat agents (which
 * Orca does not hook) get the same injection and leak guard as terminal agents.
 *
 * Local IPC only: the socket lives in a 0700 per-user directory and is itself 0600. Protocol: one
 * newline-terminated JSON request per connection, one JSON line back.
 */
import { connect, createServer, type Server, type Socket } from 'node:net'
import { chmod, lstat, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { ensurePrivateDir, privateBaseDir } from './fsutil.ts'

export const MAX_REQUEST_BYTES = 256 * 1024
const SOCKET_TIMEOUT_MS = 3000

/** Which agent's hook is asking; an unknown value counts as `claude`, the original client. */
export type BridgeAgent = 'claude' | 'devin'
export type EnvRequest = { op: 'env'; agent?: BridgeAgent; cwd?: string; session?: string }
export type GuardRequest = {
  op: 'guard'
  agent?: BridgeAgent
  cwd?: string
  session?: string
  tool?: string
  input?: unknown
}
export type PingRequest = { op: 'ping' }
export type BridgeRequest = EnvRequest | GuardRequest | PingRequest

export type BridgeHandlers = {
  env(request: EnvRequest): Promise<{ exports: Record<string, string> }>
  /** `inject`: whether this workspace has secrets to inject, so Devin knows to prefix the call. */
  guard(request: GuardRequest): Promise<{ deny: string | null; inject?: boolean }>
}

export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(privateBaseDir(env), 'orca-vault', 'agent.sock')
}

function parse(raw: string): BridgeRequest {
  const value: unknown = JSON.parse(raw)
  if (!value || typeof value !== 'object') throw new Error('request must be an object')
  const op = (value as { op?: unknown }).op
  if (op !== 'env' && op !== 'guard' && op !== 'ping') throw new Error('unknown op')
  return value as BridgeRequest
}

function isAlive(socketPath: string, timeoutMs = 300): Promise<boolean> {
  return new Promise((resolve) => {
    const probe = connect(socketPath)
    const done = (alive: boolean): void => {
      clearTimeout(timer)
      probe.destroy()
      resolve(alive)
    }
    const timer = setTimeout(() => done(false), timeoutMs)
    probe.once('connect', () => done(true))
    probe.once('error', () => done(false))
  })
}

export class BridgeServer {
  private server: Server | null = null

  constructor(
    readonly socketPath: string,
    private readonly handlers: BridgeHandlers,
    private readonly log: (message: string) => void
  ) {}

  get listening(): boolean {
    return this.server?.listening ?? false
  }

  async start(): Promise<void> {
    if (this.server) return
    await ensurePrivateDir(dirname(this.socketPath))
    await this.removeStaleSocket()
    const server = createServer((socket) => this.serve(socket))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(this.socketPath, () => {
        server.off('error', reject)
        resolve()
      })
    })
    await chmod(this.socketPath, 0o600)
    server.on('error', (error) => this.log(`bridge error: ${error.message}`))
    // The worker must be able to stop even while a hook holds a connection open.
    server.unref()
    this.server = server
  }

  async stop(): Promise<void> {
    const server = this.server
    this.server = null
    if (!server) return
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await unlink(this.socketPath).catch(() => undefined)
  }

  /** Removes a socket left by a crashed worker; refuses to take over one that still answers. */
  private async removeStaleSocket(): Promise<void> {
    try {
      const info = await lstat(this.socketPath)
      if (!info.isSocket()) throw new Error(`${this.socketPath} exists and is not a socket`)
      if (await isAlive(this.socketPath)) throw new Error(`another Vault worker already serves ${this.socketPath}`)
      await unlink(this.socketPath)
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    }
  }

  private serve(socket: Socket): void {
    socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy())
    socket.setEncoding('utf8')
    let buffer = ''
    let done = false
    const reply = (payload: unknown): void => {
      if (done) return
      done = true
      socket.end(`${JSON.stringify(payload)}\n`)
    }
    socket.on('data', (chunk: string) => {
      if (done) return
      buffer += chunk
      if (buffer.length > MAX_REQUEST_BYTES) {
        reply({ error: 'request too large' })
        return
      }
      const newline = buffer.indexOf('\n')
      if (newline < 0) return
      const line = buffer.slice(0, newline)
      void this.handle(line).then(reply, (error: unknown) =>
        reply({ error: error instanceof Error ? error.message : String(error) })
      )
    })
    socket.on('error', () => socket.destroy())
  }

  private async handle(line: string): Promise<unknown> {
    const request = parse(line)
    switch (request.op) {
      case 'ping':
        return { ok: true }
      case 'env':
        return this.handlers.env(request)
      case 'guard':
        return this.handlers.guard(request)
    }
  }
}
