/**
 * SystemOne-backed automatic assessor for proactive candidates.
 *
 * Shape of the flow:
 *   1. card            -> gate questions (pure, in @superagent/core)
 *   2. gate answers    -> judgement skeleton (pure)
 *   3. accept only     -> generative materialisation for title / scope / worktree_name
 *
 * The decision model never writes text, so step 3 is a separate, second call that happens
 * only on the accept path. Ignore is the common case and now costs one cheap forward pass.
 */
import { z } from 'zod'
import {
  DEFAULT_GATE_THRESHOLDS, SYSTEMONE_DEFAULT_ENDPOINT, SYSTEMONE_DEFAULT_MODEL, SystemOneClient, SystemOneError,
  fallbackMaterialization, judgeGate, planGateQuestions, type GateThresholds, type Rule, type Settings,
  type SystemOneQuestion,
} from '@superagent/core'
import { AssessmentSchema } from './assessor.js'

export interface SystemOneAssessorOptions {
  endpoint?: string
  model?: string
  apiKey?: string
  fetchImpl?: typeof fetch
  thresholds?: GateThresholds
  /** Model used only to fill title/scope/worktree_name on the accept path. */
  materialize?: (prompt: string, card: Record<string, unknown>) => Promise<string>
  /** Wall-clock budget for the whole gate call. */
  timeoutMs?: number
  /** Settings used to resolve the materialisation model, when `materialize` is not injected. */
  settings?: Pick<Settings, 'eval'>
  /** Injected fetch for the materialisation call, for tests. */
  llmFetch?: typeof fetch
}

const MAX_CARD_CHARS = 8_000

/** Trims a candidate card to fit the decision model's hard input budget. */
export function compactCard(card: Record<string, unknown>, limit = MAX_CARD_CHARS): Record<string, unknown> {
  const full = JSON.stringify(card)
  if (full.length <= limit) return card

  // Drop the most expandable fields first; they are context, not judgements.
  const trimmed: Record<string, unknown> = { ...card }
  delete trimmed.locality_window
  delete trimmed.batch
  if (JSON.stringify(trimmed).length <= limit) return { ...trimmed, truncated: ['locality_window', 'batch'] }

  const trigger = trimmed.trigger as Record<string, unknown> | undefined
  if (trigger && typeof trigger.text === 'string') {
    const overflow = JSON.stringify(trimmed).length - limit
    const keep = Math.max(500, trigger.text.length - overflow - 200)
    trimmed.trigger = { ...trigger, text: `${trigger.text.slice(0, keep)}…`, text_truncated: true }
  }
  if (JSON.stringify(trimmed).length <= limit) return trimmed

  // Last resort: drop optional context, keeping only what a judgement needs.
  const minimal = {
    eval_id: card.eval_id,
    strength: card.strength,
    policy_version: card.policy_version,
    trigger: trimmed.trigger,
    related_tickets: card.related_tickets,
    ...(card.handed_back ? { handed_back: card.handed_back } : {}),
    truncated: ['locality_window', 'batch', 'effective_policy_rules'],
  }
  return minimal
}

const MaterializationSchema = z.object({
  title: z.string().min(1).max(160),
  scope: z.string().max(1500),
  worktree_name: z.string().max(32).regex(/^[a-z]+(?:-[a-z0-9]+){0,3}$/),
  intent_evidence: z.string().trim().min(1).max(700),
  acknowledgement: z.string().trim().min(1).nullish(),
})

export class SystemOneAssessor {
  private readonly client: SystemOneClient
  private readonly thresholds: GateThresholds
  private readonly materialize?: SystemOneAssessorOptions['materialize']
  private readonly settings?: Pick<Settings, 'eval'>
  private readonly llmFetch: typeof fetch

  constructor(options: SystemOneAssessorOptions = {}) {
    this.client = new SystemOneClient({
      endpoint: options.endpoint ?? SYSTEMONE_DEFAULT_ENDPOINT,
      model: options.model ?? SYSTEMONE_DEFAULT_MODEL,
      apiKey: options.apiKey ?? '',
      ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    })
    this.thresholds = options.thresholds ?? DEFAULT_GATE_THRESHOLDS
    this.materialize = options.materialize
    this.settings = options.settings
    this.llmFetch = options.llmFetch ?? fetch
  }

  /**
   * Resolves the generative model exactly like the rest of the daemon: an explicit
   * `eval.model` block wins, then the shared `SUPERAGENT_LLM_*` / `DEEPSEEK_API_KEY`
   * environment fallbacks. Returns undefined when no credential is present, which makes the
   * accept path fall back to deterministic materialisation instead of failing.
   */
  private resolveLlm(): { url: string; apiKey: string; model: string } | undefined {
    const modelCfg = this.settings?.eval.model
    const baseUrl = modelCfg?.baseUrl || process.env.SUPERAGENT_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
    const apiKey = (modelCfg?.apiKeyEnv ? process.env[modelCfg.apiKeyEnv] : undefined)
      || process.env.SUPERAGENT_LLM_API_KEY
      || process.env.DEEPSEEK_API_KEY
      || process.env.OPENAI_API_KEY
      || ''
    if (!apiKey) return undefined
    const model = modelCfg?.model || process.env.SUPERAGENT_LLM_MODEL || 'deepseek-chat'
    return { url: `${baseUrl.replace(/\/+$/, '')}/chat/completions`, apiKey, model }
  }

  /** Runs the generative stage through the configured chat-completions endpoint. */
  private async callLlm(prompt: string, card: Record<string, unknown>): Promise<string> {
    const llm = this.resolveLlm()
    if (!llm) throw new Error('No generative model credential configured for materialisation')
    const controller = new AbortController()
    const timeoutMs = (this.settings?.eval.decisionGate.timeoutSeconds ?? 30) * 1000
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref?.()
    try {
      const res = await this.llmFetch(llm.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${llm.apiKey}` },
        body: JSON.stringify({
          model: llm.model,
          response_format: { type: 'json_object' },
          messages: [
            { role: 'system', content: prompt },
            { role: 'user', content: JSON.stringify(card) },
          ],
        }),
        signal: controller.signal,
      })
      if (!res.ok) throw new Error(`Materialiser HTTP ${res.status}`)
      const data = await res.json() as { choices?: Array<{ message?: { content?: string } }> }
      return data.choices?.[0]?.message?.content ?? ''
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * Runs the full gate for one candidate card and returns an `Assessment` ready for
   * `MasterAssessor.decide`. Never throws: any transport or protocol failure degrades to
   * `unavailable` so the evaluation stays pending for the real Router instead of
   * silently auto-accepting.
   */
  async assess(
    card: Record<string, unknown>,
    candidate: { strength: 'explicit' | 'inferred' },
    effectiveRules: readonly Rule[],
    settings: Pick<Settings, 'eval'>,
  ): Promise<z.infer<typeof AssessmentSchema>> {
    if (candidate.strength === 'explicit') {
      return this.unavailable('Explicit requests are routed directly and never need a decision model', effectiveRules)
    }

    const plan = planGateQuestions(effectiveRules)
    if (plan.skippedRuleIds.length) {
      // assessmentOutcome demands one judgement per ENABLED rule. Rather than fabricate
      // verdicts for rules we never asked about, hand the candidate back to the Router.
      return this.unavailable(
        `Too many enabled rules for the decision model (question budget exceeded); not evaluated: ${plan.skippedRuleIds.join(', ')}`,
        effectiveRules,
      )
    }

    const compacted = compactCard(card)
    let answers: Awaited<ReturnType<SystemOneClient['decide']>>['answers']
    try {
      const response = await this.client.decide(compacted, plan.questions)
      answers = response.answers
    } catch (error) {
      const detail = error instanceof SystemOneError
        ? `${error.message}${error.status ? ` (HTTP ${error.status})` : ''}`
        : error instanceof Error
          ? error.message
          : 'unknown error'
      return this.unavailable(`Decision model unavailable: ${detail}`, effectiveRules)
    }

    const judgement = judgeGate(plan, answers, this.thresholds, candidate.strength)

    if (judgement.decision !== 'accept') {
      return AssessmentSchema.parse({
        decision: judgement.decision,
        rule_assessments: judgement.rule_assessments,
        direction: judgement.direction,
        title: 'Not accepted',
        scope: '',
        intent_evidence: judgement.direction.evidence,
        reason: judgement.reason.slice(0, 500),
      })
    }

    const hints = await this.materializeFields(compacted, judgement)
    return AssessmentSchema.parse({
      decision: 'accept',
      rule_assessments: judgement.rule_assessments,
      direction: judgement.direction,
      title: hints.title,
      scope: hints.scope,
      worktree_name: hints.worktree_name,
      intent_evidence: hints.intent_evidence,
      ...(hints.acknowledgement ? { acknowledgement: hints.acknowledgement } : {}),
      reason: judgement.reason.slice(0, 500),
    })
  }

  private async materializeFields(
    card: Record<string, unknown>,
    judgement: ReturnType<typeof judgeGate>,
  ): Promise<z.infer<typeof MaterializationSchema>> {
    const trigger = card.trigger as Record<string, unknown> | undefined
    const requestText = typeof trigger?.text === 'string' ? trigger.text : JSON.stringify(trigger ?? card)
    const fallback = fallbackMaterialization(judgement, requestText.slice(0, 1_500))
    const fallbackValue = {
      title: fallback.title,
      scope: fallback.scope,
      worktree_name: fallback.worktree_name,
      intent_evidence: fallback.intent_evidence,
    }
    // Deterministic derivation is the default: reproducible, no second model call, and the
    // worker still receives the original trigger verbatim. An injected `materialize` always
    // wins (tests / custom wiring); otherwise the generative model is opt-in via settings.
    if (!this.materialize) {
      const generativeOn = this.settings?.eval.decisionGate.materializeWithGenerative === true
      if (!generativeOn || !this.resolveLlm()) return MaterializationSchema.parse(fallbackValue)
    }

    try {
      const matched = judgement.matchedRuleIds.join(', ')
      const prompt = [
        'Produce ONLY a JSON object with keys: title (<=160 chars), scope (<=1500 chars),',
        'worktree_name (1-4 lowercase kebab-case English words, <=32 chars),',
        'intent_evidence (<=700 chars, quote the request), acknowledgement (optional, <=100 words).',
        `The request already matched policy rule(s): ${matched}.`,
        'Do not re-litigate the decision. Describe the minimal work implied by the original request.',
      ].join(' ')
      const raw = this.materialize
        ? await this.materialize(prompt, card)
        : await this.callLlm(prompt, card)
      const parsed = MaterializationSchema.safeParse(JSON.parse(raw))
      return parsed.success ? parsed.data : MaterializationSchema.parse(fallbackValue)
    } catch {
      return MaterializationSchema.parse(fallbackValue)
    }
  }

  private unavailable(
    reason: string,
    effectiveRules: readonly Rule[],
  ): z.infer<typeof AssessmentSchema> {
    // `assessmentOutcome` requires exactly one judgement per ENABLED rule, even when the
    // decision is `unavailable`, so every rule id must be present and unmatched.
    const ruleAssessments = effectiveRules
      .filter(rule => rule.enabled)
      .map(rule => ({
        rule_id: rule.id,
        matched: false,
        reason: 'Not evaluated: decision model unavailable for this assessment',
      }))
    return AssessmentSchema.parse({
      decision: 'unavailable',
      rule_assessments: ruleAssessments,
      direction: {
        implementation_requested: false,
        target_basis: 'undetermined',
        requires_design_decision: true,
        evidence: reason.slice(0, 700),
      },
      title: 'Assessment unavailable',
      scope: '',
      reason: reason.slice(0, 500),
    })
  }
}
