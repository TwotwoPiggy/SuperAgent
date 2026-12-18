/** BYOM (Bring Your Own Machine) Broker, Execution Backend & stateless edge node client implementing Brain-Hand separation. */
import { execFile } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { hostname } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { resolveCustomizations } from '@superagent/core'
import { AsyncJobManager, type ManagedJob, type RunCommandResult } from './async-jobs.js'
import {
  cloneWorktreeViaBareCache, createEphemeralCliHomeLease, loadByomState,
  maybeRefreshByomStateExpiry, saveByomStateAtomic,
  type ByomControlSignal, type ByomPersistedState, type CliAuthFileMapping, type WsControlConnection,
} from './byom-enhancements.js'
import {
  captureWorkspaceSnapshot, executeApplyEdits, executeBatchSearch, executeQuickOutline, executeRunChecks,
  rankFuzzyPaths, unwrapRedundantWindowsPowerShell, validateReadonlyGitQuery,
  type ApplyEditsArgs, type ApplyEditsResult, type BatchSearchArgs, type BatchSearchResult,
  type QuickOutlineArgs, type QuickOutlineResult, type RunChecksArgs, type RunChecksResult,
  type WorkspaceSnapshotResult,
} from './fast-tools/index.js'
import { ExternalMcpHub } from './mcp-client.js'
import { safeWorkspacePath, type WorkerExecutionBackend } from './runners/types.js'
import { syncUntrackedProjectCustomizations } from './worktree.js'

const exec = promisify(execFile)
const DEFAULT_SESSION_TTL_MS = 30 * 24 * 3600_000

export interface ByomNodeInfo {
  nodeId: string
  hostname: string
  platform: string
  workspaces: string[]
  lastHeartbeatAt: string
  status: 'online' | 'offline'
  sessionToken?: string
  sessionExpiresAt?: string
  wsConnected?: boolean
}

export type ByomOp =
  | 'exec'
  | 'read_file'
  | 'write_file'
  | 'edit_file'
  | 'list_files'
  | 'job_output'
  | 'job_kill'
  | 'kill_owner_jobs'
  | 'has_running_jobs'
  | 'prepare_worktree'
  | 'mcp_list_tools'
  | 'mcp_call_tool'
  | 'batch_search'
  | 'quick_outline'
  | 'apply_edits'
  | 'run_checks'
  | 'workspace_snapshot'

export interface ByomCommandTask {
  taskId: string
  nodeId: string
  op?: ByomOp
  command: string
  cwd: string
  timeoutMs: number
  createdAt: string
  ownerId?: string
  params?: Record<string, unknown>
}

export interface ByomTaskResult {
  taskId: string
  ok: boolean
  stdout?: string
  stderr?: string
  exitCode?: number | null
  error?: string
  data?: unknown
}

export interface ByomJobCompletedEvent {
  type: 'job.completed'
  nodeId: string
  job: ManagedJob
  outputTail: string
}

function normPath(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

export class ByomBroker extends EventEmitter {
  private readonly nodes = new Map<string, ByomNodeInfo>()
  private readonly queues = new Map<string, ByomCommandTask[]>()
  private readonly waiters = new Map<string, { nodeId: string; ownerId?: string; resolve: (res: ByomTaskResult) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>()
  private readonly pollWaiters = new Map<string, Set<() => void>>()
  private readonly wsStreams = new Map<string, WsControlConnection>()

  registerNode(info: Omit<ByomNodeInfo, 'lastHeartbeatAt' | 'status'>): ByomNodeInfo {
    const existing = this.nodes.get(info.nodeId)
    const sessionToken = existing?.sessionToken ?? `byoms_${randomBytes(20).toString('hex')}`
    const sessionExpiresAt = new Date(Date.now() + DEFAULT_SESSION_TTL_MS).toISOString()
    const full: ByomNodeInfo = {
      ...info,
      lastHeartbeatAt: new Date().toISOString(),
      status: 'online',
      sessionToken,
      sessionExpiresAt,
      wsConnected: this.wsStreams.has(info.nodeId),
    }
    this.nodes.set(full.nodeId, full)
    return full
  }

  validateNodeSessionToken(nodeId: string, token: string): boolean {
    const node = this.nodes.get(nodeId)
    if (!node?.sessionToken || node.sessionToken !== token) return false
    if (node.sessionExpiresAt && Date.now() > Date.parse(node.sessionExpiresAt)) return false
    return true
  }

  validateSessionToken(token: string, nodeId?: string): boolean {
    if (!token) return false
    if (nodeId) return this.validateNodeSessionToken(nodeId, token)
    const now = Date.now()
    for (const node of this.nodes.values()) {
      if (node.sessionToken === token && (!node.sessionExpiresAt || now <= Date.parse(node.sessionExpiresAt))) {
        return true
      }
    }
    return false
  }

  attachControlStream(nodeId: string, conn: WsControlConnection): void {
    this.wsStreams.get(nodeId)?.close()
    this.wsStreams.set(nodeId, conn)
    const node = this.nodes.get(nodeId)
    if (node) node.wsConnected = true
  }

  detachControlStream(nodeId: string, conn?: WsControlConnection): void {
    const cur = this.wsStreams.get(nodeId)
    if (cur && (!conn || cur === conn)) {
      this.wsStreams.delete(nodeId)
      const node = this.nodes.get(nodeId)
      if (node) node.wsConnected = false
    }
  }

  sendControlSignal(nodeId: string, signal: ByomControlSignal): boolean {
    return this.wsStreams.get(nodeId)?.send(signal) ?? false
  }

  pushKillJob(nodeId: string, jobId: string): boolean {
    return this.sendControlSignal(nodeId, { type: 'kill_job', jobId })
  }

  pushKillOwnerJobs(nodeId: string, ownerId: string): boolean {
    return this.sendControlSignal(nodeId, { type: 'kill_owner_jobs', ownerId })
  }

  /**
   * Synchronously cancels pending BYOM RPCs for `ownerId` on `nodeId` and instructs the remote edge node
   * (via both WebSocket control channel and queued long-poll op) to kill all running background processes for that owner.
   */
  killOwnerJobs(nodeId: string, ownerId: string): { wsPushed: boolean; queued: boolean; cancelledRpcs: number } {
    if (!nodeId || !ownerId) return { wsPushed: false, queued: false, cancelledRpcs: 0 }

    // 1. Remove queued tasks belonging to this owner so they never start after stop()
    const existingQueue = this.queues.get(nodeId)
    if (existingQueue?.length) {
      this.queues.set(nodeId, existingQueue.filter(t => t.ownerId !== ownerId || t.op === 'kill_owner_jobs'))
    }

    // 2. Immediately reject in-flight RPC waiters for this owner on this node
    let cancelledRpcs = 0
    for (const [taskId, waiter] of [...this.waiters.entries()]) {
      if (waiter.nodeId === nodeId && waiter.ownerId === ownerId) {
        clearTimeout(waiter.timer)
        this.waiters.delete(taskId)
        waiter.reject(new Error(`BYOM task ${taskId} cancelled because owner ${ownerId} stopped`))
        cancelledRpcs++
      }
    }

    // 3. Push sub-10ms WS control kill signal
    const wsPushed = this.pushKillOwnerJobs(nodeId, ownerId)

    // 4. Also enqueue a fallback kill_owner_jobs op if node is online (covers WS-disabled / HTTPS long-poll-only nodes)
    const node = this.listNodes().find(n => n.nodeId === nodeId)
    let queued = false
    if (node?.status === 'online') {
      const task: ByomCommandTask = {
        taskId: `byom-kill-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
        nodeId,
        op: 'kill_owner_jobs',
        command: '',
        cwd: node.workspaces[0] || '',
        timeoutMs: 10_000,
        createdAt: new Date().toISOString(),
        ownerId,
        params: { ownerId },
      }
      const list = this.queues.get(nodeId) ?? []
      list.push(task)
      this.queues.set(nodeId, list)
      queued = true
      const pollSet = this.pollWaiters.get(nodeId)
      if (pollSet?.size) {
        for (const wake of [...pollSet]) wake()
      }
      this.sendControlSignal(nodeId, { type: 'wake_poll' })
    }

    return { wsPushed, queued, cancelledRpcs }
  }

  closeControlStreams(): void {
    for (const conn of this.wsStreams.values()) conn.close()
    this.wsStreams.clear()
    for (const set of this.pollWaiters.values()) {
      for (const wake of set) wake()
    }
    this.pollWaiters.clear()
  }

  heartbeat(nodeId: string): ByomCommandTask[] {
    const node = this.nodes.get(nodeId)
    if (node) {
      node.lastHeartbeatAt = new Date().toISOString()
      node.status = 'online'
      node.sessionExpiresAt = new Date(Date.now() + DEFAULT_SESSION_TTL_MS).toISOString()
    }
    const queue = this.queues.get(nodeId) ?? []
    this.queues.set(nodeId, [])
    return queue
  }

  /** HTTPS Long-Polling support: returns queued tasks immediately or waits up to `waitMs` for new tasks. */
  async waitForTasks(nodeId: string, waitMs = 0): Promise<{ tasks: ByomCommandTask[]; sessionExpiresAt?: string }> {
    const immediate = this.heartbeat(nodeId)
    const node = this.nodes.get(nodeId)
    if (immediate.length > 0 || waitMs <= 0) {
      return { tasks: immediate, ...(node?.sessionExpiresAt ? { sessionExpiresAt: node.sessionExpiresAt } : {}) }
    }
    const clampedWait = Math.min(Math.max(10, waitMs), 35_000)
    await new Promise<void>(resolveWait => {
      let set = this.pollWaiters.get(nodeId)
      if (!set) {
        set = new Set()
        this.pollWaiters.set(nodeId, set)
      }
      const wake = () => {
        clearTimeout(timer)
        set?.delete(wake)
        resolveWait()
      }
      const timer = setTimeout(wake, clampedWait)
      timer.unref?.()
      set.add(wake)
    })
    const tasks = this.heartbeat(nodeId)
    return { tasks, ...(node?.sessionExpiresAt ? { sessionExpiresAt: node.sessionExpiresAt } : {}) }
  }

  listNodes(staleMs = 45_000): ByomNodeInfo[] {
    const now = Date.now()
    for (const node of this.nodes.values()) {
      if (now - Date.parse(node.lastHeartbeatAt) > staleMs) node.status = 'offline'
    }
    return [...this.nodes.values()]
  }

  selectNode(preferredNodeId?: string, workspaceHint?: string): ByomNodeInfo | undefined {
    const online = this.listNodes().filter(n => n.status === 'online')
    if (!online.length) return undefined
    if (preferredNodeId) {
      const exact = online.find(n => n.nodeId === preferredNodeId)
      if (exact) return exact
      return undefined
    }
    if (workspaceHint) {
      const target = normPath(workspaceHint)
      const matched = online.find(n => n.workspaces.some(ws => normPath(ws) === target))
      if (matched) return matched
    }
    return online[0]
  }

  dispatch(nodeId: string, command: string, cwd: string, timeoutMs = 30_000): Promise<ByomTaskResult> {
    return this.dispatchOp(nodeId, { op: 'exec', command, cwd, timeoutMs })
  }

  dispatchOp(
    nodeId: string,
    payload: { op: ByomOp; cwd: string; command?: string; ownerId?: string; timeoutMs?: number; params?: Record<string, unknown> },
    rpcTimeoutMs?: number,
  ): Promise<ByomTaskResult> {
    const node = this.listNodes().find(n => n.nodeId === nodeId)
    if (!node || node.status !== 'online') {
      return Promise.reject(new Error(`BYOM node ${nodeId} is offline or unknown`))
    }
    const timeoutMs = payload.timeoutMs ?? 30_000
    const waitMs = (rpcTimeoutMs ?? timeoutMs) + 5000
    const taskId = `byom-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
    const task: ByomCommandTask = {
      taskId,
      nodeId,
      op: payload.op,
      command: payload.command ?? '',
      cwd: payload.cwd,
      timeoutMs,
      createdAt: new Date().toISOString(),
      ...(payload.ownerId ? { ownerId: payload.ownerId } : {}),
      ...(payload.params ? { params: payload.params } : {}),
    }
    const list = this.queues.get(nodeId) ?? []
    list.push(task)
    this.queues.set(nodeId, list)

    // Wake any active HTTPS long-poll waiter AND push millisecond WS wake_poll control signal
    const pollSet = this.pollWaiters.get(nodeId)
    if (pollSet?.size) {
      for (const wake of [...pollSet]) wake()
    }
    this.sendControlSignal(nodeId, { type: 'wake_poll' })

    return new Promise((resolveTask, rejectTask) => {
      const timer = setTimeout(() => {
        this.waiters.delete(taskId)
        rejectTask(new Error(`BYOM task ${taskId} (${payload.op}) timed out after ${waitMs}ms`))
      }, waitMs)
      timer.unref?.()
      this.waiters.set(taskId, {
        nodeId,
        ...(payload.ownerId ? { ownerId: payload.ownerId } : {}),
        resolve: resolveTask,
        reject: rejectTask,
        timer,
      })
    })
  }

  async prepareWorktree(
    nodeId: string,
    params: { baseRepoDir?: string; worktreeName: string; branchPrefix: string },
  ): Promise<{ directory: string }> {
    const res = await this.dispatchOp(nodeId, {
      op: 'prepare_worktree',
      cwd: params.baseRepoDir || '',
      timeoutMs: 60_000,
      params,
    })
    if (!res.ok) throw new Error(res.error || 'BYOM prepare_worktree failed')
    const data = (res.data ?? {}) as { directory?: string }
    if (!data.directory) throw new Error('BYOM node did not return a prepared directory')
    return { directory: data.directory }
  }

  submitResult(result: ByomTaskResult): boolean {
    const waiter = this.waiters.get(result.taskId)
    if (!waiter) return false
    clearTimeout(waiter.timer)
    this.waiters.delete(result.taskId)
    waiter.resolve(result)
    return true
  }

  receiveNodeEvent(event: ByomJobCompletedEvent): boolean {
    if (!event || event.type !== 'job.completed' || !event.job?.id) return false
    this.emit('job.completed', event)
    return true
  }
}

export function createByomExecutionBackend(
  broker: ByomBroker,
  nodeId: string,
  remoteDirectory: string,
  defaultOwnerId?: string,
): WorkerExecutionBackend {
  const unwrap = <T>(res: ByomTaskResult): T => {
    if (!res.ok) throw new Error(res.error || 'BYOM remote operation failed')
    return res.data as T
  }
  const ownerField = defaultOwnerId ? { ownerId: defaultOwnerId } : {}

  return {
    kind: 'byom',
    nodeId,
    async readFile(path: string, startLine?: number, endLine?: number) {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'read_file',
        cwd: remoteDirectory,
        ...ownerField,
        params: { path, ...(startLine !== undefined ? { startLine } : {}), ...(endLine !== undefined ? { endLine } : {}) },
      }))
    },
    async writeFile(path: string, content: string) {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'write_file',
        cwd: remoteDirectory,
        ...ownerField,
        params: { path, content },
      }))
    },
    async editFile(path: string, target: string, replacement: string) {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'edit_file',
        cwd: remoteDirectory,
        ...ownerField,
        params: { path, target, replacement },
      }))
    },
    async listFiles(path = '.') {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'list_files',
        cwd: remoteDirectory,
        ...ownerField,
        params: { path },
      }))
    },
    async runCommand(ownerId: string, command: string, timeoutMs: number) {
      const res = await broker.dispatchOp(nodeId, {
        op: 'exec',
        cwd: remoteDirectory,
        command,
        ownerId: ownerId || defaultOwnerId,
        timeoutMs,
      }, Math.max(timeoutMs, 10_000))
      if (!res.ok && !res.data) throw new Error(res.error || 'BYOM exec failed')
      if (res.data && typeof res.data === 'object') return res.data as RunCommandResult
      return {
        completed: true,
        exitCode: res.exitCode ?? (res.ok ? 0 : 1),
        stdout: res.stdout,
        stderr: res.stderr,
      }
    },
    async jobOutput(jobId?: string, ownerId?: string, offset?: number, limit?: number) {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'job_output',
        cwd: remoteDirectory,
        ownerId: ownerId || defaultOwnerId,
        params: {
          ...(jobId ? { jobId } : {}),
          ...(offset !== undefined ? { offset } : {}),
          ...(limit !== undefined ? { limit } : {}),
        },
      }))
    },
    async jobKill(jobId: string) {
      broker.pushKillJob(nodeId, jobId)
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'job_kill',
        cwd: remoteDirectory,
        ...ownerField,
        params: { jobId },
      }))
    },
    async hasRunningJobs(ownerId: string) {
      const data = unwrap<{ running: boolean }>(await broker.dispatchOp(nodeId, {
        op: 'has_running_jobs',
        cwd: remoteDirectory,
        ownerId: ownerId || defaultOwnerId,
      }))
      return !!data?.running
    },
    async mcpListTools(server?: string, tool?: string) {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'mcp_list_tools',
        cwd: remoteDirectory,
        ...ownerField,
        params: { ...(server ? { server } : {}), ...(tool ? { tool } : {}) },
      }))
    },
    async mcpCallTool(server: string, tool: string, args: Record<string, unknown>) {
      return unwrap(await broker.dispatchOp(nodeId, {
        op: 'mcp_call_tool',
        cwd: remoteDirectory,
        ...ownerField,
        params: { server, tool, arguments: args },
      }))
    },
    async batchSearch(args: BatchSearchArgs): Promise<BatchSearchResult> {
      try {
        return unwrap(await broker.dispatchOp(nodeId, {
          op: 'batch_search',
          cwd: remoteDirectory,
          ...ownerField,
          params: args as unknown as Record<string, unknown>,
        }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        // @biz BIZ-20261208-01 [RULE-03]: 旧版 BYOM 边缘节点未实现批处理 op 时自动降级，保持跨版本协议兼容
        if (!/unsupported byom operation/i.test(msg)) throw err
        const queries = Array.isArray(args.queries) ? args.queries : []
        const listing = await this.listFiles('.')
        const fileNames = listing.entries.map(e => (e.type === 'dir' ? `${e.name}/` : e.name))
        const blocks: string[] = []
        let matchCount = 0
        for (let i = 0; i < queries.length; i++) {
          const q = queries[i]!
          if (q.type === 'git') {
            const gitArgs = validateReadonlyGitQuery(q.pattern)
            const cmdRes = await this.runCommand(defaultOwnerId || 'byom', `git ${gitArgs.join(' ')}`, 15_000)
            const out = (cmdRes.stdout || cmdRes.stderr || '').trim()
            blocks.push(`## Query ${i + 1} [git] ${q.pattern}\n${out || '(no matches)'}`)
            if (out) matchCount += out.split(/\r?\n/).length
          } else if (q.type === 'fuzzy') {
            const hits = rankFuzzyPaths(q.pattern, fileNames, q.maxResults ?? 30)
            matchCount += hits.length
            blocks.push(`## Query ${i + 1} [fuzzy] ${q.pattern}\n${hits.join('\n') || '(no matches)'}`)
          } else {
            blocks.push(`## Query ${i + 1} [${q.type}] ${q.pattern}\n(legacy node fallback: use list_files/read_file)`)
          }
        }
        return { text: blocks.join('\n\n'), queryCount: queries.length, matchCount, usedRipgrep: false }
      }
    },
    async quickOutline(args: QuickOutlineArgs): Promise<QuickOutlineResult> {
      try {
        return unwrap(await broker.dispatchOp(nodeId, {
          op: 'quick_outline',
          cwd: remoteDirectory,
          ...ownerField,
          params: args as unknown as Record<string, unknown>,
        }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/unsupported byom operation/i.test(msg)) throw err
        const paths = Array.isArray(args.paths) ? args.paths.slice(0, 40) : []
        const chunks = await Promise.all(paths.map(async p => {
          try {
            const f = await this.readFile(p, 1, 80)
            return `## ${p} (${f.totalLines} lines)\n${f.content.split(/\r?\n/).slice(0, 15).join('\n')}`
          } catch (e) {
            return `## ${p}\n(read error: ${e instanceof Error ? e.message : String(e)})`
          }
        }))
        return { text: chunks.join('\n\n'), fileCount: paths.length }
      }
    },
    async applyEdits(args: ApplyEditsArgs): Promise<ApplyEditsResult> {
      try {
        return unwrap(await broker.dispatchOp(nodeId, {
          op: 'apply_edits',
          cwd: remoteDirectory,
          ...ownerField,
          params: args as unknown as Record<string, unknown>,
        }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/unsupported byom operation/i.test(msg)) throw err
        const edits = Array.isArray(args.edits) ? args.edits : []
        const appliedFiles: string[] = []
        const failedFiles: Array<{ path: string; error: string }> = []
        if (!args.dryRun) {
          for (const entry of edits) {
            try {
              if (entry.create !== undefined) {
                await this.writeFile(entry.path, entry.create)
                appliedFiles.push(entry.path)
              } else if (entry.hunks?.length) {
                for (const h of entry.hunks) {
                  await this.editFile(entry.path, h.target, h.replacement)
                }
                appliedFiles.push(entry.path)
              }
            } catch (e) {
              failedFiles.push({ path: entry.path, error: e instanceof Error ? e.message : String(e) })
            }
          }
        }
        return {
          ok: failedFiles.length === 0,
          appliedFiles,
          failedFiles,
          summary: `Legacy BYOM fallback applied ${appliedFiles.length} file(s), ${failedFiles.length} failed.`,
        }
      }
    },
    async runChecks(args: RunChecksArgs): Promise<RunChecksResult> {
      try {
        return unwrap(await broker.dispatchOp(nodeId, {
          op: 'run_checks',
          cwd: remoteDirectory,
          ...ownerField,
          params: args as unknown as Record<string, unknown>,
        }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/unsupported byom operation/i.test(msg)) throw err
        const commands = Array.isArray(args.commands) ? args.commands : []
        return await executeRunChecks(remoteDirectory, { ...args, commands }, async (command, timeoutMs) => {
          const res = await this.runCommand(defaultOwnerId || 'byom', command, timeoutMs)
          return { exitCode: res.exitCode ?? null, stdout: res.stdout, stderr: res.stderr }
        })
      }
    },
    async workspaceSnapshot(): Promise<WorkspaceSnapshotResult> {
      try {
        return unwrap(await broker.dispatchOp(nodeId, {
          op: 'workspace_snapshot',
          cwd: remoteDirectory,
          ...ownerField,
        }))
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err)
        if (!/unsupported byom operation/i.test(msg)) throw err
        const listing = await this.listFiles('.')
        const entries = listing.entries.slice(0, 20).map(e => `  ${e.name}${e.type === 'dir' ? '/' : ''}`).join('\n')
        const text = `Workspace: ${remoteDirectory}\nLayout (1 level):\n${entries || '  (empty)'}`
        return {
          text,
          contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
          byteLength: Buffer.byteLength(text, 'utf8'),
          durationMs: 0,
        }
      }
    },
  }
}

export class ByomNodeClient {
  private timer?: ReturnType<typeof setInterval>
  private ws?: WebSocket
  private abortCtrl?: AbortController
  private persistedState?: ByomPersistedState
  private polling = false
  private wakeRequested = false
  private stopped = false
  private readonly jobs: AsyncJobManager
  private readonly mcpHubs = new Map<string, ExternalMcpHub>()
  private readonly nodeId: string
  private readonly workRoot: string

  constructor(private readonly options: {
    serverUrl: string
    nodeId?: string
    workspaces: string[]
    logsDir: string
    workRoot?: string
    statePath?: string
    token?: string
    pollIntervalMs?: number
    longPollMs?: number
    enableWsControl?: boolean
    cliAuthFiles?: readonly CliAuthFileMapping[]
  }) {
    const saved = options.statePath ? loadByomState(options.statePath) : undefined
    this.persistedState = saved
    this.nodeId = options.nodeId || saved?.nodeId || `node-${hostname().toLowerCase()}`
    this.workRoot = options.workRoot || join(dirname(options.logsDir), 'byom-work')
    this.jobs = new AsyncJobManager(options.logsDir)
    this.jobs.on('job.completed', (evt: { job: ManagedJob; outputTail: string }) => {
      void this.pushEvent({
        type: 'job.completed',
        nodeId: this.nodeId,
        job: evt.job,
        outputTail: evt.outputTail,
      })
    })
  }

  getSessionState(): ByomPersistedState | undefined {
    return this.persistedState
  }

  private headers(): Record<string, string> {
    // Prefer persisted node sessionToken when present, falling back to bootstrap token
    const bearer = this.persistedState?.sessionToken || this.options.token
    return {
      'content-type': 'application/json',
      'x-orchestrator-request': '1',
      'x-byom-node-id': this.nodeId,
      ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
    }
  }

  private async pushEvent(event: ByomJobCompletedEvent): Promise<void> {
    const base = this.options.serverUrl.replace(/\/+$/, '')
    try {
      await fetch(`${base}/api/byom/event`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(event),
      })
    } catch { /* best-effort push */ }
  }

  private async executeTask(task: ByomCommandTask): Promise<ByomTaskResult> {
    const op: ByomOp = task.op ?? 'exec'
    const params = task.params ?? {}

    if (op === 'read_file') {
      const p = safeWorkspacePath(task.cwd, String(params.path ?? ''))
      const lines = readFileSync(p, 'utf8').split(/\r?\n/)
      const start = Math.max(1, Number(params.startLine ?? 1)) - 1
      const end = params.endLine ? Number(params.endLine) : Math.min(lines.length, start + 200)
      return { taskId: task.taskId, ok: true, data: { path: String(params.path), content: lines.slice(start, end).join('\n'), totalLines: lines.length } }
    }
    if (op === 'write_file') {
      const p = safeWorkspacePath(task.cwd, String(params.path ?? ''))
      mkdirSync(dirname(p), { recursive: true })
      writeFileSync(p, String(params.content ?? ''), 'utf8')
      return { taskId: task.taskId, ok: true, data: { written: true, path: String(params.path) } }
    }
    if (op === 'edit_file') {
      const target = String(params.target ?? '')
      if (!target) throw new Error('target must be non-empty')
      const p = safeWorkspacePath(task.cwd, String(params.path ?? ''))
      const before = readFileSync(p, 'utf8')
      if (!before.includes(target)) throw new Error(`Target text not found in ${String(params.path)}`)
      const parts = before.split(target)
      writeFileSync(p, parts.join(String(params.replacement ?? '')), 'utf8')
      return { taskId: task.taskId, ok: true, data: { edited: true, path: String(params.path), replacements: parts.length - 1 } }
    }
    if (op === 'list_files') {
      const p = safeWorkspacePath(task.cwd, String(params.path ?? '.'))
      const entries = existsSync(p)
        ? readdirSync(p, { withFileTypes: true }).map(e => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' }))
        : []
      return { taskId: task.taskId, ok: true, data: { entries } }
    }
    if (op === 'job_output') {
      const jobId = params.jobId ? String(params.jobId) : undefined
      const hasPaging = params.offset !== undefined || params.limit !== undefined
      const data = !jobId
        ? { jobs: this.jobs.list(task.ownerId) }
        : hasPaging
          ? (this.jobs.readLogPage(jobId, Number(params.offset ?? 0), typeof params.limit === 'number' ? params.limit : undefined) ?? { found: false })
          : (this.jobs.get(jobId) ?? { found: false })
      return { taskId: task.taskId, ok: true, data }
    }
    if (op === 'job_kill') {
      const id = String(params.jobId ?? '')
      const killed = this.jobs.kill(id) || this.jobs.get(id)?.status === 'killed'
      return { taskId: task.taskId, ok: true, data: { killed } }
    }
    if (op === 'kill_owner_jobs') {
      const targetOwner = task.ownerId || String(params.ownerId ?? '')
      const killed = targetOwner ? this.jobs.killAll(targetOwner) : 0
      return { taskId: task.taskId, ok: true, data: { killed } }
    }
    if (op === 'has_running_jobs') {
      const running = this.jobs.list(task.ownerId).some(j => j.status === 'running')
      return { taskId: task.taskId, ok: true, data: { running } }
    }
    if (op === 'prepare_worktree') {
      const requestedBase = typeof params.baseRepoDir === 'string' && params.baseRepoDir && existsSync(params.baseRepoDir)
        ? params.baseRepoDir
        : this.options.workspaces.find(w => existsSync(w))
      const worktreeName = String(params.worktreeName || `ticket-${Date.now().toString(36)}`)
      const branchPrefix = String(params.branchPrefix || 'agent/')
      mkdirSync(this.workRoot, { recursive: true })
      const dir = join(this.workRoot, worktreeName)
      if (!existsSync(dir)) {
        if (typeof params.repoId === 'string' && params.repoId && requestedBase && existsSync(join(requestedBase, '.git'))) {
          await cloneWorktreeViaBareCache({
            cacheRoot: join(this.workRoot, '.repo-cache'),
            repoId: params.repoId,
            remoteOrSourceDir: requestedBase,
            targetWorktreeDir: dir,
          })
        } else if (requestedBase && existsSync(join(requestedBase, '.git'))) {
          const branch = `${branchPrefix}${worktreeName}`
          try {
            await exec('git', ['worktree', 'add', '-b', branch, dir], { cwd: requestedBase, windowsHide: true })
          } catch {
            mkdirSync(dir, { recursive: true })
          }
        } else {
          mkdirSync(dir, { recursive: true })
        }
      }
      if (requestedBase) {
        await syncUntrackedProjectCustomizations(requestedBase, dir)
      }
      return { taskId: task.taskId, ok: true, data: { directory: dir } }
    }
    if (op === 'mcp_list_tools' || op === 'mcp_call_tool') {
      const hubKey = resolve(task.cwd || this.options.workspaces[0] || this.workRoot)
      let hub = this.mcpHubs.get(hubKey)
      if (!hub) {
        const resolved = resolveCustomizations({ workspaceDir: hubKey, worktreeDir: hubKey })
        hub = new ExternalMcpHub(resolved.mcpServers, hubKey)
        this.mcpHubs.set(hubKey, hub)
      }
      if (op === 'mcp_list_tools') {
        const data = await hub.listTools(
          typeof params.server === 'string' ? params.server : undefined,
          typeof params.tool === 'string' ? params.tool : undefined,
        )
        return { taskId: task.taskId, ok: true, data }
      }
      const serverName = String(params.server ?? '')
      const toolName = String(params.tool ?? '')
      const toolArgs = (params.arguments && typeof params.arguments === 'object' ? params.arguments : {}) as Record<string, unknown>
      const data = await hub.callTool(serverName, toolName, toolArgs)
      return { taskId: task.taskId, ok: true, data }
    }
    if (op === 'batch_search') {
      const data = await executeBatchSearch(task.cwd, params as unknown as BatchSearchArgs)
      return { taskId: task.taskId, ok: true, data }
    }
    if (op === 'quick_outline') {
      const data = await executeQuickOutline(task.cwd, params as unknown as QuickOutlineArgs)
      return { taskId: task.taskId, ok: true, data }
    }
    if (op === 'apply_edits') {
      const data = await executeApplyEdits(task.cwd, params as unknown as ApplyEditsArgs, {
        runVerify: async (command, timeoutMs) => {
          const run = await this.jobs.runCommand(task.ownerId || this.nodeId, unwrapRedundantWindowsPowerShell(command), task.cwd, {
            timeoutMs,
            env: { CI: '1' },
          })
          return {
            exitCode: run.exitCode ?? null,
            output: [run.stdout, run.stderr].filter(Boolean).join('\n') || run.logTail || '',
          }
        },
      })
      return { taskId: task.taskId, ok: true, data }
    }
    if (op === 'run_checks') {
      const data = await executeRunChecks(task.cwd, params as unknown as RunChecksArgs, async (command, timeoutMs) => {
        const run = await this.jobs.runCommand(task.ownerId || this.nodeId, command, task.cwd, {
          timeoutMs,
          env: { CI: '1' },
        })
        return { exitCode: run.exitCode ?? null, stdout: run.stdout, stderr: run.stderr }
      })
      return { taskId: task.taskId, ok: true, data }
    }
    if (op === 'workspace_snapshot') {
      const data = await captureWorkspaceSnapshot(task.cwd)
      return { taskId: task.taskId, ok: true, data }
    }
    if (op !== 'exec') {
      return { taskId: task.taskId, ok: false, error: `Unsupported BYOM operation: ${String(task.op)}` }
    }

    // Default op: 'exec' (with optional per-task ephemeral CLI HOME credential lending)
    const cliLease = this.options.cliAuthFiles?.length
      ? createEphemeralCliHomeLease({
        baseRoot: this.workRoot,
        taskId: task.taskId,
        authFiles: this.options.cliAuthFiles,
      })
      : undefined
    try {
      const run = await this.jobs.runCommand(task.ownerId || this.nodeId, task.command, task.cwd, {
        timeoutMs: task.timeoutMs,
        ...(cliLease ? { env: cliLease.env } : {}),
      })
      return {
        taskId: task.taskId,
        ok: run.completed ? run.exitCode === 0 : true,
        stdout: run.stdout ?? run.logTail,
        stderr: run.stderr,
        exitCode: run.exitCode,
        data: run,
      }
    } finally {
      if (cliLease) {
        // Release immediately for synchronous completions; for background jobs release on completion
        const running = this.jobs.list(task.ownerId || this.nodeId).some(j => j.status === 'running')
        if (!running) {
          cliLease.release()
        } else {
          this.jobs.once('job.completed', () => { cliLease.release() })
        }
      }
    }
  }

  async start(): Promise<void> {
    this.stopped = false
    this.abortCtrl = new AbortController()
    const base = this.options.serverUrl.replace(/\/+$/, '')
    const saved = this.persistedState
    const hasValidSavedSession = !!saved?.sessionToken && Date.parse(saved.expiresAt) > Date.now() + 5 * 60_000

    const registerNow = async () => {
      const regRes = await fetch(`${base}/api/byom/register`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-orchestrator-request': '1',
          ...(this.options.token ? { authorization: `Bearer ${this.options.token}` } : {}),
        },
        body: JSON.stringify({ nodeId: this.nodeId, hostname: hostname(), platform: process.platform, workspaces: this.options.workspaces }),
        signal: this.abortCtrl?.signal,
      })
      if (!regRes.ok) {
        throw new Error(`BYOM node registration failed (HTTP ${regRes.status})`)
      }
      const regInfo = await regRes.json() as Partial<ByomNodeInfo>
      if (regInfo.sessionToken && regInfo.sessionExpiresAt) {
        this.persistedState = {
          nodeId: this.nodeId,
          sessionToken: regInfo.sessionToken,
          expiresAt: regInfo.sessionExpiresAt,
        }
        if (this.options.statePath) {
          saveByomStateAtomic(this.options.statePath, this.persistedState)
        }
      }
    }

    if (!hasValidSavedSession) {
      await registerNow()
    } else {
      // Verify saved session against server; if server restarted and bootstrap token is available, re-register seamlessly
      const probe = await fetch(`${base}/api/byom/poll/${encodeURIComponent(this.nodeId)}`, {
        method: 'POST',
        headers: this.headers(),
        signal: this.abortCtrl?.signal,
      })
      if (probe.status === 401) {
        if (this.options.token) {
          await registerNow()
        } else {
          throw new Error('BYOM saved session token expired or rejected by daemon (HTTP 401)')
        }
      } else if (probe.ok) {
        const { tasks, sessionExpiresAt } = await probe.json() as { tasks: ByomCommandTask[]; sessionExpiresAt?: string }
        if (sessionExpiresAt && this.options.statePath && this.persistedState) {
          this.persistedState = maybeRefreshByomStateExpiry(this.options.statePath, this.persistedState, sessionExpiresAt)
        }
        await this.drainTasks(base, tasks ?? [])
      }
    }

    const poll = async (waitMs = this.options.longPollMs ?? 0) => {
      if (this.stopped) return
      if (this.polling) {
        this.wakeRequested = true
        return
      }
      this.polling = true
      try {
        const waitQuery = waitMs > 0 ? `?waitMs=${waitMs}` : ''
        const res = await fetch(`${base}/api/byom/poll/${encodeURIComponent(this.nodeId)}${waitQuery}`, {
          method: 'POST',
          headers: this.headers(),
          signal: this.abortCtrl?.signal,
        })
        if (!res.ok) return
        const { tasks, sessionExpiresAt } = await res.json() as { tasks: ByomCommandTask[]; sessionExpiresAt?: string }
        if (sessionExpiresAt && this.options.statePath && this.persistedState) {
          this.persistedState = maybeRefreshByomStateExpiry(this.options.statePath, this.persistedState, sessionExpiresAt)
        }
        await this.drainTasks(base, tasks ?? [])
      } catch { /* retry next beat */ }
      finally {
        this.polling = false
        if (!this.stopped && this.wakeRequested) {
          this.wakeRequested = false
          void poll(0)
        }
      }
    }

    if (this.options.enableWsControl !== false && typeof WebSocket === 'function') {
      try {
        const wsBase = base.replace(/^http/i, 'ws')
        const authTok = this.persistedState?.sessionToken || this.options.token || ''
        const wsUrl = `${wsBase}/api/byom/control?nodeId=${encodeURIComponent(this.nodeId)}${authTok ? `&token=${encodeURIComponent(authTok)}` : ''}`
        const ws = new WebSocket(wsUrl)
        ws.onmessage = evt => {
          try {
            const sig = JSON.parse(String(evt.data)) as ByomControlSignal
            if (sig.type === 'wake_poll') {
              void poll(0)
            } else if (sig.type === 'kill_job' && sig.jobId) {
              this.jobs.kill(sig.jobId)
            } else if (sig.type === 'kill_owner_jobs' && sig.ownerId) {
              this.jobs.killAll(sig.ownerId)
            }
          } catch { /* ignore malformed control frame */ }
        }
        ws.onerror = () => { /* fallback long-poll remains active */ }
        this.ws = ws
        await new Promise<void>(resolveWs => {
          const done = () => { clearTimeout(t); resolveWs() }
          const t = setTimeout(done, 350)
          t.unref?.()
          ws.addEventListener('open', done, { once: true })
          ws.addEventListener('error', done, { once: true })
        })
      } catch { /* fallback polling active */ }
    }

    if (!hasValidSavedSession) {
      await poll(0)
    }
    this.timer = setInterval(() => { void poll() }, this.options.pollIntervalMs ?? 1500)
    this.timer.unref?.()
  }

  private async drainTasks(base: string, tasks: ByomCommandTask[]): Promise<void> {
    for (const task of tasks) {
      if (this.stopped) return
      try {
        const result = await this.executeTask(task)
        await fetch(`${base}/api/byom/result`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify(result),
          signal: this.abortCtrl?.signal,
        })
      } catch (error) {
        await fetch(`${base}/api/byom/result`, {
          method: 'POST',
          headers: this.headers(),
          body: JSON.stringify({
            taskId: task.taskId,
            ok: false,
            error: error instanceof Error ? error.message : String(error),
          } satisfies ByomTaskResult),
          signal: this.abortCtrl?.signal,
        }).catch(() => {})
      }
    }
  }

  stop(): void {
    this.stopped = true
    clearInterval(this.timer)
    this.timer = undefined
    try { this.abortCtrl?.abort() } catch { /* ignore */ }
    this.abortCtrl = undefined
    try { this.ws?.close() } catch { /* ignore */ }
    this.ws = undefined
    for (const hub of this.mcpHubs.values()) {
      void hub.close()
    }
    this.mcpHubs.clear()
    this.jobs.killAll()
  }
}
