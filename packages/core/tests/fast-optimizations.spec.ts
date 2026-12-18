import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import {
  BridgesConfigSchema,
  KV,
  PromptCanaryManager,
  Prompts,
  Store,
  aggregateBenchmarkMetrics,
  buildWorkerBridgeGuidance,
  coerceTopLevelJsonArrays,
  computeEquivalentTokens,
  computeWaterFillBudgets,
  countLogicalOpsForToolCall,
  detectEcosystemBridges,
  extractUsageFromOpenAIResponse,
  filterHighSignalLogLines,
  formatCompactPassLine,
  normalizeTerminalOutput,
  parseMaybeJsonArray,
  sliceUtf8Bytes,
  sliceUtf8BytesTail,
  stripAnsi,
  truncateHeadTailWithByteNotice,
  withValidationExample,
} from '../src/index.js'

describe('TASK-01: output-filter utilities', () => {
  it('strips ANSI sequences and resolves carriage returns & line-erase controls', () => {
    const ansi = '\x1B[32mPASS\x1B[0m \x1B]0;title\x07done'
    expect(stripAnsi(ansi)).toBe('PASS done')

    const terminal = [
      'Compiling...\r\x1B[2KCompiled 100%',
      'Step 1\rStep 2\rStep 3',
      'Transient spinner\x1B[2K',
      'Final line\x1B[0K',
    ].join('\n')
    expect(normalizeTerminalOutput(terminal)).toBe([
      'Compiled 100%',
      'Step 3',
      'Final line',
    ].join('\n'))
  })

  it('filters Pino/Bunyan info/debug logs, download progress noise, and excessive blank lines', () => {
    const raw = [
      '{"level":10,"msg":"trace detail"}',
      '{"level":20,"msg":"debug detail"}',
      '{"level":30,"msg":"server listening"}',
      '{"level":"info","msg":"request ok"}',
      'Downloading from central: https://repo.maven.apache.org/foo.jar',
      'npm http fetch GET 200 https://registry.npmjs.org/zod',
      '',
      '',
      '',
      '',
      '{"level":40,"msg":"slow query"}',
      '{"level":50,"msg":"unhandled exception"}',
      '{"level":"fatal","msg":"crash"}',
    ].join('\n')

    const filtered = filterHighSignalLogLines(raw)
    expect(filtered).not.toContain('trace detail')
    expect(filtered).not.toContain('debug detail')
    expect(filtered).not.toContain('server listening')
    expect(filtered).not.toContain('request ok')
    expect(filtered).not.toContain('maven.apache.org')
    expect(filtered).not.toContain('npm http')
    expect(filtered).toContain('slow query')
    expect(filtered).toContain('unhandled exception')
    expect(filtered).toContain('crash')
    expect(filtered).not.toContain('\n\n\n\n')
  })

  it('allocates budgets with water-filling and formats pass lines', () => {
    expect(computeWaterFillBudgets([], 1000)).toEqual([])
    const budgets = computeWaterFillBudgets([100, 200, 1000, 1000], 1200)
    expect(budgets[0]).toBe(100)
    expect(budgets[1]).toBe(200)
    expect(budgets[2]! + budgets[3]!).toBe(900)
    expect(budgets[2]).toBe(450)
    expect(budgets[3]).toBe(450)

    const withFloor = computeWaterFillBudgets([50, 500, 500], 600, 100)
    expect(withFloor[0]).toBe(50)
    expect(withFloor[1]! + withFloor[2]!).toBe(550)

    expect(formatCompactPassLine('vitest', 123.6)).toBe('PASS vitest (124ms)')
  })

  it('slices and head-tail truncates UTF-8 text with CJK and Emoji without ever producing U+FFFD', () => {
    const sample = '你好🚀世界'.repeat(50) // 16 bytes per unit = 800 bytes
    for (let maxBytes = 0; maxBytes <= 180; maxBytes += 3) {
      const head = sliceUtf8Bytes(sample, maxBytes)
      const tail = sliceUtf8BytesTail(sample, maxBytes)
      expect(Buffer.byteLength(head, 'utf8')).toBeLessThanOrEqual(maxBytes)
      expect(Buffer.byteLength(tail, 'utf8')).toBeLessThanOrEqual(maxBytes)
      expect(head.includes('\uFFFD')).toBe(false)
      expect(tail.includes('\uFFFD')).toBe(false)

      const ht = truncateHeadTailWithByteNotice(sample, maxBytes)
      expect(Buffer.byteLength(ht.text, 'utf8')).toBeLessThanOrEqual(maxBytes)
      expect(ht.text.includes('\uFFFD')).toBe(false)
    }

    const fit = truncateHeadTailWithByteNotice(sample, 1000)
    expect(fit).toEqual({ text: sample, truncated: false, originalBytes: 800 })

    const multiline = Array.from({ length: 40 }, (_, i) => `第${i + 1}行🚀测试日志内容`).join('\n')
    const truncated = truncateHeadTailWithByteNotice(multiline, 220, 0.6)
    expect(truncated.truncated).toBe(true)
    expect(truncated.originalBytes).toBe(Buffer.byteLength(multiline, 'utf8'))
    expect(Buffer.byteLength(truncated.text, 'utf8')).toBeLessThanOrEqual(220)
    expect(truncated.text).toContain('truncated')
    expect(truncated.text).toContain('lines')
    expect(truncated.text.includes('\uFFFD')).toBe(false)
  })
})

describe('TASK-01: arg-validation utilities', () => {
  it('parses native arrays, stringified JSON arrays, and rejects invalid inputs with examples', () => {
    expect(withValidationExample('Bad arg.', '["a"]')).toBe('Bad arg. Example: ["a"]')
    expect(parseMaybeJsonArray(['a', 'b'], 'paths')).toEqual(['a', 'b'])
    expect(parseMaybeJsonArray(' ["a", "b"] ', 'paths')).toEqual(['a', 'b'])

    expect(() => parseMaybeJsonArray('not-an-array', 'queries', '[{"type":"text"}]')).toThrow(
      /Expected "queries" to be an array\. Example: \[\{"type":"text"\}\]/,
    )
    expect(() => parseMaybeJsonArray('{"a":1}', 'queries')).toThrow(/Example:/)
  })

  it('coerces top-level JSON stringified arrays according to schema properties', () => {
    const coerced = coerceTopLevelJsonArrays(
      {
        paths: '["src/a.ts", "src/b.ts"]',
        tags: '["fast"]',
        cwd: '/tmp/ws',
      },
      {
        paths: { type: 'array' },
        tags: { type: ['array', 'null'] },
        cwd: { type: 'string' },
      },
    )
    expect(coerced).toEqual({
      paths: ['src/a.ts', 'src/b.ts'],
      tags: ['fast'],
      cwd: '/tmp/ws',
    })
  })
})

describe('TASK-01: benchmark aggregation & usage extraction', () => {
  it('extracts OpenAI and DeepSeek token usage and computes equivalent tokens', () => {
    const openai = extractUsageFromOpenAIResponse({
      prompt_tokens: 1000,
      completion_tokens: 100,
      prompt_tokens_details: { cached_tokens: 800 },
    })
    expect(openai).toEqual({ inputTokens: 1000, cacheReadTokens: 800, outputTokens: 100 })
    // uncached=200*1 + cached=800*0.1 + output=100*5 = 200 + 80 + 500 = 780
    expect(computeEquivalentTokens(openai!)).toBe(780)

    const deepseek = extractUsageFromOpenAIResponse({
      prompt_cache_hit_tokens: 600,
      prompt_cache_miss_tokens: 400,
      completion_tokens: 50,
    })
    expect(deepseek).toEqual({ inputTokens: 1000, cacheReadTokens: 600, outputTokens: 50 })
    // uncached=400*1 + cached=600*0.1 + output=50*5 = 400 + 60 + 250 = 710
    expect(computeEquivalentTokens(deepseek!)).toBe(710)

    expect(extractUsageFromOpenAIResponse(null)).toBeUndefined()
    expect(extractUsageFromOpenAIResponse({})).toBeUndefined()
  })

  it('counts logical ops for batch tools and aggregates transcript metrics', () => {
    expect(countLogicalOpsForToolCall('batch_search', { queries: [{}, {}, {}] })).toBe(3)
    expect(countLogicalOpsForToolCall('quick_outline', { paths: ['a.ts', 'b.ts'] })).toBe(2)
    expect(countLogicalOpsForToolCall('apply_edits', {
      edits: [{ path: 'a.ts', hunks: [{}, {}] }, { path: 'b.ts', create: 'x' }],
      verify: 'pnpm test',
    })).toBe(4)
    expect(countLogicalOpsForToolCall('run_checks', { commands: [{}, {}] })).toBe(2)
    expect(countLogicalOpsForToolCall('read_file', { path: 'a.ts' })).toBe(1)

    const report = aggregateBenchmarkMetrics([
      {
        ticketId: 'T-1',
        entries: [
          {
            role: 'assistant',
            meta: { usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_tokens_details: { cached_tokens: 0 } } },
          },
          {
            role: 'tool_call',
            toolName: 'run_command',
            meta: { args: { CommandLine: 'rg "foo" src/' } },
          },
          {
            role: 'tool_call',
            toolName: 'edit_file',
            meta: { args: { path: 'src/a.ts' } },
          },
          {
            role: 'tool_call',
            toolName: 'edit_file',
            meta: { args: { path: 'src/a.ts' } },
          },
          {
            role: 'assistant',
            meta: { usage: { prompt_tokens: 1000, completion_tokens: 50, prompt_cache_hit_tokens: 0 }, toolsChanged: true },
          },
        ],
      },
      {
        ticketId: 'T-2',
        entries: [
          {
            role: 'assistant',
            meta: { usage: { prompt_tokens: 1000, completion_tokens: 20, prompt_tokens_details: { cached_tokens: 900 } } },
          },
          {
            role: 'tool_call',
            toolName: 'batch_search',
            meta: { args: { queries: [{}, {}, {}] } },
          },
        ],
      },
    ])

    expect(report.ticketCount).toBe(2)
    expect(report.totalTurns).toBe(3)
    expect(report.totalToolCalls).toBe(4)
    expect(report.totalLogicalOps).toBe(6)
    expect(report.packingRatio).toBe(1.5)
    expect(report.turnsPer10LogicalOps).toBe(5)
    expect(report.inputTokens).toBe(3000)
    expect(report.cacheReadTokens).toBe(900)
    expect(report.outputTokens).toBe(170)
    expect(report.cacheHitRate).toBe(0.3)
    expect(report.readonlySearchShellRatio).toBe(0.5)
    expect(report.duplicateEditFileRatio).toBe(0.5)
    expect(report.cacheMissReasons).toEqual({ coldStart: 1, prefixChanged: 1, unknown: 0 })
    expect(report.recommendations.length).toBeGreaterThanOrEqual(3)
  })
})

describe('TASK-01: agy-fast ecosystem bridge & policy schema', () => {
  let root: string
  let home: string
  let ws: string
  const origPath = process.env.PATH

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'superagent-agyfast-'))
    home = join(root, 'home')
    ws = join(root, 'workspace')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
  })

  afterEach(() => {
    process.env.PATH = origPath
    rmSync(root, { recursive: true, force: true })
  })

  it('defaults BridgesConfigSchema.agyFast to true and detects .agents/plugins/agy-fast', () => {
    expect(BridgesConfigSchema.parse({}).agyFast).toBe(true)

    const emptyBin = join(root, 'empty-bin')
    mkdirSync(emptyBin, { recursive: true })
    process.env.PATH = emptyBin

    const noneStatus = detectEcosystemBridges(ws, undefined, home)
    expect(noneStatus.agyFast.detected).toBe(false)
    expect(buildWorkerBridgeGuidance(noneStatus)).toBe('')

    const pluginDir = join(ws, '.agents', 'plugins', 'agy-fast')
    mkdirSync(pluginDir, { recursive: true })
    const detected = detectEcosystemBridges(ws, undefined, home)
    expect(detected.agyFast.enabled).toBe(true)
    expect(detected.agyFast.detected).toBe(true)
    expect(detected.agyFast.pluginDir).toBe(pluginDir)

    const guidance = buildWorkerBridgeGuidance(detected)
    expect(guidance).toContain('[agy-fast]')
    expect(guidance).toContain('batch_search')
    expect(guidance).toContain('apply_edits')
    expect(guidance).toContain('>150k-token')
    expect(buildWorkerBridgeGuidance(detected, { agyFast: false })).toBe('')
  })

  it('detects agy-fast from .mcp.json and PATH executable', () => {
    const binDir = join(root, 'bin')
    mkdirSync(binDir, { recursive: true })
    const binName = process.platform === 'win32' ? 'agy-fast-mcp.cmd' : 'agy-fast-mcp'
    writeFileSync(join(binDir, binName), 'echo ok\n', 'utf8')
    process.env.PATH = `${binDir}${delimiter}${origPath ?? ''}`

    writeFileSync(join(ws, '.mcp.json'), JSON.stringify({
      mcpServers: {
        'agy-fast_fast': { command: 'agy-fast-mcp' },
      },
    }), 'utf8')

    const status = detectEcosystemBridges(ws, undefined, home)
    expect(status.agyFast.detected).toBe(true)
    expect(status.agyFast.mcpConfigPath).toBe(join(ws, '.mcp.json'))
    expect(status.agyFast.cliPath).toBe(join(binDir, binName))
  })
})

describe('TASK-01: RSI PromptCanaryManager cost-aware evaluation & legacy compatibility', () => {
  function seedBasePrompts(store: Store) {
    const prompts = new Prompts(store)
    const baseCfg = {
      ...prompts.current().config,
      delivery: [
        'Verify all changes for {{ticket_id}} under policy {version} before calling superagent_worker_report(state="ready").',
        'Never mark work ready while background verification jobs are still pending or failing.',
        'Always attach concise verification evidence so reviewers can audit outcomes deterministically.',
      ].join(' '),
    }
    prompts.save(baseCfg, prompts.current().revision, 'panel')
    return { prompts, baseCfg }
  }

  it('fills missing cost fields with 0 for legacy SQLite canary records', () => {
    const store = new Store(':memory:')
    try {
      const prompts = new Prompts(store)
      store.set(KV.evolution.canary, {
        baselineRevision: 0,
        candidateRevision: 1,
        trafficPercent: 50,
        createdAt: '2026-12-01T00:00:00.000Z',
        stats: {
          baselineTickets: 4,
          baselineCompleted: 3,
          candidateTickets: 4,
          candidateCompleted: 4,
        },
      })
      const mgr = new PromptCanaryManager(store, prompts)
      const canary = mgr.getCanary()!
      expect(canary.stats.baselineEqTokens).toBe(0)
      expect(canary.stats.baselineTurns).toBe(0)
      expect(canary.stats.baselineCostSamples).toBe(0)
      expect(canary.stats.candidateEqTokens).toBe(0)
      expect(canary.stats.candidateTurns).toBe(0)
      expect(canary.stats.candidateCostSamples).toBe(0)
      expect(canary.stats.baselineFailed).toBe(0)
      expect(canary.stats.candidateFailed).toBe(0)
    } finally {
      store.close()
    }
  })

  it('evaluates insufficient_data, promote, and rollback based on outcomes and telemetry', () => {
    const store = new Store(':memory:')
    try {
      const { prompts, baseCfg } = seedBasePrompts(store)
      const mgr = new PromptCanaryManager(store, prompts)
      expect(mgr.evaluateCanary().recommendation).toBe('none')

      mgr.startCanary({
        ...baseCfg,
        delivery: `${baseCfg.delivery} Use batch primitives.`,
      }, 50)

      const baseTickets: string[] = []
      const candTickets: string[] = []
      for (let i = 0; i < 60 && (baseTickets.length < 4 || candTickets.length < 4); i++) {
        const tid = `eval-ticket-${i}`
        const variant = mgr.assignVariant(tid)
        if (variant === 'baseline' && baseTickets.length < 4) baseTickets.push(tid)
        if (variant === 'candidate' && candTickets.length < 4) candTickets.push(tid)
      }
      expect(baseTickets).toHaveLength(4)
      expect(candTickets).toHaveLength(4)

      for (const tid of baseTickets) mgr.resolveForTicket(tid)
      for (const tid of candTickets) mgr.resolveForTicket(tid)

      // Only 2 outcomes recorded so far -> insufficient_data
      mgr.recordTicketOutcome(baseTickets[0]!, true)
      mgr.recordTicketOutcome(candTickets[0]!, true)
      expect(mgr.evaluateCanary(3).recommendation).toBe('insufficient_data')

      // Complete remaining tickets: both 4/4 (100%), candidate has lower eqTokens -> promote
      for (let i = 1; i < 4; i++) {
        mgr.recordTicketOutcome(baseTickets[i]!, true)
        mgr.recordTicketOutcome(candTickets[i]!, true)
      }
      for (const tid of baseTickets) mgr.recordTicketTelemetry(tid, { eqTokens: 1000, turns: 6 })
      for (const tid of candTickets) mgr.recordTicketTelemetry(tid, { eqTokens: 700, turns: 4 })

      const promo = mgr.evaluateCanary(3)
      expect(promo.active).toBe(true)
      expect(promo.recommendation).toBe('promote')
      expect(promo.candidate.avgEqTokens).toBe(700)
      expect(promo.baseline.avgEqTokens).toBe(1000)

      // Start a failing canary with fresh ticket IDs -> candidate completion drops >5% -> rollback
      mgr.rollback()
      mgr.startCanary({
        ...baseCfg,
        delivery: `${baseCfg.delivery} Experimental rule.`,
      }, 50)
      const rbBase: string[] = []
      const rbCand: string[] = []
      for (let i = 0; i < 60 && (rbBase.length < 4 || rbCand.length < 4); i++) {
        const tid = `rb-ticket-${i}`
        const v = mgr.assignVariant(tid)
        if (v === 'baseline' && rbBase.length < 4) rbBase.push(tid)
        if (v === 'candidate' && rbCand.length < 4) rbCand.push(tid)
      }
      for (const tid of rbBase) {
        mgr.resolveForTicket(tid)
        mgr.recordTicketOutcome(tid, true)
      }
      for (let i = 0; i < 4; i++) {
        mgr.resolveForTicket(rbCand[i]!)
        mgr.recordTicketOutcome(rbCand[i]!, i === 0) // 1/4 = 25% vs 100%
      }
      const rb = mgr.evaluateCanary(3)
      expect(rb.recommendation).toBe('rollback')

      // Start a costly canary -> completion equal (100%) but avgEqTokens > 1.02x -> hold
      mgr.rollback()
      mgr.startCanary({
        ...baseCfg,
        delivery: `${baseCfg.delivery} Verbose rule.`,
      }, 50)
      const holdBase: string[] = []
      const holdCand: string[] = []
      for (let i = 0; i < 60 && (holdBase.length < 3 || holdCand.length < 3); i++) {
        const tid = `hold-ticket-${i}`
        const v = mgr.assignVariant(tid)
        if (v === 'baseline' && holdBase.length < 3) holdBase.push(tid)
        if (v === 'candidate' && holdCand.length < 3) holdCand.push(tid)
      }
      for (const tid of holdBase) {
        mgr.resolveForTicket(tid)
        mgr.recordTicketOutcome(tid, true)
        mgr.recordTicketTelemetry(tid, { eqTokens: 1000, turns: 5 })
      }
      for (const tid of holdCand) {
        mgr.resolveForTicket(tid)
        mgr.recordTicketOutcome(tid, true)
        mgr.recordTicketTelemetry(tid, { eqTokens: 1200, turns: 7 })
      }
      expect(mgr.evaluateCanary(3).recommendation).toBe('hold')
    } finally {
      store.close()
    }
  })
})
