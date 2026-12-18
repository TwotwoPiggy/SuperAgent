/** Runtime settings schemas, assessment validation, and cross-platform policy gate evaluation. */
import { isAbsolute, resolve } from 'node:path'
import { z } from 'zod'
import { loadEffectivePolicyRules } from '../customizations/rules-loader.js'
import { ADMISSION_DEFAULTS, type Admission, type AdmissionCell, type AdmissionRow } from './admission.js'
import { LIMITS } from './limits.js'
import { key } from '../domain/ids.js'
import type { ActorRef, Mandate, SpeakerAuthority, Strength, Thread, Ticket, Trigger } from '../domain/model.js'
import type { AssessmentOutcome, GateResult, Policy, SourceScope } from '../domain/ports.js'
import { sameName } from '../infra/text.js'

export const WORKER_COMMANDS: readonly string[] = ['gh', 'git', 'lark-cli', 'dsh']

export const RuleIdSchema = z.string().regex(/^[a-zA-Z0-9_-]{1,80}$/)
export const RuleMatchSchema = z.object({ rule_id: RuleIdSchema, reason: z.string().trim().min(1).max(500) }).strict()
export type RuleMatch = z.infer<typeof RuleMatchSchema>
export const RuleAssessmentSchema = RuleMatchSchema.extend({ matched: z.boolean() }).strict()
export type RuleAssessment = z.infer<typeof RuleAssessmentSchema>

export const AdmissionDirectionSchema = z.object({
  implementation_requested: z.boolean(),
  target_basis: z.enum(['specified', 'existing-standard', 'undetermined']),
  requires_design_decision: z.boolean(),
  evidence: z.string().trim().min(1).max(700),
}).strict()
export type AdmissionDirection = z.infer<typeof AdmissionDirectionSchema>

export function directionAllowed(value: unknown): value is AdmissionDirection {
  const result = AdmissionDirectionSchema.safeParse(value)
  return result.success && result.data.implementation_requested && result.data.target_basis !== 'undetermined' && !result.data.requires_design_decision
}

export interface Assessment {
  decision: 'accept' | 'ignore' | 'unavailable'
  rule_assessments: RuleAssessment[]
  direction: unknown
  title: string
  scope: string
  reason: string
  intent_evidence?: string | null
  acknowledgement?: string | null
  worktree_name?: string
}

export function assessmentOutcome(
  assessment: Assessment,
  settings: Pick<Settings, 'policy' | 'eval'>,
  strength: Strength,
  overrideRules?: readonly Rule[],
): AssessmentOutcome {
  const effectiveRules = overrideRules ?? settings.policy.rules
  const enabled = effectiveRules.filter(rule => rule.enabled)
  const judged = assessment.rule_assessments
  const ids = new Set(judged.map(item => item.rule_id))
  if (judged.length !== enabled.length || ids.size !== judged.length || enabled.some(rule => !ids.has(rule.id))) {
    throw new Error('Exactly one assessment for every enabled rule is required; disabled, unknown or missing rule IDs are not allowed')
  }
  const matches = judged.filter(item => item.matched).map(({ rule_id, reason }) => ({ rule_id, reason }))
  const evidence = assessment.intent_evidence ? { intent_evidence: assessment.intent_evidence } : {}
  const audit = { matches, rule_assessments: judged, direction: assessment.direction, ...evidence }
  if (assessment.decision !== 'accept') return { kind: assessment.decision, reason: assessment.reason, audit }
  if (!directionAllowed(assessment.direction)) return { kind: 'ignore', audit, reason: { code: 'directionUnsettled' } }
  if (!matches.length) return { kind: 'ignore', audit, reason: { code: 'noRuleMatched' } }
  if (!assessment.intent_evidence) throw new Error('Acceptance requires intent_evidence')
  const { title, scope, worktree_name: name } = assessment
  if (strength === 'inferred' && settings.eval.mode !== 'auto') {
    const proposal = { title, scope, worktree_name: name }
    return { kind: 'ignore', audit: { ...audit, would_accept: true, proposal }, reason: { code: 'observed', values: { text: assessment.reason } } }
  }
  return {
    kind: 'accept', title, scope, reason: assessment.reason,
    ...(assessment.acknowledgement ? { acknowledgement: assessment.acknowledgement } : {}),
    rules: matches.map(match => match.rule_id), audit, ...(name ? { name } : {}),
  }
}

const DEFAULT_RULES = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Explicit requests to correct a typo, wording, punctuation or existing translation. Preserve product promises and business meaning.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Explicit implementation requests for local spacing, alignment, overflow or styling, with a specified target or an objectively established existing standard/correct state to restore.' },
  { id: 'local-regression', name: 'Local test regression', enabled: true, instruction: 'Speculatively investigate and prepare a minimal fix when a watched test suite or git hook reports a clear local regression without changing public contracts.' },
]

export const RuleSchema = z.object({
  id: RuleIdSchema,
  name: z.string().trim().min(1).max(LIMITS.ruleName),
  enabled: z.boolean(),
  instruction: z.string().trim().min(1).max(LIMITS.ruleInstruction),
}).strict()
export type Rule = z.infer<typeof RuleSchema>

export const RoleModelSchema = z.object({
  provider: z.string().trim().min(1),
  model: z.string().trim().min(1),
  baseUrl: z.string().trim().optional(),
  apiKeyEnv: z.string().trim().optional(),
  reasoningEffort: z.string().trim().min(1).optional(),
}).strict()
export type RoleModel = z.infer<typeof RoleModelSchema>

export const AllowedSchema = z.object({
  id: z.string().trim().min(1).max(200),
  name: z.string().trim().max(100).optional(),
  role: z.enum(['admin', 'member', 'viewer']).optional(),
  gitTokenEnv: z.string().trim().max(100).optional(),
}).strict()
const Weak = z.enum(['inferred', 'ignore'])
export const AdmissionRowSchema: z.ZodType<AdmissionRow> = z.object({
  listedUnaddressed: Weak.optional(),
  unlistedAddressed: z.enum(['explicit', 'inferred', 'ignore']).optional(),
  unlistedUnaddressed: Weak.optional(),
}).strict()
export const AdmissionTableSchema = z.record(z.string(), AdmissionRowSchema)
export const SourcePolicySchema = z.object({ allowed: z.array(AllowedSchema).default([]), admission: AdmissionTableSchema.default({}) }).catchall(z.unknown())
export type SourcePolicy = z.infer<typeof SourcePolicySchema>

export const PolicyConfigSchema = z.object({
  rules: z.array(RuleSchema).refine(rules => new Set(rules.map(rule => rule.id)).size === rules.length, 'Duplicate rule IDs').default(DEFAULT_RULES),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourcePolicySchema).default({}),
}).strict()

export const EvalConfigSchema = z.object({
  mode: z.enum(['off', 'observe', 'auto']).default('observe'),
  timeoutSeconds: z.number().int().min(LIMITS.evalTimeoutSeconds.min).max(LIMITS.evalTimeoutSeconds.max).default(120),
  model: RoleModelSchema.nullable().default(null),
  autoAssessHeadless: z.boolean().default(true),
  /**
   * Decision-model gate for unattended assessment. `off` keeps the generative Router LLM
   * path; `on` routes proactive candidates through SystemOne first.
   */
  decisionGate: z.object({
    enabled: z.boolean().default(false),
    endpoint: z.string().trim().default('https://discovery-api.intern-ai.org.cn/v1/systemone'),
    model: z.string().trim().default('intern-decision-4b'),
    apiKeyEnv: z.string().trim().default('SYSTEMONE_API_KEY'),
    timeoutSeconds: z.number().int().min(5).max(300).default(30),
    /** P(yes) above which a policy rule counts as matched. */
    matchThreshold: z.number().min(0.01).max(0.99).default(0.5),
    /** Lower edge of the abstain band; matched answers below it are confidently negative. */
    abstainLow: z.number().min(0).max(0.99).default(0.35),
    /** Upper edge of the abstain band; accept-supporting answers below it hand back. */
    abstainHigh: z.number().min(0.01).max(1).default(0.65),
    minChoiceConfidence: z.number().min(0).max(1).default(0.2),
    /**
     * Off by default: title/scope/worktree_name are derived deterministically from the
     * matched rule and the original trigger, which is reproducible and adds no second model
     * call on the accept path. Turn on to let the generative model write those fields when
     * deterministic output proves too coarse in practice.
     */
    materializeWithGenerative: z.boolean().default(false),
  }).strict().default(() => ({ enabled: false, endpoint: 'https://discovery-api.intern-ai.org.cn/v1/systemone', model: 'intern-decision-4b', apiKeyEnv: 'SYSTEMONE_API_KEY', timeoutSeconds: 30, matchThreshold: 0.5, abstainLow: 0.35, abstainHigh: 0.65, minChoiceConfidence: 0.2, materializeWithGenerative: false })),
}).strict()

const CommandNameSchema = z.string().regex(/^[A-Za-z0-9._-]+$/).refine(name => name !== '.' && name !== '..', 'Not a command name')
  .refine(name => !WORKER_COMMANDS.includes(name), `${WORKER_COMMANDS.join(', ')} cannot be blocked`)

export const ChannelRefSchema = z.object({
  source: z.string().trim().min(1),
  thread: z.string().trim().min(1),
  address: z.record(z.string(), z.string()).default({}),
}).strict()

export const AttentionFallbackConfigSchema = z.object({
  mode: z.enum(['off', 'fallback', 'mirror']).default('off'),
  channel: ChannelRefSchema.optional(),
}).strict()

export type AttentionFallbackConfig = z.infer<typeof AttentionFallbackConfigSchema>

export const ExecutorConfigSchema = z.object({
  mode: z.enum(['hybrid', 'headless', 'native', 'byom']).default('hybrid'),
  runner: z.enum(['auto', 'dsh-cli', 'openai-compat']).default('auto'),
  model: RoleModelSchema.nullable().default(null),
  maxWorkers: z.number().int().min(LIMITS.maxWorkers.min).max(LIMITS.maxWorkers.max).default(3),
  /** Cross-platform absolute path validation (Windows drive/UNC or POSIX root), or empty for <stateDir>/work */
  directory: z.string().trim().refine(p => p === '' || isAbsolute(p), 'An absolute path, or empty for <stateDir>/work').default(''),
  prepare: z.string().max(LIMITS.prepareCommand).default(''),
  blockedCommands: z.array(CommandNameSchema).default([]),
  worktreePrefix: z.string().trim().default('agent/'),
  nativeClaimTimeoutMs: z.number().int().min(5000).max(300_000).default(45_000),
  nativeLeaseTimeoutSeconds: z.number().int().min(0).max(7200).default(600),
  backgroundWaitMs: z.number().int().min(1000).max(30 * 60_000).default(10 * 60_000),
  llmRequestTimeoutSeconds: z.number().int().min(5).max(1800).default(120),
  byomDefaultNode: z.string().trim().optional(),
  byomFallbackLocal: z.boolean().default(false),
  externalWriteMode: z.enum(['assisted', 'confirm', 'allow']).default('assisted'),
  stallTimeoutSeconds: z.number().int().min(0).max(3600).default(180),
  maxJobTimeoutSeconds: z.number().int().min(0).max(7200).default(1800),
  gatePipeline: z.enum(['off', 'auto-headless', 'always']).default('auto-headless'),
  autoRelayAttention: z.boolean().default(true),
  attentionFallback: AttentionFallbackConfigSchema.default(() => AttentionFallbackConfigSchema.parse({})),
}).strict()

export const BridgesConfigSchema = z.object({
  zhifangsi: z.boolean().default(true),
  yongle: z.boolean().default(true),
  sansheng: z.boolean().default(true),
  agyFast: z.boolean().default(true),
}).strict()

export const CustomizationsConfigSchema = z.object({
  ecosystemCompat: z.boolean().default(true),
  enableExternalMcp: z.boolean().default(true),
  enableHooks: z.boolean().default(true),
  enableSessionStartHooks: z.boolean().default(false),
  enableGlobalEcosystemHooks: z.boolean().default(false),
  disabledRules: z.array(z.string()).default([]),
  disabledSkills: z.array(z.string()).default([]),
  disabledMcpServers: z.array(z.string()).default([]),
  disabledHooks: z.array(z.string()).default([]),
  // @biz BIZ-20261206-01 [RULE-01]: undefined 默认全量继承向后兼容，显式 [] 表示屏蔽全部全局项
  allowGlobalRules: z.array(z.string()).optional(),
  allowGlobalSkills: z.array(z.string()).optional(),
  allowGlobalMcpServers: z.array(z.string()).optional(),
  allowGlobalHooks: z.array(z.string()).optional(),
}).strict()
export type CustomizationsConfig = z.infer<typeof CustomizationsConfigSchema>

export const WorkspaceEntrySchema = z.object({
  id: z.string().trim().min(1).max(80),
  path: z.string().trim().refine(p => isAbsolute(p), 'Workspace path must be an absolute path'),
  repository: z.string().trim().optional(),
  default: z.boolean().optional(),
}).strict()
export type WorkspaceEntry = z.infer<typeof WorkspaceEntrySchema>

export const SourceInstanceSchema = z.object({ enabled: z.boolean().default(true), config: z.record(z.string(), z.unknown()).default({}) }).strict()

export const SettingsSchema = z.object({
  paused: z.boolean().default(false),
  workspaces: z.array(WorkspaceEntrySchema).default([]),
  sources: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/), SourceInstanceSchema).default({}),
  policy: PolicyConfigSchema.default(() => PolicyConfigSchema.parse({})),
  eval: EvalConfigSchema.default(() => EvalConfigSchema.parse({})),
  executor: ExecutorConfigSchema.default(() => ExecutorConfigSchema.parse({})),
  bridges: BridgesConfigSchema.default(() => BridgesConfigSchema.parse({})),
  customizations: CustomizationsConfigSchema.default(() => CustomizationsConfigSchema.parse({})),
}).strict()

export type Settings = z.infer<typeof SettingsSchema>
export type SettingsBlock = 'policy' | 'eval' | 'executor' | 'bridges' | 'workspaces' | 'customizations' | `source:${string}`
export type SettingsSave = SettingsBlock | 'pause'
export type SettingsOrigin = 'panel' | 'tool' | 'sync'

export function normalizePathKey(p: string): string {
  const resolved = resolve(p)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

export function resolveWorkspacePath(
  settings: Pick<Settings, 'workspaces'>,
  hints: { workspace?: string; repository?: string; fallback?: string } = {},
): string | undefined {
  const list = settings.workspaces ?? []
  if (hints.workspace) {
    const byId = list.find(w => w.id === hints.workspace)
    if (byId) return byId.path
    if (isAbsolute(hints.workspace)) {
      const norm = normalizePathKey(hints.workspace)
      const byPath = list.find(w => normalizePathKey(w.path) === norm)
      return byPath ? byPath.path : resolve(hints.workspace)
    }
  }
  if (hints.repository) {
    const byRepo = list.find(w => w.repository && sameName(w.repository, hints.repository!))
    if (byRepo) return byRepo.path
  }
  const preferred = list.find(w => w.default) ?? list[0]
  return preferred?.path ?? (hints.fallback && isAbsolute(hints.fallback) ? resolve(hints.fallback) : hints.fallback)
}

export const POLICY_REVISION = 'mandate-v3'

export function policyVersion(settings: Settings): string {
  return key(POLICY_REVISION, JSON.stringify({ rules: settings.policy.rules, mode: settings.eval.mode, sources: settings.policy.sources }))
}

export function allowedSender(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  return settings.policy.sources[actor.source]?.allowed.find(entry => sameName(entry.id, actor.id))
}

/** Re-evaluates live execution permission of an actor on every turn; unlisted or `viewer` members are strictly read-only unless scope explicitly admits unlistedAddressed. */
export function evaluateSpeakerAuthority(settings: Settings, actor: ActorRef, row?: string): SpeakerAuthority {
  const entry = allowedSender(settings, actor)
  if (entry) return entry.role === 'viewer' ? 'readonly' : 'authorized'
  if (row && settings.policy.sources[actor.source]?.admission[row]?.unlistedAddressed === 'explicit') {
    return 'authorized'
  }
  return 'readonly'
}

export function listedBot(settings: Settings, actor: ActorRef): z.infer<typeof AllowedSchema> | undefined {
  const bots = z.array(AllowedSchema).catch([]).parse(settings.policy.sources[actor.source]?.bots ?? [])
  return bots.find(entry => sameName(entry.id, actor.id))
}

export const anyoneAllowed = (settings: Settings): boolean => Object.values(settings.policy.sources).some(part => part.allowed.length > 0)
const senderName = (entry: z.infer<typeof AllowedSchema>): string => entry.name || entry.id
const participating = (thread: Thread, tickets: Ticket[]): boolean =>
  [...thread.subscriptions, ...tickets.map(ticket => ticket.id)].some(id => !thread.context?.includes(id))
const listened = (sources: SourceScope, source: string, meta: Record<string, unknown>) => sources.scope({ source, meta })

function admissionCell(allowed: boolean, addressed: boolean): AdmissionCell | undefined {
  return allowed ? addressed ? undefined : 'listedUnaddressed' : addressed ? 'unlistedAddressed' : 'unlistedUnaddressed'
}

function admissionOf(settings: Settings, source: string, row: string | undefined, cell: AdmissionCell): Admission {
  return (row === undefined ? undefined : settings.policy.sources[source]?.admission[row]?.[cell]) ?? ADMISSION_DEFAULTS[cell]
}

const STRENGTH: Readonly<Record<Admission, number>> = { ignore: 0, inferred: 1, explicit: 2 }

export function policyEffects(tickets: readonly Ticket[], old: Settings, now: Settings, scope: (settings: Settings) => SourceScope):
  Map<string, ReturnType<typeof Object> & import('../domain/model.js').PolicyEffect> {
  const before = settingsPolicy(old, scope(old)), after = settingsPolicy(now, scope(now))
  const effects = new Map<string, import('../domain/model.js').PolicyEffect>()
  for (const ticket of tickets) {
    const rules = (ticket.mandate.basis.rules ?? []).flatMap((id): NonNullable<import('../domain/model.js').PolicyEffect['rules']> => {
      const was = old.policy.rules.find(rule => rule.id === id), is = now.policy.rules.find(rule => rule.id === id)
      if (!is?.enabled) return was?.enabled ? [{ id, name: was.name, change: 'disabled' }] : []
      return JSON.stringify(was) === JSON.stringify(is) ? [] : [{ id, name: is.name, change: 'changed', instruction: is.instruction }]
    })
    const effect: import('../domain/model.js').PolicyEffect = rules.length ? { rules } : {}
    if (before.revalidate(ticket.mandate) && !after.revalidate(ticket.mandate)) {
      const asBefore = { ...now, eval: old.eval, policy: { ...now.policy, rules: old.policy.rules } }
      if (!settingsPolicy(asBefore, scope(now)).revalidate(ticket.mandate)) {
        Object.assign(effect, { requesterAllowed: false, requester: ticket.mandate.actor })
      } else if (ticket.mandate.strength === 'inferred' && old.eval.mode === 'auto' && now.eval.mode !== 'auto') effect.proactive = false
    }
    if (Object.keys(effect).length) effects.set(ticket.id, effect)
  }
  return effects
}

export function settingsPolicy(settings: Settings, sources: SourceScope): Policy {
  const version = policyVersion(settings)
  const mode = settings.eval.mode
  const machineGate = (trigger: Trigger): GateResult => {
    const bot = trigger.actor.id ? listedBot(settings, trigger.actor) : undefined
    if (trigger.actor.id && !bot) return { admissible: false, reason: 'not_human' }
    const scope = listened(sources, trigger.source, trigger.meta)
    if (!scope.listened || !(trigger.addressed || scope.observed)) return { admissible: false, reason: 'not_human' }
    const recorded = { source: trigger.source, scope: trigger.meta, ...scope.row === undefined ? {} : { row: scope.row } }
    const addressed = trigger.addressed ? { addressed: trigger.addressed } : {}
    if (bot) {
      if (mode === 'off') return { admissible: false, reason: 'admission_ignored' }
      return { admissible: true, strength: 'inferred', basis: { ...recorded, via: 'bot', sender: senderName(bot), ...addressed, observation: { mode } } }
    }
    const cell = 'unlistedUnaddressed' as const
    if (admissionOf(settings, trigger.source, scope.row, cell) !== 'inferred' || mode === 'off') {
      return { admissible: false, reason: 'admission_ignored' }
    }
    return { admissible: true, strength: 'inferred', basis: { ...recorded, via: 'admission', cell, observation: { mode } } }
  }
  const effectiveRules = (workspaceHint?: string): readonly Rule[] => {
    const resolvedWs = resolveWorkspacePath(settings, { workspace: workspaceHint })
    if (!resolvedWs) return settings.policy.rules
    return loadEffectivePolicyRules({ settings, workspaceDir: resolvedWs })
  }

  return {
    version, paused: settings.paused, evalTimeoutMs: settings.eval.timeoutSeconds * 1000,
    speakerAuthority: trigger => {
      if (!trigger.human) return 'readonly'
      const scope = listened(sources, trigger.source, trigger.meta)
      return evaluateSpeakerAuthority(settings, trigger.actor, scope.listened ? scope.row : undefined)
    },
    gate(trigger: Trigger, thread, tickets) {
      if (!trigger.human) return machineGate(trigger)
      const rawAllowed = allowedSender(settings, trigger.actor)
      const allowed = rawAllowed && rawAllowed.role !== 'viewer' ? rawAllowed : undefined
      const scope = listened(sources, trigger.source, trigger.meta)
      const row = scope.listened ? scope.row : undefined
      const recorded = { source: trigger.source, scope: trigger.meta, ...row === undefined ? {} : { row }, ...allowed ? { sender: senderName(allowed) } : {} }
      if (allowed && trigger.addressed) return { admissible: true, strength: 'explicit', basis: { ...recorded, via: 'addressed', addressed: trigger.addressed } }
      const cell = admissionCell(!!allowed, !!trigger.addressed)!
      const receivable = !!trigger.addressed || (scope.listened && scope.observed)
      const admission = receivable ? admissionOf(settings, trigger.source, row, cell) : 'ignore'
      const basis = { ...recorded, via: 'admission' as const, cell, ...trigger.addressed ? { addressed: trigger.addressed } : {} }
      if (admission === 'explicit') return { admissible: true, strength: 'explicit', basis }
      if (!(trigger.addressed === 'direct' && !allowed) && (allowed || mode !== 'off') && participating(thread, tickets)) {
        return { admissible: true, strength: allowed ? 'explicit' : 'inferred', basis: { ...recorded, via: 'followup' } }
      }
      if (admission === 'inferred' && mode !== 'off') return { admissible: true, strength: 'inferred', basis: { ...basis, observation: { mode } } }
      return { admissible: false, reason: !allowed ? 'not_a_member' : receivable && admission === 'ignore' ? 'admission_ignored' : 'no_mention' }
    },
    admitsInferred: (rules, workspaceHint) => {
      if (mode !== 'auto' || !rules.length) return false
      const active = effectiveRules(workspaceHint)
      return rules.every(id => active.some(rule => rule.enabled && rule.id === id))
    },
    revalidate(mandate: Mandate) {
      const { basis } = mandate
      const { source } = basis
      const current = source && basis.scope ? listened(sources, source, basis.scope) : undefined
      if (current && !current.listened) return false
      const wsHint = typeof basis.scope?.workspace === 'string' ? basis.scope.workspace : undefined
      const activeRules = effectiveRules(wsHint)
      const rulesOn = (rules: string[] | undefined) => (rules ?? []).every(id => activeRules.some(rule => rule.enabled && rule.id === id))
      if (basis.via === 'followup') return mandate.strength === 'explicit' || (mode === 'auto' && rulesOn(basis.rules))
      if (basis.via === 'bot' && !listedBot(settings, mandate.actor)) return false
      if (basis.via === 'admission') {
        const { cell } = basis
        const listed = !!allowedSender(settings, mandate.actor)
        if (cell === 'unlistedAddressed' && listed) return true
        const now = cell === 'unlistedUnaddressed' && listed ? 'listedUnaddressed' : cell
        if (now === 'listedUnaddressed' && !listed) return false
        const admission = admissionOf(settings, source ?? '', current?.listened ? current.row : undefined, now)
        if (STRENGTH[admission] < STRENGTH[mandate.strength]) return false
        if (mandate.strength === 'explicit') return true
      } else if (basis.via !== 'bot' && !allowedSender(settings, mandate.actor)) return false
      if ((basis.via === 'admission' || basis.via === 'listed' || basis.via === 'bot') && basis.observation) return mode === 'auto' && rulesOn(basis.rules)
      return true
    },
  }
}
