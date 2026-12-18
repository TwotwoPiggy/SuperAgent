/** Dual-mode MasterAssessor: serves candidate cards to online IDE Routers or auto-evaluates via Router LLM when unattended. */
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { resolve, relative } from 'node:path'
import { z } from 'zod'
import {
  AdmissionDirectionSchema, RuleAssessmentSchema, assessmentOutcome, checkedImText,
  directionAllowed, preview, relatedTickets, resolveCustomizations, resolveWorkspacePath, textPage, threadKey, triggerCard,
  type Assessor, type Candidate, type Effects, type EngineForMainSession, type Rule, type Settings, type Store, type Trigger,
} from '@superagent/core'
import type { Commands, SourceRegistry } from '@superagent/sources'

export const WorktreeNameSchema = z.string()
  .max(32)
  .regex(/^[a-z]+(?:-[a-z0-9]+){0,3}$/, 'Use 1-4 lowercase kebab-case English words, max 32 chars')

export const AssessmentSchema = z.object({
  decision: z.enum(['accept', 'ignore', 'unavailable']),
  rule_assessments: z.array(RuleAssessmentSchema)
    .refine(list => new Set(list.map(r => r.rule_id)).size === list.length, 'Duplicate rule assessment IDs'),
  direction: AdmissionDirectionSchema,
  title: z.string().min(1).max(160),
  worktree_name: WorktreeNameSchema.optional(),
  scope: z.string().max(1500),
  intent_evidence: z.string().trim().min(1).max(700).nullish(),
  acknowledgement: z.string().trim().min(1).nullish(),
  reason: z.string().min(1).max(500),
}).strict().refine(
  v => v.decision !== 'accept' || !directionAllowed(v.direction) || !v.rule_assessments.some(r => r.matched) || !!v.worktree_name,
  { message: 'Accepted work requires worktree_name', path: ['worktree_name'] },
)

export const EvalReadSchema = z.object({
  trigger_id: z.string().min(1),
  resource: z.enum(['message', 'root', 'parent', 'thread', 'file', 'directory']),
  path: z.string().optional(),
  message_id: z.string().optional(),
  cursor: z.string().optional(),
  offset: z.number().int().min(0).default(0),
}).strict()

export type EvalRead = z.infer<typeof EvalReadSchema>

export interface PendingCandidateEntry {
  evalId: string
  triggerId: string
  card: Record<string, unknown>
  queuedAt: string
  deliveredAt?: string
}

export interface MasterAssessorHost {
  readonly engine: Pick<EngineForMainSession, 'candidate' | 'candidateDelivered' | 'decide'>
  readonly store: Store
  readonly effects: Effects
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly workspaceDir?: string
  readonly settings: () => Settings
  readonly paused: () => boolean
  readonly onCandidateQueued?: (entry: PendingCandidateEntry) => void
  readonly autoAssessGraceMs?: number
  readonly autoAssessRunner?: (card: Record<string, unknown>, candidate: Candidate, settings: Settings) => Promise<z.infer<typeof AssessmentSchema>>
  /**
   * Optional fast judgement gate (SystemOne / decision model) that runs before the
   * generative Router LLM. When present and enabled by settings, it owns the assessment;
   * when it declines, the caller falls back to `autoAssessRunner` or the built-in path.
   */
  readonly decisionGate?: (
    card: Record<string, unknown>,
    candidate: Candidate,
    settings: Settings,
    rules: readonly Rule[],
  ) => Promise<z.infer<typeof AssessmentSchema> | undefined>
}

const DEFAULT_PAGE_CHARS = 4000
const TRIGGER_CHARS = 4000
const NEAR_CHARS = 1200

export class MasterAssessor implements Assessor {
  private readonly pending = new Map<string, PendingCandidateEntry>()
  private readonly messageCache = new Map<string, Map<string, string>>()
  private readonly autoTimers = new Map<string, ReturnType<typeof setTimeout>>()

  constructor(private readonly host: MasterAssessorHost) {
    host.effects.handle('assessment', async ({ triggerId }, evalId) => {
      const candidate = this.host.engine.candidate(triggerId)
      if (candidate?.evalId !== evalId) return
      const card = this.buildCandidateCard(candidate)
      const entry: PendingCandidateEntry = {
        evalId,
        triggerId: candidate.triggers[0]!.id,
        card,
        queuedAt: new Date().toISOString(),
        deliveredAt: new Date().toISOString(),
      }
      this.pending.set(evalId, entry)
      this.host.engine.candidateDelivered(evalId)
      this.host.onCandidateQueued?.(entry)
      this.scheduleHeadlessAssessment(entry, candidate)
    }, { limit: () => host.paused() ? 0 : 4 })
  }

  private scheduleHeadlessAssessment(entry: PendingCandidateEntry, candidate: Candidate): void {
    const settings = this.host.settings()
    if (!settings.eval.autoAssessHeadless || candidate.strength === 'explicit') return
    const hasRunner = !!this.host.autoAssessRunner || !!(process.env.SUPERAGENT_LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)
    if (!hasRunner) return

    const delay = this.host.autoAssessGraceMs ?? 2500
    const timer = setTimeout(() => {
      this.autoTimers.delete(entry.evalId)
      void this.runHeadlessAssessment(entry, candidate)
    }, delay)
    timer.unref?.()
    this.autoTimers.set(entry.evalId, timer)
  }

  private resolveRulesForCandidate(candidate: Candidate, settings: Settings): readonly Rule[] {
    const primary = candidate.triggers[0]
    const ws = resolveWorkspacePath(settings, {
      workspace: typeof primary?.meta?.workspace === 'string' ? primary.meta.workspace : undefined,
      repository: typeof primary?.meta?.repository === 'string' ? primary.meta.repository : undefined,
      fallback: this.host.workspaceDir,
    })
    if (!ws) return settings.policy.rules
    return resolveCustomizations({ workspaceDir: ws, settings }).effectivePolicyRules
  }

  private async runHeadlessAssessment(entry: PendingCandidateEntry, candidate: Candidate): Promise<void> {
    if (!this.pending.has(entry.evalId)) return
    const current = this.host.engine.candidate(entry.triggerId)
    if (!current || current.evalId !== entry.evalId) return
    const settings = this.host.settings()
    if (settings.eval.mode === 'off') return
    const effectiveRules = this.resolveRulesForCandidate(current, settings)

    try {
      const gated = this.host.decisionGate && settings.eval.decisionGate.enabled
        ? await this.host.decisionGate(entry.card, current, settings, effectiveRules)
        : undefined
      const assessment = gated
        ?? (this.host.autoAssessRunner
          ? await this.host.autoAssessRunner(entry.card, current, settings)
          : await this.callHeadlessLlmAssessor(entry.card, settings, effectiveRules))
      if (!this.pending.has(entry.evalId)) return
      this.decide(entry.triggerId, assessment)
    } catch {
      /* Leave pending for IDE Router or eval timeout retry */
    }
  }

  private async callHeadlessLlmAssessor(
    card: Record<string, unknown>,
    settings: Settings,
    effectiveRules: readonly Rule[] = settings.policy.rules,
  ): Promise<z.infer<typeof AssessmentSchema>> {
    const modelCfg = settings.eval.model
    const baseUrl = modelCfg?.baseUrl || process.env.SUPERAGENT_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
    const apiKey = (modelCfg?.apiKeyEnv ? process.env[modelCfg.apiKeyEnv] : undefined)
      || process.env.SUPERAGENT_LLM_API_KEY
      || process.env.DEEPSEEK_API_KEY
      || process.env.OPENAI_API_KEY
      || ''
    const model = modelCfg?.model || process.env.SUPERAGENT_LLM_MODEL || 'deepseek-chat'
    const rules = effectiveRules.filter(r => r.enabled).map(r => `- ${r.id}: ${r.instruction}`).join('\n')
    const res = await fetch(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify({
        model,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: `Evaluate whether this proactive candidate matches any enabled rule:\n${rules}\nReturn strict JSON matching AssessmentSchema.`,
          },
          { role: 'user', content: JSON.stringify(card) },
        ],
      }),
    })
    if (!res.ok) throw new Error(`Assessor HTTP ${res.status}`)
    const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
    const content = data.choices?.[0]?.message?.content || '{}'
    return AssessmentSchema.parse(JSON.parse(content))
  }

  request(candidate: Candidate): void {
    this.host.effects.enqueue('assessment', candidate.evalId, { triggerId: candidate.triggers[0]!.id })
  }

  release(evalId: string): void {
    const t = this.autoTimers.get(evalId)
    if (t) { clearTimeout(t); this.autoTimers.delete(evalId) }
    this.pending.delete(evalId)
    this.messageCache.delete(evalId)
  }

  dispose(): void {
    for (const t of this.autoTimers.values()) clearTimeout(t)
    this.autoTimers.clear()
  }

  listPending(): PendingCandidateEntry[] {
    return [...this.pending.values()]
  }

  buildCandidateCard(candidate: Candidate): Record<string, unknown> {
    const primary = candidate.triggers[0]!
    const { related_tickets, tickets_total } = relatedTickets(candidate.tickets)
    const disp = this.host.store.triggers.disposition(primary.id)
    const thread = candidate.thread
    const windowTriggers = this.host.store.read.threadTriggers(thread.key, 12)
    const localityWindow = this.formatLocalityWindow(windowTriggers, primary)

    const settings = this.host.settings()
    const effectiveRules = this.resolveRulesForCandidate(candidate, settings)
    const hasProjectOverride = effectiveRules.length !== settings.policy.rules.length
      || effectiveRules.some((r, i) => JSON.stringify(r) !== JSON.stringify(settings.policy.rules[i]))

    return {
      eval_id: candidate.evalId,
      strength: candidate.strength,
      policy_version: candidate.policyVersion,
      thread: thread.key,
      trigger: triggerCard(primary, disp),
      batch: candidate.triggers.slice(1).map(t => triggerCard(t, this.host.store.triggers.disposition(t.id))),
      locality_window: localityWindow,
      related_tickets,
      tickets_total,
      ...(hasProjectOverride ? { effective_policy_rules: effectiveRules.filter(r => r.enabled).map(r => ({ id: r.id, name: r.name, instruction: r.instruction })) } : {}),
      ...(disp?.handbacks?.length ? { handed_back: disp.handbacks } : {}),
    }
  }

  private formatLocalityWindow(triggers: Trigger[], focus: Trigger) {
    const idx = triggers.findIndex(t => t.id === focus.id)
    const slice = idx >= 0
      ? triggers.filter((_, i) => i < 5 || Math.abs(i - idx) <= 5)
      : triggers.slice(-10)
    return slice.map((t, i) => {
      const limit = t.id === focus.id ? TRIGGER_CHARS : Math.abs(i - idx) <= 1 ? NEAR_CHARS : 400
      return {
        trigger_id: t.id,
        actor: t.actor.id,
        human: t.human,
        at: t.at,
        text: t.text.length <= limit ? t.text : `${t.text.slice(0, limit)}…`,
        ...(t.text.length > limit ? { read: `trigger/${t.id}` } : {}),
      }
    })
  }

  async read(input: EvalRead): Promise<Record<string, unknown>> {
    const parsed = EvalReadSchema.parse(input)
    const candidate = this.host.engine.candidate(parsed.trigger_id)
    if (!candidate) throw new Error('No assessment is in progress for this trigger')
    if (candidate.strength === 'explicit') throw new Error('Explicit requests are routed directly with superagent_route')
    const trigger = candidate.triggers.find(t => t.id === parsed.trigger_id) ?? candidate.triggers[0]!

    if (parsed.resource === 'file' || parsed.resource === 'directory') {
      const root = resolveWorkspacePath(this.host.settings(), {
        workspace: typeof trigger.meta?.workspace === 'string' ? trigger.meta.workspace : undefined,
        repository: typeof trigger.meta?.repository === 'string' ? trigger.meta.repository : undefined,
        fallback: this.host.workspaceDir,
      })
      if (!root) throw new Error('No local workspace configured for repository inspection')
      const target = resolve(root, parsed.path || '.')
      const rel = relative(root, target)
      if (rel.startsWith('..') || resolve(rel) === rel) throw new Error('Path escapes configured repository root')
      if (!existsSync(target)) throw new Error(`Path not found: ${parsed.path}`)
      if (parsed.resource === 'directory') {
        return { path: parsed.path || '.', entries: readdirSync(target, { withFileTypes: true }).map(e => ({ name: e.name, type: e.isDirectory() ? 'dir' : 'file' })) }
      }
      return textPage(`file:${parsed.path}`, readFileSync(target, 'utf8'), parsed.offset, DEFAULT_PAGE_CHARS)
    }

    if (parsed.resource === 'message') {
      if (!parsed.message_id) return textPage(`trigger/${trigger.id}`, trigger.text, parsed.offset, DEFAULT_PAGE_CHARS)
      const cached = this.messageCache.get(candidate.evalId)?.get(parsed.message_id)
      const stored = cached ?? this.host.store.triggers.get(parsed.message_id)?.text
      if (stored === undefined) throw new Error(`Message not found: ${parsed.message_id}`)
      return textPage(`message:${parsed.message_id}`, stored, parsed.offset, DEFAULT_PAGE_CHARS)
    }

    const tc = this.host.sources.threadContext(trigger)
    if (!tc) {
      return { notice: 'This source provides no external thread context; inspect trigger text or local workspace.', thread: threadKey(trigger.threads[0]!) }
    }
    const part = await tc.read(this.host.commands, parsed.resource === 'root' ? 'root' : parsed.resource === 'parent' ? 'parent' : 'thread', parsed.cursor)
    let cache = this.messageCache.get(candidate.evalId)
    if (!cache) { cache = new Map(); this.messageCache.set(candidate.evalId, cache) }
    for (const m of part.messages) cache.set(m.id, m.text)
    return {
      messages: part.messages.map(m => ({ ...m, text: preview(m.text), read: m.text.length > 160 ? m.id : undefined })),
      next_cursor: part.next ?? null,
      body: part.body,
    }
  }

  decide(triggerId: string, assessment: z.infer<typeof AssessmentSchema>) {
    const parsed = AssessmentSchema.parse(assessment)
    const candidate = this.host.engine.candidate(triggerId)
    if (!candidate) throw new Error('No assessment is in progress for this trigger')
    if (parsed.acknowledgement) checkedImText(parsed.acknowledgement)
    const settings = this.host.settings()
    const effectiveRules = this.resolveRulesForCandidate(candidate, settings)
    const outcome = assessmentOutcome(parsed, settings, candidate.strength, effectiveRules)
    const decision = this.host.engine.decide(triggerId, { ...outcome, evalId: candidate.evalId })
    this.release(candidate.evalId)
    return { decision_id: decision.id, kind: decision.kind, ticket_id: decision.ticketId }
  }
}
