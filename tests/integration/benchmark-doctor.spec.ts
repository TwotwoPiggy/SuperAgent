import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuperAgentRuntime, createMcpMessageHandler, startDaemonHttpServer } from '@superagent/daemon'
import { runBenchmarkCli, runDoctor } from '@superagent/cli'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function initGitRepo(dir: string): void {
  mkdirSync(dir, { recursive: true })
  execFileSync('git', ['init'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, stdio: 'ignore' })
  writeFile(join(dir, 'src', 'app.ts'), 'export const hello = "world"\n')
  execFileSync('git', ['add', '.'], { cwd: dir, stdio: 'ignore' })
  execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, stdio: 'ignore' })
}

async function waitFor(fn: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now()
  while (Date.now() - start < timeoutMs) {
    if (fn()) return
    await new Promise(r => setTimeout(r, 40))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

describe('Benchmark, MCP Array Coercion & Deep Doctor Integration', () => {
  it('1. coerces stringified JSON array arguments in MCP tools/call and returns concise Example error on invalid input', async () => {
    const dispatched: Array<{ method: string; params: Record<string, unknown> }> = []
    const handle = createMcpMessageHandler(async (method, params) => {
      dispatched.push({ method, params })
      return { ok: true, count: Array.isArray(params.decisions) ? params.decisions.length : 0 }
    })

    const coercedResp = await handle({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: {
        name: 'superagent_route',
        arguments: {
          decisions: JSON.stringify([
            {
              kind: 'accept',
              trigger_id: 'trg-coerce-1',
              title: 'Coerced Task',
              focus_paths: '["src/app.ts"]',
              allow_skills: '["skill-a"]',
              allow_mcp: '[]',
            },
          ]),
        },
      },
    }) as { result: { isError: boolean; structuredContent: { ok: boolean; count: number } } }

    expect(coercedResp.result.isError).toBe(false)
    expect(coercedResp.result.structuredContent).toEqual({ ok: true, count: 1 })
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.method).toBe('route')
    const decisions = dispatched[0]?.params.decisions as Array<Record<string, unknown>>
    expect(Array.isArray(decisions)).toBe(true)
    expect(decisions[0]?.focus_paths).toEqual(['src/app.ts'])
    expect(decisions[0]?.allow_skills).toEqual(['skill-a'])
    expect(decisions[0]?.allow_mcp).toEqual([])

    const invalidResp = await handle({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'superagent_route',
        arguments: { decisions: 'not-a-json-array' },
      },
    }) as { result: { isError: boolean; content: Array<{ text: string }> } }

    expect(invalidResp.result.isError).toBe(true)
    const errText = invalidResp.result.content[0]?.text ?? ''
    expect(errText).toContain('Example:')
    expect(errText).not.toContain('inputSchema')
    expect(errText.split('\n')).toHaveLength(1)
  })

  it('2. aggregates batch_search + token/cache telemetry into /api/benchmark, CLI benchmark, and RSI Canary cost stats', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-bench-e2e-'))
    const stateDir = join(root, 'state')
    const wsDir = join(root, 'repo')
    initGitRepo(wsDir)

    let llmStep = 0
    const mockLlmFetch: typeof fetch = async () => {
      llmStep++
      if (llmStep === 1) {
        return new Response(JSON.stringify({
          usage: { prompt_tokens: 2000, prompt_cache_hit_tokens: 1500, completion_tokens: 120 },
          choices: [{
            message: {
              content: 'Searching workspace with batch_search.',
              tool_calls: [{
                id: 'tc-bs-1',
                type: 'function',
                function: {
                  name: 'batch_search',
                  arguments: JSON.stringify({
                    queries: [
                      { type: 'text', pattern: 'hello' },
                      { type: 'glob', pattern: '*.ts' },
                      { type: 'text', pattern: 'export const' },
                    ],
                  }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        usage: { prompt_tokens: 2400, prompt_tokens_details: { cached_tokens: 2000 }, completion_tokens: 80 },
        choices: [{
          message: {
            content: 'Completed.',
            tool_calls: [{
              id: 'tc-rep-1',
              type: 'function',
              function: {
                name: 'submit_gate_result',
                arguments: JSON.stringify({
                  decision: 'pass',
                  reason: 'Inspected code via batch_search',
                  summary: 'All done',
                }),
              },
            }],
          },
        }],
      }), { status: 200 })
    }

    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: wsDir,
      skipLock: true,
      llmFetch: mockLlmFetch,
    })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      const s = runtime.store.settings()
      runtime.store.saveSettings({
        ...s,
        sources: { ...s.sources, 'ide-chat': { enabled: true, config: {} } },
        executor: { ...s.executor, mode: 'headless', runner: 'openai-compat' },
        policy: {
          ...s.policy,
          sources: {
            ...s.policy.sources,
            'ide-chat': { allowed: [{ id: 'local-operator', name: 'Local Operator' }], admission: {} },
          },
        },
      })

      const baseCfg = runtime.prompts.current().config
      runtime.canary.startCanary({
        ...baseCfg,
        communication: `${baseCfg.communication}\nPrefer batch_search and concise summaries.`,
      }, 100)

      const intake = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'bench-conv-1',
        text: 'Inspect src/app.ts using batch_search',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }

      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Batch inspect task',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }

      const ticketId = routed.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await waitFor(() => runtime.store.tickets.get(ticketId)?.ended?.outcome === 'completed', 12_000)

      const headers = { 'x-orchestrator-request': '1' }
      const bmRes = await fetch(`${http.url}/api/benchmark?recent=10`, { headers })
      expect(bmRes.status).toBe(200)
      const bm = await bmRes.json() as {
        ticketCount: number
        totalTurns: number
        totalToolCalls: number
        totalLogicalOps: number
        packingRatio: number
        inputTokens: number
        cacheReadTokens: number
        cacheHitRate: number
        totalEqTokens: number
      }
      expect(bm.ticketCount).toBeGreaterThanOrEqual(1)
      expect(bm.totalTurns).toBe(2)
      expect(bm.totalToolCalls).toBe(2)
      expect(bm.totalLogicalOps).toBeGreaterThanOrEqual(4)
      expect(bm.packingRatio).toBeGreaterThan(1)
      expect(bm.inputTokens).toBe(4400)
      expect(bm.cacheReadTokens).toBe(3500)
      expect(bm.cacheHitRate).toBeGreaterThan(0.79)
      expect(bm.totalEqTokens).toBe(2250)

      const canaryStats = runtime.canary.getCanary()?.stats
      expect(canaryStats).toBeDefined()
      expect(canaryStats!.candidateEqTokens).toBe(2250)
      expect(canaryStats!.candidateTurns).toBe(2)

      const promptsRes = await fetch(`${http.url}/api/prompts`, { headers })
      expect(promptsRes.status).toBe(200)
      const promptsJson = await promptsRes.json() as {
        canaryEvaluation: { active: boolean; candidate: { avgEqTokens: number; avgTurns: number } }
      }
      expect(promptsJson.canaryEvaluation.active).toBe(true)
      expect(promptsJson.canaryEvaluation.candidate.avgEqTokens).toBe(2250)
      expect(promptsJson.canaryEvaluation.candidate.avgTurns).toBe(2)

      const stateRes = await fetch(`${http.url}/api/state`, { headers })
      const stateJson = await stateRes.json() as { bridges?: { agyFast?: boolean }; detectedBridges?: { agyFast?: { enabled: boolean } } }
      expect(stateJson.bridges?.agyFast).toBe(true)
      expect(stateJson.detectedBridges?.agyFast?.enabled).toBe(true)

      const panelHtml = await (await fetch(`${http.url}/panel`)).text()
      expect(panelHtml).toContain('Execution Efficiency')
      expect(panelHtml).toContain('br-agy-fast')

      // Online & offline CLI benchmark equivalence
      const onlineCliBm = await runBenchmarkCli({ daemonUrl: http.url, stateDir, recent: 10 })
      const offlineCliBm = await runBenchmarkCli({ daemonUrl: 'http://127.0.0.1:1', stateDir, recent: 10 })
      expect(onlineCliBm.totalEqTokens).toBe(2250)
      expect(offlineCliBm.totalEqTokens).toBe(2250)
      expect(offlineCliBm.inputTokens).toBe(4400)
    } finally {
      await http.close()
      await runtime.stop()
      rmDirSafe(root)
    }
  })

  it('3. runs deep superagent doctor with rg probe, real MCP stdio handshake, and read-only state storage audit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-doctor-deep-'))
    const stateDir = join(root, 'state')
    const wsDir = join(root, 'ws')
    mkdirSync(wsDir, { recursive: true })

    const oldTranscriptPath = join(stateDir, 'transcripts', 'tk-old.jsonl')
    const jobLogPath = join(stateDir, 'job-logs', 'job-1.log')
    writeFile(oldTranscriptPath, '{"role":"assistant","content":"old"}\n')
    writeFile(jobLogPath, 'build output line\n')

    const thirtyFiveDaysAgo = new Date(Date.now() - 35 * 24 * 60 * 60 * 1000)
    utimesSync(oldTranscriptPath, thirtyFiveDaysAgo, thirtyFiveDaysAgo)

    try {
      const diag = await runDoctor({
        daemonUrl: 'http://127.0.0.1:1',
        stateDir,
        workspaceDirs: [wsDir],
        homeDir: root,
      })

      expect(diag.binaries).toHaveProperty('rg')
      expect(typeof diag.binaries.rg.available).toBe('boolean')
      expect(diag.mcpHandshake.ok).toBe(true)
      expect(diag.mcpHandshake.toolCount).toBeGreaterThan(5)
      expect(diag.storageAudit.transcripts.exists).toBe(true)
      expect(diag.storageAudit.transcripts.staleEntriesOver30d).toBeGreaterThanOrEqual(1)
      expect(diag.storageAudit['job-logs'].entries).toBeGreaterThanOrEqual(1)
      expect(diag.storageAudit.totalBytes).toBeGreaterThan(0)
      expect(existsSync(oldTranscriptPath)).toBe(true)
      expect(existsSync(jobLogPath)).toBe(true)
    } finally {
      rmDirSafe(root)
    }
  })
})
