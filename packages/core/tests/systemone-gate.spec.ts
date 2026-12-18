import { describe, expect, it } from 'vitest'
import {
  DEFAULT_GATE_THRESHOLDS, GatePlanningError, SystemOneClient, SystemOneError,
  assessmentOutcome, choiceOf, decisionConfidence, fallbackMaterialization, judgeGate,
  noulProbability, planGateQuestions,
  type Rule, type SystemOneAnswer, type SystemOneQuestion,
} from '@superagent/core'

const RULES: Rule[] = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix a typo or wording.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Fix local spacing or alignment.' },
]

function noulAnswer(p: number): SystemOneAnswer {
  return { type: 'noul', noul: p }
}

function choiceAnswer(choice: string, probabilities: Record<string, number>): SystemOneAnswer {
  return { type: 'choice', choice, probabilities, confidence: probabilities[choice] }
}

/** Builds a full answer set for a plan, defaulting every reserved question to a clean deny. */
function answersFor(
  plan: ReturnType<typeof planGateQuestions>,
  overrides: Record<string, SystemOneAnswer> = {},
): Record<string, SystemOneAnswer> {
  const answers: Record<string, SystemOneAnswer> = {
    dir_implementation: noulAnswer(0.9),
    dir_target: choiceAnswer('specified', { specified: 0.9, 'existing-standard': 0.05, undetermined: 0.05 }),
    dir_design_decision: noulAnswer(0.05),
  }
  plan.ruleIds.forEach((id, index) => {
    answers[`rule_${index}`] = noulAnswer(id === 'copy' ? 0.9 : 0.05)
  })
  return { ...answers, ...overrides }
}

describe('planGateQuestions', () => {
  it('emits one noul per enabled rule plus the three direction questions', () => {
    const plan = planGateQuestions(RULES)
    expect(plan.ruleIds).toEqual(['copy', 'visual'])
    expect(Object.keys(plan.questions)).toHaveLength(5)
    expect(plan.questions.rule_0).toMatchObject({ type: 'noul' })
    expect(plan.questions.dir_target).toMatchObject({ type: 'choice' })
    expect(plan.skippedRuleIds).toEqual([])
  })

  it('always attaches criteria to noul questions (the platform rejects a bare noul)', () => {
    const plan = planGateQuestions(RULES)
    for (const question of Object.values(plan.questions)) {
      if (question.type === 'noul') {
        expect(question.criteria).toBeDefined()
        expect(question.criteria.true.length).toBeGreaterThan(0)
        expect(question.criteria.false.length).toBeGreaterThan(0)
      }
    }
  })

  it('ignores disabled rules', () => {
    const plan = planGateQuestions([...RULES, { id: 'off', name: 'Off', enabled: false, instruction: 'x' }])
    expect(plan.ruleIds).toEqual(['copy', 'visual'])
  })

  it('reports rules that did not fit the question budget instead of dropping them silently', () => {
    const many: Rule[] = Array.from({ length: 20 }, (_, i) => ({
      id: `r${i}`, name: `R${i}`, enabled: true, instruction: `rule ${i}`,
    }))
    const plan = planGateQuestions(many, 16)
    expect(plan.ruleIds).toHaveLength(13)
    expect(plan.skippedRuleIds).toHaveLength(7)
    expect(plan.skippedRuleIds[0]).toBe('r13')
  })

  it('throws when the budget cannot even hold the direction questions', () => {
    expect(() => planGateQuestions(RULES, 3)).toThrow(GatePlanningError)
  })
})

describe('judgeGate', () => {
  const plan = planGateQuestions(RULES)

  it('accepts when a rule matches and direction is confidently actionable', () => {
    const judgement = judgeGate(plan, answersFor(plan))
    expect(judgement.decision).toBe('accept')
    expect(judgement.matchedRuleIds).toEqual(['copy'])
    expect(judgement.needsMaterialization).toBe(true)
    expect(judgement.direction).toMatchObject({
      implementation_requested: true,
      target_basis: 'specified',
      requires_design_decision: false,
    })
  })

  it('produces exactly one rule assessment per enabled rule', () => {
    const judgement = judgeGate(plan, answersFor(plan))
    expect(judgement.rule_assessments.map(r => r.rule_id)).toEqual(['copy', 'visual'])
  })

  it('ignores when no rule clears the threshold', () => {
    const judgement = judgeGate(plan, answersFor(plan, {
      rule_0: noulAnswer(0.05),
      rule_1: noulAnswer(0.05),
    }))
    expect(judgement.decision).toBe('ignore')
    expect(judgement.abstained).toBe(false)
  })

  it('abstains when a rule lands in the grey band rather than accepting on a coin flip', () => {
    const judgement = judgeGate(plan, answersFor(plan, { rule_0: noulAnswer(0.55) }))
    expect(judgement.decision).toBe('unavailable')
    expect(judgement.abstained).toBe(true)
    expect(judgement.matchedRuleIds).toEqual(['copy'])
  })

  it('abstains when a matched rule is confident but implementation intent is undecided', () => {
    const judgement = judgeGate(plan, answersFor(plan, { dir_implementation: noulAnswer(0.5) }))
    expect(judgement.decision).toBe('unavailable')
    expect(judgement.abstained).toBe(true)
  })

  it('ignores when a design decision is still required', () => {
    const judgement = judgeGate(plan, answersFor(plan, { dir_design_decision: noulAnswer(0.9) }))
    expect(judgement.decision).toBe('ignore')
    expect(judgement.abstained).toBe(false)
    expect(judgement.direction.requires_design_decision).toBe(true)
  })

  it('treats an undetermined target as not actionable', () => {
    const judgement = judgeGate(plan, answersFor(plan, {
      dir_target: choiceAnswer('undetermined', { specified: 0.1, 'existing-standard': 0.1, undetermined: 0.8 }),
    }))
    expect(judgement.decision).toBe('ignore')
    expect(judgement.direction.target_basis).toBe('undetermined')
  })

  it('downgrades a low-confidence target choice to undetermined', () => {
    const judgement = judgeGate(plan, answersFor(plan, {
      dir_target: choiceAnswer('specified', { specified: 0.4, 'existing-standard': 0.35, undetermined: 0.25 }),
    }))
    expect(judgement.direction.target_basis).toBe('undetermined')
  })

  it('treats a missing answer as a denial, never as a yes', () => {
    const judgement = judgeGate(plan, {})
    expect(judgement.decision).toBe('ignore')
    expect(judgement.rule_assessments.every(r => !r.matched)).toBe(true)
  })

  it('produces an assessment the deterministic gate accepts', () => {
    const judgement = judgeGate(plan, answersFor(plan))
    const outcome = assessmentOutcome(
      {
        decision: judgement.decision,
        rule_assessments: judgement.rule_assessments,
        direction: judgement.direction,
        title: 'Fix typo',
        scope: 'Fix the typo in the header.',
        worktree_name: 'copy-fix',
        intent_evidence: judgement.direction.evidence,
        reason: judgement.reason,
      },
      { policy: { rules: RULES, sources: {} }, eval: { mode: 'auto' } as never },
      'inferred',
      RULES,
    )
    expect(outcome.kind).toBe('accept')
  })

  it('honours custom thresholds', () => {
    const strict = { ...DEFAULT_GATE_THRESHOLDS, matchThreshold: 0.9 }
    const judgement = judgeGate(plan, answersFor(plan, { rule_0: noulAnswer(0.8) }), strict)
    expect(judgement.matchedRuleIds).toEqual([])
  })

  it('keeps reason short enough for the assessment contract', () => {
    const judgement = judgeGate(plan, answersFor(plan))
    expect(judgement.reason.length).toBeLessThanOrEqual(500)
  })
})

describe('fallbackMaterialization', () => {
  it('produces a worktree name that satisfies the kebab-case contract', () => {
    const plan = planGateQuestions(RULES)
    const judgement = judgeGate(plan, answersFor(plan))
    const hints = fallbackMaterialization(judgement, 'Please fix the typo in the title 标题')
    expect(hints.worktree_name).toMatch(/^[a-z]+(?:-[a-z0-9]+){0,3}$/)
    expect(hints.worktree_name.length).toBeLessThanOrEqual(32)
    expect(hints.title.length).toBeLessThanOrEqual(160)
    expect(hints.intent_evidence.length).toBeLessThanOrEqual(700)
  })
})

describe('SystemOne answer helpers', () => {
  it('reads noul probabilities and clamps out-of-range values', () => {
    expect(noulProbability({ type: 'noul', noul: 0.7 })).toBe(0.7)
    expect(noulProbability({ type: 'noul', noul: 1.4 })).toBe(1)
    expect(noulProbability(undefined)).toBeUndefined()
    expect(noulProbability({ type: 'choice', choice: 'a', probabilities: { a: 1 } })).toBeUndefined()
  })

  it('reads the winning choice', () => {
    expect(choiceOf({ type: 'choice', choice: 'specified', probabilities: { specified: 1 } })).toBe('specified')
    expect(choiceOf(undefined)).toBeUndefined()
  })

  it('derives confidence from margin when the service omits it', () => {
    expect(decisionConfidence({ type: 'choice', choice: 'a', probabilities: { a: 0.8, b: 0.2 } })).toBeCloseTo(0.6)
    expect(decisionConfidence({ type: 'noul', noul: 0.5 })).toBe(0)
    expect(decisionConfidence({ type: 'noul', noul: 1 })).toBe(1)
  })
})

describe('SystemOneClient', () => {
  const questions: Record<string, SystemOneQuestion> = {
    is_copy: { type: 'noul', instructions: 'Is this a copy fix?', criteria: { true: 'yes', false: 'no' } },
  }

  it('posts the documented request shape and parses answers', async () => {
    let seen: { url: string; body: unknown; auth?: string } | undefined
    const fetchImpl = (async (url: string, init: RequestInit) => {
      seen = {
        url,
        body: JSON.parse(String(init.body)),
        auth: (init.headers as Record<string, string>).authorization,
      }
      return new Response(JSON.stringify({
        model: 'intern-decision-4b',
        answers: { is_copy: { type: 'noul', noul: 0.92 } },
        usage: { input_tokens: 42 },
      }), { status: 200 })
    }) as unknown as typeof fetch

    const client = new SystemOneClient({ endpoint: 'https://example.test/v1/systemone', apiKey: 'sk-test', fetchImpl })
    const response = await client.decide('please fix a typo', questions)

    expect(seen?.url).toBe('https://example.test/v1/systemone')
    expect(seen?.auth).toBe('Bearer sk-test')
    expect(seen?.body).toMatchObject({ model: 'intern-decision-4b', state: 'please fix a typo' })
    expect(response.answers.is_copy).toMatchObject({ noul: 0.92 })
  })

  it('raises a typed error with the status on HTTP failure', async () => {
    const fetchImpl = (async () => new Response('{"detail":"bad noul"}', { status: 400 })) as unknown as typeof fetch
    const client = new SystemOneClient({ endpoint: 'https://example.test/v1/systemone', apiKey: 'k', fetchImpl })
    await expect(client.decide('x', questions)).rejects.toMatchObject({ name: 'SystemOneError', status: 400 })
  })

  it('rejects oversized state instead of letting the backend truncate it', async () => {
    const client = new SystemOneClient({ endpoint: 'https://example.test/v1/systemone', apiKey: 'k', fetchImpl: fetch })
    await expect(client.decide('x'.repeat(9000), questions)).rejects.toBeInstanceOf(SystemOneError)
  })

  it('rejects an empty question set', async () => {
    const client = new SystemOneClient({ endpoint: 'https://example.test/v1/systemone', apiKey: 'k', fetchImpl: fetch })
    await expect(client.decide('x', {})).rejects.toBeInstanceOf(SystemOneError)
  })

  it('rejects a response without answers', async () => {
    const fetchImpl = (async () => new Response('{"model":"m"}', { status: 200 })) as unknown as typeof fetch
    const client = new SystemOneClient({ endpoint: 'https://example.test/v1/systemone', apiKey: 'k', fetchImpl })
    await expect(client.decide('x', questions)).rejects.toBeInstanceOf(SystemOneError)
  })
})
