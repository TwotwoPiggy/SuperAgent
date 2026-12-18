/** Standalone composition root for the cross-harness Super Agent Daemon. */
import { mkdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { lockSync } from 'proper-lockfile'
import {
  Effects, Engine, HealthBoard, KV, PromptCanaryManager, Prompts, SINGLE_STAGE_SPEC, Store, UserError,
  aggregateBenchmarkMetrics, applyGateDecision, composePrompt, detectEcosystemBridges, enrichWorkspacesWithZhifangsi, eventNotice, fitImText, followupNotice, key, normalizePathKey, parseMaybeJsonArray, pruneCustomizationsForExecution, reportRelay, resolveCustomizations,
  resolveWorkspacePath, settingsPolicy, ticketCard, triggerCard, threadCard, decisionCard, ticketDetails, readResource,
  type BenchmarkReport, type Settings, type SettingsOrigin, type Ticket, type WorkspaceEntry,
} from '@superagent/core'
import {
  ClarifySessionRouter, Commands, FrozenDraftManager, Outbox, SourceRegistry, createBuiltinSources, createIdeTrigger, createWebhookTrigger,
  type ClarifyClassifier, type DeploymentAccounts, type IdeOutboundEntry, type SourceContext, type SourceHost,
} from '@superagent/sources'
import {
  HybridExecutor, runUnpluggedEvolutionReplay, safeWorkspacePath, writeWorkerEnvironment,
  type AssistedReviewRunner, type WorkerRunner,
} from '@superagent/executor'
import { runWatchdogAudit, type WatchdogAuditOptions, type WatchdogReport } from '@superagent/watchdog'
import { MasterAssessor } from './assessor.js'
import { SystemOneAssessor } from './systemone-assessor.js'
import { Passes } from './passes.js'
import { SettingsService } from './settings-service.js'
import { YongleKnowledgeBridge } from './yongle-bridge.js'

function composedPromptHelper(role: 'orchestrator' | 'worker', prompts: Prompts, settings: Settings) {
  return composePrompt(role, prompts.current().config, settings)
}

function uniqueWorkspaceId(desired: string | undefined, pathValue: string, existing: readonly WorkspaceEntry[]): string {
  const base = (desired?.trim() || basename(pathValue) || 'workspace').slice(0, 70)
  const used = new Set(existing.map(w => w.id))
  if (!used.has(base)) return base
  let n = 2
  while (used.has(`${base}-${n}`)) n++
  return `${base}-${n}`
}

export interface RuntimeOptions {
  stateDir: string
  workspaceDir?: string
  workspaceDirs?: string[]
  dbPath?: string
  skipLock?: boolean
  customRunner?: WorkerRunner
  llmFetch?: typeof fetch
  reviewRunner?: AssistedReviewRunner
  clarifyClassifier?: ClarifyClassifier
  byomToken?: string
  autoAssessGraceMs?: number
  autoAssessRunner?: ConstructorParameters<typeof MasterAssessor>[0]['autoAssessRunner']
  /** Override the decision-model gate entirely (tests, custom routing). */
  decisionGate?: ConstructorParameters<typeof MasterAssessor>[0]['decisionGate']
  /** Injected fetch for the decision-model gate, for tests. */
  systemoneFetch?: typeof fetch
  serverUrl?: string
  deployment?: DeploymentAccounts
  nativeLeaseTimeoutMs?: number
}

export interface RouterInboxMessage {
  id: string
  kind: 'notice' | 'relay' | 'candidate'
  at: string
  payload: unknown
}

export class SuperAgentRuntime implements SourceHost {
  readonly stateDir: string
  readonly workspaceDir?: string
  readonly store: Store
  readonly prompts: Prompts
  readonly canary: PromptCanaryManager
  readonly board = new HealthBoard()
  readonly runtimeHealth = this.board.claim('runtime', { state: 'starting', detail: 'Starting' })
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly outbox: Outbox
  readonly drafts: FrozenDraftManager
  readonly clarify: ClarifySessionRouter
  readonly yongle: YongleKnowledgeBridge
  readonly executor: HybridExecutor
  readonly assessor: MasterAssessor
  readonly engine: Engine
  readonly passes: Passes
  readonly settingsService: SettingsService
  readonly masterId: string
  readonly ready: Promise<void>
  private readonly lifetime = new AbortController()
  private releaseLock?: () => void
  private closingFlag = false
  private quiet = 0
  private readonly inbox: RouterInboxMessage[] = []
  private latestWatchdog?: WatchdogReport
  private readonly sourceUnregisters: (() => void)[] = []

  constructor(private readonly options: RuntimeOptions) {
    this.stateDir = options.stateDir
    const seededInputs = [
      ...(options.workspaceDir ? [options.workspaceDir] : []),
      ...(options.workspaceDirs ?? []),
    ]
    const seededPaths: string[] = []
    const seenSeedKeys = new Set<string>()
    for (const candidate of seededInputs) {
      const resolved = resolve(candidate)
      const norm = normalizePathKey(resolved)
      if (!seenSeedKeys.has(norm)) {
        seenSeedKeys.add(norm)
        seededPaths.push(resolved)
      }
    }
    this.workspaceDir = seededPaths[0]
    mkdirSync(this.stateDir, { recursive: true, mode: 0o700 })

    if (!options.skipLock && options.dbPath !== ':memory:') {
      const release = lockSync(this.stateDir, {
        stale: 30_000,
        onCompromised: err => {
          this.runtimeHealth.set({ state: 'error', detail: `State lock compromised: ${err.message}`, at: new Date().toISOString() })
        },
      })
      this.releaseLock = release
    }

    const dbPath = options.dbPath ?? join(this.stateDir, 'superagent.sqlite')
    this.store = new Store(dbPath, err => {
      this.runtimeHealth.set({ state: 'error', detail: String(err), at: new Date().toISOString() })
    })
    this.prompts = new Prompts(this.store)
    this.canary = new PromptCanaryManager(this.store, this.prompts)
    this.masterId = this.store.get(KV.runtime.masterId) ?? `orchestrator-${key(this.stateDir)}`
    this.store.set(KV.runtime.masterId, this.masterId)

    this.effects = new Effects(this.store, this.board)
    this.sources = new SourceRegistry(() => this.store.settings(), this.board)
    this.commands = new Commands(() => this.deploymentAccounts(), {}, this.lifetime.signal)

    const sourceState = {
      get: <V>(k: import('@superagent/core').Key<V>) => this.store.get(k),
      set: <V>(k: import('@superagent/core').Key<V>, v: V | undefined) => {
        if (v === undefined) this.store.delete(k)
        else this.store.set(k, v)
      },
      keys: <V>(f: import('@superagent/core').Family<V, never>) => this.store.keys(f),
    }

    this.outbox = new Outbox({
      store: this.store,
      effects: this.effects,
      sources: this.sources,
      commands: this.commands,
      state: sourceState,
      paused: () => this.paused(),
    })
    this.drafts = new FrozenDraftManager(this.store)
    this.clarify = new ClarifySessionRouter(this.store, options.clarifyClassifier)
    this.yongle = new YongleKnowledgeBridge(this.workspaceDir)

    const runtime = this
    this.executor = new HybridExecutor({
      stateDir: this.stateDir,
      baseRepoDir: this.workspaceDir,
      store: this.store,
      effects: this.effects,
      prompts: this.prompts,
      health: this.board.claim('worker', { state: 'ready', detail: 'Hybrid executor ready' }),
      engine: () => runtime.engine,
      onRelay: relay => this.pushInbox('relay', relay.id, JSON.parse(relay.text)),
      onAttention: (ticket, question) => this.autoDispatchAttention(ticket, question),
      paused: () => this.paused(),
      closing: () => this.closing(),
      lifetime: this.lifetime.signal,
      customRunner: options.customRunner,
      llmFetch: options.llmFetch,
      reviewRunner: options.reviewRunner,
      knowledge: this.yongle,
      errorHintLookup: (errorText, ticketId, workspaceDir) => (
        this.store.settings().bridges?.yongle
          ? this.yongle.lookupErrorHint(errorText, ticketId, workspaceDir ?? this.workspaceDir)
          : undefined
      ),
      onTicketTelemetry: (ticketId, sample) => { this.canary.recordTicketTelemetry(ticketId, sample) },
      ...(options.nativeLeaseTimeoutMs !== undefined ? { nativeLeaseTimeoutMs: options.nativeLeaseTimeoutMs } : {}),
    })

    this.assessor = new MasterAssessor({
      engine: {
        candidate: id => runtime.engine.candidate(id),
        candidateDelivered: id => runtime.engine.candidateDelivered(id),
        decide: (id, outcome) => runtime.engine.decide(id, outcome),
      },
      store: this.store,
      effects: this.effects,
      sources: this.sources,
      commands: this.commands,
      workspaceDir: this.workspaceDir,
      settings: () => this.store.settings(),
      paused: () => this.paused(),
      autoAssessGraceMs: options.autoAssessGraceMs,
      autoAssessRunner: options.autoAssessRunner,
      decisionGate: options.decisionGate ?? ((card, candidate, settings, rules) => {
        const cfg = settings.eval.decisionGate
        const apiKey = process.env[cfg.apiKeyEnv] ?? process.env.SYSTEMONE_API_KEY ?? ''
        if (!apiKey) return Promise.resolve(undefined)
        const assessor = new SystemOneAssessor({
          endpoint: cfg.endpoint,
          model: cfg.model,
          apiKey,
          timeoutMs: cfg.timeoutSeconds * 1000,
          settings,
          ...(options.llmFetch ? { llmFetch: options.llmFetch } : {}),
          thresholds: {
            matchThreshold: cfg.matchThreshold,
            abstainLow: cfg.abstainLow,
            abstainHigh: cfg.abstainHigh,
            minChoiceConfidence: cfg.minChoiceConfidence,
          },
          ...(options.systemoneFetch ? { fetchImpl: options.systemoneFetch } : {}),
        })
        return assessor.assess(card, candidate, rules, settings)
      }),
      onCandidateQueued: entry => {
        this.pushInbox('candidate', entry.evalId, entry.card)
      },
    })

    this.engine = new Engine({
      repo: this.store,
      scope: this.sources,
      policy: () => settingsPolicy(this.store.settings(), this.sources),
      assessor: this.assessor,
      executor: this.executor,
      outbox: this.outbox,
      prepareTicket: (ticket, outcome) => this.executor.prepare(ticket, outcome),
      emit: event => {
        if (event.type === 'ticket.ended') {
          this.canary.recordTicketOutcome(event.data.ticketId, event.data.outcome === 'completed' || event.data.outcome === 'merged')
          void this.triggerYongleDraftOnTicketEnd(event.data.ticketId, event.data.outcome)
        }
        if (!this.quiet) {
          const notice = eventNotice(event, id => this.store.tickets.get(id))
          if (notice) this.pushInbox('notice', notice[0], notice[1])
          if (event.type === 'trigger.received' || event.type === 'ticket.resumed' || event.type === 'trigger.followup') {
            const followup = followupNotice(this.store, event.data.triggerId)
            if (followup) this.pushInbox('relay', followup.id, JSON.parse(followup.text))
          }
        }
      },
    })

    this.passes = new Passes({
      engine: this.engine,
      effects: this.effects,
      health: this.runtimeHealth,
      lifetime: this.lifetime.signal,
      configured: () => true,
      closing: () => this.closing(),
    })

    this.settingsService = new SettingsService({
      store: this.store,
      sources: this.sources,
      engine: { policyChanged: (from, to, eff) => this.engine.policyChanged(from, to, eff) },
      onNotice: notice => this.pushInbox('notice', notice[0], notice[1]),
      requestPass: () => this.passes.request(),
      onEnvironmentChanged: async s => {
        await writeWorkerEnvironment({ stateDir: this.stateDir, blockedCommands: s.executor.blockedCommands })
      },
      onSourceChanged: async kind => {
        await this.restartSource(kind)
      },
    })

    for (const kind of createBuiltinSources()) {
      this.sourceUnregisters.push(this.sources.register(kind))
    }

    // Seed initial per-source policy & workspace defaults once on fresh store initialization.
    if (this.store.get(KV.settings.revision) === undefined) {
      const defaults = this.store.settings()
      const initialWorkspaces: WorkspaceEntry[] = []
      for (let i = 0; i < seededPaths.length; i++) {
        const pathValue = seededPaths[i]!
        initialWorkspaces.push({
          id: uniqueWorkspaceId(undefined, pathValue, initialWorkspaces),
          path: pathValue,
          ...(i === 0 ? { default: true } : {}),
        })
      }
      this.store.saveSettings({
        ...defaults,
        workspaces: initialWorkspaces,
        policy: {
          ...defaults.policy,
          sources: {
            'ide-chat': {
              allowed: [{ id: 'local-operator', name: 'Local IDE Operator' }],
              admission: {},
            },
            'local-git': {
              allowed: [],
              admission: { workspace: { unlistedUnaddressed: 'inferred' } },
            },
            cron: {
              allowed: [],
              admission: { schedule: { unlistedUnaddressed: 'inferred' } },
            },
            webhook: {
              allowed: [{ id: 'external-operator', name: 'External Platform Operator' }],
              admission: { external: { unlistedAddressed: 'explicit' } },
            },
            ...defaults.policy.sources,
          },
        },
      })
    } else if (seededPaths.length > 0) {
      const current = this.store.settings()
      const nextWorkspaces = [...current.workspaces]
      const known = new Set(nextWorkspaces.map(w => normalizePathKey(w.path)))
      let changed = false
      for (const pathValue of seededPaths) {
        const norm = normalizePathKey(pathValue)
        if (!known.has(norm)) {
          known.add(norm)
          nextWorkspaces.push({
            id: uniqueWorkspaceId(undefined, pathValue, nextWorkspaces),
            path: pathValue,
            ...(nextWorkspaces.length === 0 ? { default: true } : {}),
          })
          changed = true
        }
      }
      if (changed) {
        this.store.saveSettings({ ...current, workspaces: nextWorkspaces })
      }
    }

    this.ready = Promise.resolve()
  }

  deploymentAccounts(): DeploymentAccounts {
    if (this.options.deployment) return this.options.deployment
    const gh = this.store.settings().sources.github?.config as { repository?: string; agentLogin?: string; cli?: string } | undefined
    const fsCfg = this.store.settings().sources.feishu?.config as { cli?: string } | undefined
    return {
      repository: gh?.repository,
      github: gh?.cli || gh?.agentLogin ? { cli: gh?.cli || 'gh', login: gh?.agentLogin || '' } : undefined,
      feishu: fsCfg?.cli ? { cli: fsCfg.cli } : undefined,
    }
  }

  paused(): boolean { return this.store.settings().paused }
  closing(): boolean { return this.closingFlag }

  context(kind: { kind: string; health: readonly string[] }): SourceContext {
    const runtime = this
    return {
      deployment: this.deploymentAccounts(),
      commands: this.commands,
      ready: this.ready,
      configured: () => true,
      config: <C extends Record<string, unknown>>(k: string) => {
        const inst = runtime.sources.instance(k)
        return inst?.enabled ? inst.config as C : undefined
      },
      receive: trigger => runtime.passes.receive(trigger),
      atomic: work => runtime.store.atomic(work),
      state: {
        get: k => runtime.store.get(k),
        set: (k, v) => { if (v === undefined) runtime.store.delete(k); else runtime.store.set(k, v) },
        keys: f => runtime.store.keys(f),
      },
      threads: {
        get: k => runtime.store.threads.get(k),
        subscribed: s => runtime.store.read.subscribedThreads(s),
        describe: (k, desc) => runtime.store.threads.describe(k, desc),
        patch: (k, meta) => runtime.store.threads.patchMeta(k, meta),
      },
      tickets: {
        get: id => runtime.store.tickets.get(id),
        open: () => runtime.store.tickets.open(),
        bindThread: (id, thread, own) => { runtime.engine.bindThread(id, thread, own) },
        threadClosed: (thread, outcome, at) => runtime.engine.threadClosed(thread, outcome, at),
      },
      triggers: {
        get: id => runtime.store.triggers.get(id),
        latest: threadKeyVal => runtime.store.read.threadTriggers(threadKeyVal, 1).at(-1),
      },
      workspaces: () => runtime.listWorkspaces(),
      notify: msg => runtime.outbox.send(msg),
      report: (entry, status) => runtime.sources.reportHealth(kind.kind, entry, status),
    }
  }

  private pushInbox(kind: RouterInboxMessage['kind'], id: string, payload: unknown): void {
    if (this.inbox.some(m => m.id === id)) return
    this.inbox.push({ id, kind, at: new Date().toISOString(), payload })
    if (this.inbox.length > 200) this.inbox.splice(0, this.inbox.length - 200)
  }

  /**
   * 0-Token deterministic outbound attention dispatcher:
   * - Queues the question to the ticket's origin channel via Outbox when `executor.autoRelayAttention` is enabled
   * - Optionally sends a fallback or mirrored notification to `executor.attentionFallback.channel` (with IM word-cap safety)
   */
  autoDispatchAttention(ticket: Ticket, question: string): void {
    const trimmed = question.trim()
    if (!trimmed) return
    const settings = this.store.settings()
    if (!settings.executor.autoRelayAttention) return

    let primarySent = false
    try {
      this.engine.reply({
        purpose: 'attention',
        ticketId: ticket.id,
        question: trimmed,
        text: trimmed,
      })
      primarySent = true
    } catch {
      // Origin trigger may have no outbound channel (e.g. cron/local-git) or attention may already be queued
    }

    const fb = settings.executor.attentionFallback
    const shouldFallback = fb && fb.mode !== 'off' && !!fb.channel && (fb.mode === 'mirror' || !primarySent)
    if (shouldFallback && fb.channel) {
      const asker = ticket.attention?.triggerId ? this.store.triggers.get(ticket.attention.triggerId) : undefined
      const originTrig = this.store.triggers.get(ticket.origin.triggerId)
      const primaryChan = asker?.channel ?? originTrig?.channel ?? ticket.channels[0]
      const sameAsPrimary = primarySent && !!primaryChan && JSON.stringify(primaryChan) === JSON.stringify(fb.channel)
      if (!sameAsPrimary) {
        const extId = typeof originTrig?.meta?.externalId === 'string' ? originTrig.meta.externalId : undefined
        const tag = extId ? `[${extId} / ${ticket.id.slice(0, 8)}]` : `[${ticket.id.slice(0, 8)}]`
        const rawText = `${tag} 需要确认：${trimmed}`
        const IM_SOURCES = new Set(['feishu', 'im', 'slack', 'dingtalk', 'wecom'])
        const text = IM_SOURCES.has(fb.channel.source) ? fitImText(rawText) : rawText
        const fallbackId = key('attention-fallback', ticket.attention?.id ?? ticket.id, fb.channel.source, fb.channel.thread)
        this.outbox.send({
          id: fallbackId,
          channel: fb.channel,
          text,
          kind: 'reply',
          ticketId: ticket.id,
        })
      }
    }

    this.passes.request()
  }

  consumeInbox(limit = 30): RouterInboxMessage[] {
    return this.inbox.splice(0, limit)
  }

  peekInbox(limit = 30): RouterInboxMessage[] {
    return this.inbox.slice(0, limit)
  }

  quietly<T>(fn: () => T): T {
    this.quiet++
    try { return fn() }
    finally { this.quiet-- }
  }

  async start(): Promise<void> {
    const s = this.store.settings()
    await writeWorkerEnvironment({ stateDir: this.stateDir, blockedCommands: s.executor.blockedCommands })
    this.executor.resumeInterrupted()
    this.effects.start()
    this.passes.start()
    for (const kind of this.sources.list()) {
      await kind.lifecycle?.start?.(this.context(kind))
    }
    this.runtimeHealth.set({ state: 'ready', detail: 'Super Agent runtime ready', at: new Date().toISOString() })
  }

  async stop(): Promise<void> {
    if (this.closingFlag) return
    this.closingFlag = true
    this.lifetime.abort()
    for (const kind of this.sources.list()) {
      await kind.lifecycle?.stop?.()
    }
    await this.passes.stop()
    await this.effects.drain()
    this.assessor.dispose()
    this.executor.dispose()
    for (const unreg of this.sourceUnregisters.splice(0)) unreg()
    this.store.close()
    try { this.releaseLock?.() } catch { /* ignore */ }
  }

  listWorkspaces(): WorkspaceEntry[] {
    return this.store.settings().workspaces
  }

  async registerWorkspace(
    opts: { id?: string; path: string; repository?: string; default?: boolean },
    origin: SettingsOrigin = 'tool',
  ): Promise<{ workspace: WorkspaceEntry; workspaces: WorkspaceEntry[]; revision: number }> {
    const resolvedPath = resolve(opts.path)
    const normPath = normalizePathKey(resolvedPath)
    const current = this.store.settings().workspaces
    const existingIdx = current.findIndex(w => (opts.id && w.id === opts.id) || normalizePathKey(w.path) === normPath)
    const existing = existingIdx >= 0 ? current[existingIdx] : undefined
    const wantsDefault = opts.default === true || (existing?.default === true && opts.default !== false) || current.length === 0

    let baseList = wantsDefault
      ? current.map(({ default: _d, ...rest }) => rest)
      : [...current]

    const id = opts.id?.trim() || existing?.id || uniqueWorkspaceId(undefined, resolvedPath, baseList)
    const repository = opts.repository !== undefined ? (opts.repository.trim() || undefined) : existing?.repository
    const entry: WorkspaceEntry = {
      id,
      path: resolvedPath,
      ...(repository ? { repository } : {}),
      ...(wantsDefault ? { default: true } : {}),
    }

    if (existingIdx >= 0) {
      baseList = baseList.map((w, idx) => (idx === existingIdx ? entry : w))
    } else {
      baseList.push(entry)
    }

    const res = await this.settingsService.save('workspaces', baseList, this.store.blockRevision('workspaces'), origin)
    return { workspace: entry, workspaces: this.listWorkspaces(), revision: res.revision }
  }

  async removeWorkspace(
    idOrPath: string,
    origin: SettingsOrigin = 'tool',
  ): Promise<{ removed: boolean; workspaces: WorkspaceEntry[]; revision: number }> {
    const trimmed = idOrPath.trim()
    const current = this.store.settings().workspaces
    const normTarget = trimmed ? normalizePathKey(resolve(trimmed)) : ''
    const idx = current.findIndex(w => w.id === trimmed || normalizePathKey(w.path) === normTarget)
    if (idx < 0) {
      return { removed: false, workspaces: current, revision: this.store.blockRevision('workspaces') }
    }
    const wasDefault = current[idx]?.default === true
    const remaining = current.filter((_, i) => i !== idx)
    if (wasDefault && remaining.length > 0 && !remaining.some(w => w.default)) {
      remaining[0] = { ...remaining[0]!, default: true }
    }
    const res = await this.settingsService.save('workspaces', remaining, this.store.blockRevision('workspaces'), origin)
    return { removed: true, workspaces: this.listWorkspaces(), revision: res.revision }
  }

  async setDefaultWorkspace(
    idOrPath: string,
    origin: SettingsOrigin = 'tool',
  ): Promise<{ workspace: WorkspaceEntry; workspaces: WorkspaceEntry[]; revision: number }> {
    const trimmed = idOrPath.trim()
    const current = this.store.settings().workspaces
    const normTarget = trimmed ? normalizePathKey(resolve(trimmed)) : ''
    const found = current.find(w => w.id === trimmed || normalizePathKey(w.path) === normTarget)
    if (!found) throw new Error(`Unknown workspace: ${trimmed}`)
    return await this.registerWorkspace({ ...found, default: true }, origin)
  }

  stateView() {
    const settings = this.store.settings()
    return {
      setup: { machine: { stateDir: this.stateDir, workspaceDir: this.workspaceDir, workspaces: settings.workspaces }, problem: null },
      load: { activeWorkers: this.executor.activeCount(), maxWorkers: settings.executor.maxWorkers },
      masterId: this.masterId,
      paused: settings.paused,
      workspaces: settings.workspaces,
      bridges: settings.bridges,
      detectedBridges: this.workspaceDir ? detectEcosystemBridges(this.workspaceDir, settings) : undefined,
      health: this.board.all,
    }
  }

  benchmarkReport(options: { recent?: number } = {}): BenchmarkReport {
    const limit = Math.min(Math.max(1, Number(options.recent ?? 20) || 20), 200)
    const recentList = this.executor.transcripts.listRecent(limit)
    return aggregateBenchmarkMetrics(recentList)
  }

  overviewView() {
    const since = new Date(Date.now() - 24 * 3600_000).toISOString()
    const tickets = this.store.tickets.list()
    const openTickets = tickets.filter(t => !t.ended)
    const attentionTickets = openTickets.filter(t => !!t.attention || !!t.delivery).map(ticketCard)
    const threads = this.store.threads.list()
    const evaluating = threads.filter(t => !!t.evaluating).length
    const pendingTriggers = threads.reduce((acc, t) => acc + t.pending.length, 0)
    const runningJobs = this.executor.jobs.list().filter(j => j.status === 'running').length
    const pendingOutbox = this.store.receipts.waiting().length
    return {
      counts: {
        openTickets: openTickets.length,
        attention: attentionTickets.length,
        evaluating,
        pendingTriggers,
        runningJobs,
        pendingOutbox,
      },
      flow: this.store.read.flow(since),
      triggerStats: this.store.read.triggerStats(since),
      attentionTickets,
      nativePending: this.executor.nativeBridge.listPending().length,
      byomOnline: this.executor.byomBroker.listNodes().filter(n => n.status === 'online').length,
    }
  }

  async restartSource(kindName: string): Promise<boolean> {
    const kind = this.sources.get(kindName)
    if (!kind) return false
    await kind.lifecycle?.stop?.()
    await kind.lifecycle?.start?.(this.context(kind))
    return true
  }

  async pollSource(kindName: string): Promise<{ polled: boolean; kind: string }> {
    const kind = this.sources.get(kindName)
    if (!kind) throw new UserError('sourceNotInstalled', { source: kindName })
    if (!kind.lifecycle?.pollNow) return { polled: false, kind: kindName }
    await kind.lifecycle.pollNow(this.context(kind))
    await this.passes.pump()
    return { polled: true, kind: kindName }
  }

  readIdeOutbox(harness: string, conversationId: string, consume = true): IdeOutboundEntry[] {
    const k = `ide-outbox:${harness}:${conversationId}` as never
    const entries = this.store.get<IdeOutboundEntry[]>(k) ?? []
    if (consume && entries.length) this.store.delete(k)
    return entries
  }

  listIdeOutboxSummary(): Array<{ harness: string; conversationId: string; count: number }> {
    const keys = this.store.keys('ide-outbox:')
    const out: Array<{ harness: string; conversationId: string; count: number }> = []
    for (const k of keys) {
      const rest = k.slice('ide-outbox:'.length)
      const sep = rest.indexOf(':')
      if (sep < 1) continue
      const entries = this.store.get<IdeOutboundEntry[]>(k as never) ?? []
      if (entries.length) {
        out.push({ harness: rest.slice(0, sep), conversationId: rest.slice(sep + 1), count: entries.length })
      }
    }
    return out
  }

  async runWatchdogProbe(optsOrUrl?: string | Partial<WatchdogAuditOptions>): Promise<WatchdogReport> {
    const opts: Partial<WatchdogAuditOptions> = typeof optsOrUrl === 'string'
      ? { serverUrl: optsOrUrl }
      : (optsOrUrl ?? {})
    const target = opts.serverUrl ?? this.options.serverUrl ?? 'http://127.0.0.1:3088'
    this.latestWatchdog = await runWatchdogAudit({
      ...opts,
      serverUrl: target,
    })
    this.store.set(KV.watchdog.lastAudit, this.latestWatchdog as unknown as Record<string, unknown>)
    return this.latestWatchdog
  }

  latestWatchdogReport(): WatchdogReport | Record<string, unknown> {
    return this.latestWatchdog ?? this.store.get(KV.watchdog.lastAudit) ?? { status: 'no_probe_yet' }
  }

  inspectCustomizations(workspaceHint?: string, ticketId?: string) {
    const settings = this.store.settings()
    const ticket = ticketId ? this.store.tickets.get(ticketId) : undefined
    const resolvedWs = ticket?.execution?.workspaceDir ?? resolveWorkspacePath(settings, {
      workspace: workspaceHint,
      fallback: this.workspaceDir,
    })
    const resolved = resolveCustomizations({
      workspaceDir: resolvedWs,
      worktreeDir: ticket?.execution?.directory,
      settings,
      promptConfig: this.prompts.current().config,
    })
    return ticket?.execution ? pruneCustomizationsForExecution(resolved, ticket.execution) : resolved
  }

  /** Unified JSON-RPC dispatch consumed by HTTP `/api/rpc`, MCP Server, and DSH adapter. */
  async rpc(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    switch (method) {
      case 'status':
        return {
          ...this.stateView(),
          overview: this.overviewView(),
          pending_evals: this.assessor.listPending(),
          native_pending: this.executor.nativeBridge.listPending(),
          byom_nodes: this.executor.byomBroker.listNodes(),
          running_jobs: this.executor.jobs.list().filter(j => j.status === 'running'),
          ide_outbox_pending: this.listIdeOutboxSummary(),
          inbox: this.consumeInbox(25),
          composed_prompts: {
            router_revision: this.prompts.current().revision,
            router_preview: composedPromptHelper('orchestrator', this.prompts, this.store.settings()).slice(0, 600),
          },
        }
      case 'workspaces': {
        const action = String(params.action || 'list')
        if (action === 'add') {
          const pathVal = String(params.path || '').trim()
          if (!pathVal) throw new Error('path is required for workspaces add')
          return await this.registerWorkspace({
            id: params.id ? String(params.id) : undefined,
            path: pathVal,
            repository: params.repository !== undefined ? String(params.repository) : undefined,
            default: typeof params.default === 'boolean' ? params.default : undefined,
          }, 'tool')
        }
        if (action === 'remove') {
          const target = String(params.id ?? params.path ?? '').trim()
          if (!target) throw new Error('id or path is required for workspaces remove')
          return await this.removeWorkspace(target, 'tool')
        }
        if (action === 'default') {
          const target = String(params.id ?? params.path ?? '').trim()
          if (!target) throw new Error('id or path is required for workspaces default')
          return await this.setDefaultWorkspace(target, 'tool')
        }
        const list = enrichWorkspacesWithZhifangsi(this.listWorkspaces(), this.store.settings())
        const def = list.find(w => w.default)?.path ?? list[0]?.path ?? this.workspaceDir ?? null
        return { workspaces: list, default_workspace: def, revision: this.store.blockRevision('workspaces') }
      }
      case 'intake': {
        const harness = String(params.harness || 'antigravity') as 'antigravity' | 'dsh' | 'copilot' | 'qoder'
        const conversationId = String(params.conversation_id || 'default')
        const text = String(params.text || '').trim()
        if (!text) throw new Error('text is required')
        const resolvedWs = resolveWorkspacePath(this.store.settings(), {
          workspace: params.workspace ? String(params.workspace) : undefined,
          fallback: this.workspaceDir,
        })
        const trigger = createIdeTrigger({
          harness,
          conversationId,
          actorId: params.actor_id ? String(params.actor_id) : 'local-operator',
          text,
          workspace: resolvedWs,
        })
        const result = this.passes.receive(trigger)
        await this.passes.pump()
        await this.effects.idle('assessment')
        return {
          receive_result: result,
          trigger: triggerCard(trigger, this.store.triggers.disposition(trigger.id)),
          candidate: this.engine.candidate(trigger.id) ? this.assessor.buildCandidateCard(this.engine.candidate(trigger.id)!) : null,
        }
      }
      case 'intake_external': {
        const externalId = String(params.external_id || params.externalId || '').trim()
        const text = String(params.text || '').trim()
        if (!externalId) throw new Error('external_id is required')
        if (!text) throw new Error('text is required')
        const resolvedWs = resolveWorkspacePath(this.store.settings(), {
          workspace: params.workspace ? String(params.workspace) : undefined,
          fallback: this.workspaceDir,
        })
        const trigger = createWebhookTrigger({
          ...(params.trigger_id ? { id: String(params.trigger_id) } : {}),
          externalId,
          actorId: params.actor_id ? String(params.actor_id) : 'external-operator',
          text,
          ...(params.title ? { title: String(params.title) } : {}),
          ...(resolvedWs ? { workspace: resolvedWs } : {}),
          ...(params.callback_url || params.callbackUrl ? { callbackUrl: String(params.callback_url ?? params.callbackUrl) } : {}),
          ...(params.url ? { url: String(params.url) } : {}),
          ...(params.meta && typeof params.meta === 'object' ? { meta: params.meta as Record<string, unknown> } : {}),
        })
        const result = this.passes.receive(trigger)
        await this.passes.pump()
        await this.effects.idle('assessment')

        let routedTicket: Record<string, unknown> | undefined
        const candidate = this.engine.candidate(trigger.id)
        if (params.auto_accept === true && candidate?.strength === 'explicit') {
          const title = String(params.title || text.slice(0, 80)).trim() || externalId
          const routed = await this.rpc('route', {
            decisions: [{
              kind: 'accept',
              trigger_id: trigger.id,
              title,
              ...(resolvedWs ? { workspace: resolvedWs } : {}),
              ...(params.runner_mode ? { runner_mode: params.runner_mode } : {}),
              ...(params.harness ? { harness: params.harness } : {}),
              ...(params.node_id ? { node_id: params.node_id } : {}),
            }],
          }) as { results?: Array<{ ticket?: Record<string, unknown> }> }
          routedTicket = routed.results?.[0]?.ticket
        }
        return {
          receive_result: result,
          trigger: triggerCard(trigger, this.store.triggers.disposition(trigger.id)),
          candidate: this.engine.candidate(trigger.id) ? this.assessor.buildCandidateCard(this.engine.candidate(trigger.id)!) : null,
          ...(routedTicket ? { ticket: routedTicket } : {}),
        }
      }
      case 'ticket_reply': {
        const ticketId = String(params.ticket_id || '').trim()
        const text = String(params.text || '').trim()
        if (!ticketId) throw new Error('ticket_id is required')
        if (!text) throw new Error('text is required')
        const ticket = this.store.tickets.get(ticketId)
        if (!ticket) throw new UserError('unknownTicket')

        const originTrig = this.store.triggers.get(ticket.origin.triggerId)
        const actorId = params.actor_id ? String(params.actor_id).trim() : (originTrig?.actor.id || 'local-operator')
        const extMsgId = params.external_message_id ? String(params.external_message_id).trim() : undefined

        let trigger = originTrig?.source === 'webhook'
          ? createWebhookTrigger({
            ...(extMsgId ? { id: key('webhook-reply', ticket.id, extMsgId) } : {}),
            externalId: String(originTrig.meta.externalId ?? originTrig.threads[0]?.id ?? ticket.id),
            actorId,
            text,
            ...(originTrig.channel?.address?.callbackUrl ? { callbackUrl: originTrig.channel.address.callbackUrl } : {}),
            ...(ticket.execution?.workspaceDir ? { workspace: ticket.execution.workspaceDir } : {}),
            meta: { replyToTicketId: ticket.id, via: 'ticket_reply', ...(extMsgId ? { externalMessageId: extMsgId } : {}) },
          })
          : createIdeTrigger({
            ...(extMsgId ? { id: key('panel-reply', ticket.id, extMsgId) } : {}),
            harness: 'antigravity',
            conversationId: `panel-${ticket.id}`,
            actorId,
            text,
            ...(ticket.execution?.workspaceDir ? { workspace: ticket.execution.workspaceDir } : {}),
          })

        const receiveRes = this.passes.receive(trigger)
        const reachedTicket = this.store.triggers.disposition(trigger.id)?.fanout.includes(ticket.id) ?? false
        if (!reachedTicket) {
          try {
            this.quietly(() => this.engine.attach(ticket.id, trigger.id))
          } catch {
            // If trigger was already delivered or ticket stopped, fall through cleanly
          }
        }
        await this.passes.pump()
        const updated = this.store.tickets.get(ticket.id) ?? ticket
        return {
          replied: true,
          ticket_id: ticket.id,
          trigger_id: trigger.id,
          receive_result: receiveRes,
          ticket: ticketCard(updated),
        }
      }
      case 'route': {
        const rawDecisions = Array.isArray(params.decisions)
          ? params.decisions
          : parseMaybeJsonArray(params.decisions, 'decisions')
        const decisions = rawDecisions as Array<Record<string, unknown>>
        if (!Array.isArray(decisions) || !decisions.length) throw new Error('decisions array required')
        const results = decisions.map(item => {
          const triggerId = String(item.trigger_id)
          const kind = String(item.kind)
          try {
            if (kind === 'accept') {
              const runnerMode = item.runner_mode ? String(item.runner_mode) as 'headless' | 'native-ide' | 'remote-byom' : undefined
              const defaultHarness = runnerMode === 'remote-byom' ? 'byom' : 'headless'
              const harness = (item.harness ? String(item.harness) : defaultHarness) as import('@superagent/core').HarnessKind
              const nodeId = item.node_id ? String(item.node_id) : undefined
              const runner = runnerMode ? { mode: runnerMode, harness, ...(nodeId ? { nodeId } : {}) } : undefined
              const rawFocusPaths = typeof item.focus_paths === 'string'
                ? parseMaybeJsonArray(item.focus_paths, 'focus_paths')
                : item.focus_paths
              const focusPaths = Array.isArray(rawFocusPaths)
                ? rawFocusPaths.map(v => String(v).trim()).filter(Boolean)
                : undefined
              const rawAllowSkills = typeof item.allow_skills === 'string'
                ? parseMaybeJsonArray(item.allow_skills, 'allow_skills')
                : item.allow_skills
              const allowSkills = Array.isArray(rawAllowSkills)
                ? rawAllowSkills.map(v => String(v).trim()).filter(Boolean)
                : undefined
              const rawAllowMcp = typeof item.allow_mcp === 'string'
                ? parseMaybeJsonArray(item.allow_mcp, 'allow_mcp')
                : item.allow_mcp
              const allowMcpServers = Array.isArray(rawAllowMcp)
                ? rawAllowMcp.map(v => String(v).trim()).filter(Boolean)
                : undefined
              const decision = this.engine.decide(triggerId, {
                kind: 'accept',
                title: String(item.title || 'Task'),
                scope: String(item.title || 'Task'),
                reason: { code: 'explicitRouted' },
                acknowledgement: item.acknowledgement ? String(item.acknowledgement) : undefined,
                name: item.worktree_name ? String(item.worktree_name) : undefined,
                note: item.note ? String(item.note) : undefined,
                ...(item.workspace ? { workspace: String(item.workspace) } : {}),
                ...(runner ? { runner } : {}),
                ...(focusPaths?.length ? { focusPaths } : {}),
                ...(allowSkills !== undefined ? { allowSkills } : {}),
                ...(allowMcpServers !== undefined ? { allowMcpServers } : {}),
              })
              const ticket = decision.ticketId ? this.store.tickets.get(decision.ticketId) : undefined
              return { trigger_id: triggerId, kind, decision: decision.kind, ticket: ticket ? ticketCard(ticket) : undefined }
            }
            if (kind === 'attach') {
              const ticket = this.quietly(() => this.engine.attach(String(item.ticket_id), triggerId, item.note ? String(item.note) : undefined))
              return { trigger_id: triggerId, kind, ticket: ticketCard(ticket) }
            }
            if (kind === 'stop') {
              const decision = this.engine.decide(triggerId, { kind: 'stop', ticketId: String(item.ticket_id), reason: String(item.reason || 'Human requested stop') })
              return { trigger_id: triggerId, kind, decision: decision.kind, ticket_id: decision.ticketId }
            }
            if (kind === 'ignore') {
              const decision = this.engine.decide(triggerId, { kind: 'ignore', reason: String(item.reason || 'Ignored') })
              return { trigger_id: triggerId, kind, decision: decision.kind }
            }
            return { trigger_id: triggerId, kind, refused: `Unsupported kind: ${kind}` }
          } catch (error) {
            return { trigger_id: triggerId, kind, refused: error instanceof Error ? error.message : String(error) }
          }
        })
        this.passes.request()
        return { results }
      }
      case 'eval_list':
        return { candidates: this.assessor.listPending() }
      case 'eval_read':
        return await this.assessor.read(params as never)
      case 'eval_decide':
        return this.assessor.decide(String(params.trigger_id), params.assessment as never)
      case 'reply': {
        const purpose = String(params.purpose)
        const text = String(params.text)
        const res = purpose === 'acknowledgement'
          ? this.engine.reply({
            purpose: 'acknowledgement',
            ticketId: String(params.ticket_id),
            triggerId: String(params.trigger_id),
            text,
          })
          : this.engine.reply({
            purpose: purpose as 'answer' | 'result' | 'attention',
            ...(params.ticket_id ? { ticketId: String(params.ticket_id) } : {}),
            ...(params.trigger_id ? { triggerId: String(params.trigger_id) } : {}),
            ...(params.question ? { question: String(params.question) } : {}),
            text,
          })
        this.passes.request()
        return res
      }
      case 'requestStatus':
        return { requested: this.engine.requestStatus(String(params.ticketId ?? params.ticket_id)) }
      case 'note': {
        const t = this.engine.note(String(params.ticket_id), String(params.text))
        this.passes.request()
        return { ticket: ticketCard(t) }
      }
      case 'read':
        return await readResource(
          {
            store: this.store,
            prompts: this.prompts,
            transcripts: this.executor.transcripts,
            jobs: this.executor.jobs,
            knowledge: this.yongle,
            customizations: tid => this.inspectCustomizations(undefined, tid),
          },
          String(params.resource),
          typeof params.offset === 'number' ? params.offset : 0,
          typeof params.limit === 'number' ? params.limit : undefined,
          params.ticket_id ? String(params.ticket_id) : undefined,
        )
      case 'customizations':
        return this.inspectCustomizations(
          params.workspace ? String(params.workspace) : undefined,
          params.ticket_id ? String(params.ticket_id) : undefined,
        )
      case 'worker_claim': {
        const ticketId = String(params.ticket_id)
        const assignmentId = params.assignment_id ? String(params.assignment_id) : this.store.tickets.get(ticketId)?.assignments.at(-1)?.id
        const harness = String(params.harness || 'antigravity') as 'antigravity' | 'copilot' | 'qoder' | 'dsh'
        const externalId = params.external_id ? String(params.external_id) : undefined
        const { entry, runner } = this.executor.claimNative(ticketId, assignmentId, harness, externalId)
        this.engine.assignmentStarted(ticketId, entry.assignmentId, runner)
        const ticket = this.store.tickets.get(ticketId)!
        const details = await readResource(
          {
            store: this.store,
            prompts: this.prompts,
            transcripts: this.executor.transcripts,
            customizations: tid => this.inspectCustomizations(undefined, tid),
          },
          `ticket/${ticketId}`,
          0,
          undefined,
          ticketId,
        )
        return {
          claimed: true,
          ticket_id: ticketId,
          assignment_id: entry.assignmentId,
          directory: entry.directory,
          pending_inputs: this.executor.consumeNativeInputs(ticketId),
          ticket: details,
          origin_trigger: this.store.triggers.get(ticket.origin.triggerId),
        }
      }
      case 'worker_inputs': {
        const ticketId = String(params.ticket_id)
        return { ticket_id: ticketId, inputs: this.executor.consumeNativeInputs(ticketId) }
      }
      case 'worker_heartbeat': {
        const ticketId = String(params.ticket_id || '')
        if (!ticketId) throw new Error('ticket_id is required')
        const res = this.executor.touchNativeLease(ticketId)
        return { ok: res.touched, ticket_id: ticketId, ...(res.lastHeartbeatAt ? { last_heartbeat_at: res.lastHeartbeatAt } : {}) }
      }
      case 'worker_ack': {
        const ticketId = String(params.ticket_id)
        this.executor.touchNativeLease(ticketId)
        const res = this.engine.reply({
          purpose: 'acknowledgement',
          ticketId,
          triggerId: String(params.trigger_id),
          text: String(params.text),
        })
        this.passes.request()
        return res
      }
      case 'worker_gate': {
        const ticketId = String(params.ticket_id)
        const { ticket_id: _tid, ...gatePayload } = params
        const { parsed, action } = applyGateDecision(gatePayload, SINGLE_STAGE_SPEC, { reworkCount: 0, maxReworks: 0 })
        if (action.kind === 'complete') {
          if (action.prNumber) {
            this.engine.bindThread(ticketId, { source: 'github', id: String(action.prNumber) }, true)
          }
          const updated = this.engine.report(ticketId, { state: 'ready', summary: action.summary })
          if (updated.ended) this.executor.releaseNative(ticketId)
          else this.executor.clearNativeLeaseTimer(ticketId)
          this.executor.transcripts.append(ticketId, { event: 'worker.gate', decision: parsed.decision, summary: action.summary })
          return { accepted: true, decision: parsed.decision, ticket: ticketCard(updated) }
        }
        if (action.kind === 'human') {
          const current = this.store.tickets.get(ticketId)
          const originTrig = current ? this.store.triggers.get(current.origin.triggerId) : undefined
          const askedBy = originTrig?.human && originTrig.channel ? originTrig.id : undefined
          const updated = this.engine.report(ticketId, {
            state: 'waiting',
            summary: action.reason,
            question: action.actionRequired,
            ...(askedBy ? { askedBy } : {}),
          })
          this.executor.clearNativeLeaseTimer(ticketId)
          this.executor.transcripts.append(ticketId, { event: 'worker.gate', decision: parsed.decision, actionRequired: action.actionRequired })
          const relay = reportRelay(updated, { state: 'waiting', summary: action.reason, question: action.actionRequired })
          if (relay) this.pushInbox('relay', relay.id, JSON.parse(relay.text))
          this.autoDispatchAttention(updated, action.actionRequired)
          return { accepted: true, decision: parsed.decision, ticket: ticketCard(updated) }
        }
        const failSummary = action.kind === 'fail' ? action.summary : parsed.reason
        const updated = this.engine.report(ticketId, { state: 'failed', summary: failSummary })
        if (updated.ended) this.executor.releaseNative(ticketId)
        else this.executor.clearNativeLeaseTimer(ticketId)
        this.executor.transcripts.append(ticketId, { event: 'worker.gate', decision: parsed.decision, summary: failSummary })
        return { accepted: true, decision: parsed.decision, ticket: ticketCard(updated) }
      }
      case 'worker_report': {
        const ticketId = String(params.ticket_id)
        if (typeof params.pr_number === 'number') {
          this.engine.bindThread(ticketId, { source: 'github', id: String(params.pr_number) }, true)
        }
        const reportInput = {
          state: params.state as never,
          summary: String(params.summary),
          ...(params.human_action !== undefined ? { question: params.human_action as string | null } : {}),
          ...(params.question_for_trigger_id ? { askedBy: String(params.question_for_trigger_id) } : {}),
          ...(params.reply_to_trigger_id ? { answers: String(params.reply_to_trigger_id) } : {}),
        }
        const updated = this.engine.report(ticketId, reportInput)
        if (updated.ended) this.executor.releaseNative(ticketId)
        else if (params.state === 'progress') this.executor.touchNativeLease(ticketId)
        else this.executor.clearNativeLeaseTimer(ticketId)
        this.executor.transcripts.append(ticketId, { event: 'worker.report', state: params.state, summary: params.summary })
        const relay = reportRelay(updated, reportInput)
        if (relay) this.pushInbox('relay', relay.id, JSON.parse(relay.text))
        if (reportInput.question && updated.attention) {
          this.autoDispatchAttention(updated, updated.attention.question)
        }
        return { reported: true, ticket: ticketCard(updated) }
      }
      case 'worker_handback': {
        const ticketId = String(params.ticket_id)
        this.executor.touchNativeLease(ticketId)
        return {
          trigger_id: params.trigger_id,
          queued: this.engine.handback(ticketId, String(params.trigger_id), String(params.reason)),
        }
      }
      case 'thread_unrelated':
        this.engine.markUnrelated(String(params.ticket_id), String(params.thread), String(params.reason))
        return { removed: true, thread: params.thread }
      case 'thread_follow': {
        const threadStr = String(params.thread)
        const at = threadStr.indexOf(':')
        if (at < 1 || at === threadStr.length - 1) throw new Error('thread must be <source>:<id>')
        return { followed: this.engine.followForContext(String(params.ticket_id), { source: threadStr.slice(0, at), id: threadStr.slice(at + 1) }) }
      }
      case 'job_start': {
        const owner = String(params.owner_id || 'global')
        if (owner !== 'global') {
          this.executor.touchNativeLease(owner)
        }
        const command = String(params.command || '')
        const timeoutMs = typeof params.timeout_ms === 'number' ? params.timeout_ms : 5000
        if (owner === 'global') {
          if (/(?:^|[;&|({!`\n])\s*(?:\S*\/)?sleep\b/.test(command)) {
            throw new Error('Router guard: sleep/polling commands are forbidden; end turn and wait for asynchronous events.')
          }
          if (timeoutMs > 30_000) {
            throw new Error('Router guard: foreground shell waits > 30s are forbidden on the Router.')
          }
        }
        const settings = this.store.settings()
        const ownerTicket = owner !== 'global' ? this.store.tickets.get(owner) : undefined
        const allowedTicketRoot = ownerTicket?.execution?.directory ?? ownerTicket?.execution?.workspaceDir
        const fallbackWs = allowedTicketRoot ?? this.listWorkspaces().find(w => w.default)?.path ?? this.listWorkspaces()[0]?.path ?? this.workspaceDir ?? this.stateDir
        const cwd = params.cwd && allowedTicketRoot
          ? safeWorkspacePath(allowedTicketRoot, String(params.cwd))
          : String(params.cwd || fallbackWs)

        const decision = await this.executor.guardrail.evaluate({
          ownerId: owner,
          tool: 'superagent_job_start',
          args: { command, cwd },
          actionSource: 'command',
        })
        if (decision.outcome === 'confirm') {
          return {
            completed: false,
            blocked: true,
            status: 'awaiting_confirmation',
            category: decision.category,
            fingerprint: decision.fingerprint,
            message: decision.message,
          }
        }
        if (decision.outcome === 'deny') {
          throw new Error(decision.message)
        }

        return await this.executor.jobs.runCommand(owner, command, cwd, {
          timeoutMs,
          stallTimeoutMs: settings.executor.stallTimeoutSeconds * 1000,
          maxWallTimeMs: settings.executor.maxJobTimeoutSeconds * 1000,
          runInBackground: params.background === true,
        })
      }
      case 'guardrail_check': {
        const owner = String(params.owner_id || params.ticket_id || 'global')
        const tool = String(params.tool || 'command')
        const args = (params.args && typeof params.args === 'object' ? params.args : { command: String(params.command || '') }) as Record<string, unknown>
        return await this.executor.guardrail.evaluate({
          ownerId: owner,
          tool,
          args,
          actionSource: params.action_source === 'builtin' ? 'builtin' : params.action_source === 'external-mcp' ? 'external-mcp' : 'command',
        })
      }
      case 'guardrail_resolve': {
        const ticketId = String(params.ticket_id || '')
        if (!ticketId) throw new Error('ticket_id is required')
        const actorId = params.actor_id ? String(params.actor_id) : undefined
        const action = String(params.action || 'approve')
        if (action === 'deny' || action === 'cancel') {
          const deniedRes = this.executor.guardrail.denyPending(ticketId, actorId)
          if (deniedRes.denied) {
            try {
              this.engine.note(ticketId, 'External write confirmation was declined by the requester. Do NOT execute or retry that external write.')
              this.passes.request()
            } catch { /* ticket may have ended */ }
          }
          return deniedRes
        }
        const res = this.executor.guardrail.approvePending(ticketId, actorId, params.fingerprint ? String(params.fingerprint) : undefined)
        if (res.approved) {
          try {
            this.engine.note(ticketId, `External write confirmation approved (fingerprint=${res.fingerprint}); you may now run the approved command once.`)
            this.passes.request()
          } catch { /* ticket may have ended */ }
        }
        return res
      }
      case 'job_output': {
        if (!params.job_id) {
          return { jobs: this.executor.jobs.list(params.owner_id ? String(params.owner_id) : undefined) }
        }
        const jobId = String(params.job_id)
        const hasPaging = typeof params.offset === 'number' || typeof params.limit === 'number'
        if (hasPaging) {
          return this.executor.jobs.readLogPage(
            jobId,
            typeof params.offset === 'number' ? params.offset : 0,
            typeof params.limit === 'number' ? params.limit : undefined,
          ) ?? { found: false }
        }
        return this.executor.jobs.get(jobId) ?? { found: false }
      }
      case 'job_kill':
        return { killed: this.executor.jobs.kill(String(params.job_id)) }
      case 'byom_nodes': {
        const nodes = this.executor.byomBroker.listNodes()
        if (params.node_id && params.command) {
          const nodeId = String(params.node_id)
          const node = nodes.find(n => n.nodeId === nodeId)
          const cwd = String(params.cwd || node?.workspaces[0] || this.workspaceDir || this.stateDir)
          const timeoutMs = typeof params.timeout_ms === 'number' ? params.timeout_ms : 30_000
          const res = await this.executor.byomBroker.dispatch(nodeId, String(params.command), cwd, timeoutMs)
          return { dispatched: true, node_id: nodeId, result: res }
        }
        return { nodes }
      }
      case 'ide_outbox': {
        const harness = String(params.harness || 'antigravity')
        const conversationId = String(params.conversation_id || 'default')
        const consume = params.consume !== false
        const entries = this.readIdeOutbox(harness, conversationId, consume)
        return { harness, conversation_id: conversationId, entries }
      }
      case 'watchdog': {
        const autoHeal = (params.auto_heal ? String(params.auto_heal) : 'off') as 'off' | 'safe' | 'full'
        const stalledMinutes = typeof params.stalled_minutes === 'number' ? params.stalled_minutes : undefined
        return await this.runWatchdogProbe({ autoHeal, stalledMinutes })
      }
      case 'benchmark':
        return this.benchmarkReport({ recent: typeof params.recent === 'number' ? params.recent : undefined })
      case 'reevaluate': {
        const requeued = this.engine.reevaluate(String(params.trigger_id))
        this.passes.request()
        return { requeued }
      }
      case 'dismiss': {
        const decision = this.engine.dismiss(String(params.decision_id))
        return { dismissed: true, decision: decisionCard(decision) }
      }
      case 'source_poll':
        return await this.pollSource(String(params.kind))
      case 'settings_save':
        return await this.settingsService.save(params.block as never, params.value, Number(params.revision), 'tool')
      case 'prompts_save':
        return this.prompts.save(params.config as never, Number(params.base_revision), 'tool')
      case 'prompts_canary': {
        const action = String(params.action || 'status')
        if (action === 'start') {
          const pct = typeof params.traffic_percent === 'number' ? params.traffic_percent : 50
          return { canary: this.canary.startCanary(params.config as never, pct) }
        }
        if (action === 'promote') {
          return this.canary.promote()
        }
        if (action === 'rollback') {
          return this.canary.rollback()
        }
        return { canary: this.canary.getCanary() ?? null }
      }
      case 'prompts_replay': {
        const ticketId = String(params.ticket_id || '')
        const sourceTicket = this.store.tickets.get(ticketId)
        if (!sourceTicket) throw new UserError('unknownTicket')
        const origin = this.store.triggers.get(sourceTicket.origin.triggerId)
        const stageState = this.store.get(KV.stages.state(ticketId))
        return await runUnpluggedEvolutionReplay({
          sourceTicket,
          originText: origin?.text ?? sourceTicket.title,
          candidatePrompts: params.config as never,
          basePrompts: this.prompts.current().config,
          ...(Array.isArray(params.start_stages) ? { startStages: params.start_stages as never } : {}),
          ...(stageState?.history ? { sourceStageHistory: stageState.history } : {}),
          ...(stageState?.lastImplementSummary ? { sourceImplementSummary: stageState.lastImplementSummary } : {}),
          ...(sourceTicket.execution?.directory ? { snapshotWorkspaceDir: sourceTicket.execution.directory } : {}),
          llmFetch: this.options.llmFetch,
        })
      }
      case 'ticket_detail': {
        const t = this.store.tickets.get(String(params.ticket_id))
        if (!t) throw new UserError('unknownTicket')
        return ticketDetails(t, [], [])
      }
      case 'outbox_resolve': {
        const id = String(params.id || '')
        if (!id) throw new Error('id is required')
        const action = String(params.action || 'confirm')
        if (action === 'resend') {
          const receipt = this.outbox.resend(id)
          return { ok: !!receipt, receipt }
        }
        const receipt = this.outbox.confirmDelivered(id)
        return { ok: !!receipt, receipt }
      }
      default:
        throw new Error(`Unknown RPC method: ${method}`)
    }
  }

  private async triggerYongleDraftOnTicketEnd(ticketId: string, outcome: string): Promise<void> {
    try {
      const settings = this.store.settings()
      if (!settings.bridges?.yongle) return
      const ticket = this.store.tickets.get(ticketId)
      if (!ticket) return
      const stageState = this.store.get(KV.stages.state(ticketId))
      const jobs = this.executor.jobs.list(ticketId)
      const transcript = await this.executor.transcripts.inspect(ticketId, 40)
      const origin = this.store.triggers.get(ticket.origin.triggerId)
      await this.yongle.maybeDistillTicketDraft({
        ticket,
        outcome,
        originText: origin?.text,
        transcript,
        stageState,
        jobs,
        workspaceDir: ticket.execution?.workspaceDir ?? this.workspaceDir,
        settings,
      })
    } catch {
      // Never block or crash ticket termination on optional knowledge distillation
    }
  }
}

export function listRecentTriggerCards(store: Store, limit = 50) {
  return store.read.recentTriggers(0, limit).map(t => triggerCard(t, store.triggers.disposition(t.id)))
}

export function listThreadCards(store: Store) {
  return store.threads.list().map(t => threadCard(t, String(t.meta.label ?? t.key)))
}

export function listDecisionCards(store: Store, limit = 50) {
  return store.read.recentDecisions(0, limit).map(decisionCard)
}
