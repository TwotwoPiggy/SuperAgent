/** Cross-platform Async ReAct Job Manager with Process Stall Watchdog, progress-counter folding, env scrubbing, and secret redaction. */
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { EventEmitter } from 'node:events'
import { createWriteStream, existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  collectHostEnvSecrets, normalizeTerminalOutput, redactText, scrubChildEnvironment,
  sliceUtf8Bytes, sliceUtf8BytesTail, truncateHeadTailWithByteNotice,
  type JobLogProvider, type JobLogSnapshot,
} from '@superagent/core'
import {
  FoldingLineBuffer, StoppedError, killProcessTree,
  type StopReason,
} from './procwatch.js'

export const DEFAULT_INLINE_OUTPUT_CHARS = 4000
export const INLINE_HEAD_CHARS = 1000
export const DEFAULT_LOG_PAGE_CHARS = 4000
export const DEFAULT_STALL_TIMEOUT_MS = 180_000
export const DEFAULT_MAX_WALL_TIME_MS = 30 * 60_000

export type JobStatus = 'running' | 'completed' | 'failed' | 'killed'

export interface ManagedJob {
  id: string
  ownerId: string
  command: string
  cwd: string
  pid?: number
  status: JobStatus
  exitCode?: number | null
  stopReason?: StopReason
  retryForbidden?: boolean
  startedAt: string
  finishedAt?: string
  logFile: string
}

export interface RunCommandResult {
  completed: boolean
  started?: boolean
  jobId?: string
  pid?: number
  exitCode?: number | null
  stopReason?: StopReason
  retryForbidden?: boolean
  stdout?: string
  stderr?: string
  stdoutTruncated?: boolean
  stderrTruncated?: boolean
  stdoutTotalChars?: number
  stderrTotalChars?: number
  read?: string
  logTail?: string
}

export interface RunCommandOptions {
  timeoutMs?: number
  stallTimeoutMs?: number
  maxWallTimeMs?: number
  env?: Record<string, string | undefined>
  allowEnvKeys?: readonly string[]
  extraSecrets?: readonly string[]
  runInBackground?: boolean
  maxInlineChars?: number
}

export interface AsyncJobManagerDefaults {
  stallTimeoutMs?: number
  maxWallTimeMs?: number
  allowEnvKeys?: readonly string[]
}

function safeSliceHeadChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let end = maxChars
  const lastCode = text.charCodeAt(end - 1)
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end = Math.max(0, end - 1)
  }
  return sliceUtf8Bytes(text.slice(0, end), Buffer.byteLength(text.slice(0, end), 'utf8'))
}

function safeSliceTailChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  let start = text.length - maxChars
  const firstCode = text.charCodeAt(start)
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff && start + 1 < text.length) {
    start += 1
  }
  return sliceUtf8BytesTail(text.slice(start), Buffer.byteLength(text.slice(start), 'utf8'))
}

export function truncateInlineOutput(
  text: string,
  maxChars: number,
  jobId: string,
  stream: 'stdout' | 'stderr',
  headHint?: string,
  reportedTotalChars?: number,
): { text: string; truncated: boolean; totalChars: number } {
  const cleanText = normalizeTerminalOutput(text)
  const cleanHeadHint = headHint ? normalizeTerminalOutput(headHint) : undefined
  const totalChars = Math.max(cleanText.length, reportedTotalChars ?? cleanText.length)
  if (maxChars <= 0 || totalChars <= maxChars) {
    return { text: cleanText, truncated: false, totalChars }
  }
  const headLen = Math.min(INLINE_HEAD_CHARS, Math.floor(maxChars * 0.25))
  const tailLen = Math.max(0, maxChars - headLen)
  const head = safeSliceHeadChars(cleanHeadHint && cleanHeadHint.length >= headLen ? cleanHeadHint : cleanText, headLen)
  const tail = tailLen > 0 ? safeSliceTailChars(cleanText, tailLen) : ''
  const omitted = Math.max(1, totalChars - head.length - tail.length)
  const marker = `\n... [${stream} truncated ${omitted} of ${totalChars} chars; recall full log via superagent_read("job/${jobId}") or job_output(job_id="${jobId}", offset=0, limit=${DEFAULT_LOG_PAGE_CHARS})] ...\n`
  return {
    text: `${head}${marker}${tail}`,
    truncated: true,
    totalChars,
  }
}

export class AsyncJobManager extends EventEmitter implements JobLogProvider {
  private readonly jobs = new Map<string, ManagedJob>()
  private readonly procs = new Map<string, ChildProcess>()
  private readonly buffers = new Map<string, FoldingLineBuffer>()
  private seq = 0

  constructor(
    private readonly logsDir: string,
    private readonly defaults: AsyncJobManagerDefaults = {},
  ) {
    super()
    mkdirSync(logsDir, { recursive: true })
  }

  async runCommand(
    ownerId: string,
    command: string,
    cwd: string,
    options: RunCommandOptions = {},
  ): Promise<RunCommandResult> {
    const timeoutMs = options.runInBackground ? 0 : (options.timeoutMs ?? 5000)
    const stallTimeoutMs = options.stallTimeoutMs ?? this.defaults.stallTimeoutMs ?? DEFAULT_STALL_TIMEOUT_MS
    const maxWallTimeMs = options.maxWallTimeMs ?? this.defaults.maxWallTimeMs ?? DEFAULT_MAX_WALL_TIME_MS
    const maxInlineChars = options.maxInlineChars ?? DEFAULT_INLINE_OUTPUT_CHARS
    const allowEnvKeys = options.allowEnvKeys ?? this.defaults.allowEnvKeys ?? []
    const knownSecrets = [...collectHostEnvSecrets(process.env), ...(options.extraSecrets ?? [])]
    const redact = (s: string) => redactText(s, knownSecrets)
    const safeCommandLabel = redact(command)

    const id = `job-${Date.now().toString(36)}-${++this.seq}`
    const logFile = join(this.logsDir, `${id}.log`)
    const cleanEnv = scrubChildEnvironment(process.env, options.env, allowEnvKeys)

    const startedMs = Date.now()
    const child = spawn(command, {
      cwd,
      env: cleanEnv,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
    })

    const job: ManagedJob = {
      id,
      ownerId,
      command: safeCommandLabel,
      cwd,
      pid: child.pid,
      status: 'running',
      startedAt: new Date(startedMs).toISOString(),
      logFile,
    }
    this.jobs.set(id, job)
    this.procs.set(id, child)

    const logStream = createWriteStream(logFile, { flags: 'a', mode: 0o600 })
    const lineBuffer = new FoldingLineBuffer({
      maxLines: 50,
      redact,
      onLine: (line, replacedPrevious) => {
        if (!replacedPrevious) {
          logStream.write(line + '\n')
        }
      },
    }, startedMs)
    this.buffers.set(id, lineBuffer)

    const stdoutBuf = new FoldingLineBuffer({ maxLines: 200, redact }, startedMs)
    const stderrBuf = new FoldingLineBuffer({ maxLines: 200, redact }, startedMs)
    let stdoutRaw = ''
    let stderrRaw = ''
    let stdoutHead = ''
    let stderrHead = ''
    let stdoutTotalChars = 0
    let stderrTotalChars = 0
    let settled = false
    let stoppedErr: StoppedError | undefined
    let watchdogTimer: ReturnType<typeof setInterval> | undefined

    child.stdout?.on('data', chunk => {
      const now = Date.now()
      const raw = String(chunk)
      lineBuffer.push(raw, now)
      stdoutBuf.push(raw, now)
      const s = redact(raw)
      stdoutTotalChars += s.length
      if (stdoutHead.length < INLINE_HEAD_CHARS) {
        stdoutHead += safeSliceHeadChars(s, INLINE_HEAD_CHARS - stdoutHead.length)
      }
      stdoutRaw += s
      if (Buffer.byteLength(stdoutRaw, 'utf8') > 65_536) stdoutRaw = sliceUtf8BytesTail(stdoutRaw, 65_536)
    })

    child.stderr?.on('data', chunk => {
      const now = Date.now()
      const raw = String(chunk)
      lineBuffer.push(raw, now)
      stderrBuf.push(raw, now)
      const s = redact(raw)
      stderrTotalChars += s.length
      if (stderrHead.length < INLINE_HEAD_CHARS) {
        stderrHead += safeSliceHeadChars(s, INLINE_HEAD_CHARS - stderrHead.length)
      }
      stderrRaw += s
      if (Buffer.byteLength(stderrRaw, 'utf8') > 65_536) stderrRaw = sliceUtf8BytesTail(stderrRaw, 65_536)
    })

    const triggerWatchdogStop = (reason: StopReason, limitMs: number) => {
      if (settled || stoppedErr || job.status !== 'running') return
      const elapsedMs = Date.now() - startedMs
      const tailSnap = lineBuffer.tail(20)
      stoppedErr = new StoppedError(reason, `Command (${safeCommandLabel.slice(0, 80)})`, limitMs, elapsedMs, tailSnap)
      job.stopReason = reason
      job.retryForbidden = true
      job.status = 'failed'
      const banner = `\n[procwatch:${reason}] ${stoppedErr.message}\n`
      stderrRaw += banner
      stderrTotalChars += banner.length
      logStream.write(banner)
      void killProcessTree(child, job.pid, 500)
    }

    if (stallTimeoutMs > 0 || maxWallTimeMs > 0) {
      const effectiveMin = Math.min(
        stallTimeoutMs > 0 ? stallTimeoutMs : Number.POSITIVE_INFINITY,
        maxWallTimeMs > 0 ? maxWallTimeMs : Number.POSITIVE_INFINITY,
      )
      const pollMs = Math.min(Math.max(25, Math.floor(effectiveMin / 4)), 1000)
      watchdogTimer = setInterval(() => {
        if (settled || job.status !== 'running') {
          if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = undefined }
          return
        }
        const now = Date.now()
        if (stallTimeoutMs > 0 && now - lineBuffer.lastActivity() >= stallTimeoutMs) {
          if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = undefined }
          triggerWatchdogStop('stalled', stallTimeoutMs)
          return
        }
        if (maxWallTimeMs > 0 && now - startedMs >= maxWallTimeMs) {
          if (watchdogTimer) { clearInterval(watchdogTimer); watchdogTimer = undefined }
          triggerWatchdogStop('timeout', maxWallTimeMs)
        }
      }, pollMs)
      watchdogTimer.unref?.()
    }

    const completion = new Promise<{ exitCode: number | null }>((resolve) => {
      const finish = (code: number | null) => {
        if (settled) return
        settled = true
        if (watchdogTimer) {
          clearInterval(watchdogTimer)
          watchdogTimer = undefined
        }
        this.procs.delete(id)
        lineBuffer.flush()
        stdoutBuf.flush()
        stderrBuf.flush()

        const effectiveCode = stoppedErr ? (code && code !== 0 ? code : 1) : code
        if (job.status === 'running') {
          job.status = effectiveCode === 0 ? 'completed' : 'failed'
        }
        job.exitCode = effectiveCode
        job.finishedAt = new Date().toISOString()

        let finalized = false
        const done = () => {
          if (finalized) return
          finalized = true
          const foldedTail = lineBuffer.tail(40)
          const outputTail = stoppedErr
            ? [foldedTail, `[procwatch:${stoppedErr.stopReason}] ${stoppedErr.message}`].filter(Boolean).join('\n')
            : foldedTail
          this.emit('job.completed', { job: { ...job }, outputTail })
          resolve({ exitCode: effectiveCode })
        }
        logStream.once('close', done)
        logStream.once('error', done)
        logStream.end()
      }
      child.on('close', code => finish(code))
      child.on('error', err => {
        const msg = `\n[spawn error] ${redact(err.message)}\n`
        stderrRaw += msg
        stderrTotalChars += msg.length
        logStream.write(msg)
        finish(1)
      })
    })

    if (timeoutMs <= 0) {
      return { completed: false, started: true, jobId: id, pid: job.pid, read: `job/${id}`, logTail: '' }
    }

    const race = await Promise.race([
      completion.then(res => ({ kind: 'done' as const, ...res })),
      new Promise<{ kind: 'timeout' }>(resolve => {
        const t = setTimeout(() => resolve({ kind: 'timeout' }), timeoutMs)
        t.unref?.()
      }),
    ])

    if (race.kind === 'done') {
      const finalOut = stdoutRaw.includes('\r') ? stdoutBuf.allLines().join('\n') : stdoutRaw
      const finalErr = stderrRaw.includes('\r')
        ? [stderrBuf.allLines().join('\n'), stoppedErr ? `[procwatch:${stoppedErr.stopReason}] ${stoppedErr.message}` : ''].filter(Boolean).join('\n')
        : stderrRaw
      const outRes = truncateInlineOutput(finalOut, maxInlineChars, id, 'stdout', stdoutHead, stdoutTotalChars)
      const errRes = truncateInlineOutput(finalErr, maxInlineChars, id, 'stderr', stderrHead, stderrTotalChars)
      const anyTruncated = outRes.truncated || errRes.truncated
      return {
        completed: true,
        jobId: id,
        pid: job.pid,
        exitCode: race.exitCode,
        ...(job.stopReason ? { stopReason: job.stopReason, retryForbidden: true } : {}),
        stdout: outRes.text,
        stderr: errRes.text,
        ...(outRes.truncated ? { stdoutTruncated: true, stdoutTotalChars: outRes.totalChars } : {}),
        ...(errRes.truncated ? { stderrTruncated: true, stderrTotalChars: errRes.totalChars } : {}),
        ...(anyTruncated ? { read: `job/${id}` } : {}),
      }
    }
    return {
      completed: false,
      started: true,
      jobId: id,
      pid: job.pid,
      read: `job/${id}`,
      logTail: this.tail(id, 20),
    }
  }

  list(ownerId?: string): ManagedJob[] {
    const all = [...this.jobs.values()]
    return ownerId ? all.filter(j => j.ownerId === ownerId) : all
  }

  listJobs(ownerId?: string): ReadonlyArray<Omit<JobLogSnapshot, 'content'>> {
    return this.list(ownerId)
  }

  get(jobId: string): (ManagedJob & { logTail: string; read: string }) | undefined {
    const job = this.jobs.get(jobId)
    return job ? { ...job, logTail: this.tail(jobId, 50), read: `job/${jobId}` } : undefined
  }

  readJobLog(jobId: string): JobLogSnapshot | undefined {
    const job = this.jobs.get(jobId)
    if (!job) return undefined
    let content = ''
    if (existsSync(job.logFile)) {
      try { content = readFileSync(job.logFile, 'utf8') } catch { content = '' }
    }
    if (!content) {
      const buf = this.buffers.get(jobId)
      if (buf) content = buf.tail(50)
    }
    return {
      id: job.id,
      ownerId: job.ownerId,
      command: job.command,
      status: job.status,
      exitCode: job.exitCode,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      content,
    }
  }

  readLogPage(jobId: string, offset = 0, limit = DEFAULT_LOG_PAGE_CHARS) {
    const snap = this.readJobLog(jobId)
    if (!snap) return undefined
    const safeOffset = Math.min(snap.content.length, Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0)))
    const safeLimit = Math.max(1, Math.min(Math.floor(Number.isFinite(limit) ? limit : DEFAULT_LOG_PAGE_CHARS), 16_000))
    const end = Math.min(snap.content.length, safeOffset + safeLimit)
    return {
      resource: `job/${snap.id}`,
      jobId: snap.id,
      ownerId: snap.ownerId,
      command: snap.command,
      status: snap.status,
      exitCode: snap.exitCode,
      offset: safeOffset,
      total_chars: snap.content.length,
      next_offset: end < snap.content.length ? end : null,
      text: snap.content.slice(safeOffset, end),
      read: `job/${snap.id}`,
    }
  }

  tail(jobId: string, lines = 40): string {
    const buf = this.buffers.get(jobId)
    if (buf) {
      const folded = buf.tail(lines)
      if (folded) return truncateHeadTailWithByteNotice(normalizeTerminalOutput(folded), 8192).text
    }
    const job = this.jobs.get(jobId)
    if (!job || !existsSync(job.logFile)) return ''
    try {
      const text = normalizeTerminalOutput(readFileSync(job.logFile, 'utf8'))
      const sliced = text.split('\n').slice(-lines).join('\n').trim()
      return truncateHeadTailWithByteNotice(sliced, 8192).text
    } catch {
      return ''
    }
  }

  kill(jobId: string): boolean {
    const job = this.jobs.get(jobId)
    if (!job || job.status !== 'running') return false
    job.status = 'killed'
    const child = this.procs.get(jobId)
    const pid = child?.pid ?? job.pid
    if (pid) {
      try {
        if (process.platform === 'win32') {
          execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore', windowsHide: true })
        } else {
          try { process.kill(-pid, 'SIGTERM') } catch { process.kill(pid, 'SIGKILL') }
          void killProcessTree(child, pid, 1000)
        }
      } catch { /* already exited */ }
    }
    return true
  }

  killAll(ownerId?: string): number {
    let count = 0
    for (const job of this.list(ownerId)) {
      if (job.status === 'running' && this.kill(job.id)) count++
    }
    return count
  }
}
