/** Process-level Stall Watchdog, carriage-return progress counter folding, and cross-platform process-tree reaper. */
import { execFile, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export type StopReason = 'stalled' | 'timeout'

/**
 * Error indicating a command was terminated by ProcWatch due to silent stall or wall-clock timeout.
 * Callers and LLM runners MUST NOT blindly retry the identical command.
 */
export class StoppedError extends Error {
  readonly retryForbidden = true as const

  constructor(
    readonly stopReason: StopReason,
    readonly label: string,
    readonly limitMs: number,
    readonly elapsedMs: number,
    readonly tail: string,
  ) {
    const durationDesc = formatDurationMs(limitMs)
    const reasonText = stopReason === 'stalled'
      ? `${label} produced no output for ${durationDesc} and was terminated as stalled`
      : `${label} exceeded maximum wall-clock timeout of ${durationDesc} and was terminated`
    super(`${reasonText}. Do NOT blindly retry the identical slow/stalled command.`)
    this.name = 'StoppedError'
  }
}

export function isStoppedError(error: unknown): error is StoppedError {
  return error instanceof StoppedError
    || (!!error && typeof error === 'object' && (error as { name?: unknown }).name === 'StoppedError' && (error as { retryForbidden?: unknown }).retryForbidden === true)
}

export function formatDurationMs(ms: number): string {
  if (ms < 1000) return `${Math.max(1, Math.round(ms))}ms`
  const sec = Math.round(ms / 1000)
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  const rem = sec % 60
  return rem === 0 ? `${min}m` : `${min}m${rem}s`
}

/**
 * Ported from LoopForge `procwatch.sameCounter`:
 * Detects in-place progress counters like `Receiving objects: 27% (27/100)` so repeated `\r` redraws
 * overwrite the previous line instead of flooding log tails.
 */
export function sameCounter(previous: string, current: string): boolean {
  const prevTrim = previous.trim()
  const currTrim = current.trim()
  const idx = currTrim.indexOf(': ')
  if (idx <= 0 || !currTrim.slice(idx).includes('%')) return false
  return prevTrim.startsWith(currTrim.slice(0, idx + 2))
}

export interface FoldingLineBufferOptions {
  maxLines?: number
  redact?: (text: string) => string
  onLine?: (line: string, replacedPrevious: boolean) => void
}

/**
 * Streaming line buffer that splits on both `\n` and `\r`, applies secret redaction,
 * folds consecutive progress percentage redraws, and tracks exact last-output timestamps.
 */
export class FoldingLineBuffer {
  private readonly maxLines: number
  private readonly redact?: (text: string) => string
  private readonly onLine?: (line: string, replacedPrevious: boolean) => void
  private pending = ''
  private lastWasCr = false
  private readonly lines: string[] = []
  private lastActivityMs: number

  constructor(options: FoldingLineBufferOptions = {}, initialNowMs = Date.now()) {
    this.maxLines = Math.max(1, options.maxLines ?? 40)
    this.redact = options.redact
    this.onLine = options.onLine
    this.lastActivityMs = initialNowMs
  }

  push(chunk: string, nowMs = Date.now()): void {
    if (!chunk) return
    this.lastActivityMs = nowMs

    for (let i = 0; i < chunk.length; i++) {
      const ch = chunk[i]!
      if (ch === '\r') {
        this.commitPending(true)
        this.lastWasCr = true
        continue
      }
      if (ch === '\n') {
        if (this.lastWasCr && this.pending.length === 0) {
          this.lastWasCr = false
          continue
        }
        this.lastWasCr = false
        this.commitPending(false)
        continue
      }
      this.lastWasCr = false
      this.pending += ch
    }
  }

  flush(nowMs?: number): void {
    if (nowMs !== undefined) this.lastActivityMs = nowMs
    if (this.pending.length > 0) {
      this.commitPending(false)
    }
    this.lastWasCr = false
  }

  lastActivity(): number {
    return this.lastActivityMs
  }

  tail(count = 20): string {
    const all = [...this.lines]
    if (this.pending.trim()) {
      const cleanPending = this.redact ? this.redact(this.pending.trimEnd()) : this.pending.trimEnd()
      if (all.length > 0 && sameCounter(all[all.length - 1]!, cleanPending)) {
        all[all.length - 1] = cleanPending
      } else {
        all.push(cleanPending)
      }
    }
    return all.slice(-Math.max(1, count)).join('\n').trim()
  }

  allLines(): readonly string[] {
    return this.lines
  }

  private commitPending(endedByCr: boolean): void {
    const raw = this.pending.trimEnd()
    this.pending = ''
    if (!raw.trim()) return
    const clean = this.redact ? this.redact(raw) : raw
    const n = this.lines.length
    if (n > 0 && (sameCounter(this.lines[n - 1]!, clean) || (endedByCr && samePrefixRedraw(this.lines[n - 1]!, clean)))) {
      this.lines[n - 1] = clean
      this.onLine?.(clean, true)
      return
    }
    this.lines.push(clean)
    if (this.lines.length > this.maxLines) {
      this.lines.splice(0, this.lines.length - this.maxLines)
    }
    this.onLine?.(clean, false)
  }
}

function samePrefixRedraw(previous: string, current: string): boolean {
  const idx = current.indexOf(':')
  if (idx < 3) return false
  return previous.startsWith(current.slice(0, idx + 1)) && /\d/.test(current.slice(idx + 1))
}

function destroyChildStreams(child?: ChildProcess): void {
  try { child?.stdin?.destroy() } catch { /* ignore */ }
  try { child?.stdout?.destroy() } catch { /* ignore */ }
  try { child?.stderr?.destroy() } catch { /* ignore */ }
}

/**
 * Terminates a spawned process and all of its descendants cleanly across Windows and POSIX:
 * - Windows: `taskkill /pid <pid> /T /F` + stream cleanup
 * - POSIX: process-group `SIGTERM` (`-pid`), escalating to `SIGKILL` + stream destruction after `waitDelayMs`
 */
export async function killProcessTree(
  child: ChildProcess | undefined,
  pid: number | undefined,
  waitDelayMs = 1500,
): Promise<void> {
  const targetPid = child?.pid ?? pid
  if (!targetPid) {
    destroyChildStreams(child)
    return
  }

  if (process.platform === 'win32') {
    try {
      await execFileAsync('taskkill', ['/pid', String(targetPid), '/T', '/F'], { windowsHide: true })
    } catch {
      try { child?.kill('SIGKILL') } catch { /* already exited */ }
    }
    const t = setTimeout(() => destroyChildStreams(child), Math.min(waitDelayMs, 500))
    t.unref?.()
    return
  }

  try {
    process.kill(-targetPid, 'SIGTERM')
  } catch {
    try { process.kill(targetPid, 'SIGTERM') } catch { /* already exited */ }
  }

  const escalate = setTimeout(() => {
    try {
      process.kill(-targetPid, 0)
      process.kill(-targetPid, 'SIGKILL')
    } catch {
      try {
        process.kill(targetPid, 0)
        process.kill(targetPid, 'SIGKILL')
      } catch { /* already exited */ }
    }
    destroyChildStreams(child)
  }, Math.max(50, waitDelayMs))
  escalate.unref?.()
}
