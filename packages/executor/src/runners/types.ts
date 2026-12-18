/** Shared interfaces for Headless/BYOM Worker runners, full-duplex event channels, execution backends, and persistent transcripts. */
import { appendFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import {
  collectHostEnvSecrets, redactStructuredArgs,
  type Assignment, type EngineForExecutor, type KnowledgeProvider, type Prompts, type ResolvedWorkspaceCustomizations, type Settings, type StageNodeSpec, type Store, type Ticket, type TicketInput, type TranscriptProvider,
} from '@superagent/core'
import type { AsyncJobManager, RunCommandOptions, RunCommandResult } from '../async-jobs.js'
import {
  captureWorkspaceSnapshot, executeApplyEdits, executeBatchSearch, executeQuickOutline, executeRunChecks,
  unwrapRedundantWindowsPowerShell,
  type ApplyEditsArgs, type ApplyEditsResult, type BatchSearchArgs, type BatchSearchResult,
  type QuickOutlineArgs, type QuickOutlineResult, type RunChecksArgs, type RunChecksResult,
  type WorkspaceSnapshotResult,
} from '../fast-tools/index.js'
import type { ExternalWriteGuardrail } from '../guardrail-service.js'
import type { ExternalMcpHub } from '../mcp-client.js'

export type LiveWorkerEvent =
  | { kind: 'ticket-input'; inputId: string; summary: string; raw: TicketInput }
  | { kind: 'job-completed'; jobId: string; command: string; status: string; exitCode?: number | null; outputTail: string; nodeId?: string }

export interface WorkerExecutionBackend {
  readonly kind: 'local' | 'byom'
  readonly nodeId?: string
  readFile(path: string, startLine?: number, endLine?: number): Promise<{ path: string; content: string; totalLines: number }>
  writeFile(path: string, content: string): Promise<{ written: boolean; path: string }>
  editFile(path: string, target: string, replacement: string): Promise<{ edited: boolean; path: string; replacements: number }>
  listFiles(path?: string): Promise<{ entries: Array<{ name: string; type: 'dir' | 'file' }> }>
  runCommand(ownerId: string, command: string, timeoutMs: number, env?: Record<string, string | undefined>): Promise<RunCommandResult>
  jobOutput(jobId?: string, ownerId?: string, offset?: number, limit?: number): Promise<unknown>
  jobKill(jobId: string): Promise<{ killed: boolean }>
  hasRunningJobs(ownerId: string): Promise<boolean>
  mcpListTools?(server?: string, tool?: string): Promise<Record<string, unknown>>
  mcpCallTool?(server: string, tool: string, args: Record<string, unknown>): Promise<unknown>
  batchSearch?(args: BatchSearchArgs): Promise<BatchSearchResult>
  quickOutline?(args: QuickOutlineArgs): Promise<QuickOutlineResult>
  applyEdits?(args: ApplyEditsArgs): Promise<ApplyEditsResult>
  runChecks?(args: RunChecksArgs): Promise<RunChecksResult>
  workspaceSnapshot?(): Promise<WorkspaceSnapshotResult>
}

export interface ErrorHintMatch {
  entryId: string
  hint: string
}

export type ErrorHintLookup = (errorText: string, ticketId: string, workspaceDir?: string) => ErrorHintMatch | undefined

export interface WorkerToolContext {
  ticket: Ticket
  assignment: Assignment
  directory: string
  settings: Settings
  engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext' | 'bindThread'>
  store: Store
  prompts: Prompts
  jobs: AsyncJobManager
  env: Record<string, string | undefined>
  backend?: WorkerExecutionBackend
  guardrail?: ExternalWriteGuardrail
  customizations?: ResolvedWorkspaceCustomizations
  mcpHub?: ExternalMcpHub
  knowledge?: KnowledgeProvider
  errorHintLookup?: ErrorHintLookup
}

export interface WorkerRunTelemetry {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  eqTokens: number
  turns: number
  toolCalls: number
  logicalOps: number
}

export interface WorkerRunResult {
  reported: boolean
  summary?: string
  telemetry?: WorkerRunTelemetry
}

export interface WorkerRunContext extends WorkerToolContext {
  initialPrompt: string
  signal: AbortSignal
  appendTranscript(entry: Record<string, unknown>): void
  drainEvents?(): LiveWorkerEvent[]
  waitForEvents?(timeoutMs: number, signal?: AbortSignal): Promise<LiveWorkerEvent[]>
  markInputsRead?(inputIds: string[]): void
  backgroundWaitMs?: number
  llmFetch?: typeof fetch
  stageSpec?: StageNodeSpec
  forceReadOnlyTurn?: boolean
  submitGateResult?: (raw: unknown) => Promise<{ accepted: boolean; stage: string; decision: string; nextAction: string }>
  onRunTelemetry?: (telemetry: WorkerRunTelemetry) => void
}

export interface WorkerRunner {
  readonly kind: 'dsh-cli' | 'openai-compat'
  run(ctx: WorkerRunContext): Promise<WorkerRunResult>
}

function resolveRealSafe(p: string): string {
  try {
    return realpathSync.native ? realpathSync.native(p) : realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function isOutsideRoot(realRoot: string, candidate: string): boolean {
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const normCand = process.platform === 'win32' ? candidate.toLowerCase() : candidate
  const rel = relative(normRoot, normCand)
  return rel.startsWith('..') || isAbsolute(rel)
}

export function safeWorkspacePath(root: string, relOrAbs: string): string {
  const realRoot = resolveRealSafe(resolve(root))
  const lexicalTarget = resolve(realRoot, relOrAbs)
  if (isOutsideRoot(realRoot, lexicalTarget)) {
    throw new Error(`Path escapes ticket workspace: ${relOrAbs}`)
  }

  // Check dangling or existing symlink at the target itself before walking ancestors
  try {
    const st = lstatSync(lexicalTarget)
    if (st.isSymbolicLink()) {
      const linkDest = resolve(dirname(lexicalTarget), readlinkSync(lexicalTarget))
      const realDest = existsSync(linkDest) ? resolveRealSafe(linkDest) : linkDest
      if (isOutsideRoot(realRoot, realDest)) {
        throw new Error(`Symlink escapes ticket workspace: ${relOrAbs}`)
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('escapes ticket workspace')) throw err
    /* target does not exist yet */
  }

  // Walk up to deepest existing ancestor and resolve its canonical realpath
  const missingSegments: string[] = []
  let cursor = lexicalTarget
  while (!existsSync(cursor)) {
    const parent = dirname(cursor)
    if (parent === cursor) break
    // Guard against broken symlinks along intermediate components
    try {
      const st = lstatSync(cursor)
      if (st.isSymbolicLink()) {
        const linkDest = resolve(parent, readlinkSync(cursor))
        if (isOutsideRoot(realRoot, linkDest)) {
          throw new Error(`Symlink escapes ticket workspace: ${relOrAbs}`)
        }
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('escapes ticket workspace')) throw err
    }
    missingSegments.unshift(basename(cursor))
    cursor = parent
  }

  const realAncestor = resolveRealSafe(cursor)
  const canonicalTarget = missingSegments.length > 0
    ? resolve(realAncestor, ...missingSegments)
    : realAncestor

  if (isOutsideRoot(realRoot, canonicalTarget)) {
    throw new Error(`Path escapes ticket workspace: ${relOrAbs}`)
  }
  return canonicalTarget
}

export function createLocalExecutionBackend(
  directory: string,
  jobs: AsyncJobManager,
  jobDefaults?: Pick<RunCommandOptions, 'stallTimeoutMs' | 'maxWallTimeMs' | 'allowEnvKeys' | 'extraSecrets'>,
): WorkerExecutionBackend {
  return {
    kind: 'local',
    async readFile(path: string, startLine?: number, endLine?: number) {
      const p = safeWorkspacePath(directory, path)
      const lines = readFileSync(p, 'utf8').split(/\r?\n/)
      const start = Math.max(1, Number(startLine ?? 1)) - 1
      const end = endLine ? Number(endLine) : Math.min(lines.length, start + 200)
      return { path, content: lines.slice(start, end).join('\n'), totalLines: lines.length }
    },
    async writeFile(path: string, content: string) {
      const p = safeWorkspacePath(directory, path)
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, content, 'utf8')
      return { written: true, path }
    },
    async editFile(path: string, target: string, replacement: string) {
      if (!target) throw new Error('target must be a non-empty string')
      const p = safeWorkspacePath(directory, path)
      const before = readFileSync(p, 'utf8')
      if (!before.includes(target)) throw new Error(`Target text not found in ${path}`)
      const parts = before.split(target)
      const replacements = parts.length - 1
      writeFileSync(p, parts.join(replacement), 'utf8')
      return { edited: true, path, replacements }
    },
    async listFiles(path = '.') {
      const p = safeWorkspacePath(directory, path)
      if (!existsSync(p)) return { entries: [] }
      return { entries: readdirSync(p, { withFileTypes: true }).map(e => ({ name: e.name, type: e.isDirectory() ? 'dir' as const : 'file' as const })) }
    },
    async runCommand(ownerId: string, command: string, timeoutMs: number, env?: Record<string, string | undefined>) {
      return await jobs.runCommand(ownerId, command, directory, { ...jobDefaults, timeoutMs, env })
    },
    async jobOutput(jobId?: string, ownerId?: string, offset?: number, limit?: number) {
      if (!jobId) return { jobs: jobs.list(ownerId) }
      if (offset !== undefined || limit !== undefined) {
        return jobs.readLogPage(jobId, offset ?? 0, limit) ?? { found: false }
      }
      return jobs.get(jobId) ?? { found: false }
    },
    async jobKill(jobId: string) {
      return { killed: jobs.kill(jobId) }
    },
    async hasRunningJobs(ownerId: string) {
      return jobs.list(ownerId).some(j => j.status === 'running')
    },
    async batchSearch(args: BatchSearchArgs) {
      return await executeBatchSearch(directory, args)
    },
    async quickOutline(args: QuickOutlineArgs) {
      return await executeQuickOutline(directory, args)
    },
    async applyEdits(args: ApplyEditsArgs) {
      return await executeApplyEdits(directory, args, {
        runVerify: async (command, timeoutMs) => {
          const res = await jobs.runCommand('local-apply-edits', unwrapRedundantWindowsPowerShell(command), directory, {
            ...jobDefaults,
            timeoutMs,
            env: { CI: '1' },
          })
          return {
            exitCode: res.exitCode ?? null,
            output: [res.stdout, res.stderr].filter(Boolean).join('\n') || res.logTail || '',
          }
        },
      })
    },
    async runChecks(args: RunChecksArgs) {
      return await executeRunChecks(directory, args, async (command, timeoutMs) => {
        const res = await jobs.runCommand('local-run-checks', command, directory, {
          ...jobDefaults,
          timeoutMs,
          env: { CI: '1' },
        })
        return {
          exitCode: res.exitCode ?? null,
          stdout: res.stdout,
          stderr: res.stderr,
          error: res.completed ? undefined : 'Timed out / moved to background',
        }
      })
    },
    async workspaceSnapshot() {
      return await captureWorkspaceSnapshot(directory)
    },
  }
}

/** Full-duplex in-process event queue used to wake running or background-waiting Workers on new inputs or async job completion. */
export class LiveWorkerSession {
  private readonly queue: LiveWorkerEvent[] = []
  private readonly waiters: Array<() => void> = []
  private closed = false

  push(event: LiveWorkerEvent): void {
    if (this.closed) return
    if (event.kind === 'ticket-input' && this.queue.some(e => e.kind === 'ticket-input' && e.inputId === event.inputId)) return
    this.queue.push(event)
    for (const wake of this.waiters.splice(0)) wake()
  }

  drain(): LiveWorkerEvent[] {
    return this.queue.splice(0)
  }

  hasPending(): boolean {
    return this.queue.length > 0
  }

  waitForEvents(timeoutMs: number, signal?: AbortSignal): Promise<LiveWorkerEvent[]> {
    if (this.queue.length > 0 || this.closed || signal?.aborted || timeoutMs <= 0) {
      return Promise.resolve(this.drain())
    }
    return new Promise<LiveWorkerEvent[]>(resolveWait => {
      let done = false
      const finish = () => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', finish)
        const idx = this.waiters.indexOf(finish)
        if (idx >= 0) this.waiters.splice(idx, 1)
        resolveWait(this.drain())
      }
      const timer = setTimeout(finish, timeoutMs)
      timer.unref?.()
      signal?.addEventListener('abort', finish, { once: true })
      this.waiters.push(finish)
    })
  }

  close(): void {
    this.closed = true
    for (const wake of this.waiters.splice(0)) wake()
  }
}

function sanitizeTranscriptEntry(entry: Record<string, unknown>): Record<string, unknown> {
  const { redacted } = redactStructuredArgs(entry, collectHostEnvSecrets(process.env))
  const origMeta = entry.meta
  const redMeta = redacted.meta
  if (
    origMeta && typeof origMeta === 'object' && !Array.isArray(origMeta)
    && redMeta && typeof redMeta === 'object' && !Array.isArray(redMeta)
  ) {
    const om = origMeta as Record<string, unknown>
    const rm = redMeta as Record<string, unknown>
    // @biz BIZ-20261208-01 [RULE-03]: 保留数值型 Token 遥测计数器，避免被核心脱敏正则误判为密钥字符串
    if (typeof om.eqTokens === 'number' && Number.isFinite(om.eqTokens)) {
      rm.eqTokens = om.eqTokens
    }
    if (om.usage && typeof om.usage === 'object' && !Array.isArray(om.usage)) {
      const ou = om.usage as Record<string, unknown>
      const ru = (rm.usage && typeof rm.usage === 'object' && !Array.isArray(rm.usage))
        ? (rm.usage as Record<string, unknown>)
        : {}
      for (const k of ['inputTokens', 'cacheReadTokens', 'outputTokens'] as const) {
        if (typeof ou[k] === 'number' && Number.isFinite(ou[k])) {
          ru[k] = ou[k]
        }
      }
      rm.usage = ru
    }
  }
  return redacted
}

export class InMemoryTranscriptStore implements TranscriptProvider {
  private readonly entries = new Map<string, Record<string, unknown>[]>()

  append(ticketId: string, entry: Record<string, unknown>): void {
    const redacted = sanitizeTranscriptEntry(entry)
    let list = this.entries.get(ticketId)
    if (!list) {
      list = []
      this.entries.set(ticketId, list)
    }
    list.push({ at: new Date().toISOString(), ...redacted })
    if (list.length > 500) list.splice(0, list.length - 500)
  }

  async inspect(ticketId: string, limit = 30): Promise<readonly Record<string, unknown>[]> {
    const list = this.entries.get(ticketId) ?? []
    return list.slice(-limit)
  }

  listRecent(limit = 20): Array<{ ticketId: string; entries: Record<string, unknown>[] }> {
    const all = [...this.entries.entries()].reverse().slice(0, Math.max(0, limit))
    return all.map(([ticketId, entries]) => ({ ticketId, entries: [...entries] }))
  }
}

/** Persistent JSONL transcript store with in-memory hot cache for fast reads and crash-recovery replay. */
export class FileTranscriptStore implements TranscriptProvider {
  private readonly cache = new Map<string, Record<string, unknown>[]>()

  constructor(private readonly dir: string) {
    mkdirSync(dir, { recursive: true })
  }

  private filePath(ticketId: string): string {
    const safe = ticketId.replace(/[^a-zA-Z0-9._-]/g, '_')
    return join(this.dir, `${safe}.jsonl`)
  }

  append(ticketId: string, entry: Record<string, unknown>): void {
    const redacted = sanitizeTranscriptEntry(entry)
    const record = { at: new Date().toISOString(), ...redacted }
    let list = this.cache.get(ticketId)
    if (!list) {
      list = this.loadFromDisk(ticketId)
      this.cache.set(ticketId, list)
    }
    list.push(record)
    if (list.length > 500) list.splice(0, list.length - 500)
    try {
      mkdirSync(this.dir, { recursive: true })
      appendFileSync(this.filePath(ticketId), JSON.stringify(record) + '\n', 'utf8')
    } catch { /* best effort persistence */ }
  }

  private loadFromDisk(ticketId: string): Record<string, unknown>[] {
    const p = this.filePath(ticketId)
    if (!existsSync(p)) return []
    try {
      const lines = readFileSync(p, 'utf8').split(/\r?\n/).filter(Boolean)
      const parsed: Record<string, unknown>[] = []
      for (const line of lines.slice(-500)) {
        try { parsed.push(JSON.parse(line) as Record<string, unknown>) } catch { /* skip malformed line */ }
      }
      return parsed
    } catch {
      return []
    }
  }

  async inspect(ticketId: string, limit = 30): Promise<readonly Record<string, unknown>[]> {
    let list = this.cache.get(ticketId)
    if (!list) {
      list = this.loadFromDisk(ticketId)
      if (list.length) this.cache.set(ticketId, list)
    }
    return list.slice(-limit)
  }

  listRecent(limit = 20): Array<{ ticketId: string; entries: Record<string, unknown>[] }> {
    if (!existsSync(this.dir)) return []
    const files = readdirSync(this.dir)
      .filter(name => name.endsWith('.jsonl'))
      .map(name => {
        const full = join(this.dir, name)
        let mtimeMs = 0
        try { mtimeMs = statSync(full).mtimeMs } catch { /* ignore */ }
        return { ticketId: basename(name, '.jsonl'), mtimeMs }
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, Math.max(0, limit))

    return files.map(({ ticketId }) => {
      const entries = this.cache.get(ticketId) ?? this.loadFromDisk(ticketId)
      return { ticketId, entries: [...entries] }
    })
  }
}
