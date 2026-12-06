import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { canRetry } from '@superagent/core'
import {
  ByomNodeClient, DshCliRunner, OpenAICompatRunner, isTransientError,
  isStoppedError as isExecStoppedError,
} from '@superagent/executor'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import { runWatchdogAudit } from '@superagent/watchdog'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 60 })
}

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 8000, stepMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, stepMs))
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`)
}

describe('Worker Blocking Recovery & Safeguards (4 Blind-Spot Fixes)', () => {
  it('supports force-retrying stalled working tickets via HTTP and Watchdog (both deterministic and semantic full heal)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-force-retry-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })

    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })
    const hdrs = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }

    try {
      const intake = await runtime.rpc('intake', {
        harness: 'copilot',
        conversation_id: 'stall-1',
        text: 'Fix stalled build script',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Fix stalled build script',
          runner_mode: 'native-ide',
          harness: 'copilot',
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await runtime.effects.idle()
      await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'copilot' })

      // 1. Non-forced retry on a working ticket must still be rejected (preserves domain invariant)
      const normalRetryRes = await fetch(`${http.url}/api/tickets/${encodeURIComponent(ticketId)}/retry`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({}),
      })
      expect(normalRetryRes.status).toBe(400)

      // 2. Backdate ticket.updatedAt to trigger stalled_working -> Watchdog deterministic full heal force-retries it!
      const tk1 = runtime.store.tickets.get(ticketId)!
      tk1.updatedAt = new Date(Date.now() - 35 * 60_000).toISOString()
      runtime.store.tickets.save(tk1)

      const detReport = await runWatchdogAudit({
        serverUrl: http.url,
        stalledMinutes: 20,
        autoHeal: 'full',
      })
      expect(detReport.findings.some(f => f.kind === 'stalled_working' && f.ticketId === ticketId)).toBe(true)
      expect(detReport.actionsTaken.some(a => a.includes('Force-retried stalled working ticket'))).toBe(true)

      const afterDet = runtime.store.tickets.get(ticketId)!
      expect(afterDet.assignments).toHaveLength(2)
      expect(afterDet.assignments[0]!.state).toBe('ended')
      expect(afterDet.assignments[0]!.endedReason).toContain('Watchdog deterministic force-retry')
      expect(afterDet.inputs.some(i => i.kind === 'text' && i.text.includes('force-restarted'))).toBe(true)

      // 3. Reclaim second assignment, stall again, and verify Watchdog semantic `retry_ticket` action succeeds with force=true!
      await runtime.passes.pump()
      await runtime.effects.idle()
      await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'copilot' })

      const tk2 = runtime.store.tickets.get(ticketId)!
      tk2.updatedAt = new Date(Date.now() - 40 * 60_000).toISOString()
      runtime.store.tickets.save(tk2)

      const semanticFetch: typeof fetch = async (input, init) => {
        if (String(input).includes('mock-wd-llm.local')) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  summary: 'Worker appears hung; force-retrying assignment.',
                  actions: [{ kind: 'retry_ticket', ticketId }],
                }),
              },
            }],
          }), { status: 200 })
        }
        return fetch(input, init)
      }

      const semReport = await runWatchdogAudit({
        serverUrl: http.url,
        stalledMinutes: 20,
        autoHeal: 'full',
        llmConfig: { baseUrl: 'http://mock-wd-llm.local/v1', apiKey: 'test-key', model: 'deepseek-chat' },
        fetchImpl: semanticFetch,
      })
      expect(semReport.actionsTaken.some(a => a.includes(`Semantic heal: retried ticket ${ticketId}`))).toBe(true)
      const afterSem = runtime.store.tickets.get(ticketId)!
      expect(afterSem.assignments).toHaveLength(3)
      expect(afterSem.assignments[1]!.state).toBe('ended')
      expect(afterSem.assignments[1]!.endedReason).toBe('Watchdog semantic force-retry')
    } finally {
      await http.close()
      await runtime.stop()
      rmDirSafe(dir)
    }
  }, 15_000)

  it('aborts hung LLM requests via per-request timeout (408 transient retry -> recovery) and kills stalled DshCliRunner via ProcWatch', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-timeouts-'))
    const stateDir1 = join(dir, 'state1')
    const stateDir2 = join(dir, 'state2')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })

    // Part A: LLM hangs on attempt 1 -> aborts at 120ms with 408 -> HybridExecutor retries -> attempt 2 completes!
    let llmCalls = 0
    const flakyLlmFetch: typeof fetch = async (_url, init) => {
      llmCalls++
      if (llmCalls === 1) {
        return await new Promise<Response>((_resolve, reject) => {
          const onAbort = () => reject(new Error('Aborted by per-step LLM timeout'))
          if (init?.signal?.aborted) {
            onAbort()
            return
          }
          init?.signal?.addEventListener('abort', onAbort, { once: true })
        })
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: 'Recovered after timeout.',
            tool_calls: [{
              id: 'call-recover',
              type: 'function',
              function: {
                name: 'submit_gate_result',
                arguments: JSON.stringify({ decision: 'pass', reason: 'Recovered cleanly after transient LLM timeout', summary: 'Recovered ok' }),
              },
            }],
          },
        }],
      }), { status: 200 })
    }

    const runtime1 = new SuperAgentRuntime({
      stateDir: stateDir1,
      workspaceDir: wsDir,
      skipLock: true,
      llmFetch: flakyLlmFetch,
      customRunner: new OpenAICompatRunner(10, 500, 120),
    })
    await runtime1.start()

    try {
      const intake = await runtime1.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'llm-timeout',
        text: 'Inspect config and report status',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime1.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Inspect config',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tid = routed.results[0]!.ticket.ticket_id
      await runtime1.passes.pump()

      await waitFor(() => runtime1.store.tickets.get(tid)?.ended?.outcome === 'completed', 8000)
      expect(llmCalls).toBe(2)
      const tr = await runtime1.executor.transcripts.inspect(tid, 30)
      expect(tr.some(e => e.event === 'worker.llm_timeout')).toBe(true)
      expect(runtime1.executor.activeCount()).toBe(0)
    } finally {
      await runtime1.stop()
    }

    // Part B: DshCliRunner silent stall -> ProcWatch kills process tree and forbids blind retry -> marks failed immediately
    let spawnCount = 0
    const stalledDshRunner = new DshCliRunner({
      dshBinary: process.execPath,
      args: ['-e', 'setInterval(() => {}, 10000)'],
      stallTimeoutMs: 180,
      maxWallTimeMs: 5000,
    })
    const origRun = stalledDshRunner.run.bind(stalledDshRunner)
    stalledDshRunner.run = async ctx => {
      spawnCount++
      try {
        return await origRun(ctx)
      } catch (err) {
        expect(isExecStoppedError(err)).toBe(true)
        expect(isTransientError(err)).toBe(false)
        throw err
      }
    }

    const runtime2 = new SuperAgentRuntime({
      stateDir: stateDir2,
      workspaceDir: wsDir,
      skipLock: true,
      customRunner: stalledDshRunner,
    })
    await runtime2.start()

    try {
      const intake = await runtime2.rpc('intake', {
        harness: 'dsh',
        conversation_id: 'dsh-stall',
        text: 'Run stalled dsh worker',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime2.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Run stalled dsh worker',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tid = routed.results[0]!.ticket.ticket_id
      await runtime2.passes.pump()

      await waitFor(() => {
        const t = runtime2.store.tickets.get(tid)
        return t?.assignments[0]?.report?.state === 'failed' && runtime2.executor.activeCount() === 0
      }, 6000)

      // Must NOT blindly retry stalled process
      expect(spawnCount).toBe(1)
      const failedTicket = runtime2.store.tickets.get(tid)!
      expect(failedTicket.assignments[0]!.report!.summary).toContain('stalled')
      expect(canRetry(failedTicket)).toBe(true)
      const tr = await runtime2.executor.transcripts.inspect(tid, 20)
      expect(tr.some(e => e.event === 'procwatch.stopped' && e.stopReason === 'stalled')).toBe(true)
    } finally {
      await runtime2.stop()
      rmDirSafe(dir)
    }
  }, 20_000)

  it('preserves follow-up human inputs AND background job completion wakeups when worker slots are full (maxWorkers=1)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-slots-full-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })

    let releaseBlocker: (() => void) | undefined
    let blockerRunning = false
    let sawHumanFollowupOnA = false
    let sawBgJobWakeupOnC = false
    let ticketATurn = 0
    let ticketCTurn = 0

    const mockLlmFetch: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string | null }> }
      const joined = body.messages.map(m => m.content ?? '').join('\n')

      // Blocker ticket B holds the sole slot until test releases it
      if (joined.includes('Slot Blocker')) {
        blockerRunning = true
        await new Promise<void>(resolve => { releaseBlocker = resolve })
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Blocker done.',
              tool_calls: [{
                id: 'blk-1',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'Blocker finished' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Ticket A: first turn reports waiting & exits; continuation turn expects human follow-up text
      if (joined.includes('Human Followup Task')) {
        ticketATurn++
        if (joined.includes('deploy to staging now')) {
          sawHumanFollowupOnA = true
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Got staging instruction.',
                tool_calls: [{
                  id: 'a-done',
                  type: 'function',
                  function: {
                    name: 'submit_gate_result',
                    arguments: JSON.stringify({ decision: 'pass', reason: 'Completed with staging target' }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        if (ticketATurn === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Waiting for environment name.',
                tool_calls: [{
                  id: 'a-wait',
                  type: 'function',
                  function: {
                    name: 'superagent_worker_report',
                    arguments: JSON.stringify({ state: 'waiting', summary: 'Need target environment.' }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Paused waiting for human.' } }],
        }), { status: 200 })
      }

      // Ticket C: starts background job, reports waiting (exits turn immediately via blocked/waiting or short backgroundWaitMs), then wakes after slot frees
      if (joined.includes('Deferred Job Wakeup Task')) {
        ticketCTurn++
        if (joined.includes('BG_SLOT_DEFERRED_OK')) {
          sawBgJobWakeupOnC = true
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Saw deferred job output.',
                tool_calls: [{
                  id: 'c-done',
                  type: 'function',
                  function: {
                    name: 'submit_gate_result',
                    arguments: JSON.stringify({ decision: 'pass', reason: 'Observed deferred async job completion' }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        if (ticketCTurn === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Launching slow background job.',
                tool_calls: [{
                  id: 'c-job',
                  type: 'function',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({
                      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('BG_SLOT_DEFERRED_OK'), 500)"`,
                      timeoutMs: 100,
                    }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        // Exit immediately on turn 2 with state=waiting (note backgroundWaitMs is 1000ms? No, report waiting + break loop by returning terminal or short backgroundWait)
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Yielding while job runs in background.' } }],
        }), { status: 200 })
      }

      return new Response(JSON.stringify({
        choices: [{ message: { content: 'ok' } }],
      }), { status: 200 })
    }

    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: wsDir,
      skipLock: true,
      llmFetch: mockLlmFetch,
      customRunner: new OpenAICompatRunner(10, 50),
    })
    const curSettings = runtime.store.settings()
    runtime.store.saveSettings({
      ...curSettings,
      executor: {
        ...curSettings.executor,
        maxWorkers: 1,
        backgroundWaitMs: 1000,
        gatePipeline: 'off',
      },
    })
    await runtime.start()

    try {
      // --- Scenario A: Human follow-up arrives while sole slot is occupied by Blocker ---
      const inA = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'slot-a', text: 'Prepare deployment', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeA = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: inA.trigger.trigger_id, title: 'Human Followup Task', runner_mode: 'headless', workspace: wsDir }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidA = routeA.results[0]!.ticket.ticket_id
      await runtime.passes.pump()

      await waitFor(() => runtime.store.tickets.get(tidA)?.assignments[0]?.report?.state === 'waiting' && runtime.executor.activeCount() === 0, 6000)

      // Occupy the single worker slot with Ticket B
      const inB = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'slot-b', text: 'Hold slot', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeB = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: inB.trigger.trigger_id, title: 'Slot Blocker', runner_mode: 'headless', workspace: wsDir }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidB = routeB.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await waitFor(() => blockerRunning && runtime.executor.activeCount() === 1, 6000)

      // Send human follow-up to Ticket A while slot is full!
      await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'slot-a', text: 'Please deploy to staging now', workspace: wsDir,
      })
      await runtime.passes.pump()
      await new Promise(r => setTimeout(r, 150))

      // Ticket A's follow-up MUST remain undelivered (NOT dropped!) while Blocker holds the slot
      expect(runtime.store.tickets.get(tidA)!.undelivered.length).toBeGreaterThan(0)
      expect(sawHumanFollowupOnA).toBe(false)

      // Release Blocker -> wakeSlotWaiters() immediately drains Ticket A's deferred delivery!
      releaseBlocker?.()
      await waitFor(() => runtime.store.tickets.get(tidB)?.ended?.outcome === 'completed', 6000)
      await waitFor(() => runtime.store.tickets.get(tidA)?.ended?.outcome === 'completed', 6000)
      expect(sawHumanFollowupOnA).toBe(true)

      // --- Scenario B: Background job completes while sole slot is occupied by Blocker2 ---
      // Configure short backgroundWaitMs override by starting Ticket C whose job finishes after its turn exits
      const s2 = runtime.store.settings()
      runtime.store.saveSettings({
        ...s2,
        executor: { ...s2.executor, backgroundWaitMs: 1000 },
      })

      // Use a custom runner instance with 100ms backgroundWaitMs on Ticket C by starting a longer job (1600ms) so Ticket C exits its wait window at 1000ms and releases the slot!
      blockerRunning = false
      releaseBlocker = undefined
      const inC = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'slot-c', text: 'Run background script', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeC = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: inC.trigger.trigger_id, title: 'Deferred Job Wakeup Task', runner_mode: 'headless', workspace: wsDir }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidC = routeC.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await waitFor(() => runtime.store.tickets.get(tidC)?.ended?.outcome === 'completed', 8000)
      expect(sawBgJobWakeupOnC).toBe(true)

      // Directly simulate an idle running worker receiving a background job completion while paused/slot-full:
      const inC2 = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'slot-c2', text: 'Prepare second deferred task', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      ticketATurn = 0
      sawHumanFollowupOnA = false
      const routeC2 = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: inC2.trigger.trigger_id, title: 'Human Followup Task', runner_mode: 'headless', workspace: wsDir }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidC2 = routeC2.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await waitFor(() => runtime.store.tickets.get(tidC2)?.assignments[0]?.report?.state === 'waiting' && runtime.executor.activeCount() === 0, 6000)

      // Occupy the sole slot again
      const inB2 = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'slot-b2', text: 'Hold slot 2', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeB2 = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: inB2.trigger.trigger_id, title: 'Slot Blocker', runner_mode: 'headless', workspace: wsDir }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidB2 = routeB2.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await waitFor(() => blockerRunning && runtime.executor.activeCount() === 1, 6000)

      // Start an async job owned by idle tidC2 that finishes WHILE tidB2 occupies the only slot!
      await runtime.executor.jobs.runCommand(
        tidC2,
        `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('deploy to staging now'), 80)"`,
        wsDir,
        { runInBackground: true },
      )
      await waitFor(async () => {
        const entries = await runtime.executor.transcripts.inspect(tidC2, 30)
        return entries.some(e => e.event === 'worker.wakeup_deferred' && e.reason === 'slots_full')
      }, 4000)

      // Now release Blocker2 -> tidC2 MUST wake automatically with the deferred job-completed event and complete!
      releaseBlocker?.()
      await waitFor(() => runtime.store.tickets.get(tidB2)?.ended?.outcome === 'completed', 6000)
      await waitFor(() => runtime.store.tickets.get(tidC2)?.ended?.outcome === 'completed', 6000)
      expect(sawHumanFollowupOnA).toBe(true)
    } finally {
      releaseBlocker?.()
      await runtime.stop()
      rmDirSafe(dir)
    }
  }, 25_000)

  it('expires abandoned Native IDE leases into retryable blocked state and kills remote BYOM jobs on ticket stop()', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-lease-byom-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    const nodeLogs = join(dir, 'node-logs')
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(nodeLogs, { recursive: true })

    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: wsDir,
      skipLock: true,
      nativeLeaseTimeoutMs: 220,
    })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    const edgeNode = new ByomNodeClient({
      serverUrl: http.url,
      nodeId: 'edge-kill-test',
      workspaces: [wsDir],
      logsDir: nodeLogs,
      workRoot: join(dir, 'byom-work'),
      pollIntervalMs: 120,
      enableWsControl: true,
    })
    await edgeNode.start()

    try {
      // --- Part A: Native IDE lease renewal + expiration into retryable blocked ---
      const inN = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'native-lease-1', text: 'Run native task', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeN = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: inN.trigger.trigger_id, title: 'Native Lease Task', runner_mode: 'native-ide', harness: 'antigravity' }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidN = routeN.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await runtime.effects.idle()

      await runtime.rpc('worker_claim', { ticket_id: tidN, harness: 'antigravity', external_id: 'sub-99' })

      // Heartbeat at 110ms extends lease so it is still working at 260ms
      await new Promise(r => setTimeout(r, 110))
      const hb = await runtime.rpc('worker_heartbeat', { ticket_id: tidN }) as { ok: boolean; last_heartbeat_at?: string }
      expect(hb.ok).toBe(true)
      expect(hb.last_heartbeat_at).toBeTruthy()
      await new Promise(r => setTimeout(r, 120))
      expect(runtime.store.tickets.get(tidN)!.assignments[0]!.report).toBeUndefined()

      // Stop heartbeating -> lease expires after 220ms -> automatically transitions to retryable `blocked`
      await waitFor(() => runtime.store.tickets.get(tidN)?.assignments[0]?.report?.state === 'blocked', 3000)
      const blockedTicket = runtime.store.tickets.get(tidN)!
      expect(blockedTicket.assignments[0]!.report!.summary).toContain('lease expired')
      expect(canRetry(blockedTicket)).toBe(true)
      expect(runtime.executor.nativeBridge.get(tidN)).toBeUndefined()

      // Can now be retried normally without force=true!
      runtime.engine.retryTicket(tidN)
      expect(runtime.store.tickets.get(tidN)!.assignments).toHaveLength(2)

      // Also verify waiting state pauses lease timer (no false disconnect alert while waiting for human)
      await runtime.passes.pump()
      await runtime.effects.idle()
      await runtime.rpc('worker_claim', { ticket_id: tidN, harness: 'antigravity' })
      await runtime.rpc('worker_report', { ticket_id: tidN, state: 'waiting', summary: 'Waiting on user clarification' })
      await new Promise(r => setTimeout(r, 320))
      expect(runtime.store.tickets.get(tidN)!.assignments[1]!.report!.state).toBe('waiting')

      // --- Part B: BYOM stop() kills remote background jobs owned by the ticket ---
      const inR = await runtime.rpc('intake', {
        harness: 'antigravity', conversation_id: 'byom-stop-1', text: 'Run remote background worker', workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeR = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: inR.trigger.trigger_id,
          title: 'Remote BYOM Stop Task',
          runner_mode: 'remote-byom',
          harness: 'byom',
          node_id: 'edge-kill-test',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const tidR = routeR.results[0]!.ticket.ticket_id

      // Directly launch a long-running background job on the remote edge node owned by tidR
      const execRes = await runtime.executor.byomBroker.dispatchOp('edge-kill-test', {
        op: 'exec',
        cwd: wsDir,
        ownerId: tidR,
        command: `${JSON.stringify(process.execPath)} -e "setInterval(() => {}, 10000)"`,
        timeoutMs: 80,
      })
      expect(execRes.ok).toBe(true)

      const beforeStop = await runtime.executor.byomBroker.dispatchOp('edge-kill-test', {
        op: 'has_running_jobs',
        cwd: wsDir,
        ownerId: tidR,
      })
      expect((beforeStop.data as { running: boolean }).running).toBe(true)

      // Stop the ticket via HTTP API -> HybridExecutor.stop() sends kill_owner_jobs over WS + long-poll
      const stopRes = await fetch(`${http.url}/api/tickets/${encodeURIComponent(tidR)}/stop`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
        body: JSON.stringify({ reason: 'Operator stopped hung BYOM ticket' }),
      })
      expect(stopRes.status).toBe(200)

      await waitFor(async () => {
        const check = await runtime.executor.byomBroker.dispatchOp('edge-kill-test', {
          op: 'has_running_jobs',
          cwd: wsDir,
          ownerId: tidR,
        })
        return (check.data as { running: boolean }).running === false
      }, 5000)

      const byomTranscript = await runtime.executor.transcripts.inspect(tidR, 20)
      expect(byomTranscript.some(e => e.event === 'byom.remote_stop_sent' && e.nodeId === 'edge-kill-test')).toBe(true)
    } finally {
      edgeNode.stop()
      await http.close()
      await runtime.stop()
      await new Promise(r => setTimeout(r, 150))
      rmDirSafe(dir)
    }
  }, 20_000)
})
