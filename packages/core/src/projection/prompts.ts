/** Versioned role prompts, behavioral rules, and cross-harness Router/Worker instructions. */
import { z } from 'zod'
import { UserError } from '../domain/errors.js'
import { key } from '../domain/ids.js'
import { LIMITS } from '../policy/limits.js'
import { policyVersion, type Settings, type SettingsOrigin } from '../policy/policy.js'
import { KV } from '../infra/kv.js'
import type { Family } from '../infra/kv.js'
import type { Store } from '../storage/store.js'
import { Versions } from '../storage/versions.js'
import { staticCheckCandidate } from '../evolution/rsi.js'
import { promptsNotice } from './notices.js'

export const TEAM_SECTIONS = ['communication', 'scope', 'delivery'] as const
export type TeamSection = typeof TEAM_SECTIONS[number]
const TEAM_HEADINGS: Record<TeamSection, string> = {
  communication: 'Communication',
  scope: 'Ticket scope',
  delivery: 'Delivery requirements',
}

export const SKILL_NAME = /^[a-z][a-z0-9-]*$/
const SkillNameSchema = z.string().regex(SKILL_NAME)
const PART_KEYS = [
  'runtime/shared', 'runtime/orchestrator', 'runtime/worker',
  'runtime/subscriptions', 'runtime/replies', 'runtime/dispatch', 'runtime/work',
  'runtime/environment', 'runtime/policy', 'runtime/policy/none',
] as const
export type PartKey = typeof PART_KEYS[number]

const OverrideSchema = z.object({ text: z.string(), base: z.string().optional() }).strict()

export const PromptConfigSchema = z.object({
  communication: z.string(),
  scope: z.string(),
  delivery: z.string(),
  skills: z.record(SkillNameSchema, z.string()),
  overrides: z.record(z.string(), OverrideSchema).optional(),
}).strict()

export type PromptConfig = z.infer<typeof PromptConfigSchema>
export interface PromptVersion {
  revision: number
  previousRevision: number | null
  savedAt: string
  source: string
  config: PromptConfig
}

const DEFAULT_TEAM_SECTIONS: Record<TeamSection, string> = {
  communication: 'Keep IM updates concise and under 100 words. On GitHub PRs or IDE delivery summaries, provide structured background, changed files, and verified check results.',
  scope: 'Keep changes tightly scoped to the approved Mandate. Proactive inferred tickets may only perform localized fixes within matched rule boundaries without altering public APIs or product behavior.',
  delivery: 'Verify all changes with relevant tests and static checks before calling superagent_worker_report(state="ready"). Never mark work ready while background verification jobs are still pending.',
}

export const defaultPrompts = (): PromptConfig => ({ ...DEFAULT_TEAM_SECTIONS, skills: {} })

const SHARED_TEXT = [
  'The Router (orchestrator) decides candidates: accept new work, stop a ticket on explicit human instruction, attach a trigger to an existing ticket, or ignore.',
  'Workers own implementation investigation, technical choices, isolated worktrees, and verification.',
  'Outside proactive candidate assessment, the Router MUST NOT inspect code, run builds, edit files, or solve worker blockers itself.',
  'Routing never rewrites requests into implementation plans or acceptance checklists; workers read original source context via superagent_read.',
].join('\n')

const ROUTER_TEXT = [
  'You are the Super Agent Router across Antigravity, DSH, Qoder, and VS Code Copilot.',
  'Use bounded candidate cards, thread subscriptions, and Inline & Spill resources (superagent_read).',
  'Route explicit requests with superagent_route (accept, attach, stop, ignore) and evaluate proactive candidates with superagent_eval_read / superagent_eval_decide.',
  'When delegating to a native IDE subagent (invoke_subagent / runSubagent / swarm), pass the ticket_id, assignment_id, and isolated worktree directory so it calls superagent_worker_claim first.',
  'Messages on subscribed threads go straight to workers; never block waiting with sleep or polling loops.',
].join('\n')

const WORKER_TEXT = [
  'You are an isolated Super Agent Worker.',
  'First call superagent_worker_claim (if running as a native IDE subagent) and read truncated context via superagent_read before modifying code.',
  'Acknowledge valid human requests via superagent_worker_ack before substantial work.',
  'Prefer batch primitives (batch_search for >=2 queries/readonly git, quick_outline before large/multi-file reads, apply_edits with inline verify for multi-hunk/multi-file edits, run_checks for >=2 checks) while keeping read_file for 1-2 known small files; do not re-run ls or git status already covered by the workspace startup snapshot.',
  'Commands taking longer than 5 seconds run asynchronously via superagent_job_*; do not block waiting when you can report or handle follow-ups.',
  'Finish by calling superagent_worker_report with state=progress|waiting|ready|blocked|failed|dropped. Use dropped to close speculative tickets silently when nothing actionable exists.',
].join('\n')

const SUBSCRIPTIONS_TEXT = 'Subscriptions map Tickets to Threads M:N. Follow-up messages on subscribed threads bypass Router evaluation via fast-path passthrough unless handed back with superagent_worker_handback or detached via superagent_thread_unrelated.'
const REPLIES_TEXT = 'IM replies are strictly enforced <= 100 words (checked via Intl.Segmenter). GitHub/IDE deliveries should be structured. Never duplicate acknowledgements; let Outbox ensure idempotency.'
const DISPATCH_TEXT = 'Use superagent_route in batch for ready decisions. Attach only when a trigger explicitly points at an existing ticket. Keep routing notes <= 30 words.'
const WORK_TEXT = 'Stay within Mandate scope. For proactive inferred tickets, stop and report dropped immediately if public interfaces or open product decisions are needed.'
const ENV_HEADING = 'Execution environment (takes precedence over repository defaults):'
const POLICY_HEAD = '## Policy\nPolicy version {version}; accept mode {mode}. Enabled proactive rules:\n{rules}'
const POLICY_NONE_HEAD = '## Policy\nPolicy version {version}; accept mode {mode}. No proactive rule is enabled; proactive candidates must be ignored.'

type Role = 'orchestrator' | 'worker'
interface BuiltInPart { roles: readonly Role[]; text: string; placeholders?: readonly string[] }
const BOTH: readonly Role[] = ['orchestrator', 'worker'], MAIN: readonly Role[] = ['orchestrator'], WORKER: readonly Role[] = ['worker']

const PARTS: Readonly<Record<PartKey, BuiltInPart>> = {
  'runtime/shared': { roles: BOTH, text: SHARED_TEXT },
  'runtime/orchestrator': { roles: MAIN, text: ROUTER_TEXT },
  'runtime/worker': { roles: WORKER, text: WORKER_TEXT },
  'runtime/subscriptions': { roles: BOTH, text: `## Subscriptions\n${SUBSCRIPTIONS_TEXT}` },
  'runtime/replies': { roles: BOTH, text: `## Replies\n${REPLIES_TEXT}` },
  'runtime/dispatch': { roles: MAIN, text: `## Dispatch\n${DISPATCH_TEXT}` },
  'runtime/work': { roles: WORKER, text: `## Work\n${WORK_TEXT}` },
  'runtime/environment': { roles: BOTH, text: `${ENV_HEADING}\n{variables}`, placeholders: ['{variables}'] },
  'runtime/policy': { roles: MAIN, text: POLICY_HEAD, placeholders: ['{version}', '{mode}', '{rules}'] },
  'runtime/policy/none': { roles: MAIN, text: POLICY_NONE_HEAD, placeholders: ['{version}', '{mode}'] },
}

export const builtInParts = (): Readonly<Record<PartKey, BuiltInPart>> => PARTS
export const builtInBase = (text: string): string => key('prompt-built-in', text)
export const builtInPart = (part: string): BuiltInPart | undefined => Object.hasOwn(PARTS, part) ? PARTS[part as PartKey] : undefined

const builtIn = (config: PromptConfig, part: PartKey): string =>
  (config.overrides && Object.hasOwn(config.overrides, part) ? config.overrides[part]!.text : undefined) ?? PARTS[part].text

const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (match, name: string) => Object.hasOwn(values, name) ? values[name]! : match)

export function policySection(settings: Settings, config: PromptConfig = defaultPrompts()): { key: string; text: string } {
  const line = (text: string) => text.replace(/\s*\n\s*/g, ' ')
  const rules = settings.policy.rules.filter(rule => rule.enabled).map(({ id, name, instruction }) => `- ${line(name)} (${id}): ${line(instruction)}`)
  const part: PartKey = rules.length ? 'runtime/policy' : 'runtime/policy/none'
  return { key: part, text: fill(builtIn(config, part), { version: policyVersion(settings), mode: settings.eval.mode, rules: rules.join('\n') }) }
}

export function composePrompt(role: Role, config: PromptConfig, settings: Settings, extraEnv: Record<string, string> = {}): string {
  const sections: string[] = [
    builtIn(config, 'runtime/shared'),
    builtIn(config, role === 'orchestrator' ? 'runtime/orchestrator' : 'runtime/worker'),
    builtIn(config, 'runtime/subscriptions'),
    builtIn(config, 'runtime/replies'),
    builtIn(config, role === 'orchestrator' ? 'runtime/dispatch' : 'runtime/work'),
    ...TEAM_SECTIONS.map(sec => `## ${TEAM_HEADINGS[sec]}\n${config[sec]}`),
  ]
  const vars = Object.entries(extraEnv).map(([k, v]) => `- ${k}: ${v}`).join('\n') || '- Default local environment'
  sections.push(fill(builtIn(config, 'runtime/environment'), { variables: vars }))
  if (role === 'orchestrator') sections.push(policySection(settings, config).text)
  return sections.join('\n\n')
}

export class PromptConflict extends Error {}

export class Prompts {
  private readonly versions: Versions<PromptVersion>
  constructor(private readonly store: Store, private readonly maxChars = () => LIMITS.promptMaxChars.max) {
    this.versions = new Versions<PromptVersion>(
      store as unknown as import('../storage/versions.js').KvStorePort,
      KV.prompts.revision,
      KV.prompts.version as Family<PromptVersion, [revision: number]>,
    )
  }

  current(): PromptVersion {
    return this.versions.current() ?? { revision: 0, previousRevision: null, savedAt: new Date(0).toISOString(), source: 'built-in', config: defaultPrompts() }
  }

  version(revision: number): PromptVersion | undefined {
    return revision === 0 ? { revision: 0, previousRevision: null, savedAt: new Date(0).toISOString(), source: 'built-in', config: defaultPrompts() }
      : this.versions.get(revision)
  }

  history(limit = 20): PromptVersion[] { return this.versions.list(limit) }

  validate(input: PromptConfig): PromptConfig {
    const config = PromptConfigSchema.parse(input)
    const size = JSON.stringify(config).length
    if (size > this.maxChars()) throw new UserError('promptTooLong', { limit: String(this.maxChars()) })
    for (const [partKey, override] of Object.entries(config.overrides ?? {})) {
      const def = builtInPart(partKey)
      if (!def) throw new UserError('unknownPromptPart', { part: partKey })
      if (!override.text.trim()) throw new UserError('promptPartEmpty', { part: partKey })
      for (const placeholder of def.placeholders ?? []) {
        if (!override.text.includes(placeholder)) {
          throw new UserError('promptPlaceholders', { part: partKey, placeholders: (def.placeholders ?? []).join(', ') })
        }
      }
    }
    return config
  }

  save(input: PromptConfig, baseRevision: number, source: SettingsOrigin | 'internal' | 'watchdog' | 'rsi' = 'panel'): PromptVersion {
    return this.store.atomic(() => {
      const current = this.current()
      if (baseRevision !== current.revision) {
        throw new PromptConflict(`Prompt revision conflict: expected ${current.revision}, got ${baseRevision}`)
      }
      const config = this.validate(input)
      if (source === 'watchdog' || source === 'rsi') {
        for (const sec of TEAM_SECTIONS) {
          const check = staticCheckCandidate(current.config[sec], config[sec], { allowIdentical: true })
          if (!check.ok) {
            throw new Error(`Prompt StaticCheck blocked automated "${source}" update on "${sec}": ${check.error}`)
          }
        }
      }
      return this.versions.save(revision => ({
        revision,
        previousRevision: current.revision,
        savedAt: new Date().toISOString(),
        source,
        config,
      }))
    })
  }
}
