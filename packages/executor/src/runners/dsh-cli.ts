/** DSH CLI headless runner: executes isolated workers via `dsh --profile headless --json` with ProcWatch stall/wall-time protection. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { collectHostEnvSecrets, redactText, scrubChildEnvironment } from '@superagent/core'
import { FoldingLineBuffer, StoppedError, killProcessTree, type StopReason } from '../procwatch.js'
import type { WorkerRunContext, WorkerRunner } from './types.js'

export interface DshCliRunnerOptions {
  dshBinary?: string
  args?: readonly string[]
  stallTimeoutMs?: number
  maxWallTimeMs?: number
}

export class DshCliRunner implements WorkerRunner {
  readonly kind = 'dsh-cli' as const
  private readonly dshBinary: string
  private readonly customArgs?: readonly string[]
  private readonly stallTimeoutMsOverride?: number
  private readonly maxWallTimeMsOverride?: number

  constructor(dshBinaryOrOptions: string | DshCliRunnerOptions = 'dsh') {
    if (typeof dshBinaryOrOptions === 'string') {
      this.dshBinary = dshBinaryOrOptions
    } else {
      this.dshBinary = dshBinaryOrOptions.dshBinary ?? 'dsh'
      this.customArgs = dshBinaryOrOptions.args
      this.stallTimeoutMsOverride = dshBinaryOrOptions.stallTimeoutMs
      this.maxWallTimeMsOverride = dshBinaryOrOptions.maxWallTimeMs
    }
  }

  async run(ctx: WorkerRunContext): Promise<{ reported: boolean; summary?: string }> {
    const cleanEnv = scrubChildEnvironment(process.env, ctx.env)
    const knownSecrets = collectHostEnvSecrets(process.env)
    const redact = (s: string) => redactText(s, knownSecrets)

    const stallTimeoutMs = this.stallTimeoutMsOverride ?? (ctx.settings.executor.stallTimeoutSeconds ?? 180) * 1000
    const maxWallTimeMs = this.maxWallTimeMsOverride ?? (ctx.settings.executor.maxJobTimeoutSeconds ?? 1800) * 1000
    const startedMs = Date.now()
    const lineBuffer = new FoldingLineBuffer({ maxLines: 50, redact }, startedMs)

    const args = this.customArgs ? [...this.customArgs] : ['--profile', 'headless', '--json', '-']
    const child = spawn(this.dshBinary, args, {
      cwd: ctx.directory,
      env: cleanEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    let settled = false
    let stoppedErr: StoppedError | undefined
    let watchdogTimer: ReturnType<typeof setInterval> | undefined

    const triggerWatchdogStop = (reason: StopReason, limitMs: number) => {
      if (settled || stoppedErr) return
      const elapsedMs = Date.now() - startedMs
      stoppedErr = new StoppedError(reason, 'dsh headless runner', limitMs, elapsedMs, lineBuffer.tail(20))
      ctx.appendTranscript({
        source: 'dsh-cli',
        event: 'procwatch.stopped',
        stopReason: reason,
        limitMs,
        elapsedMs,
        tail: lineBuffer.tail(10),
      })
      void killProcessTree(child, child.pid, 500)
    }

    if (stallTimeoutMs > 0 || maxWallTimeMs > 0) {
      const effectiveMin = Math.min(
        stallTimeoutMs > 0 ? stallTimeoutMs : Number.POSITIVE_INFINITY,
        maxWallTimeMs > 0 ? maxWallTimeMs : Number.POSITIVE_INFINITY,
      )
      const pollMs = Math.min(Math.max(25, Math.floor(effectiveMin / 4)), 1000)
      watchdogTimer = setInterval(() => {
        if (settled || stoppedErr) {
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

    const onAbort = () => {
      void killProcessTree(child, child.pid, 500)
    }
    ctx.signal.addEventListener('abort', onAbort, { once: true })

    child.stdin?.on('error', () => { /* child may exit before stdin flush */ })
    child.stdin?.write(ctx.initialPrompt)
    child.stdin?.end()

    let finalMessage = ''
    let stderr = ''
    child.stdout?.on('data', chunk => {
      lineBuffer.push(String(chunk), Date.now())
    })
    const rl = createInterface({ input: child.stdout! })
    rl.on('line', line => {
      const trimmed = line.trim()
      if (!trimmed) return
      try {
        const evt = JSON.parse(trimmed) as Record<string, unknown>
        ctx.appendTranscript({ source: 'dsh-cli', ...evt })
        if (typeof evt.text === 'string') finalMessage = evt.text
        if (typeof evt.message === 'string') finalMessage = evt.message
      } catch {
        finalMessage = trimmed
        ctx.appendTranscript({ source: 'dsh-cli', raw: trimmed })
      }
    })
    child.stderr?.on('data', chunk => {
      const raw = String(chunk)
      lineBuffer.push(raw, Date.now())
      stderr += redact(raw)
      if (stderr.length > 8192) stderr = stderr.slice(-8192)
    })

    const code = await new Promise<number | null>((resolve, reject) => {
      child.on('close', c => resolve(c))
      child.on('error', err => reject(err))
    }).finally(() => {
      settled = true
      if (watchdogTimer) {
        clearInterval(watchdogTimer)
        watchdogTimer = undefined
      }
      ctx.signal.removeEventListener('abort', onAbort)
      rl.close()
    })

    if (stoppedErr && !ctx.signal.aborted) {
      throw stoppedErr
    }
    if (code !== 0 && !ctx.signal.aborted) {
      throw new Error(`dsh headless exited with code ${code}: ${stderr.slice(0, 500)}`)
    }
    const updated = ctx.store.tickets.get(ctx.ticket.id)
    const latest = updated?.assignments.find(a => a.id === ctx.assignment.id)
    return { reported: !!latest?.report, summary: finalMessage || latest?.report?.summary }
  }
}
