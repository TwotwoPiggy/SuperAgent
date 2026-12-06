import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  CODING_STAGE_PIPELINE,
  SINGLE_STAGE_SPEC,
  applyGateDecision,
  applyPlatformQueryFilters,
  computeCatalogContextInjection,
  fitStructuredToolResult,
} from '@superagent/core'

describe('@superagent/core Phase 2 gates, binary-search tool fitter & SHA-256 catalog dedup', () => {
  it('validates 4-state submit_gate_result contract, requires actionRequired on human, and guards rework bounds', () => {
    // Missing actionRequired on decision="human" must fail validation
    expect(() => applyGateDecision(
      { decision: 'human', reason: 'Need product choice' },
      SINGLE_STAGE_SPEC,
      { reworkCount: 0, maxReworks: 2 },
    )).toThrow(/actionRequired/)

    const humanOk = applyGateDecision(
      { decision: 'human', reason: 'Ambiguous auth spec', actionRequired: 'Should OAuth callback use /v1 or /v2?' },
      SINGLE_STAGE_SPEC,
      { reworkCount: 0, maxReworks: 2 },
    )
    expect(humanOk.action).toEqual({
      kind: 'human',
      reason: 'Ambiguous auth spec',
      actionRequired: 'Should OAuth callback use /v1 or /v2?',
    })

    // Rework on stage with no rejectTo degrades cleanly to terminal fail
    const badRework = applyGateDecision(
      { decision: 'rework', reason: 'Broken', findings: [{ title: 'Bug' }] },
      CODING_STAGE_PIPELINE.implement,
      { reworkCount: 0, maxReworks: 2 },
    )
    expect(badRework.action.kind).toBe('fail')

    // Valid rework from review -> implement
    const validRework = applyGateDecision(
      { decision: 'rework', reason: 'Missing null check', findings: [{ title: 'Null deref', file: 'src/a.ts' }] },
      CODING_STAGE_PIPELINE.review,
      { reworkCount: 0, maxReworks: 2 },
    )
    expect(validRework.action).toEqual({
      kind: 'rework',
      targetStage: 'implement',
      reason: 'Missing null check',
      findings: [{ title: 'Null deref', severity: 'medium', file: 'src/a.ts' }],
      reworkCount: 1,
    })

    // Exceeding maxReworks degrades to fail (no infinite ping-pong)
    const exhaustedRework = applyGateDecision(
      { decision: 'rework', reason: 'Still broken' },
      CODING_STAGE_PIPELINE.verify,
      { reworkCount: 2, maxReworks: 2 },
    )
    expect(exhaustedRework.action.kind).toBe('fail')
  })

  it('fits oversized JSON lists via binary search keeping leading items 100% intact and supports fields/ids projection', () => {
    const items = Array.from({ length: 120 }, (_, i) => ({
      id: `rule-${i}`,
      name: `Rule #${i}`,
      instruction: `Detailed domain rule body ${'X'.repeat(240)} for item ${i}`,
      enabled: true,
    }))
    const payload = { items, next_offset: null }

    const fitted = fitStructuredToolResult('superagent_read', payload, 4096)
    expect(fitted.fitted).toBe(true)
    expect(Buffer.byteLength(fitted.text, 'utf8')).toBeLessThanOrEqual(4096)
    expect(fitted.kept).toBeGreaterThan(0)
    expect(fitted.kept).toBeLessThan(120)

    const decoded = JSON.parse(fitted.text) as { notice: string; result: { items: typeof items } }
    expect(decoded.notice).toContain('fields')
    expect(decoded.notice).toContain('ids')
    expect(decoded.result.items).toHaveLength(fitted.kept!)
    // Every retained element is 100% intact (never truncated mid-string)
    for (let i = 0; i < decoded.result.items.length; i++) {
      expect(decoded.result.items[i]).toEqual(items[i])
    }

    // Platform `ids` + `fields` query filters retrieve omitted items cleanly
    const filtered = applyPlatformQueryFilters(payload, {
      ids: ['rule-95', 'rule-119'],
      fields: ['id', 'name'],
    })
    expect(filtered.items).toEqual([
      { id: 'rule-95', name: 'Rule #95' },
      { id: 'rule-119', name: 'Rule #119' },
    ])
  })

  it('deduplicates unchanged workspace catalog via SHA-256 and spills >32KiB catalogs to JSONL', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-cat-'))
    try {
      const first = computeCatalogContextInjection({
        ticketId: 'tk-1',
        directory: dir,
        workspaces: [{ id: 'app', path: '/repo/app' }],
        rules: [{ id: 'copy', instruction: 'Fix typos' }],
      })
      expect(first.skippedUnchanged).toBe(false)
      expect(first.promptFragment).toContain('Authoritative Workspace & Policy Catalog')

      // Continuation turn with identical hash injects 0 bytes
      const second = computeCatalogContextInjection({
        ticketId: 'tk-1',
        directory: dir,
        workspaces: [{ id: 'app', path: '/repo/app' }],
        rules: [{ id: 'copy', instruction: 'Fix typos' }],
        confirmedHash: first.nextHash,
      })
      expect(second.skippedUnchanged).toBe(true)
      expect(second.promptFragment).toBe('')

      // Oversized (>32 KiB) catalog spills to `.superagent/context/workspace-catalog.jsonl`
      const hugeWorkspaces = Array.from({ length: 220 }, (_, idx) => ({
        id: `ws-${idx}`,
        path: `/workspaces/monorepo-service-${idx}-${'a'.repeat(160)}`,
      }))
      const spilled = computeCatalogContextInjection({
        ticketId: 'tk-huge',
        directory: dir,
        workspaces: hugeWorkspaces,
        rules: [],
      })
      expect(spilled.nextHash.startsWith('file:')).toBe(true)
      expect(spilled.spilledFilePath).toBeTruthy()
      expect(existsSync(spilled.spilledFilePath!)).toBe(true)
      const jsonlLines = readFileSync(spilled.spilledFilePath!, 'utf8').trim().split('\n')
      expect(jsonlLines).toHaveLength(220)
      expect(JSON.parse(jsonlLines[0]!)).toMatchObject({ kind: 'workspace', id: 'ws-0' })

      // Subsequent turn with `file:<hash>` also skips duplicate prompt injection
      const spilledAgain = computeCatalogContextInjection({
        ticketId: 'tk-huge',
        directory: dir,
        workspaces: hugeWorkspaces,
        rules: [],
        confirmedHash: spilled.nextHash,
      })
      expect(spilledAgain.skippedUnchanged).toBe(true)
      expect(spilledAgain.promptFragment).toBe('')
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
