/** External Watchdog Control Loop: liveness probing, anomaly detection, transcript semantic inspection, and tiered self-healing. */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { runningAssignment, ticketStage, type Health, type Thread, type Ticket } from '@superagent/core'

export const DEFAULT_SEMANTIC_COOLDOWN_SECONDS = 900

export interface WatchdogCooldownState {
  fingerprint: string
  lastSemanticAt: number
}

export interface DaemonStateSnapshot {
  setup?: { problem?: unknown }
  paused?: boolean
  health?: Record<string, Health>
  load?: { activeWorkers: number; maxWorkers: number }
}

export interface WatchdogByomNode {
  nodeId: string
  hostname: string
  platform: string
  workspaces: string[]
  status: 'online' | 'offline'
  lastHeartbeatAt: string
}

export interface WatchdogOutboxItem {
  id: string
  status: 'pending' | 'sent' | 'dropped' | 'reply_unknown' | 'reply_failed'
  ticketId?: string
  channel?: { source?: string; thread?: string }
  dropped?: { at: string; reason: string }
}

export type WatchdogHealLevel = 'off' | 'safe' | 'full'

export interface WatchdogFinding {
  kind:
    | 'stalled_working'
    | 'unreported_idle'
    | 'delivery_failed'
    | 'source_error'
    | 'runtime_error'
    | 'unreachable'
    | 'eval_stuck'
    | 'byom_offline'
    | 'outbox_blocked'
  severity: 'info' | 'warn' | 'error'
  ticketId?: string
  threadKey?: string
  component?: string
  detail: string
  recommendedAction: string
}

export type WatchdogSemanticAction =
  | { kind: 'request_status'; ticketId: string }
  | { kind: 'send_note'; ticketId: string; text: string }
  | { kind: 'retry_ticket'; ticketId: string }
  | { kind: 'update_prompt'; section: 'communication' | 'scope' | 'delivery'; append: string }

export interface WatchdogSemanticPlan {
  summary: string
  actions?: WatchdogSemanticAction[]
}

export interface WatchdogReport {
  checkedAt: string
  exitCode: 0 | 1 | 2 | 3
  healthy: boolean
  healLevel: WatchdogHealLevel
  findings: WatchdogFinding[]
  findingsFingerprint?: string
  semanticAnalysis?: string
  semanticPlan?: WatchdogSemanticPlan
  semanticSkippedReason?: 'cooldown'
  actionsTaken: string[]
}

/** Stable canonical fingerprint of anomalies ignoring dynamic elapsed-time prose in `detail`. */
export function computeFindingsFingerprint(findings: readonly WatchdogFinding[]): string {
  if (!findings.length) return ''
  const keys = new Set(findings.map(f => [
    f.kind,
    f.severity,
    f.ticketId ?? '',
    f.threadKey ?? '',
    f.component ?? '',
  ].join('|')))
  return [...keys].sort().join(';')
}

function loadCooldownFile(filePath?: string): WatchdogCooldownState | undefined {
  if (!filePath || !existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WatchdogCooldownState>
    if (typeof parsed.fingerprint === 'string' && typeof parsed.lastSemanticAt === 'number' && Number.isFinite(parsed.lastSemanticAt)) {
      return { fingerprint: parsed.fingerprint, lastSemanticAt: parsed.lastSemanticAt }
    }
  } catch { /* ignore corrupt cooldown file */ }
  return undefined
}

function saveCooldownFile(filePath: string | undefined, state: WatchdogCooldownState): void {
  if (!filePath) return
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, JSON.stringify(state) + '\n', 'utf8')
  } catch { /* best-effort cooldown persistence */ }
}

export function classifyDaemonState(state: DaemonStateSnapshot): 0 | 1 | 2 | 3 {
  if (state.setup?.problem) return 3
  const health = state.health ?? {}
  if (health.runtime?.state === 'error') return 1
  for (const [key, entry] of Object.entries(health)) {
    if (key !== 'runtime' && entry.state === 'error') return 2
  }
  return 0
}

export function detectTicketAnomalies(tickets: readonly Ticket[], nowMs = Date.now(), stalledMinutes = 20): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  const thresholdMs = stalledMinutes * 60_000

  for (const ticket of tickets) {
    if (ticket.ended) continue
    const stage = ticketStage(ticket)
    const ageMs = nowMs - Date.parse(ticket.updatedAt)

    if (stage.stage === 'person' && stage.action === 'delivery') {
      findings.push({
        kind: 'delivery_failed',
        severity: 'error',
        ticketId: ticket.id,
        detail: `Ticket ${ticket.id} (${ticket.title}) failed input delivery: ${ticket.delivery?.error ?? 'unknown'}`,
        recommendedAction: 'Retry ticket or inspect executor delivery health.',
      })
    } else if (stage.stage === 'idle' && ageMs > 5 * 60_000) {
      findings.push({
        kind: 'unreported_idle',
        severity: 'warn',
        ticketId: ticket.id,
        detail: `Ticket ${ticket.id} (${ticket.title}) went idle ${Math.round(ageMs / 60_000)}m ago without a final report.`,
        recommendedAction: 'Request worker status or inspect transcript.',
      })
    } else if (stage.stage === 'working' && ageMs > thresholdMs) {
      findings.push({
        kind: 'stalled_working',
        severity: 'warn',
        ticketId: ticket.id,
        detail: `Ticket ${ticket.id} (${ticket.title}) has had no update for ${Math.round(ageMs / 60_000)}m while working.`,
        recommendedAction: 'Check background jobs or send corrective note/restart.',
      })
    }
  }
  return findings
}

export function detectThreadAnomalies(threads: readonly Thread[], nowMs = Date.now()): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  for (const thread of threads) {
    const ev = thread.evaluating
    if (!ev || ev.pausedAt) continue
    const deadlineMs = Date.parse(ev.deadline)
    if (Number.isFinite(deadlineMs) && nowMs - deadlineMs > 60_000) {
      findings.push({
        kind: 'eval_stuck',
        severity: 'warn',
        threadKey: thread.key,
        detail: `Thread ${thread.key} evaluation ${ev.id} exceeded deadline by ${Math.round((nowMs - deadlineMs) / 1000)}s.`,
        recommendedAction: 'Check Router / MasterAssessor liveness or trigger reevaluation.',
      })
    }
  }
  return findings
}

export function detectByomAnomalies(tickets: readonly Ticket[], nodes: readonly WatchdogByomNode[]): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  const onlineIds = new Set(nodes.filter(n => n.status === 'online').map(n => n.nodeId))
  for (const ticket of tickets) {
    if (ticket.ended) continue
    const runner = runningAssignment(ticket)?.runner ?? ticket.execution?.preferredRunner
    if (runner?.mode !== 'remote-byom') continue
    if (runner.nodeId && !onlineIds.has(runner.nodeId)) {
      findings.push({
        kind: 'byom_offline',
        severity: 'error',
        ticketId: ticket.id,
        component: `byom:${runner.nodeId}`,
        detail: `Ticket ${ticket.id} targets BYOM node ${runner.nodeId}, which is currently offline.`,
        recommendedAction: 'Reconnect the edge BYOM node or enable local fallback.',
      })
    } else if (!runner.nodeId && onlineIds.size === 0) {
      findings.push({
        kind: 'byom_offline',
        severity: 'error',
        ticketId: ticket.id,
        component: 'byom',
        detail: `Ticket ${ticket.id} requires remote-byom execution, but no BYOM nodes are online.`,
        recommendedAction: 'Start a `superagent node` client or switch executor mode.',
      })
    }
  }
  return findings
}

export function detectOutboxAnomalies(items: readonly WatchdogOutboxItem[]): WatchdogFinding[] {
  const findings: WatchdogFinding[] = []
  const pending = items.filter(i => i.status === 'pending')
  if (pending.length >= 10) {
    findings.push({
      kind: 'outbox_blocked',
      severity: 'warn',
      component: 'outbox',
      detail: `${pending.length} outbound replies are queued in pending state.`,
      recommendedAction: 'Check source CLI credentials (gh / lark-cli) and daemon pause state.',
    })
  }
  const indeterminate = items.filter(i => i.status === 'reply_unknown' || i.status === 'reply_failed')
  if (indeterminate.length > 0) {
    findings.push({
      kind: 'outbox_blocked',
      severity: 'warn',
      component: 'outbox-unknown',
      detail: `${indeterminate.length} outbound message(s) are in reply_unknown / reply_failed state awaiting manual verification or new-generation resend.`,
      recommendedAction: 'Inspect Outbound Outbox in the Management Panel to confirm delivery or resend with a new idempotency key.',
    })
  }
  return findings
}

function parseSemanticPlan(raw: string): WatchdogSemanticPlan {
  const trimmed = raw.trim()
  const jsonStart = trimmed.indexOf('{')
  const jsonEnd = trimmed.lastIndexOf('}')
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(trimmed.slice(jsonStart, jsonEnd + 1)) as WatchdogSemanticPlan
      if (typeof parsed.summary === 'string') return parsed
    } catch { /* fall back to plain text summary */ }
  }
  return { summary: trimmed }
}

export interface WatchdogAuditOptions {
  serverUrl: string
  stalledMinutes?: number
  onRestartNeeded?: () => Promise<void>
  autoRequestStatus?: boolean
  autoHeal?: WatchdogHealLevel
  llmConfig?: { baseUrl: string; apiKey: string; model: string }
  semanticCooldownSeconds?: number
  cooldownState?: WatchdogCooldownState
  cooldownFile?: string
  nowMs?: number
  fetchImpl?: typeof fetch
}

export async function runWatchdogAudit(options: WatchdogAuditOptions): Promise<WatchdogReport> {
  const fetchFn = options.fetchImpl ?? fetch
  const base = options.serverUrl.replace(/\/+$/, '')
  const headers = { 'x-orchestrator-request': '1', 'content-type': 'application/json' }
  const now = options.nowMs ?? Date.now()
  const checkedAt = new Date(now).toISOString()
  const healLevel: WatchdogHealLevel = options.autoHeal ?? (options.autoRequestStatus ? 'safe' : 'off')
  const findings: WatchdogFinding[] = []
  const actionsTaken: string[] = []

  let state: DaemonStateSnapshot | undefined
  try {
    const res = await fetchFn(`${base}/api/state`, { headers })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    state = await res.json() as DaemonStateSnapshot
  } catch (error) {
    findings.push({
      kind: 'unreachable',
      severity: 'error',
      detail: `Daemon unreachable at ${base}: ${error instanceof Error ? error.message : String(error)}`,
      recommendedAction: 'Restart superagent daemon.',
    })
    if (options.onRestartNeeded) {
      await options.onRestartNeeded()
      actionsTaken.push('Triggered daemon restart callback (unreachable)')
    }
    return { checkedAt, exitCode: 1, healthy: false, healLevel, findings, actionsTaken }
  }

  const exitCode = classifyDaemonState(state)
  for (const [name, h] of Object.entries(state.health ?? {})) {
    if (h.state === 'error') {
      findings.push({
        kind: name === 'runtime' ? 'runtime_error' : 'source_error',
        severity: 'error',
        component: name,
        detail: `${name}: ${h.detail}`,
        recommendedAction: name === 'runtime' ? 'Restart daemon' : `Check ${name} configuration/CLI credentials`,
      })
    }
  }

  if (exitCode === 1 && options.onRestartNeeded) {
    await options.onRestartNeeded()
    actionsTaken.push('Triggered daemon restart due to runtime error')
  }

  let tickets: Ticket[] = []
  try {
    const rawRes = await fetchFn(`${base}/api/tickets/raw`, { headers })
    if (rawRes.ok) {
      const payload = await rawRes.json() as { tickets: Ticket[] }
      tickets = payload.tickets ?? []
      findings.push(...detectTicketAnomalies(tickets, now, options.stalledMinutes ?? 20))
    }
  } catch { /* non-fatal */ }

  try {
    const [threadsRes, nodesRes, outboxRes] = await Promise.all([
      fetchFn(`${base}/api/threads/raw`, { headers }).catch(() => null),
      fetchFn(`${base}/api/byom/nodes`, { headers }).catch(() => null),
      fetchFn(`${base}/api/outbox`, { headers }).catch(() => null),
    ])
    if (threadsRes?.ok) {
      const { threads } = await threadsRes.json() as { threads?: Thread[] }
      if (Array.isArray(threads)) findings.push(...detectThreadAnomalies(threads, now))
    }
    if (nodesRes?.ok) {
      const { nodes } = await nodesRes.json() as { nodes?: WatchdogByomNode[] }
      if (Array.isArray(nodes)) findings.push(...detectByomAnomalies(tickets, nodes))
    }
    if (outboxRes?.ok) {
      const { items } = await outboxRes.json() as { items?: WatchdogOutboxItem[] }
      if (Array.isArray(items)) findings.push(...detectOutboxAnomalies(items))
    }
  } catch { /* non-fatal */ }

  // Deterministic safe/full healing actions
  if (healLevel === 'safe' || healLevel === 'full') {
    for (const a of findings) {
      if (a.kind === 'unreported_idle' && a.ticketId) {
        await fetchFn(`${base}/api/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ method: 'requestStatus', params: { ticketId: a.ticketId } }),
        }).catch(() => {})
        actionsTaken.push(`Requested status for idle ticket ${a.ticketId}`)
      } else if (a.kind === 'delivery_failed' && a.ticketId) {
        const res = await fetchFn(`${base}/api/tickets/${encodeURIComponent(a.ticketId)}/retry`, {
          method: 'POST',
          headers,
          body: JSON.stringify({}),
        }).catch(() => null)
        if (res?.ok) actionsTaken.push(`Auto-retried ticket ${a.ticketId} after delivery failure`)
      } else if (healLevel === 'full' && !options.llmConfig?.apiKey && a.kind === 'stalled_working' && a.ticketId) {
        const res = await fetchFn(`${base}/api/tickets/${encodeURIComponent(a.ticketId)}/retry`, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            force: true,
            reason: 'Watchdog deterministic force-retry after stalled_working',
          }),
        }).catch(() => null)
        if (res?.ok) actionsTaken.push(`Force-retried stalled working ticket ${a.ticketId}`)
      }
    }
  }

  // Optional LLM Semantic Inspection with stable-fingerprint cooldown deduplication
  const findingsFingerprint = computeFindingsFingerprint(findings)
  let semanticAnalysis: string | undefined
  let semanticPlan: WatchdogSemanticPlan | undefined
  let semanticSkippedReason: 'cooldown' | undefined

  if (findings.length === 0) {
    if (options.cooldownState) {
      options.cooldownState.fingerprint = ''
      options.cooldownState.lastSemanticAt = 0
    }
    if (options.cooldownFile) {
      saveCooldownFile(options.cooldownFile, { fingerprint: '', lastSemanticAt: 0 })
    }
  } else if (options.llmConfig?.apiKey) {
    const cooldownSec = options.semanticCooldownSeconds ?? DEFAULT_SEMANTIC_COOLDOWN_SECONDS
    const cooldownMs = Math.max(0, Number.isFinite(cooldownSec) ? cooldownSec : DEFAULT_SEMANTIC_COOLDOWN_SECONDS) * 1000
    const prev = (options.cooldownState?.fingerprint ? options.cooldownState : undefined) ?? loadCooldownFile(options.cooldownFile)
    const elapsedMs = prev ? now - prev.lastSemanticAt : Number.POSITIVE_INFINITY
    const inCooldown = cooldownMs > 0
      && !!prev?.fingerprint
      && prev.fingerprint === findingsFingerprint
      && elapsedMs >= 0
      && elapsedMs < cooldownMs

    if (inCooldown) {
      semanticSkippedReason = 'cooldown'
    } else {
      try {
        const transcripts: Record<string, unknown> = {}
        const ticketIds = [...new Set(findings.map(f => f.ticketId).filter((id): id is string => !!id))].slice(0, 5)
        for (const tid of ticketIds) {
          const tRes = await fetchFn(`${base}/api/tickets/${encodeURIComponent(tid)}/transcript?limit=20`, { headers }).catch(() => null)
          if (tRes?.ok) transcripts[tid] = await tRes.json()
        }

        const llmRes = await fetchFn(`${options.llmConfig.baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${options.llmConfig.apiKey}` },
          body: JSON.stringify({
            model: options.llmConfig.model,
            response_format: { type: 'json_object' },
            messages: [
              {
                role: 'system',
                content: [
                  'You are an external Watchdog Control Loop auditing an autonomous Super Agent runtime.',
                  'Inspect findings and worker transcripts to identify root causes (infinite loops, stuck jobs, unclear scope, missing credentials).',
                  'Return strict JSON: { "summary": string, "actions": Array<',
                  '  { "kind": "request_status", "ticketId": string } |',
                  '  { "kind": "send_note", "ticketId": string, "text": string } |',
                  '  { "kind": "retry_ticket", "ticketId": string } |',
                  '  { "kind": "update_prompt", "section": "communication"|"scope"|"delivery", "append": string }',
                  '> }',
                ].join('\n'),
              },
              { role: 'user', content: JSON.stringify({ exitCode, state, findings, transcripts }) },
            ],
          }),
        })
        if (llmRes.ok) {
          const data = await llmRes.json() as { choices?: Array<{ message?: { content?: string } }> }
          const raw = data.choices?.[0]?.message?.content
          if (raw) {
            semanticPlan = parseSemanticPlan(raw)
            semanticAnalysis = semanticPlan.summary
            const nextState: WatchdogCooldownState = { fingerprint: findingsFingerprint, lastSemanticAt: now }
            if (options.cooldownState) {
              options.cooldownState.fingerprint = nextState.fingerprint
              options.cooldownState.lastSemanticAt = nextState.lastSemanticAt
            }
            saveCooldownFile(options.cooldownFile, nextState)
            await applySemanticActions(fetchFn, base, headers, healLevel, semanticPlan.actions ?? [], actionsTaken)
          }
        }
      } catch { /* optional */ }
    }
  }

  return {
    checkedAt,
    exitCode,
    healthy: exitCode === 0 && findings.length === 0,
    healLevel,
    findings,
    ...(findingsFingerprint ? { findingsFingerprint } : {}),
    ...(semanticAnalysis ? { semanticAnalysis } : {}),
    ...(semanticPlan ? { semanticPlan } : {}),
    ...(semanticSkippedReason ? { semanticSkippedReason } : {}),
    actionsTaken,
  }
}

async function applySemanticActions(
  fetchFn: typeof fetch,
  base: string,
  headers: Record<string, string>,
  healLevel: WatchdogHealLevel,
  actions: readonly WatchdogSemanticAction[],
  actionsTaken: string[],
): Promise<void> {
  if (healLevel === 'off' || !actions.length) return
  for (const act of actions) {
    if (act.kind === 'request_status' && act.ticketId) {
      await fetchFn(`${base}/api/rpc`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ method: 'requestStatus', params: { ticketId: act.ticketId } }),
      }).catch(() => {})
      actionsTaken.push(`Semantic heal: requested status for ${act.ticketId}`)
    } else if (act.kind === 'send_note' && act.ticketId && act.text?.trim()) {
      const res = await fetchFn(`${base}/api/tickets/${encodeURIComponent(act.ticketId)}/note`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ text: `[Watchdog] ${act.text.trim()}` }),
      }).catch(() => null)
      if (res?.ok) actionsTaken.push(`Semantic heal: sent corrective note to ${act.ticketId}`)
    } else if (healLevel === 'full' && act.kind === 'retry_ticket' && act.ticketId) {
      const res = await fetchFn(`${base}/api/tickets/${encodeURIComponent(act.ticketId)}/retry`, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          force: true,
          reason: 'Watchdog semantic force-retry',
        }),
      }).catch(() => null)
      if (res?.ok) actionsTaken.push(`Semantic heal: retried ticket ${act.ticketId}`)
    } else if (healLevel === 'full' && act.kind === 'update_prompt' && act.append?.trim()) {
      const prRes = await fetchFn(`${base}/api/prompts`, { headers }).catch(() => null)
      if (prRes?.ok) {
        const { current } = await prRes.json() as { current?: { revision: number; config: Record<string, unknown> } }
        if (current && ['communication', 'scope', 'delivery'].includes(act.section)) {
          const prevText = String(current.config[act.section] ?? '')
          const addition = act.append.trim()
          if (!prevText.includes(addition)) {
            const nextConfig = { ...current.config, [act.section]: `${prevText}\n${addition}`.trim() }
            const putRes = await fetchFn(`${base}/api/prompts`, {
              method: 'PUT',
              headers,
              body: JSON.stringify({ baseRevision: current.revision, config: nextConfig, source: 'watchdog' }),
            }).catch(() => null)
            if (putRes?.ok) actionsTaken.push(`Semantic heal: hot-updated prompt section '${act.section}'`)
          }
        }
      }
    }
  }
}

export class WatchdogController {
  private timer?: ReturnType<typeof setInterval>
  private readonly cooldownState: WatchdogCooldownState
  latestReport?: WatchdogReport

  constructor(private readonly options: WatchdogAuditOptions & { intervalSeconds?: number }) {
    this.cooldownState = options.cooldownState
      ?? loadCooldownFile(options.cooldownFile)
      ?? { fingerprint: '', lastSemanticAt: 0 }
  }

  async runOnce(nowMs?: number): Promise<WatchdogReport> {
    this.latestReport = await runWatchdogAudit({
      ...this.options,
      cooldownState: this.cooldownState,
      semanticCooldownSeconds: this.options.semanticCooldownSeconds ?? DEFAULT_SEMANTIC_COOLDOWN_SECONDS,
      ...(nowMs !== undefined ? { nowMs } : {}),
    })
    return this.latestReport
  }

  start(): void {
    void this.runOnce()
    this.timer = setInterval(() => { void this.runOnce() }, (this.options.intervalSeconds ?? 120) * 1000)
    this.timer.unref?.()
  }

  stop(): void {
    clearInterval(this.timer)
    this.timer = undefined
  }
}
