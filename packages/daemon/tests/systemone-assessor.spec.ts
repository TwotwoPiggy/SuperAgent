import { describe, expect, it } from 'vitest'
import { assessmentOutcome, type Rule, type SystemOneAnswer } from '@superagent/core'
import { SystemOneAssessor, compactCard } from '@superagent/daemon'
import { AssessmentSchema } from '@superagent/daemon'

const RULES: Rule[] = [
  { id: 'copy', name: 'Copy fixes', enabled: true, instruction: 'Fix a typo or wording.' },
  { id: 'visual', name: 'Visual fixes', enabled: true, instruction: 'Fix local spacing.' },
]

const CARD = {
  eval_id: 'eval-1',
  strength: 'inferred',
  policy_version: 'v1',
  trigger: { id: 't1', actor: 'alice', human: true, at: '2026-01-01T00:00:00Z', text: 'please fix the typo in the header' },
  related_tickets: [],
  tickets_total: 0,
}

const SETTINGS = { eval: { mode: 'auto' } }

function answersFor(state: 'accept' | 'ignore' | 'grey'): Record<string, SystemOneAnswer> {
  const ruleProb = state === 'accept' ? 0.95 : state === 'grey' ? 0.55 : 0.03
  return {
    rule_0: { type: 'noul', noul: ruleProb },
    rule_1: { type: 'noul', noul: 0.03 },
    dir_implementation: { type: 'noul', noul: 0.95 },
    dir_target: { type: 'choice', choice: 'specified', probabilities: { specified: 0.95, 'existing-standard': 0.03, undetermined: 0.02 }, confidence: 0.95 },
    dir_design_decision: { type: 'noul', noul: 0.02 },
  }
}

function fakeFetch(answers: Record<string, SystemOneAnswer>) {
  return (async () => new Response(JSON.stringify({ model: 'intern-decision-4b', answers }), { status: 200 })) as unknown as typeof fetch
}

function makeAssessor(fetchImpl: typeof fetch, overrides: Record<string, unknown> = {}) {
  return new SystemOneAssessor({ endpoint: 'https://example.test/v1/systemone', apiKey: 'sk-test', fetchImpl, ...overrides })
}

describe('SystemOneAssessor', () => {
  it('accepts and fills every generative field on the accept path', async () => {
    const assessor = makeAssessor(fakeFetch(answersFor('accept')))
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('accept')
    expect(assessment.worktree_name).toMatch(/^[a-z]+(?:-[a-z0-9]+){0,3}$/)
    expect(assessment.title.length).toBeGreaterThan(0)
    expect(assessment.intent_evidence).toBeTruthy()
    expect(AssessmentSchema.safeParse(assessment).success).toBe(true)
  })

  it('ignores cheaply without materialising work', async () => {
    const assessor = makeAssessor(fakeFetch(answersFor('ignore')))
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('ignore')
    expect(assessment.worktree_name).toBeUndefined()
  })

  it('abstains on a grey-band rule so the real Router decides', async () => {
    const assessor = makeAssessor(fakeFetch(answersFor('grey')))
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('unavailable')
  })

  it('degrades to unavailable on transport failure instead of throwing', async () => {
    const failing = (async () => new Response('boom', { status: 500 })) as unknown as typeof fetch
    const assessor = makeAssessor(failing)
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('unavailable')
    expect(assessment.reason).toContain('500')
  })

  it('degrades to unavailable on a network throw', async () => {
    const throwing = (async () => { throw new Error('ECONNREFUSED') }) as unknown as typeof fetch
    const assessor = makeAssessor(throwing)
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('unavailable')
    expect(assessment.reason).toContain('ECONNREFUSED')
  })

  it('never asks the decision model about explicit requests', async () => {
    let called = false
    const tracking = (async () => { called = true; return new Response('{}', { status: 200 }) }) as unknown as typeof fetch
    const assessor = makeAssessor(tracking)
    const assessment = await assessor.assess(CARD, { strength: 'explicit' }, RULES, SETTINGS)
    expect(called).toBe(false)
    expect(assessment.decision).toBe('unavailable')
  })

  it('hands back rather than fabricating verdicts when rules exceed the question budget', async () => {
    const many: Rule[] = Array.from({ length: 20 }, (_, i) => ({ id: `r${i}`, name: `R${i}`, enabled: true, instruction: `rule ${i}` }))
    const assessor = makeAssessor(fakeFetch(answersFor('accept')))
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, many, SETTINGS)
    expect(assessment.decision).toBe('unavailable')
    expect(assessment.reason).toContain('r13')
  })

  it('always returns one rule assessment per enabled rule, even when abstaining', async () => {
    const assessor = makeAssessor(fakeFetch(answersFor('grey')))
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.rule_assessments.map(r => r.rule_id).sort()).toEqual(['copy', 'visual'])
  })

  it('produces assessments the deterministic gate can consume', async () => {
    for (const state of ['accept', 'ignore', 'grey'] as const) {
      const assessor = makeAssessor(fakeFetch(answersFor(state)))
      const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
      const outcome = assessmentOutcome(
        assessment,
        { policy: { rules: RULES, sources: {} }, eval: { mode: 'auto' } as never },
        'inferred',
        RULES,
      )
      expect(['accept', 'ignore', 'unavailable']).toContain(outcome.kind)
    }
  })

  it('uses the injected materialiser when one is provided', async () => {
    const assessor = makeAssessor(fakeFetch(answersFor('accept')), {
      materialize: async () => JSON.stringify({
        title: 'Fix header typo',
        scope: 'Correct the misspelling in the page header.',
        worktree_name: 'header-typo',
        intent_evidence: 'user asked to fix the typo in the header',
      }),
    })
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('accept')
    expect(assessment.worktree_name).toBe('header-typo')
  })

  it('falls back to deterministic materialisation when the materialiser misbehaves', async () => {
    const assessor = makeAssessor(fakeFetch(answersFor('accept')), {
      materialize: async () => 'not json at all',
    })
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('accept')
    expect(assessment.worktree_name).toMatch(/^[a-z]+(?:-[a-z0-9]+){0,3}$/)
  })

  it('calls the configured generative model only when materialisation is opted in', async () => {
    const llmCalls: Array<{ url: string; auth?: string; body: unknown }> = []
    const llmFetch = (async (url: string, init: RequestInit) => {
      llmCalls.push({
        url,
        auth: (init.headers as Record<string, string>).authorization,
        body: JSON.parse(String(init.body)),
      })
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify({
              title: 'Fix header typo',
              scope: 'Correct the misspelled word in the page header.',
              worktree_name: 'header-typo',
              intent_evidence: 'The user asked to fix the typo in the header.',
            }),
          },
        }],
      }), { status: 200 })
    }) as unknown as typeof fetch

    const assessor = new SystemOneAssessor({
      endpoint: 'https://example.test/v1/systemone',
      apiKey: 'sk-test',
      fetchImpl: fakeFetch(answersFor('accept')),
      llmFetch,
      settings: {
        eval: {
          model: { provider: 'deepseek', model: 'deepseek-chat', baseUrl: 'https://api.example.test/v1', apiKeyEnv: 'TEST_LLM_KEY' },
          decisionGate: { timeoutSeconds: 15, materializeWithGenerative: true },
        },
      } as never,
    })
    process.env.TEST_LLM_KEY = 'sk-llm-secret'
    try {
      const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
      expect(assessment.decision).toBe('accept')
      expect(assessment.worktree_name).toBe('header-typo')
      expect(llmCalls).toHaveLength(1)
      expect(llmCalls[0]?.url).toBe('https://api.example.test/v1/chat/completions')
      expect(llmCalls[0]?.auth).toBe('Bearer sk-llm-secret')
      expect(llmCalls[0]?.body).toMatchObject({ model: 'deepseek-chat', response_format: { type: 'json_object' } })
    } finally {
      delete process.env.TEST_LLM_KEY
    }
  })

  it('derives fields deterministically by default even when a generative model is available', async () => {
    let llmCalled = false
    const llmFetch = (async () => { llmCalled = true; return new Response('{}', { status: 200 }) }) as unknown as typeof fetch
    const assessor = new SystemOneAssessor({
      endpoint: 'https://example.test/v1/systemone',
      apiKey: 'sk-test',
      fetchImpl: fakeFetch(answersFor('accept')),
      llmFetch,
      settings: { eval: { model: { provider: 'x', model: 'm', apiKeyEnv: 'TEST_LLM_KEY3' }, decisionGate: { timeoutSeconds: 10 } } } as never,
    })
    process.env.TEST_LLM_KEY3 = 'sk-k'
    try {
      const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
      expect(assessment.decision).toBe('accept')
      expect(llmCalled).toBe(false)
      expect(assessment.worktree_name).toMatch(/^[a-z]+(?:-[a-z0-9]+){0,3}$/)
    } finally {
      delete process.env.TEST_LLM_KEY3
    }
  })

  it('skips the generative call entirely when ignoring', async () => {
    let llmCalled = false
    const llmFetch = (async () => { llmCalled = true; return new Response('{}', { status: 200 }) }) as unknown as typeof fetch
    const assessor = new SystemOneAssessor({
      endpoint: 'https://example.test/v1/systemone',
      apiKey: 'sk-test',
      fetchImpl: fakeFetch(answersFor('ignore')),
      llmFetch,
    })
    const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
    expect(assessment.decision).toBe('ignore')
    expect(llmCalled).toBe(false)
  })

  it('still accepts deterministically when the opted-in generative model fails', async () => {
    const llmFetch = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch
    const assessor = new SystemOneAssessor({
      endpoint: 'https://example.test/v1/systemone',
      apiKey: 'sk-test',
      fetchImpl: fakeFetch(answersFor('accept')),
      llmFetch,
      settings: { eval: { model: { provider: 'x', model: 'm', apiKeyEnv: 'TEST_LLM_KEY2' }, decisionGate: { timeoutSeconds: 10, materializeWithGenerative: true } } } as never,
    })
    process.env.TEST_LLM_KEY2 = 'sk-k'
    try {
      const assessment = await assessor.assess(CARD, { strength: 'inferred' }, RULES, SETTINGS)
      expect(assessment.decision).toBe('accept')
      expect(assessment.worktree_name).toMatch(/^[a-z]+(?:-[a-z0-9]+){0,3}$/)
    } finally {
      delete process.env.TEST_LLM_KEY2
    }
  })
})

describe('compactCard', () => {
  it('leaves a small card untouched', () => {
    expect(compactCard(CARD)).toEqual(CARD)
  })

  it('shrinks an oversized card within the decision-model input budget', () => {
    const big = {
      ...CARD,
      trigger: { id: 't1', text: 'x'.repeat(20_000) },
      locality_window: Array.from({ length: 12 }, () => ({ text: 'y'.repeat(4000) })),
      batch: Array.from({ length: 5 }, () => ({ text: 'z'.repeat(4000) })),
    }
    const compacted = compactCard(big)
    expect(JSON.stringify(compacted).length).toBeLessThanOrEqual(8_000)
    expect(compacted.eval_id).toBe('eval-1')
    expect((compacted.trigger as { id: string }).id).toBe('t1')
  })
})
