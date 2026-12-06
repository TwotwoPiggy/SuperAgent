/**
 * Phase 4B BYOM Daemon Enhancements (Zero-Docker, Outbound-Only):
 * 1. Atomic `.state-*` -> `state.json` session persistence & 7-day renewal window (`LoopForge` `runner/daemon.go`)
 * 2. Zero-dependency RFC 6455 WebSocket Control Channel for sub-10ms `cancel_task` / `kill_job` / `wake_poll` server push
 * 3. Host Bare Git Repository Object Cache (`<root>/<repoId>.git`) avoiding repeated network clones (`gitwork/repository_cache.go`)
 * 4. Ephemeral CLI `HOME` Credential Lending with SHA-256 CAS refresh write-back & guaranteed cleanup (`conversation-native-cli.md`)
 */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync,
  readFileSync, renameSync, rmSync, statSync, unlinkSync, writeSync,
} from 'node:fs'
import type { IncomingMessage } from 'node:http'
import type { Duplex } from 'node:stream'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const SESSION_RENEW_THRESHOLD_MS = 7 * 24 * 3600_000
const REPO_CACHE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/

export interface ByomPersistedState {
  nodeId: string
  sessionToken: string
  expiresAt: string
}

/**
 * Atomically writes BYOM runner session state via `.state-*` temp file + `fsync` + `rename` (`0o600`),
 * so daemon/OS restarts resume without re-pairing and crashes never leave half-written JSON.
 */
export function saveByomStateAtomic(statePath: string, state: ByomPersistedState): void {
  const dir = dirname(resolve(statePath))
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const tmpPath = join(dir, `.state-${process.pid}-${randomBytes(6).toString('hex')}`)
  const raw = Buffer.from(JSON.stringify(state) + '\n', 'utf8')
  let fd: number | undefined
  try {
    fd = openSync(tmpPath, 'w', 0o600)
    writeSync(fd, raw)
    fsyncSync(fd)
    closeSync(fd)
    fd = undefined
    renameSync(tmpPath, statePath)
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath) } catch { /* ignore */ }
    }
  }
}

export function loadByomState(statePath: string): ByomPersistedState | undefined {
  if (!statePath || !existsSync(statePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(statePath, 'utf8')) as Partial<ByomPersistedState>
    if (typeof parsed.nodeId === 'string' && typeof parsed.sessionToken === 'string' && typeof parsed.expiresAt === 'string') {
      return { nodeId: parsed.nodeId, sessionToken: parsed.sessionToken, expiresAt: parsed.expiresAt }
    }
  } catch { /* ignore corrupt state */ }
  return undefined
}

/** Renews persisted `state.json` only when remaining validity drops below 7 days (avoids disk churn on every heartbeat). */
export function maybeRefreshByomStateExpiry(
  statePath: string,
  current: ByomPersistedState,
  renewedExpiresAtIso: string,
  nowMs = Date.now(),
): ByomPersistedState {
  const curExp = Date.parse(current.expiresAt)
  const nextExp = Date.parse(renewedExpiresAtIso)
  if (!Number.isFinite(nextExp) || (Number.isFinite(curExp) && curExp - nowMs >= SESSION_RENEW_THRESHOLD_MS)) {
    return current
  }
  const updated: ByomPersistedState = { ...current, expiresAt: new Date(nextExp).toISOString() }
  saveByomStateAtomic(statePath, updated)
  return updated
}

export type ByomControlSignal =
  | { type: 'wake_poll' }
  | { type: 'kill_job'; jobId: string }
  | { type: 'kill_owner_jobs'; ownerId: string }
  | { type: 'cancel_task'; taskId: string }
  | { type: 'ping'; ts: number }

export interface WsControlConnection {
  readonly nodeId: string
  send(signal: ByomControlSignal): boolean
  close(): void
}

function encodeWsTextFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8')
  const len = payload.length
  if (len < 126) {
    const frame = Buffer.allocUnsafe(2 + len)
    frame[0] = 0x81 // FIN + text frame
    frame[1] = len
    payload.copy(frame, 2)
    return frame
  }
  if (len < 65_536) {
    const frame = Buffer.allocUnsafe(4 + len)
    frame[0] = 0x81
    frame[1] = 126
    frame.writeUInt16BE(len, 2)
    payload.copy(frame, 4)
    return frame
  }
  const frame = Buffer.allocUnsafe(10 + len)
  frame[0] = 0x81
  frame[1] = 127
  frame.writeBigUInt64BE(BigInt(len), 2)
  payload.copy(frame, 10)
  return frame
}

/** Upgrades an incoming HTTP request to a lightweight RFC 6455 server-push WebSocket control stream. */
export function acceptWsControlUpgrade(
  req: IncomingMessage,
  socket: Duplex,
  nodeId: string,
  onClosed?: () => void,
): WsControlConnection | null {
  const key = req.headers['sec-websocket-key']
  if (typeof key !== 'string' || !key.trim()) {
    socket.destroy()
    return null
  }
  const accept = createHash('sha1').update(key.trim() + WS_GUID, 'utf8').digest('base64')
  socket.write([
    'HTTP/1.1 101 Switching Protocols',
    'Upgrade: websocket',
    'Connection: Upgrade',
    `Sec-WebSocket-Accept: ${accept}`,
    '\r\n',
  ].join('\r\n'))

  let closed = false
  const finish = () => {
    if (closed) return
    closed = true
    onClosed?.()
  }
  socket.on('close', finish)
  socket.on('error', finish)
  socket.on('end', finish)
  // Drain any client ping/close frames cleanly
  socket.on('data', (buf: Buffer) => {
    if (buf.length >= 2 && (buf[0]! & 0x0f) === 0x08) {
      socket.end()
    }
  })

  return {
    nodeId,
    send(signal: ByomControlSignal): boolean {
      if (closed || socket.destroyed) return false
      try {
        socket.write(encodeWsTextFrame(JSON.stringify(signal)))
        return true
      } catch {
        return false
      }
    },
    close() {
      if (closed) return
      closed = true
      try {
        socket.end(Buffer.from([0x88, 0x00]))
      } catch {
        socket.destroy()
      }
      onClosed?.()
    },
  }
}

export function bareRepositoryCachePath(cacheRoot: string, repoId: string): string | null {
  const trimmedRoot = cacheRoot.trim()
  const trimmedId = repoId.trim()
  if (!trimmedRoot || !REPO_CACHE_ID_RE.test(trimmedId) || trimmedId.includes('..')) {
    return null
  }
  return join(resolve(trimmedRoot), `${trimmedId}.git`)
}

/**
 * Ported from `LoopForge` `gitwork/repository_cache.go`:
 * Maintains a host-private bare Git object cache (`<cacheRoot>/<repoId>.git`) via atomic staging,
 * then clones an isolated checkout reusing cached objects and restores `origin` to `remoteUrl`.
 */
export async function cloneWorktreeViaBareCache(params: {
  cacheRoot: string
  repoId: string
  remoteOrSourceDir: string
  targetWorktreeDir: string
  branch?: string
}): Promise<{ cacheDir: string; directory: string }> {
  const cacheDir = bareRepositoryCachePath(params.cacheRoot, params.repoId)
  if (!cacheDir) {
    throw new Error(`Invalid repository cache ID: ${params.repoId}`)
  }
  mkdirSync(dirname(cacheDir), { recursive: true, mode: 0o700 })
  const gitEnv = { ...process.env, GIT_TERMINAL_PROMPT: '0' }

  if (!existsSync(join(cacheDir, 'HEAD'))) {
    const staging = `${cacheDir}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`
    try {
      await execFileAsync('git', ['clone', '--bare', '--no-local', '--', params.remoteOrSourceDir, staging], {
        env: gitEnv,
        windowsHide: true,
      })
      await execFileAsync('git', ['--git-dir', staging, 'config', 'gc.auto', '0'], { env: gitEnv, windowsHide: true })
      await execFileAsync('git', ['--git-dir', staging, 'config', 'maintenance.auto', 'false'], { env: gitEnv, windowsHide: true })
      if (existsSync(cacheDir)) rmSync(cacheDir, { recursive: true, force: true })
      renameSync(staging, cacheDir)
    } finally {
      if (existsSync(staging)) rmSync(staging, { recursive: true, force: true })
    }
  } else {
    await execFileAsync(
      'git',
      ['--git-dir', cacheDir, 'fetch', '--prune', '--force', '--', params.remoteOrSourceDir, '+refs/heads/*:refs/heads/*', '+refs/tags/*:refs/tags/*'],
      { env: gitEnv, windowsHide: true },
    )
  }

  mkdirSync(params.targetWorktreeDir, { recursive: true })
  const cloneArgs = ['clone', '--no-local']
  if (params.branch) {
    cloneArgs.push('--branch', params.branch)
  }
  cloneArgs.push('--', cacheDir, params.targetWorktreeDir)

  await execFileAsync('git', cloneArgs, { env: gitEnv, windowsHide: true })
  await execFileAsync('git', ['-C', params.targetWorktreeDir, 'remote', 'set-url', 'origin', params.remoteOrSourceDir], {
    env: gitEnv,
    windowsHide: true,
  })

  return { cacheDir, directory: params.targetWorktreeDir }
}

export interface CliAuthFileMapping {
  /** Absolute source auth file on the user's machine (e.g. `~/.codex/auth.json` or `~/.claude/.credentials.json`) */
  sourceFile: string
  /** Relative path inside the isolated task `HOME` (e.g. `.codex/auth.json`) */
  relativeTarget: string
}

export interface EphemeralCliHomeLease {
  readonly homeDir: string
  readonly env: Record<string, string>
  /** Writes back refreshed CLI tokens ONLY if the host source file was untouched (SHA-256 CAS), then wipes temp HOME. */
  release(): { refreshedFiles: string[]; cleaned: boolean }
}

function sha256File(filePath: string): string | null {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/**
 * Ported from `LoopForge` `docs/conversation-native-cli.md`:
 * Copies selected local CLI auth files into a per-task isolated `HOME` (`0o700`),
 * writes back refreshed tokens on exit via SHA-256 CAS if the host file wasn't modified concurrently,
 * and unconditionally deletes the temporary `HOME` directory.
 */
export function createEphemeralCliHomeLease(params: {
  baseRoot: string
  taskId: string
  authFiles: readonly CliAuthFileMapping[]
}): EphemeralCliHomeLease {
  const safeId = params.taskId.replace(/[^A-Za-z0-9._-]/g, '_')
  const homeDir = join(resolve(params.baseRoot), '.cli-homes', `${safeId}-${randomBytes(4).toString('hex')}`)
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })

  const tracked: Array<{ sourceFile: string; tempFile: string; baselineSha256: string }> = []

  for (const item of params.authFiles) {
    const baseline = sha256File(item.sourceFile)
    if (!baseline) continue
    const tempFile = join(homeDir, item.relativeTarget)
    mkdirSync(dirname(tempFile), { recursive: true, mode: 0o700 })
    copyFileSync(item.sourceFile, tempFile)
    tracked.push({ sourceFile: item.sourceFile, tempFile, baselineSha256: baseline })
  }

  let released = false
  return {
    homeDir,
    env: {
      HOME: homeDir,
      USERPROFILE: homeDir,
      CODEX_HOME: join(homeDir, '.codex'),
      CLAUDE_CONFIG_DIR: join(homeDir, '.claude'),
    },
    release() {
      if (released) return { refreshedFiles: [], cleaned: true }
      released = true
      const refreshedFiles: string[] = []
      try {
        for (const entry of tracked) {
          const tempHash = sha256File(entry.tempFile)
          if (!tempHash || tempHash === entry.baselineSha256) continue
          // CAS check: only write back refreshed token if original source file has NOT changed since lease start!
          const currentSourceHash = sha256File(entry.sourceFile)
          if (currentSourceHash === entry.baselineSha256) {
            const tmpWrite = `${entry.sourceFile}.refresh-${process.pid}.tmp`
            copyFileSync(entry.tempFile, tmpWrite)
            renameSync(tmpWrite, entry.sourceFile)
            refreshedFiles.push(entry.sourceFile)
          }
        }
      } finally {
        rmSync(homeDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
      }
      return { refreshedFiles, cleaned: !existsSync(homeDir) }
    },
  }
}
