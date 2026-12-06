/**
 * Structured Worker Gate Contract (`submit_gate_result`) and Deterministic Multi-Stage Pipeline
 * ported from LoopForge `internal/engine/gate_submit.go` and `devflow-auto-dispatch.py`.
 */
import { z } from 'zod'
import type { ExecutionMode } from './model.js'

export const GateDecisionSchema = z.enum(['pass', 'rework', 'human', 'fail'])
export type GateDecision = z.infer<typeof GateDecisionSchema>

export const GateFindingSchema = z.object({
  title: z.string().trim().min(1).max(500),
  severity: z.string().trim().max(64).default('medium'),
  file: z.string().trim().max(500).optional(),
  evidence: z.string().trim().max(4000).optional(),
}).strict()

export type GateFinding = z.infer<typeof GateFindingSchema>

export const StageGateResultSchema = z.object({
  decision: GateDecisionSchema,
  reason: z.string().trim().min(1).max(4000),
  summary: z.string().trim().max(4000).optional(),
  actionRequired: z.string().trim().max(4000).optional(),
  findings: z.array(GateFindingSchema).max(50).optional(),
  prNumber: z.number().int().positive().optional(),
}).strict().superRefine((val, ctx) => {
  if (val.decision === 'human' && (!val.actionRequired || !val.actionRequired.trim())) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['actionRequired'],
      message: 'submit_gate_result requires a non-empty actionRequired when decision is "human"',
    })
  }
})

export type StageGateResult = z.infer<typeof StageGateResultSchema>

export type StageId = 'single' | 'implement' | 'review' | 'verify'

export interface StageNodeSpec {
  readonly id: StageId
  readonly label: string
  readonly readOnly: boolean
  readonly next: StageId | null
  readonly rejectTo?: StageId
  readonly guidance: string
}

export const SINGLE_STAGE_SPEC: StageNodeSpec = {
  id: 'single',
  label: 'Worker Execution',
  readOnly: false,
  next: null,
  guidance: 'Complete the ticket mandate inside the isolated worktree, run verification checks, and submit your terminal gate decision.',
}

export const CODING_STAGE_PIPELINE: Readonly<Record<Exclude<StageId, 'single'>, StageNodeSpec>> = {
  implement: {
    id: 'implement',
    label: 'Implementation Stage',
    readOnly: false,
    next: 'review',
    guidance: 'Implement the requested changes cleanly within Mandate scope inside the isolated worktree. Verify basic compilation/behavior before calling submit_gate_result(decision="pass").',
  },
  review: {
    id: 'review',
    label: 'Independent Code Review Stage',
    readOnly: true,
    next: 'verify',
    rejectTo: 'implement',
    guidance: 'You are an independent Code Reviewer (file modification tools are disabled). Inspect git status / git diff / modified files against Mandate scope, edge cases, and security rules. Submit pass if clean, rework (with concrete findings) if upstream implementation defects exist, human if product clarification is needed, or fail on unrecoverable environment errors.',
  },
  verify: {
    id: 'verify',
    label: 'Automated Verification Stage',
    readOnly: true,
    next: null,
    rejectTo: 'implement',
    guidance: 'You are an independent Verification Engineer (file modification tools are disabled). Run the relevant unit tests, typechecks, or build checks in the worktree. Submit pass when checks succeed, rework (attaching failing test evidence in findings) if code regressions caused failure, or fail immediately if the environment/toolchain itself is broken (never loop on infra outages).',
  },
}

export interface StageHistoryEntry {
  stage: StageId
  decision: GateDecision
  reason: string
  findingsCount?: number
  at: string
}

export interface ZhifangsiStageHints {
  warningLines: string[]
  touchedTopHubs: string[]
  affectedWorkflows: string[]
}

export interface TicketStageState {
  pipeline: 'single' | 'coding-3stage'
  currentStage: StageId
  reworkCount: number
  maxReworks: number
  lastImplementSummary?: string
  lastFindings?: GateFinding[]
  lastReworkReason?: string
  zhifangsiHints?: ZhifangsiStageHints
  history: StageHistoryEntry[]
}

export type AppliedGateAction =
  | { kind: 'advance'; nextStage: StageId; summary?: string }
  | { kind: 'rework'; targetStage: StageId; reason: string; findings: GateFinding[]; reworkCount: number }
  | { kind: 'complete'; summary: string; prNumber?: number }
  | { kind: 'human'; reason: string; actionRequired: string }
  | { kind: 'fail'; summary: string }

export const DEFAULT_MICRO_DIFF_MAX_LINES = 12

const SENSITIVE_PATH_RE = /(?:^|[\\/])(?:security|auth|credential|guardrail|policy|\.github|dockerfile|package\.json|pnpm-lock\.yaml)/i
const CODE_MUTATION_INTENT_RE = /\b(?:fix|bug|implement|refactor|rewrite|patch|add\s+\w+|create\s+\w+|delete\s+\w+|remove\s+\w+|migrate|upgrade)\b|修复|实现|重构|新增|编写|补丁|迁移|删除/i

export interface WorkspaceDiffStats {
  readonly changedFilesCount: number
  readonly changedLines: number
  readonly changedPaths: readonly string[]
}

export interface AdaptiveGateContext {
  readonly gatePipelineSetting: 'off' | 'auto-headless' | 'always'
  readonly mandateStrength: 'explicit' | 'inferred'
  readonly title: string
  readonly scope: string
  readonly reworkCount: number
  readonly diff: WorkspaceDiffStats
  readonly touchedTopHubs?: readonly string[]
}

export interface AdaptiveFastTrackDecision {
  readonly fastTrack: boolean
  readonly reason: string
}

/** Determines whether a ticket execution should mount the 3-stage deterministic bypass pipeline. */
export function shouldUseMultiStagePipeline(
  mode: ExecutionMode,
  gatePipelineSetting: 'off' | 'auto-headless' | 'always',
): boolean {
  if (gatePipelineSetting === 'off') return false
  if (gatePipelineSetting === 'always') return true
  return mode === 'headless' || mode === 'remote-byom'
}

/**
 * Evaluates right after `implement` submits `pass` whether `review -> verify` can be safely fast-tracked
 * (0-Token deterministic check avoiding 3x LLM sessions on read-only investigations, speculative inferred tasks, and tiny micro-edits).
 */
export function evaluateAdaptiveFastTrack(ctx: AdaptiveGateContext): AdaptiveFastTrackDecision {
  if (ctx.gatePipelineSetting === 'always') {
    return { fastTrack: false, reason: 'gatePipeline=always' }
  }
  if (ctx.reworkCount > 0) {
    return { fastTrack: false, reason: 'rework-requires-reverification' }
  }
  if (ctx.diff.changedPaths.some(p => SENSITIVE_PATH_RE.test(p))) {
    return { fastTrack: false, reason: 'sensitive-path-modified' }
  }
  if (ctx.touchedTopHubs && ctx.touchedTopHubs.length > 0) {
    return { fastTrack: false, reason: 'zhifangsi-top-hub-modified' }
  }

  const { changedFilesCount, changedLines } = ctx.diff
  if (changedFilesCount === 0) {
    if (ctx.mandateStrength === 'inferred') {
      return { fastTrack: true, reason: 'inferred-readonly-no-diff' }
    }
    const combined = `${ctx.title}\n${ctx.scope}`
    if (CODE_MUTATION_INTENT_RE.test(combined)) {
      // Guard against lazy hallucination: explicit bugfix/feature request claiming `pass` with 0 modified files MUST enter `review`
      return { fastTrack: false, reason: 'coding-intent-with-zero-diff' }
    }
    return { fastTrack: true, reason: 'readonly-task-no-diff' }
  }

  if (changedFilesCount === 1 && changedLines > 0 && changedLines <= DEFAULT_MICRO_DIFF_MAX_LINES) {
    return { fastTrack: true, reason: 'single-file-micro-diff' }
  }

  return { fastTrack: false, reason: 'substantial-diff' }
}

export function getStageSpec(pipeline: 'single' | 'coding-3stage', stageId: StageId): StageNodeSpec {
  if (pipeline === 'single' || stageId === 'single') return SINGLE_STAGE_SPEC
  return CODING_STAGE_PIPELINE[stageId] ?? CODING_STAGE_PIPELINE.implement
}

/**
 * Maps a validated `GateResult` onto deterministic stage transitions without waking the global Router
 * on intermediate `pass` or `rework` hops. Degrades `rework` without a valid `rejectTo` or beyond `maxReworks` to `fail`.
 */
export function applyGateDecision(
  raw: unknown,
  spec: StageNodeSpec,
  state: Pick<TicketStageState, 'reworkCount' | 'maxReworks' | 'lastImplementSummary'>,
): { parsed: StageGateResult; action: AppliedGateAction } {
  const parsed = StageGateResultSchema.parse(raw)
  switch (parsed.decision) {
    case 'pass': {
      if (spec.next) {
        return {
          parsed,
          action: { kind: 'advance', nextStage: spec.next, summary: parsed.summary || parsed.reason },
        }
      }
      const finalSummary = parsed.summary || parsed.reason || state.lastImplementSummary || 'Completed and verified all gate stages.'
      return {
        parsed,
        action: {
          kind: 'complete',
          summary: finalSummary,
          ...(parsed.prNumber ? { prNumber: parsed.prNumber } : {}),
        },
      }
    }
    case 'rework': {
      if (!spec.rejectTo) {
        return {
          parsed,
          action: {
            kind: 'fail',
            summary: `Stage "${spec.id}" submitted rework but has no upstream rejectTo target; treated as terminal fail: ${parsed.reason}`,
          },
        }
      }
      const nextCount = state.reworkCount + 1
      if (nextCount > state.maxReworks) {
        return {
          parsed,
          action: {
            kind: 'fail',
            summary: `Exceeded maximum rework cycles (${state.maxReworks}) from stage "${spec.id}": ${parsed.reason}`,
          },
        }
      }
      return {
        parsed,
        action: {
          kind: 'rework',
          targetStage: spec.rejectTo,
          reason: parsed.reason,
          findings: parsed.findings ?? [],
          reworkCount: nextCount,
        },
      }
    }
    case 'human': {
      return {
        parsed,
        action: {
          kind: 'human',
          reason: parsed.reason,
          actionRequired: parsed.actionRequired!,
        },
      }
    }
    case 'fail': {
      return {
        parsed,
        action: {
          kind: 'fail',
          summary: parsed.summary ? `${parsed.summary} (${parsed.reason})` : parsed.reason,
        },
      }
    }
  }
}

export function buildGateInstructionBlock(spec: StageNodeSpec): string {
  const reworkLine = spec.rejectTo
    ? `- rework: upstream defects exist that stage "${spec.rejectTo}" must fix (attach concrete findings); host routes back automatically without waking Router.`
    : '- rework: NOT available on this stage (no upstream rejectTo target); choose fail if unrecoverable.'
  return [
    `## Stage Gate Contract (${spec.label})`,
    spec.guidance,
    'Plain text alone does NOT complete a stage. When finished, call `submit_gate_result` (or `superagent_worker_report` for progress/speculative drop) with:',
    '- pass: stage verified and complete; host advances to next stage or final delivery.',
    reworkLine,
    '- human: blocked on an explicit human decision; `actionRequired` is REQUIRED (state one clear question).',
    '- fail: unrecoverable environment/repository error; terminates immediately without blind upstream rework.',
  ].join('\n')
}

export function buildMissingGateRetryPrompt(spec: StageNodeSpec): string {
  const allowed = spec.rejectTo ? 'pass, rework, human, or fail' : 'pass, human, or fail'
  return `No terminal gate decision was submitted for stage "${spec.id}". Do NOT repeat your investigation or re-execute completed commands. Immediately call \`submit_gate_result\` with decision (${allowed}) and factual \`reason\` (plus \`actionRequired\` if choosing \`human\`).`
}
