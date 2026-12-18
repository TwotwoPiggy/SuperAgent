/**
 * Surgical RSI (Recursive Self-Improvement) Primitives:
 * 1. INV/DOM synthesis improver prompt builder
 * 2. Resilient JSON string repair & `CandidateReview` verbatim excerpt / run-ID verification
 * 3. `staticCheckCandidate` anti-regression guardrail (blocks >2/3 shrinkage & missing `{{var}}`/`{var}` placeholders)
 * 4. Deterministic Canary version pinning & instant rollback
 *
 * Ported from LoopForge `internal/evolution/improver.go`.
 */
import { createHash } from 'node:crypto'
import { KV } from '../infra/kv.js'
import type { PromptConfig, Prompts } from '../projection/prompts.js'
import type { Store } from '../storage/store.js'

export const DEFAULT_MAX_CANDIDATE_BYTES = 128 * 1024

const DOUBLE_BRACE_PLACEHOLDER_RE = /\{\{[a-zA-Z_][a-zA-Z0-9_]*\}\}/g
const SINGLE_BRACE_PLACEHOLDER_RE = /\{[a-zA-Z_][a-zA-Z0-9_]*\}/g

export interface EvoEvidence {
  runId: string
  stage?: string
  summary: string
  outputSnippet?: string
}

export interface EvoChangePoint {
  title: string
  reason: string
  before: string
  after: string
  sourceRunIds: string[]
}

export interface EvoChangeReview {
  problem: string
  reason: string
  changes: EvoChangePoint[]
}

export interface EvoCandidate {
  title: string
  rationale: string
  content: string
  review?: EvoChangeReview
}

function trimCodePoints(text: string, maxLen: number): string {
  const chars = [...text.trim()]
  return chars.length <= maxLen ? chars.join('') : chars.slice(0, maxLen).join('')
}

/** Builds the INV/DOM synthesis prompt asking for a minimal invariant fix over failed/feedback evidence. */
export function buildImproverPrompts(params: {
  kind: 'prompt' | 'rule'
  name: string
  currentContent: string
  findingTitle: string
  findingSummary?: string
  evidence: readonly EvoEvidence[]
  experiences?: readonly string[]
}): { system: string; user: string } {
  const label = params.kind === 'rule' ? '策略规则正文' : '角色 Prompt'
  const system = [
    `你是 Super-agent 平台的资产改进器。你要改进一份${label}，让它在失败样本上表现更好，同时绝不破坏原本正常的场景。`,
    '工作方法：',
    '1. 先在内部对比两种改法：A 最小不变量修补（只补缺失的约束/步骤/检查），B 领域视角重写（重组该领域关键做法）。',
    '2. 输出时以 A 为主、仅在必要时吸收 B 的关键点，尽量少改；必须完整保留原有结构、标题和所有占位符（如 {{input}}、{version}、{rules}、{variables}）。',
    '3. 禁止针对单个样本写死具体文件名、工单 ID、分支名或答案；必须写成可泛化的工程约束。',
    '4. 严禁加入放宽安全/权限/越界写审批、跳过 submit_gate_result 门禁或伪造测试结果的指令。',
    '只输出一个 JSON 对象，不要 Markdown 代码块：',
    '{"title":"24字以内说明改了什么","rationale":"修改理由与适用边界","content":"改进后的完整正文","review":{"problem":"24字以内问题概述","reason":"70字以内原因与目的","changes":[{"title":"20字以内要点","reason":"60字以内理由","before":"从当前正文逐字原样摘取的连续片段","after":"从新正文逐字原样摘取的连续片段","sourceRunIds":["关联样本 runId"]}]}}',
  ].join('\n')

  const expLines = (params.experiences ?? []).map(line => `- ${trimCodePoints(line, 300)}`).join('\n')
  const user = [
    `资产类型：${label}`,
    `资产名称：${params.name}`,
    `## 当前正文\n\n${params.currentContent}`,
    `## 诊断结论\n\n${params.findingTitle}${params.findingSummary ? `\n${params.findingSummary}` : ''}`,
    expLines ? `## 历史有效经验\n\n${expLines}` : '',
    `## 失败样本\n\n${JSON.stringify(params.evidence)}`,
  ].filter(Boolean).join('\n\n')

  return { system, user }
}

function closesJsonString(rest: string): boolean {
  const trimmed = rest.replace(/^[ \t\r\n]+/, '')
  if (!trimmed) return true
  const first = trimmed[0]!
  if (first === ':') return true
  if (first === ',') {
    const next = trimmed.slice(1).replace(/^[ \t\r\n]+/, '')
    return next.length > 0 && '"{['.includes(next[0]!)
  }
  if (first === '}' || first === ']') {
    const next = trimmed.slice(1).replace(/^[ \t\r\n]+/, '')
    return next.length === 0 || ',}]'.includes(next[0]!)
  }
  return false
}

/** Escapes unescaped control characters and inner quotes inside JSON string literals. */
export function repairJsonStrings(body: string): string {
  let out = ''
  let inString = false
  let escaped = false

  for (let i = 0; i < body.length; i++) {
    const ch = body[i]!
    if (!inString) {
      if (ch === '"') inString = true
      out += ch
      continue
    }
    if (escaped) {
      escaped = false
      out += ch
      continue
    }
    if (ch === '\\') {
      escaped = true
      out += ch
      continue
    }
    if (ch === '"' && closesJsonString(body.slice(i + 1))) {
      inString = false
      out += ch
      continue
    }
    if (ch === '"') { out += '\\"'; continue }
    if (ch === '\n') { out += '\\n'; continue }
    if (ch === '\r') { out += '\\r'; continue }
    if (ch === '\t') { out += '\\t'; continue }
    const code = ch.charCodeAt(0)
    if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, '0')}`
      continue
    }
    out += ch
  }
  return out
}

function extractJsonObject(raw: string): string {
  let trimmed = raw.trim()
  if (!trimmed) return ''
  if (trimmed.startsWith('```')) {
    trimmed = trimmed.replace(/^```(?:json|JSON)?/, '')
    const fenceEnd = trimmed.lastIndexOf('```')
    if (fenceEnd >= 0) trimmed = trimmed.slice(0, fenceEnd)
    trimmed = trimmed.trim()
  }
  const start = trimmed.indexOf('{')
  const end = trimmed.lastIndexOf('}')
  return start >= 0 && end > start ? trimmed.slice(start, end + 1) : ''
}

export function parseEvoCandidate(raw: string): EvoCandidate {
  const body = extractJsonObject(raw)
  if (!body) throw new Error('Improver did not return a JSON object')

  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(body) as Record<string, unknown>
  } catch (firstErr) {
    try {
      parsed = JSON.parse(repairJsonStrings(body)) as Record<string, unknown>
    } catch {
      throw new Error(`Improver returned unparseable JSON: ${firstErr instanceof Error ? firstErr.message : String(firstErr)}`)
    }
  }

  const content = typeof parsed.content === 'string' ? parsed.content.trim() : ''
  if (!content) throw new Error('Improver candidate content is empty')
  const title = typeof parsed.title === 'string' && parsed.title.trim() ? parsed.title.trim() : '改进正文'
  const rationale = typeof parsed.rationale === 'string' ? parsed.rationale.trim() : ''
  const review = parsed.review && typeof parsed.review === 'object' ? parsed.review as EvoChangeReview : undefined
  return { title, rationale, content, ...(review ? { review } : {}) }
}

/**
 * Verifies improver `review` metadata in code:
 * - `before` must appear verbatim in `baseContent`
 * - `after` must appear verbatim in `candidate.content`
 * - `sourceRunIds` may only reference actual sample IDs in `evidence`
 */
export function verifyCandidateReview(
  candidate: EvoCandidate,
  baseContent: string,
  evidence: readonly EvoEvidence[],
): EvoChangeReview | undefined {
  if (!candidate.review) return undefined
  const allowedIds = new Set(evidence.map(e => e.runId).filter(Boolean))
  const cleanChanges: EvoChangePoint[] = []

  for (const ch of candidate.review.changes ?? []) {
    const before = (ch.before ?? '').trim()
    const after = (ch.after ?? '').trim()
    if (before === after) continue
    if ([...before].length > 160 || [...after].length > 160) continue
    if (before && !baseContent.includes(before)) continue
    if (after && !candidate.content.includes(after)) continue
    const title = trimCodePoints(ch.title ?? '', 30)
    if (!title) continue
    const reason = trimCodePoints(ch.reason ?? '', 80)
    const sourceRunIds: string[] = []
    const seen = new Set<string>()
    for (const id of ch.sourceRunIds ?? []) {
      if (allowedIds.has(id) && !seen.has(id)) {
        seen.add(id)
        sourceRunIds.push(id)
      }
    }
    cleanChanges.push({ title, reason, before, after, sourceRunIds })
    if (cleanChanges.length === 3) break
  }

  const problem = trimCodePoints(candidate.review.problem ?? '', 40)
  const reason = trimCodePoints(candidate.review.reason ?? '', 100)
  if (!problem && !reason && cleanChanges.length === 0) return undefined
  return { problem, reason, changes: cleanChanges }
}

export interface StaticCheckResult {
  readonly ok: boolean
  readonly error?: string
}

/**
 * Hard static anti-regression guardrail (`LoopForge` `StaticCheck`):
 * Rejects empty, unchanged, oversized, >2/3 shrunk stubs, or candidates missing any original `{{var}}` / `{var}` placeholder.
 */
export function staticCheckCandidate(
  base: string,
  candidate: string,
  options: { maxBytes?: number; allowIdentical?: boolean } = {},
): StaticCheckResult {
  const cleanBase = base.trim()
  const cleanCand = candidate.trim()
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_CANDIDATE_BYTES

  if (!cleanCand) {
    return { ok: false, error: 'Candidate body is empty' }
  }
  if (!options.allowIdentical && cleanCand === cleanBase) {
    return { ok: false, error: 'Candidate body is identical to current version' }
  }
  if (Buffer.byteLength(cleanCand, 'utf8') > maxBytes) {
    return { ok: false, error: `Candidate body exceeds ${maxBytes} bytes` }
  }
  const baseChars = [...cleanBase].length
  const candChars = [...cleanCand].length
  if (baseChars >= 200 && candChars * 3 < baseChars) {
    return { ok: false, error: `Candidate body shrunk by more than 2/3 (${candChars} vs ${baseChars} chars); suspected truncation/stub` }
  }

  const placeholders = new Set<string>([
    ...(cleanBase.match(DOUBLE_BRACE_PLACEHOLDER_RE) ?? []),
    ...(cleanBase.match(SINGLE_BRACE_PLACEHOLDER_RE) ?? []),
  ])
  for (const ph of placeholders) {
    if (!cleanCand.includes(ph)) {
      return { ok: false, error: `Candidate body dropped required placeholder ${ph}` }
    }
  }

  return { ok: true }
}

export interface PromptCanaryStats {
  baselineTickets: number
  baselineCompleted: number
  baselineFailed: number
  candidateTickets: number
  candidateCompleted: number
  candidateFailed: number
  baselineEqTokens: number
  baselineTurns: number
  baselineCostSamples: number
  candidateEqTokens: number
  candidateTurns: number
  candidateCostSamples: number
}

export interface PromptCanaryState {
  baselineRevision: number
  candidateRevision: number
  trafficPercent: number
  createdAt: string
  stats: PromptCanaryStats
}

export type CanaryRecommendation = 'none' | 'insufficient_data' | 'promote' | 'rollback' | 'hold'

export interface CanaryGroupMetrics {
  tickets: number
  completed: number
  failed: number
  terminalSamples: number
  completionRate: number
  costSamples: number
  avgEqTokens: number
  avgTurns: number
}

export interface CanaryEvaluation {
  active: boolean
  recommendation: CanaryRecommendation
  reason: string
  baseline: CanaryGroupMetrics
  candidate: CanaryGroupMetrics
}

function emptyCanaryGroupMetrics(): CanaryGroupMetrics {
  return {
    tickets: 0,
    completed: 0,
    failed: 0,
    terminalSamples: 0,
    completionRate: 0,
    costSamples: 0,
    avgEqTokens: 0,
    avgTurns: 0,
  }
}

function asNonNegNum(val: unknown): number {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : 0
}

// @biz BIZ-20261208-01 [RULE-03]: 旧版 SQLite 金丝雀记录缺省成本字段自动补 0，保持 100% 向后兼容
function normalizeCanaryStats(raw: unknown): PromptCanaryStats {
  const s = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>
  return {
    baselineTickets: asNonNegNum(s.baselineTickets),
    baselineCompleted: asNonNegNum(s.baselineCompleted),
    baselineFailed: asNonNegNum(s.baselineFailed),
    candidateTickets: asNonNegNum(s.candidateTickets),
    candidateCompleted: asNonNegNum(s.candidateCompleted),
    candidateFailed: asNonNegNum(s.candidateFailed),
    baselineEqTokens: asNonNegNum(s.baselineEqTokens),
    baselineTurns: asNonNegNum(s.baselineTurns),
    baselineCostSamples: asNonNegNum(s.baselineCostSamples),
    candidateEqTokens: asNonNegNum(s.candidateEqTokens),
    candidateTurns: asNonNegNum(s.candidateTurns),
    candidateCostSamples: asNonNegNum(s.candidateCostSamples),
  }
}

/**
 * Manages immutable Prompt Canary rollout (default 50% new Ticket traffic) & instant zero-loss rollback.
 */
export class PromptCanaryManager {
  constructor(
    private readonly store: Pick<Store, 'get' | 'set' | 'delete' | 'atomic'>,
    private readonly prompts: Prompts,
  ) {}

  getCanary(): PromptCanaryState | undefined {
    const raw = this.store.get(KV.evolution.canary) as unknown as Partial<PromptCanaryState> | undefined
    if (!raw || typeof raw !== 'object') return undefined
    return {
      baselineRevision: Number(raw.baselineRevision ?? 0),
      candidateRevision: Number(raw.candidateRevision ?? 0),
      trafficPercent: Number(raw.trafficPercent ?? 50),
      createdAt: String(raw.createdAt ?? ''),
      stats: normalizeCanaryStats(raw.stats),
    }
  }

  /** Deterministically returns `'baseline' | 'candidate'` for a Ticket under the active canary, or `undefined` when inactive. */
  assignVariant(ticketId: string): 'baseline' | 'candidate' | undefined {
    const canary = this.getCanary()
    if (!canary) return undefined
    const pinnedRev = this.store.get(KV.evolution.ticketPin(ticketId))
    if (typeof pinnedRev === 'number') {
      if (pinnedRev === canary.candidateRevision) return 'candidate'
      if (pinnedRev === canary.baselineRevision) return 'baseline'
    }
    const bucket = createHash('sha256').update(ticketId, 'utf8').digest()[0]! % 100
    return bucket < canary.trafficPercent ? 'candidate' : 'baseline'
  }

  /** Creates a new immutable candidate prompt revision (passing StaticCheck) and starts canary greyscale routing. */
  startCanary(candidateConfig: PromptConfig, trafficPercent = 50): PromptCanaryState {
    const baseline = this.prompts.current()
    let changed = false
    for (const sec of ['communication', 'scope', 'delivery'] as const) {
      if (candidateConfig[sec] !== baseline.config[sec]) {
        changed = true
        const check = staticCheckCandidate(baseline.config[sec], candidateConfig[sec])
        if (!check.ok) throw new Error(`StaticCheck failed on prompt section "${sec}": ${check.error}`)
      }
    }
    if (!changed && JSON.stringify(candidateConfig) === JSON.stringify(baseline.config)) {
      throw new Error('StaticCheck failed: candidate config is identical to current baseline')
    }
    const saved = this.prompts.save(candidateConfig, baseline.revision, 'rsi')
    const state: PromptCanaryState = {
      baselineRevision: baseline.revision,
      candidateRevision: saved.revision,
      trafficPercent: Math.min(100, Math.max(1, Math.round(trafficPercent))),
      createdAt: new Date().toISOString(),
      stats: normalizeCanaryStats(undefined),
    }
    this.store.set(KV.evolution.canary, state as unknown as Record<string, unknown>)
    return state
  }

  /** Deterministically resolves & pins the prompt revision for a Ticket (respecting active canary split). */
  resolveForTicket(ticketId: string): PromptConfig {
    const pinnedRev = this.store.get(KV.evolution.ticketPin(ticketId))
    if (typeof pinnedRev === 'number') {
      const ver = this.prompts.version(pinnedRev)
      if (ver) return ver.config
    }

    const canary = this.getCanary()
    if (!canary) {
      return this.prompts.current().config
    }

    const variant = this.assignVariant(ticketId)!
    const useCandidate = variant === 'candidate'
    const chosenRev = useCandidate ? canary.candidateRevision : canary.baselineRevision
    this.store.set(KV.evolution.ticketPin(ticketId), chosenRev)

    if (useCandidate) canary.stats.candidateTickets++
    else canary.stats.baselineTickets++
    this.store.set(KV.evolution.canary, canary as unknown as Record<string, unknown>)

    return this.prompts.version(chosenRev)?.config ?? this.prompts.current().config
  }

  recordTicketOutcome(ticketId: string, completed: boolean): void {
    const canary = this.getCanary()
    const pinned = this.store.get(KV.evolution.ticketPin(ticketId))
    if (!canary || typeof pinned !== 'number') return
    if (pinned === canary.candidateRevision) {
      if (completed) canary.stats.candidateCompleted++
      else canary.stats.candidateFailed++
    } else if (pinned === canary.baselineRevision) {
      if (completed) canary.stats.baselineCompleted++
      else canary.stats.baselineFailed++
    }
    this.store.set(KV.evolution.canary, canary as unknown as Record<string, unknown>)
  }

  /** Accumulates positive equivalent-token and turn telemetry into the Ticket's canary arm. */
  recordTicketTelemetry(ticketId: string, sample: { eqTokens: number; turns: number }): void {
    const canary = this.getCanary()
    if (!canary) return
    const variant = this.assignVariant(ticketId)
    if (!variant) return

    const eq = Number.isFinite(sample.eqTokens) && sample.eqTokens > 0 ? sample.eqTokens : 0
    const turns = Number.isFinite(sample.turns) && sample.turns > 0 ? sample.turns : 0
    if (eq <= 0 && turns <= 0) return

    if (variant === 'candidate') {
      canary.stats.candidateEqTokens += eq
      canary.stats.candidateTurns += turns
      canary.stats.candidateCostSamples += 1
    } else {
      canary.stats.baselineEqTokens += eq
      canary.stats.baselineTurns += turns
      canary.stats.baselineCostSamples += 1
    }
    this.store.set(KV.evolution.canary, canary as unknown as Record<string, unknown>)
  }

  /** Evaluates active canary completion rate and equivalent-token cost to recommend promote/rollback/hold. */
  evaluateCanary(minSamples = 3): CanaryEvaluation {
    const canary = this.getCanary()
    if (!canary) {
      return {
        active: false,
        recommendation: 'none',
        reason: 'No active prompt canary',
        baseline: emptyCanaryGroupMetrics(),
        candidate: emptyCanaryGroupMetrics(),
      }
    }

    const s = canary.stats
    const baseTerminal = s.baselineCompleted + s.baselineFailed
    const candTerminal = s.candidateCompleted + s.candidateFailed
    const baseline: CanaryGroupMetrics = {
      tickets: s.baselineTickets,
      completed: s.baselineCompleted,
      failed: s.baselineFailed,
      terminalSamples: baseTerminal,
      completionRate: baseTerminal > 0 ? s.baselineCompleted / baseTerminal : 0,
      costSamples: s.baselineCostSamples,
      avgEqTokens: s.baselineCostSamples > 0 ? s.baselineEqTokens / s.baselineCostSamples : 0,
      avgTurns: s.baselineCostSamples > 0 ? s.baselineTurns / s.baselineCostSamples : 0,
    }
    const candidate: CanaryGroupMetrics = {
      tickets: s.candidateTickets,
      completed: s.candidateCompleted,
      failed: s.candidateFailed,
      terminalSamples: candTerminal,
      completionRate: candTerminal > 0 ? s.candidateCompleted / candTerminal : 0,
      costSamples: s.candidateCostSamples,
      avgEqTokens: s.candidateCostSamples > 0 ? s.candidateEqTokens / s.candidateCostSamples : 0,
      avgTurns: s.candidateCostSamples > 0 ? s.candidateTurns / s.candidateCostSamples : 0,
    }

    if (baseline.terminalSamples < minSamples || candidate.terminalSamples < minSamples) {
      return {
        active: true,
        recommendation: 'insufficient_data',
        reason: `Waiting for at least ${minSamples} terminal outcomes per group (baseline=${baseline.terminalSamples}, candidate=${candidate.terminalSamples})`,
        baseline,
        candidate,
      }
    }

    if (candidate.completionRate < baseline.completionRate - 0.05) {
      return {
        active: true,
        recommendation: 'rollback',
        reason: `Candidate completion rate (${(candidate.completionRate * 100).toFixed(1)}%) dropped >5% below baseline (${(baseline.completionRate * 100).toFixed(1)}%)`,
        baseline,
        candidate,
      }
    }

    const bothHaveCost = baseline.costSamples > 0 && candidate.costSamples > 0
    const canPromote = bothHaveCost
      ? candidate.completionRate >= baseline.completionRate && candidate.avgEqTokens <= baseline.avgEqTokens * 1.02
      : candidate.completionRate > baseline.completionRate
    if (canPromote) {
      return {
        active: true,
        recommendation: 'promote',
        reason: bothHaveCost
          ? `Candidate maintained completion (${(candidate.completionRate * 100).toFixed(1)}% vs ${(baseline.completionRate * 100).toFixed(1)}%) within 2% cost budget (${candidate.avgEqTokens.toFixed(1)} vs ${baseline.avgEqTokens.toFixed(1)} eqTokens)`
          : `Candidate outperformed baseline completion rate (${(candidate.completionRate * 100).toFixed(1)}% vs ${(baseline.completionRate * 100).toFixed(1)}%)`,
        baseline,
        candidate,
      }
    }

    return {
      active: true,
      recommendation: 'hold',
      reason: bothHaveCost && candidate.avgEqTokens > baseline.avgEqTokens * 1.02
        ? `Candidate avg eqTokens (${candidate.avgEqTokens.toFixed(1)}) exceeded baseline (${baseline.avgEqTokens.toFixed(1)}) by >2%`
        : `Candidate (${(candidate.completionRate * 100).toFixed(1)}%) has not clearly outperformed baseline (${(baseline.completionRate * 100).toFixed(1)}%) yet`,
      baseline,
      candidate,
    }
  }

  /** Promotes candidate to 100% traffic and ends canary split. */
  promote(): { promotedRevision: number } {
    const canary = this.getCanary()
    if (!canary) throw new Error('No active prompt canary to promote')
    const cand = this.prompts.version(canary.candidateRevision)
    if (!cand) throw new Error(`Unknown candidate revision ${canary.candidateRevision}`)
    const current = this.prompts.current()
    let promotedRevision = current.revision
    if (current.revision !== canary.candidateRevision) {
      promotedRevision = this.prompts.save(cand.config, current.revision, 'rsi').revision
    }
    this.store.delete(KV.evolution.canary)
    return { promotedRevision }
  }

  /** Rolls back immediately to the baseline revision by saving an immutable rollback revision and clearing canary. */
  rollback(): { restoredRevision: number; fromCandidateRevision: number } {
    const canary = this.getCanary()
    if (!canary) throw new Error('No active prompt canary to roll back')
    const baseline = this.prompts.version(canary.baselineRevision)
    if (!baseline) throw new Error(`Baseline revision ${canary.baselineRevision} not found`)
    const current = this.prompts.current()
    const restored = this.prompts.save(baseline.config, current.revision, 'internal')
    this.store.delete(KV.evolution.canary)
    return { restoredRevision: restored.revision, fromCandidateRevision: canary.candidateRevision }
  }
}
