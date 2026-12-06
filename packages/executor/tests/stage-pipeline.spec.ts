import { describe, expect, it } from 'vitest'
import { execSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuperAgentRuntime, createMcpMessageHandler, ADMIN_ONLY_RPC_METHODS, SUPERAGENT_MCP_TOOLS, filterToolsByRole } from '@superagent/daemon'
import { evaluateAdaptiveFastTrack } from '@superagent/core'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, intervalMs = 30): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe('Phase 2: Multi-Stage Bypass Coordinator, Rework Loop, Missing-Gate Retry & MCP Tool Fitting', () => {
  it('runs implement -> review (rework) -> implement -> review -> verify without waking Router on intermediate hops, and enforces read-only review tools + missing-gate 1-turn retry', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-stage-pipe-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'repo')
    mkdirSync(wsDir, { recursive: true })
    writeFileSync(join(wsDir, 'math.ts'), 'export const add = (a: number, b: number) => a - b;\n', 'utf8')

    let callIdx = 0
    const seenToolSets: string[][] = []
    const seenUserPrompts: string[] = []

    const mockLlmFetch: typeof fetch = async (_url, init) => {
      callIdx++
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        messages: Array<{ role: string; content: string | null }>
        tools: Array<{ function: { name: string } }>
      }
      seenToolSets.push(body.tools.map(t => t.function.name))
      for (const m of body.messages) {
        if (m.role === 'user' && m.content) seenUserPrompts.push(m.content)
      }

      // Call 1 (implement, turn 1): deliberately exit WITHOUT calling submit_gate_result to test 1-turn missing-gate retry!
      if (callIdx === 1) {
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'I looked at math.ts and think it is ready.' } }],
        }), { status: 200 })
      }

      // Call 2 (implement, turn 2 - after missing-gate retry nudge): submit pass
      if (callIdx === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Submitting gate pass.',
              tool_calls: [{
                id: 'g1',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'Initial draft complete' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Call 3 (review #1): verify write_file/edit_file are stripped, then reject with rework + findings!
      if (callIdx === 3) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Found subtraction bug in add().',
              tool_calls: [{
                id: 'g2',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({
                    decision: 'rework',
                    reason: 'add() subtracts instead of adding',
                    findings: [{ title: 'Wrong operator in add()', severity: 'high', file: 'math.ts', evidence: 'a - b' }],
                  }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Call 4 (implement rework #1, turn 1): fix math.ts via write_file
      if (callIdx === 4) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Fixing math.ts.',
              tool_calls: [{
                id: 'e1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'math.ts', content: 'export const add = (a: number, b: number) => a + b;\n' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Call 5 (implement rework #1, turn 2): pass implement
      if (callIdx === 5) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Fixed operator.',
              tool_calls: [{
                id: 'g3',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'Fixed a + b in math.ts', summary: 'Fixed add() implementation' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Call 6 (review #2): pass review
      if (callIdx === 6) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Review clean.',
              tool_calls: [{
                id: 'g4',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'Code diff verified clean' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Call 7 (verify): pass verification -> final completion!
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: 'Verification passed.',
            tool_calls: [{
              id: 'g5',
              type: 'function',
              function: {
                name: 'submit_gate_result',
                arguments: JSON.stringify({ decision: 'pass', reason: 'All unit checks green', summary: 'Fixed and verified add() in math.ts' }),
              },
            }],
          },
        }],
      }), { status: 200 })
    }

    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: wsDir,
      dbPath: ':memory:',
      skipLock: true,
      llmFetch: mockLlmFetch,
    })
    await runtime.start()

    try {
      const intake = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'pipe-conv',
        text: 'Fix add() function in math.ts',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }

      // Clear initial intake notices so we can measure Router wakeups strictly during Worker pipeline execution
      runtime.consumeInbox(100)

      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Fix add() in math.ts',
          worktree_name: 'fix-math',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id

      await runtime.passes.pump()
      await waitFor(() => runtime.store.tickets.get(ticketId)?.ended?.outcome === 'completed', 8000)

      expect(callIdx).toBe(7)
      // Call 1 & Call 2 (implement) had write_file; Call 3 (review) & Call 7 (verify) had write_file/edit_file stripped!
      expect(seenToolSets[0]).toContain('write_file')
      expect(seenToolSets[2]).not.toContain('write_file')
      expect(seenToolSets[2]).not.toContain('edit_file')
      expect(seenToolSets[6]).not.toContain('write_file')

      // Missing-gate retry prompt was injected on Call 2, and structured rework findings were injected on Call 4
      expect(seenUserPrompts.some(p => p.includes('No terminal gate decision was submitted'))).toBe(true)
      expect(seenUserPrompts.some(p => p.includes('Wrong operator in add()') && p.includes('[math.ts]'))).toBe(true)

      // Worktree file has the reworked fix
      const ticket = runtime.store.tickets.get(ticketId)!
      expect(readFileSync(join(ticket.execution!.directory, 'math.ts'), 'utf8')).toContain('a + b')

      // Transcript recorded bypass dispatches & rework with `routerWoken: false`
      const transcript = await runtime.executor.transcripts.inspect(ticketId, 50)
      expect(transcript.some(e => e.event === 'worker.missing_gate_retry')).toBe(true)
      expect(transcript.some(e => e.event === 'stage.rework_dispatch' && e.routerWoken === false)).toBe(true)
      expect(transcript.filter(e => e.event === 'stage.bypass_dispatch' && e.routerWoken === false).length).toBeGreaterThanOrEqual(2)

      // Router inbox received ONLY final completion, zero intermediate rework relays
      const inbox = runtime.consumeInbox(50)
      const relays = inbox.filter(m => m.kind === 'relay')
      expect(relays).toHaveLength(1)
    } finally {
      await runtime.stop()
      rmDirSafe(dir)
    }
  })

  it('supports MCP fields/ids query projection and Native IDE submit_gate_result', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-mcp-fit-'))
    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: dir,
      dbPath: ':memory:',
      skipLock: true,
    })
    await runtime.start()

    try {
      const mcp = createMcpMessageHandler((m, p) => runtime.rpc(m, p), { role: 'all' })
      const intake = await runtime.rpc('intake', {
        harness: 'copilot',
        conversation_id: 'c-gate',
        text: 'Check native gate',
        workspace: dir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Native gate task',
          runner_mode: 'native-ide',
          harness: 'copilot',
          workspace: dir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      await runtime.passes.pump()
      await runtime.effects.idle('launch')
      const ticketId = routed.results[0]!.ticket.ticket_id

      await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'copilot' })

      // Query tickets with `fields="ticket_id,state"` via MCP
      const projected = await mcp({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'superagent_read', arguments: { resource: 'tickets', fields: 'ticket_id,state', ids: ticketId } },
      }) as { result: { structuredContent: { items: Array<Record<string, unknown>> } } }
      expect(projected.result.structuredContent.items).toEqual([{ ticket_id: ticketId, state: 'working' }])

      // Native worker completes ticket via `submit_gate_result`
      const gateRes = await mcp({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'submit_gate_result',
          arguments: { ticket_id: ticketId, decision: 'pass', reason: 'Verified locally', summary: 'Done via structured gate' },
        },
      }) as { result: { isError: boolean; structuredContent: { accepted: boolean; ticket: { state: string } } } }
      expect(gateRes.result.isError).toBe(false)
      expect(gateRes.result.structuredContent.accepted).toBe(true)
      expect(gateRes.result.structuredContent.ticket.state).toBe('completed')
    } finally {
      await runtime.stop()
      rmDirSafe(dir)
    }
  })

  it('fast-tracks read-only investigations & micro-edits in 1 stage while escalating substantial or sensitive changes, and keeps admin RPCs out of MCP', async () => {
    // 1. Unit matrix for evaluateAdaptiveFastTrack
    expect(evaluateAdaptiveFastTrack({
      gatePipelineSetting: 'auto-headless',
      mandateStrength: 'explicit',
      title: 'Explain why health endpoint returns 200',
      scope: 'Read-only diagnostic check',
      reworkCount: 0,
      diff: { changedFilesCount: 0, changedLines: 0, changedPaths: [] },
    })).toEqual({ fastTrack: true, reason: 'readonly-task-no-diff' })

    expect(evaluateAdaptiveFastTrack({
      gatePipelineSetting: 'auto-headless',
      mandateStrength: 'explicit',
      title: 'Update default port in config.ts',
      scope: 'Set port to 8081',
      reworkCount: 0,
      diff: { changedFilesCount: 1, changedLines: 2, changedPaths: ['src/config.ts'] },
    })).toEqual({ fastTrack: true, reason: 'single-file-micro-diff' })

    // Sensitive file even with 2-line diff MUST NOT fast-track
    expect(evaluateAdaptiveFastTrack({
      gatePipelineSetting: 'auto-headless',
      mandateStrength: 'explicit',
      title: 'Tweak auth rule',
      scope: 'Adjust auth',
      reworkCount: 0,
      diff: { changedFilesCount: 1, changedLines: 2, changedPaths: ['src/security/auth.ts'] },
    })).toEqual({ fastTrack: false, reason: 'sensitive-path-modified' })

    // Multi-file or >12-line diff MUST run full 3-stage pipeline
    expect(evaluateAdaptiveFastTrack({
      gatePipelineSetting: 'auto-headless',
      mandateStrength: 'explicit',
      title: 'Update handlers',
      scope: 'Touch two files',
      reworkCount: 0,
      diff: { changedFilesCount: 2, changedLines: 6, changedPaths: ['a.ts', 'b.ts'] },
    })).toEqual({ fastTrack: false, reason: 'substantial-diff' })

    // 2. Verify MCP surface excludes heavy admin/evolution RPCs and supports `excludeOps`
    const exposedRpcMethods = new Set(SUPERAGENT_MCP_TOOLS.map(t => t.rpcMethod))
    for (const adminRpc of ADMIN_ONLY_RPC_METHODS) {
      expect(exposedRpcMethods.has(adminRpc)).toBe(false)
    }
    const slimRouterTools = filterToolsByRole('router', SUPERAGENT_MCP_TOOLS, { excludeOps: true })
    expect(slimRouterTools.some(t => t.name === 'superagent_watchdog')).toBe(false)
    expect(slimRouterTools.some(t => t.name === 'superagent_byom_nodes')).toBe(false)
    expect(slimRouterTools.some(t => t.name === 'superagent_route')).toBe(true)

    // 3. End-to-end headless fast-track: 1-line config tweak finishes in 2 LLM calls (1 edit + 1 pass) with ZERO review/verify LLM turns!
    const dir = mkdtempSync(join(tmpdir(), 'sa-fast-track-'))
    const wsDir = join(dir, 'repo')
    mkdirSync(wsDir, { recursive: true })
    writeFileSync(join(wsDir, 'config.ts'), 'export const port = 3000;\n', 'utf8')

    let llmCalls = 0
    const mockLlmFetch: typeof fetch = async () => {
      llmCalls++
      if (llmCalls === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Updating port.',
              tool_calls: [{
                id: 'e1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'config.ts', content: 'export const port = 8081;\n' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: 'Done.',
            tool_calls: [{
              id: 'g1',
              type: 'function',
              function: {
                name: 'submit_gate_result',
                arguments: JSON.stringify({ decision: 'pass', reason: 'Updated port to 8081 in config.ts' }),
              },
            }],
          },
        }],
      }), { status: 200 })
    }

    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: wsDir,
      dbPath: ':memory:',
      skipLock: true,
      llmFetch: mockLlmFetch,
    })
    await runtime.start()

    try {
      const intake = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'fast-conv',
        text: 'Change port to 8081 in config.ts',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Change port to 8081',
          worktree_name: 'port-tweak',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id

      await runtime.passes.pump()
      await waitFor(() => runtime.store.tickets.get(ticketId)?.ended?.outcome === 'completed', 6000)

      // Completed in 2 turns inside `implement` (zero review/verify LLM turns burned!)
      expect(llmCalls).toBe(2)
      const transcript = await runtime.executor.transcripts.inspect(ticketId, 30)
      expect(transcript.some(e => e.event === 'stage.fast_track_complete' && e.reason === 'single-file-micro-diff')).toBe(true)
    } finally {
      await runtime.stop()
      rmDirSafe(dir)
    }
  })

  it('injects <=300-token @biz guardrails in implement and blocks unauthorized @biz anchor deletion at 0-Token before review', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-menxia-gate-'))
    const wsDir = join(dir, 'repo')
    mkdirSync(join(wsDir, 'src'), { recursive: true })
    mkdirSync(join(wsDir, '.sansheng', 'context'), { recursive: true })
    writeFileSync(
      join(wsDir, '.sansheng', 'context', 'index.json'),
      JSON.stringify({
        byBiz: {
          'BIZ-20261205-01': { id: 'BIZ-20261205-01', title: '核心风控红线', status: 'active', rules: ['RULE-01'] },
        },
        anchors: [
          { bizId: 'BIZ-20261205-01', file: 'src/order.ts', line: 1, reason: '严禁跳过幂等校验' },
        ],
      }),
      'utf8',
    )
    writeFileSync(
      join(wsDir, 'src', 'order.ts'),
      '// @biz BIZ-20261205-01 [RULE-01]: 严禁跳过幂等校验\nexport const ORDER_CHECK = 1\n',
      'utf8',
    )
    execSync('git init && git config user.email test@example.com && git config user.name Test && git add -A && git commit -m init', { cwd: wsDir, stdio: 'ignore' })

    let callCount = 0
    const seenUserPrompts: string[] = []
    const mockLlmFetch: typeof fetch = async (_url, init) => {
      callCount++
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages?: Array<{ role: string; content?: string }> }
      const userPrompt = body.messages?.find(m => m.role === 'user')?.content ?? ''
      seenUserPrompts.push(userPrompt)

      // Turn 1: Worker deletes @biz anchor illegally
      if (callCount === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Removing old comment and updating constant.',
              tool_calls: [{
                id: 'w1',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({ path: 'src/order.ts', content: 'export const ORDER_CHECK = 2\n' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }
      // Turn 2: Worker submits pass -> Menxia 0-Token pre-gate MUST intercept & bounce back to implement!
      if (callCount === 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Submitting pass.',
              tool_calls: [{
                id: 'g1',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'Updated ORDER_CHECK to 2' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }
      // Turn 3 (Rework cycle 1 in implement): Worker restores the @biz anchor
      if (callCount === 3) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Restoring @biz anchor per Menxia finding.',
              tool_calls: [{
                id: 'w2',
                type: 'function',
                function: {
                  name: 'write_file',
                  arguments: JSON.stringify({
                    path: 'src/order.ts',
                    content: '// @biz BIZ-20261205-01 [RULE-01]: 严禁跳过幂等校验\nexport const ORDER_CHECK = 2\n',
                  }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }
      // Turn 4+: Pass implement -> review -> verify
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: 'Clean and verified.',
            tool_calls: [{
              id: `g${callCount}`,
              type: 'function',
              function: {
                name: 'submit_gate_result',
                arguments: JSON.stringify({ decision: 'pass', reason: 'Anchor preserved and verified' }),
              },
            }],
          },
        }],
      }), { status: 200 })
    }

    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: wsDir,
      dbPath: ':memory:',
      skipLock: true,
      llmFetch: mockLlmFetch,
    })
    await runtime.start()

    try {
      const intake = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'menxia-conv',
        text: 'Update ORDER_CHECK to 2 in src/order.ts',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Update ORDER_CHECK',
          worktree_name: 'menxia-check',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id

      await runtime.passes.pump()
      await waitFor(() => runtime.store.tickets.get(ticketId)?.ended?.outcome === 'completed', 8000)

      // 1. Implement prompt injected compact @biz guardrails
      expect(seenUserPrompts[0]).toContain('[Sansheng-Liubu Active @biz Guardrails')
      expect(seenUserPrompts[0]).toContain('BIZ-20261205-01')

      // 2. Menxia 0-Token pre-gate intercepted Turn 2 and bounced directly to implement rework without calling Review
      expect(seenUserPrompts[2]).toContain('[Upstream Rework Cycle 1/2]')
      expect(seenUserPrompts[2]).toContain('BIZ-20261205-01')

      const transcript = await runtime.executor.transcripts.inspect(ticketId, 50)
      expect(transcript.some(e => e.event === 'stage.sansheng_menxia_gate' && e.passed === false && e.blockingCount === 1)).toBe(true)
      expect(transcript.some(e => e.event === 'stage.rework_dispatch' && e.source === 'sansheng-menxia-pre-gate' && e.routerWoken === false)).toBe(true)
    } finally {
      await runtime.stop()
      rmDirSafe(dir)
    }
  }, 15000)
})
