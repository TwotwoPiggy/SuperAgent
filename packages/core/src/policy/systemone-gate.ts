/**
 * Pure planning/judgement layer that turns a candidate card + enabled policy rules into a
 * SystemOne question set, and folds the returned probabilities back into an `Assessment`
 * skeleton.
 *
 * Safety model: the decision model is only allowed to *witness* judgements. Anything that
 * would authorise work (accept) must clear a confidence bar; when an accept-supporting
 * signal lands in the grey band we abstain with `unavailable` so the real Router decides,
 * instead of auto-accepting on a coin flip.
 *
 * Text fields the decision model cannot produce (title/scope/worktree_name/intent_evidence)
 * are left to the generative materialisation stage; this module only reports whether that
 * stage is required.
 */
import type { AdmissionDirection, Rule, RuleAssessment } from './policy.js'
import type { SystemOneAnswer, SystemOneQuestion } from './systemone.js'
import { choiceOf, choiceProbability, noulProbability, SYSTEMONE_MAX_QUESTIONS } from './systemone.js'

export interface GateThresholds {
  /** P(yes) strictly above this marks a rule as matched. */
  matchThreshold: number
  /** Below this a P(yes) is a confident no. */
  abstainLow: number
  /** Above this a P(yes) is a confident yes; anything between the band is undecided. */
  abstainHigh: number
  /** Minimum margin for derived choice confidence before falling back to `undetermined`. */
  minChoiceConfidence: number
}

export const DEFAULT_GATE_THRESHOLDS: Readonly<GateThresholds> = {
  matchThreshold: 0.5,
  abstainLow: 0.35,
  abstainHigh: 0.65,
  minChoiceConfidence: 0.2,
}

export const TARGET_BASIS_OPTIONS = ['specified', 'existing-standard', 'undetermined'] as const

/**
 * Confidence used when a choice answer carries no probability table at all: the service
 * still returned a definitive `choice`, so treat it as decisive rather than undetermined.
 * A table that exists but omits the reported choice is malformed and scores 0 instead.
 */
const SUMMARY_ONLY_CONFIDENCE = 1
const MALFORMED_CHOICE_CONFIDENCE = 0

/** Question ids are positional so they can never collide with a user-chosen rule id. */
const DIR_IMPLEMENTATION = 'dir_implementation'
const DIR_TARGET = 'dir_target'
const DIR_DESIGN_DECISION = 'dir_design_decision'
const RESERVED_IDS = [DIR_IMPLEMENTATION, DIR_TARGET, DIR_DESIGN_DECISION] as const

export interface GatePlan {
  questions: Record<string, SystemOneQuestion>
  /** Positional question id -> rule id, in the order the questions were emitted. */
  ruleIds: string[]
  /** Rules that did not fit inside the per-request question budget and were NOT evaluated. */
  skippedRuleIds: string[]
}

export class GatePlanningError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'GatePlanningError'
  }
}

function ruleQuestionId(index: number): string {
  return `rule_${index}`
}

/**
 * Builds the SystemOne question set for one candidate.
 *
 * Three direction questions are always reserved (implementation intent, target basis,
 * design-decision required). Remaining budget carries one `noul` per enabled rule.
 * A rule that exceeds the budget is reported in `skippedRuleIds` rather than silently
 * dropped, because `assessmentOutcome` demands exactly one judgement per enabled rule.
 */
export function planGateQuestions(rules: readonly Rule[], maxQuestions: number = SYSTEMONE_MAX_QUESTIONS): GatePlan {
  const enabled = rules.filter(rule => rule.enabled)
  const budget = Math.max(1, Math.min(maxQuestions, SYSTEMONE_MAX_QUESTIONS))

  if (enabled.length + RESERVED_IDS.length > budget && enabled.length > 0 && budget <= RESERVED_IDS.length) {
    throw new GatePlanningError(`Question budget ${budget} leaves no room for rule questions`)
  }

  const ruleCapacity = Math.max(0, budget - RESERVED_IDS.length)
  const evaluated = enabled.slice(0, ruleCapacity)
  const skippedRuleIds = enabled.slice(ruleCapacity).map(rule => rule.id)

  const questions: Record<string, SystemOneQuestion> = {}
  const ruleIds: string[] = []

  evaluated.forEach((rule, index) => {
    const id = ruleQuestionId(index)
    ruleIds.push(rule.id)
    questions[id] = {
      type: 'noul',
      instructions: `Does this incoming message qualify as work under this policy rule? Rule: ${rule.instruction}`,
      criteria: {
        true: 'The message explicitly asks for this kind of work, and the rule scope clearly covers it.',
        false: 'The message does not ask for this work, is out of the rule scope, or the evidence is too weak to act on.',
      },
    }
  })

  questions[DIR_IMPLEMENTATION] = {
    type: 'noul',
    instructions: 'Does the requester actually want a code or content change made in the repository, rather than asking a question, discussing, or merely informing?',
    criteria: {
      true: 'An implementation change is explicitly requested or unambiguously implied.',
      false: 'This is a question, discussion, status report, or the desired change target is not an implementation action.',
    },
  }
  questions[DIR_TARGET] = {
    type: 'choice',
    instructions: 'How well is the intended change target established?',
    criteria: {
      specified: 'The requester states the exact file, component, copy, or behaviour to change.',
      'existing-standard': 'No explicit target, but an objectively established existing standard or correct state exists to restore.',
      undetermined: 'The target is a product, design, or direction decision that is not yet settled, or a human choice is required.',
    },
  }
  questions[DIR_DESIGN_DECISION] = {
    type: 'noul',
    instructions: 'Does acting on this message still require a product or design decision that a human must make first?',
    criteria: {
      true: 'Completing the work requires choosing between product behaviour, UX, API contract, or other design alternatives.',
      false: 'No product or design decision is needed; the correct outcome is already determined.',
    },
  }

  return { questions, ruleIds, skippedRuleIds }
}

export interface GateJudgement {
  rule_assessments: RuleAssessment[]
  direction: AdmissionDirection
  decision: 'accept' | 'ignore' | 'unavailable'
  reason: string
  /** True when an accept-supporting signal was too close to call and we handed back. */
  abstained: boolean
  /** True when the caller must run the generative stage to fill title/scope/worktree_name. */
  needsMaterialization: boolean
  /** Rule ids that matched with confidence, in plan order. */
  matchedRuleIds: string[]
  signals: Record<string, number>
}

function fmt(value: number | undefined): string {
  return value === undefined ? 'n/a' : value.toFixed(2)
}

function inGreyBand(value: number | undefined, thresholds: GateThresholds): boolean {
  return value !== undefined && value > thresholds.abstainLow && value < thresholds.abstainHigh
}

/**
 * Folds SystemOne answers into an Assessment skeleton.
 *
 * Contract expectations match `assessmentOutcome`: exactly one RuleAssessment per rule in
 * `plan.ruleIds`, a fully-populated `AdmissionDirection`, and a decision the deterministic
 * gate can re-derive. Missing answers are treated as an abstention, never as a yes.
 */
export function judgeGate(
  plan: GatePlan,
  answers: Record<string, SystemOneAnswer>,
  thresholds: GateThresholds = DEFAULT_GATE_THRESHOLDS,
  strength: 'explicit' | 'inferred' = 'inferred',
): GateJudgement {
  const signals: Record<string, number> = {}
  const rule_assessments: RuleAssessment[] = []
  const matchedRuleIds: string[] = []
  const greyRuleIds: string[] = []

  plan.ruleIds.forEach((ruleId, index) => {
    const probability = noulProbability(answers[ruleQuestionId(index)])
    if (probability !== undefined) signals[`rule:${ruleId}`] = probability
    if (inGreyBand(probability, thresholds)) greyRuleIds.push(ruleId)
    const matched = probability !== undefined && probability > thresholds.matchThreshold
    if (matched) matchedRuleIds.push(ruleId)
    rule_assessments.push({
      rule_id: ruleId,
      matched,
      reason: probability === undefined
        ? 'Decision model returned no answer for this rule'
        : `P(match)=${fmt(probability)}`,
    })
  })

  const implementationP = noulProbability(answers[DIR_IMPLEMENTATION])
  const designP = noulProbability(answers[DIR_DESIGN_DECISION])
  if (implementationP !== undefined) signals.implementation_requested = implementationP
  if (designP !== undefined) signals.requires_design_decision = designP

  const targetAnswer = answers[DIR_TARGET]
  const rawTarget = choiceOf(targetAnswer)
  const targetConfidence = rawTarget === undefined
    ? undefined
    : targetAnswer && targetAnswer.type === 'choice' && targetAnswer.probabilities
      ? choiceProbability(targetAnswer, rawTarget) ?? MALFORMED_CHOICE_CONFIDENCE
      : SUMMARY_ONLY_CONFIDENCE
  /**
   * A `specified` target is what authorises acting without a human, so it must clear the
   * accept bar. `existing-standard` and `undetermined` only need to be distinguishable.
   */
  const targetBar = rawTarget === 'specified' ? thresholds.abstainHigh : thresholds.minChoiceConfidence
  const targetBasis: AdmissionDirection['target_basis'] =
    rawTarget !== undefined
    && TARGET_BASIS_OPTIONS.includes(rawTarget as AdmissionDirection['target_basis'])
    && targetConfidence !== undefined
    && targetConfidence >= targetBar
      ? (rawTarget as AdmissionDirection['target_basis'])
      : 'undetermined'
  if (targetConfidence !== undefined) signals.target_basis_confidence = targetConfidence
  if (rawTarget !== undefined) signals.target_basis_raw_confidence = targetConfidence ?? 0

  const implementationRequested = implementationP !== undefined && implementationP > thresholds.matchThreshold
  const requiresDesignDecision = designP !== undefined && designP > thresholds.matchThreshold

  const direction: AdmissionDirection = {
    implementation_requested: implementationRequested,
    target_basis: targetBasis,
    requires_design_decision: requiresDesignDecision,
    evidence: `implementation P(yes)=${fmt(implementationP)}; target_basis=${targetBasis} (conf ${fmt(targetConfidence)}); design-decision P(yes)=${fmt(designP)}`,
  }

  const directionAllowed = implementationRequested && targetBasis !== 'undetermined' && !requiresDesignDecision

  // No rule matched: nothing to hand to a worker, and ignoring is always safe.
  if (!matchedRuleIds.length) {
    const undecided = greyRuleIds.length > 0
    return {
      rule_assessments,
      direction,
      decision: undecided ? 'unavailable' : 'ignore',
      reason: undecided
        ? `No rule cleared the match threshold, but ${greyRuleIds.join(', ')} is undecided`
        : 'No enabled rule matched',
      abstained: undecided,
      needsMaterialization: false,
      matchedRuleIds,
      signals,
    }
  }

  // A rule matched, but the direction gate blocks acting on it. Distinguish a confident
  // "no" from an undecided one: a direction signal sitting inside the grey band means the
  // model could not tell, which is a hand-back, not a decision to ignore.
  if (!directionAllowed) {
    const directionUndecided = inGreyBand(implementationP, thresholds)
      || inGreyBand(designP, thresholds)
      || (targetConfidence !== undefined && targetConfidence < thresholds.abstainHigh)
    if (directionUndecided) {
      return {
        rule_assessments,
        direction,
        decision: 'unavailable',
        reason: `Rule ${matchedRuleIds.join(', ')} matched but direction is undecided (${direction.evidence})`,
        abstained: true,
        needsMaterialization: false,
        matchedRuleIds,
        signals,
      }
    }
    return {
      rule_assessments,
      direction,
      decision: 'ignore',
      reason: `Rule ${matchedRuleIds.join(', ')} matched but direction is not actionable (${direction.evidence})`,
      abstained: false,
      needsMaterialization: false,
      matchedRuleIds,
      signals,
    }
  }

  // Every accept-supporting signal must be confident. A matched rule sitting inside the grey
  // band means we would be creating a worktree on a near-coin-flip.
  const needAbstain = greyRuleIds.length > 0
    || inGreyBand(implementationP, thresholds)
    || inGreyBand(designP, thresholds)
    || (direction.target_basis === 'existing-standard' && targetConfidence !== undefined && targetConfidence < thresholds.abstainHigh)

  if (needAbstain) {
    return {
      rule_assessments,
      direction,
      decision: 'unavailable',
      reason: `Accept-supporting judgement is undecided (${greyRuleIds.length ? `rules ${greyRuleIds.join(', ')}; ` : ''}${direction.evidence})`,
      abstained: true,
      needsMaterialization: false,
      matchedRuleIds,
      signals,
    }
  }

  return {
    rule_assessments,
    direction,
    decision: 'accept',
    reason: `Rule ${matchedRuleIds.join(', ')} matched with confidence (${direction.evidence})`,
    abstained: false,
    needsMaterialization: true,
    matchedRuleIds,
    signals,
  }
}

export interface MaterializationHints {
  title: string
  scope: string
  worktree_name: string
  intent_evidence: string
  acknowledgement?: string
}

/**
 * Deterministic fallback materialisation, used when the generative stage is unavailable.
 * Keeps the accept path alive without inventing product scope, and yields a worktree name
 * that satisfies the strict kebab-case contract.
 *
 * The title is taken from the request itself rather than from the rule id: a ticket titled
 * "copy" tells a human nothing, while the first meaningful line of the original request does.
 */
export function fallbackMaterialization(judgement: GateJudgement, cardText: string): MaterializationHints {
  const requestText = cardText.replace(/\s+/g, ' ').trim()
  const matched = judgement.matchedRuleIds.join(', ')

  const titleSource = requestText || `Work matched by rule ${matched || 'unknown'}`
  const title = (titleSource.length <= 160 ? titleSource : `${titleSource.slice(0, 157)}…`) || 'Untitled work'

  const slugSource = `${judgement.matchedRuleIds[0] ?? 'work'} ${requestText.slice(0, 40)}`
  const words = slugSource
    .toLowerCase()
    .replace(/[^a-z0-9\s-]+/g, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .filter((word, index, list) => list.indexOf(word) === index)
    .slice(0, 3)
  const worktree_name = (words.join('-').slice(0, 32).replace(/^-+|-+$/g, '') || 'agent-work')
    .replace(/^[^a-z]+/, '')

  return {
    title,
    scope: `Apply the minimal change implied by the original request. Matched rules: ${matched || 'none'}. Request: ${requestText.slice(0, 300)}`.slice(0, 1500),
    worktree_name: worktree_name || 'agent-work',
    intent_evidence: (requestText ? `${requestText.slice(0, 400)} — ` : '') + judgement.direction.evidence.slice(0, 300),
  }
}
