import { describe, expect, it } from 'vitest'
import {
  PromptCanaryManager,
  Prompts,
  Store,
  buildImproverPrompts,
  parseEvoCandidate,
  repairJsonStrings,
  staticCheckCandidate,
  verifyCandidateReview,
} from '../src/index.js'

describe('Phase 4A: Surgical RSI Primitives, StaticCheck, CandidateReview & Canary Rollout', () => {
  it('builds INV/DOM improver prompts and repairs unescaped newlines/quotes in LLM JSON output', () => {
    const baseText = 'Follow {{mandate}} strictly and report {version} with verified test evidence.'
    const built = buildImproverPrompts({
      kind: 'prompt',
      name: 'delivery',
      currentContent: baseText,
      findingTitle: 'Workers marked ready before running tests',
      findingSummary: 'Two tickets closed without running unit tests.',
      evidence: [{ runId: 'ticket-101', stage: 'verify', summary: 'Skipped vitest run' }],
      experiences: ['Always verify exitCode === 0 before submit_gate_result(pass)'],
    })
    expect(built.system).toContain('最小不变量修补')
    expect(built.user).toContain('ticket-101')

    // Raw LLM output with markdown fence, literal newlines, and unescaped inner quotes inside `content`
    const brokenRaw = [
      '```json',
      '{',
      '  "title": "补充测试退出码门禁约束",',
      '  "rationale": "防止未跑测试即提交 ready",',
      '  "content": "Follow {{mandate}} strictly and report {version} with verified test evidence.\nAlways verify \"exitCode === 0\" before closing.",',
      '  "review": {',
      '    "problem": "未校验测试退出码",',
      '    "reason": "补齐最小验证约束",',
      '    "changes": [',
      '      {',
      '        "title": "增加退出码硬校验",',
      '        "reason": "对应失败样本 ticket-101",',
      '        "before": "with verified test evidence.",',
      '        "after": "with verified test evidence.\\nAlways verify \\"exitCode === 0\\" before closing.",',
      '        "sourceRunIds": ["ticket-101", "forged-run-999"]',
      '      },',
      '      {',
      '        "title": "伪造摘录项",',
      '        "reason": "原文根本不存在这段话",',
      '        "before": "NON_EXISTENT_SNIPPET",',
      '        "after": "Always verify",',
      '        "sourceRunIds": ["ticket-101"]',
      '      }',
      '    ]',
      '  }',
      '}',
      '```',
    ].join('\n')

    const repaired = repairJsonStrings(brokenRaw.replace(/^```json\n|\n```$/g, ''))
    expect(() => JSON.parse(repaired)).not.toThrow()

    const candidate = parseEvoCandidate(brokenRaw)
    expect(candidate.title).toBe('补充测试退出码门禁约束')
    expect(candidate.content).toContain('Follow {{mandate}} strictly')
    expect(candidate.content).toContain('Always verify "exitCode === 0" before closing.')

    // Verify CandidateReview strips forged excerpts and foreign sourceRunIds
    const cleanReview = verifyCandidateReview(candidate, baseText, [{ runId: 'ticket-101', summary: 'Skipped vitest' }])
    expect(cleanReview).toBeDefined()
    expect(cleanReview!.changes).toHaveLength(1)
    expect(cleanReview!.changes[0]!.title).toBe('增加退出码硬校验')
    expect(cleanReview!.changes[0]!.sourceRunIds).toEqual(['ticket-101'])
  })

  it('enforces StaticCheck against empty, identical, >2/3 truncated stubs, and dropped {{var}}/{var} placeholders', () => {
    const longBase = [
      'You are the Super Agent delivery verifier for {{workspace}} running policy {version}.',
      '1. Always inspect git diff and run unit tests before calling submit_gate_result.',
      '2. Never mark a ticket ready while any background verification job is still running.',
      '3. Keep IM updates concise and include exact command exit codes in structured summaries.',
    ].join('\n')

    expect(staticCheckCandidate(longBase, '').ok).toBe(false)
    expect(staticCheckCandidate(longBase, longBase).ok).toBe(false)
    expect(staticCheckCandidate(longBase, longBase, { allowIdentical: true }).ok).toBe(true)

    // >2/3 shrinkage stub must be blocked
    const truncatedStub = 'Keep {{workspace}} and {version} short.'
    const shrinkCheck = staticCheckCandidate(longBase, truncatedStub)
    expect(shrinkCheck.ok).toBe(false)
    expect(shrinkCheck.error).toContain('shrunk by more than 2/3')

    // Missing {{workspace}} or {version} placeholder must be blocked
    const droppedPlaceholder = longBase.replace('{{workspace}}', 'the repo') + '\n4. Check lint.'
    const phCheck = staticCheckCandidate(longBase, droppedPlaceholder)
    expect(phCheck.ok).toBe(false)
    expect(phCheck.error).toContain('{{workspace}}')

    // Minimal invariant patch preserving structure and placeholders passes
    const validPatch = longBase + '\n4. Require exitCode === 0 on test commands before passing verify.'
    expect(staticCheckCandidate(longBase, validPatch)).toEqual({ ok: true })
  })

  it('supports deterministic Prompt Canary 50% bucketing, Prompts.save watchdog StaticCheck, promote, and instant rollback', () => {
    const store = new Store(':memory:')
    try {
      const prompts = new Prompts(store)
      const canaryMgr = new PromptCanaryManager(store, prompts)

      // Seed a >200-char baseline with placeholder so StaticCheck exercises shrinkage + placeholder checks via Prompts.save
      const baseCfg = {
        ...prompts.current().config,
        delivery: [
          'Verify all changes for {{ticket_id}} under policy {version} before calling superagent_worker_report(state="ready").',
          'Never mark work ready while background verification jobs are still pending or failing.',
          'Always attach concise verification evidence so reviewers can audit outcomes deterministically.',
        ].join(' '),
      }
      const baseVer = prompts.save(baseCfg, prompts.current().revision, 'panel')

      // Automated 'watchdog' update that drops {{ticket_id}} MUST be blocked by Prompts.save StaticCheck!
      expect(() => prompts.save({
        ...baseCfg,
        delivery: baseCfg.delivery.replace('{{ticket_id}}', 'the ticket') + ' Extra rule.',
      }, baseVer.revision, 'watchdog')).toThrow(/StaticCheck/)

      // Start 50% Canary with a valid minimal invariant improvement
      const candCfg = {
        ...baseCfg,
        delivery: baseCfg.delivery + ' Require explicit exitCode === 0 in verify stage.',
      }
      const canary = canaryMgr.startCanary(candCfg, 50)
      expect(canary.baselineRevision).toBe(baseVer.revision)
      expect(canary.candidateRevision).toBe(baseVer.revision + 1)

      // Deterministic pinning across 40 tickets: roughly split between baseline and candidate, idempotent per ticketId
      let candCount = 0
      let baseCount = 0
      for (let i = 0; i < 40; i++) {
        const tid = `ticket-canary-${i}`
        const resolved1 = canaryMgr.resolveForTicket(tid)
        const resolved2 = canaryMgr.resolveForTicket(tid)
        expect(resolved1.delivery).toBe(resolved2.delivery)
        if (resolved1.delivery.includes('Require explicit exitCode === 0')) {
          candCount++
          canaryMgr.recordTicketOutcome(tid, true)
        } else {
          baseCount++
          canaryMgr.recordTicketOutcome(tid, true)
        }
      }
      expect(candCount).toBeGreaterThan(8)
      expect(baseCount).toBeGreaterThan(8)
      const updatedCanary = canaryMgr.getCanary()!
      expect(updatedCanary.stats.candidateCompleted).toBe(candCount)
      expect(updatedCanary.stats.baselineCompleted).toBe(baseCount)

      // Instant rollback restores baseline config and clears canary
      const rolled = canaryMgr.rollback()
      expect(canaryMgr.getCanary()).toBeUndefined()
      expect(prompts.current().revision).toBe(rolled.restoredRevision)
      expect(prompts.current().config.delivery).toBe(baseCfg.delivery)

      // Start another canary and promote it to 100%
      const candCfg2 = {
        ...baseCfg,
        delivery: baseCfg.delivery + ' Always include test file count.',
      }
      canaryMgr.startCanary(candCfg2, 50)
      const promoted = canaryMgr.promote()
      expect(canaryMgr.getCanary()).toBeUndefined()
      expect(prompts.current().revision).toBe(promoted.promotedRevision)
      expect(prompts.current().config.delivery).toContain('Always include test file count.')
    } finally {
      store.close()
    }
  })
})
