import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runDoctor } from '@superagent/cli'
import {
  SuperAgentRuntime, createMcpMessageHandler, startDaemonHttpServer,
} from '@superagent/daemon'
import { ByomNodeClient } from '@superagent/executor'
import { WatchdogController, computeFindingsFingerprint, runWatchdogAudit } from '@superagent/watchdog'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 60 })
}

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, intervalMs = 40): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise(r => setTimeout(r, intervalMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe('Full-Featured Super Agent End-to-End Verification', () => {
  it('executes remote-byom Worker end-to-end with Bearer auth, remote worktree, file edits, and edge async job wakeup', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-byom-e2e-'))
    const stateDir = join(dir, 'state')
    const remoteRepo = join(dir, 'remote-repo')
    const byomWorkRoot = join(dir, 'byom-work')
    mkdirSync(remoteRepo, { recursive: true })
    writeFileSync(join(remoteRepo, 'hello.txt'), 'hello-before\n', 'utf8')
    execFileSync('git', ['init'], { cwd: remoteRepo, stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['add', '.'], { cwd: remoteRepo, stdio: 'ignore', windowsHide: true })
    execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], {
      cwd: remoteRepo, stdio: 'ignore', windowsHide: true,
    })

    let llmStep = 0
    const seenMessages: string[] = []
    const mockLlmFetch: typeof fetch = async (_url, init) => {
      llmStep++
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string | null }> }
      for (const m of body.messages) {
        if (m.content) seenMessages.push(m.content)
      }
      if (llmStep === 1) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Reading and editing remote file via BYOM node.',
              tool_calls: [
                { id: 'c1', type: 'function', function: { name: 'list_files', arguments: JSON.stringify({ path: '.' }) } },
                { id: 'c2', type: 'function', function: { name: 'edit_file', arguments: JSON.stringify({ path: 'hello.txt', target: 'hello-before', replacement: 'hello-byom-after' }) } },
                {
                  id: 'c3',
                  type: 'function',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({
                      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('remote-bg-ok'), 220)"`,
                      timeoutMs: 100,
                    }),
                  },
                },
              ],
            },
          }],
        }), { status: 200 })
      }
      if (llmStep === 2) {
        // Yield while remote BYOM background job is still running; should be woken by POST /api/byom/event!
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Awaiting remote background job completion.' } }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: 'Remote BYOM task completed.',
            tool_calls: [{
              id: 'c4',
              type: 'function',
              function: {
                name: 'superagent_worker_report',
                arguments: JSON.stringify({ state: 'ready', summary: 'Edited hello.txt on remote BYOM node and verified async job.' }),
              },
            }],
          },
        }],
      }), { status: 200 })
    }

    const token = 'secret-byom-token-123'
    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: remoteRepo,
      skipLock: true,
      byomToken: token,
      llmFetch: mockLlmFetch,
    })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0, byomToken: token })

    // Verify unauthorized BYOM registration is rejected with 401
    const unauthRes = await fetch(`${http.url}/api/byom/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
      body: JSON.stringify({ nodeId: 'bad-node', hostname: 'x', platform: 'win32', workspaces: [] }),
    })
    expect(unauthRes.status).toBe(401)

    const edgeNode = new ByomNodeClient({
      serverUrl: http.url,
      nodeId: 'edge-pc-1',
      workspaces: [remoteRepo],
      logsDir: join(dir, 'byom-logs'),
      workRoot: byomWorkRoot,
      token,
      pollIntervalMs: 50,
    })

    try {
      await edgeNode.start()

      // Check GET /api/byom/nodes
      const nodesRes = await fetch(`${http.url}/api/byom/nodes`, {
        headers: { 'x-orchestrator-request': '1' },
      })
      const nodesJson = await nodesRes.json() as { nodes: Array<{ nodeId: string; status: string }> }
      expect(nodesJson.nodes.some(n => n.nodeId === 'edge-pc-1' && n.status === 'online')).toBe(true)

      // Intake & route directly to remote-byom edge-pc-1
      const intake = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'byom-conv',
        text: 'Update hello.txt on edge node',
        workspace: remoteRepo,
      }) as { trigger: { trigger_id: string } }

      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Edge BYOM update',
          worktree_name: 'edge-hello',
          runner_mode: 'remote-byom',
          node_id: 'edge-pc-1',
          workspace: remoteRepo,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id

      await runtime.passes.pump()

      await waitFor(() => runtime.store.tickets.get(ticketId)?.ended?.outcome === 'completed', 10_000)

      const finished = runtime.store.tickets.get(ticketId)!
      expect(finished.ended?.outcome).toBe('completed')
      expect(finished.assignments[0]?.runner).toMatchObject({ mode: 'remote-byom', harness: 'byom', nodeId: 'edge-pc-1' })

      // Verify remote worktree file was genuinely modified on edge node
      const remoteDir = join(byomWorkRoot, finished.execution!.name)
      expect(existsSync(join(remoteDir, 'hello.txt'))).toBe(true)
      expect(readFileSync(join(remoteDir, 'hello.txt'), 'utf8')).toContain('hello-byom-after')

      // Verify remote background job completion woke the cloud LLM via /api/byom/event
      expect(seenMessages.some(m => m.includes('remote-bg-ok') && m.includes('edge-pc-1'))).toBe(true)

      // Verify /api/byom/dispatch REST API works
      const dispRes = await fetch(`${http.url}/api/byom/dispatch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
        body: JSON.stringify({ nodeId: 'edge-pc-1', command: `${JSON.stringify(process.execPath)} -e "console.log('ping-edge')"` }),
      })
      expect(dispRes.status).toBe(200)
      const dispJson = await dispRes.json() as { ok: boolean; stdout: string }
      expect(dispJson.ok).toBe(true)
      expect(dispJson.stdout).toContain('ping-edge')
    } finally {
      edgeNode.stop()
      await http.close()
      await runtime.stop()
      await new Promise(r => setTimeout(r, 150))
      rmDirSafe(dir)
    }
  }, 20_000)

  it('wakes an idle/waiting Headless Worker automatically when a follow-up human message arrives on its subscribed thread', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-followup-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })

    let turn = 0
    let sawFollowupText = false
    const mockLlmFetch: typeof fetch = async (_url, init) => {
      turn++
      const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string | null }> }
      const joined = body.messages.map(m => m.content ?? '').join('\n')
      if (joined.includes('use port 9090 instead')) sawFollowupText = true

      if (turn === 1) {
        // First turn reports waiting for human clarification and exits turn
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Asking human which port to use.',
              tool_calls: [{
                id: 'w1',
                type: 'function',
                function: {
                  name: 'superagent_worker_report',
                  arguments: JSON.stringify({ state: 'waiting', summary: 'Waiting for target port number from human.' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }
      if (turn === 2) {
        // End first turn cleanly without further tool calls
        return new Response(JSON.stringify({
          choices: [{ message: { content: 'Paused waiting for answer.' } }],
        }), { status: 200 })
      }
      // Woken continuation turn after human follow-up arrives on subscribed thread!
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: 'Got port 9090, finishing.',
            tool_calls: [{
              id: 'w2',
              type: 'function',
              function: {
                name: 'superagent_worker_report',
                arguments: JSON.stringify({ state: 'ready', summary: 'Configured service on port 9090 as instructed.' }),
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

    try {
      const intake1 = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-resume',
        text: 'Configure HTTP server port',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }

      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake1.trigger.trigger_id,
          title: 'Configure HTTP server port',
          runner_mode: 'headless',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id

      await runtime.passes.pump()
      // Wait for first turn to finish and go waiting/idle
      await waitFor(() => {
        const t = runtime.store.tickets.get(ticketId)
        return t?.assignments[0]?.report?.state === 'waiting' && runtime.executor.activeCount() === 0
      }, 6000)

      // Human sends follow-up on the SAME conversation -> subscribed thread passthrough wakes continuation turn!
      await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-resume',
        text: 'Please use port 9090 instead',
        workspace: wsDir,
      })

      await waitFor(() => runtime.store.tickets.get(ticketId)?.ended?.outcome === 'completed', 6000)
      expect(sawFollowupText).toBe(true)

      // Verify persistent transcript exists on disk
      const transcriptEntries = await runtime.executor.transcripts.inspect(ticketId, 50)
      expect(transcriptEntries.length).toBeGreaterThanOrEqual(2)
    } finally {
      await runtime.stop()
      rmDirSafe(dir)
    }
  }, 15_000)

  it('runs Watchdog tiered self-healing with transcript semantic inspection, auto-retry, note delivery, and prompt hot-update', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-wd-heal-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })

    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      // Create a ticket and put it into a stalled working state + delivery failure scenario
      const intake = await runtime.rpc('intake', {
        harness: 'copilot',
        conversation_id: 'wd-1',
        text: 'Investigate flaky build',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Investigate flaky build',
          runner_mode: 'native-ide',
          harness: 'copilot',
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await runtime.effects.idle()

      await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'copilot' })
      runtime.executor.transcripts.append(ticketId, { step: 1, event: 'stuck_loop', detail: 'Retrying same failing command' })

      // Backdate ticket.updatedAt to simulate 35m stalled ticket
      const tk = runtime.store.tickets.get(ticketId)!
      tk.updatedAt = new Date(Date.now() - 35 * 60_000).toISOString()
      runtime.store.tickets.save(tk)

      let llmSawTranscript = false
      const hybridFetch: typeof fetch = async (input, init) => {
        const url = String(input)
        if (url.includes('mock-llm.local')) {
          const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ content: string }> }
          if (body.messages.some(m => m.content.includes('Retrying same failing command'))) {
            llmSawTranscript = true
          }
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: JSON.stringify({
                  summary: 'Worker appears stuck retrying the same command; sending corrective note and refining delivery prompt.',
                  actions: [
                    { kind: 'send_note', ticketId, text: 'Stop retrying the same command; inspect error log first.' },
                    { kind: 'update_prompt', section: 'delivery', append: 'Never retry the exact same failing command more than twice without inspecting logs.' },
                  ],
                }),
              },
            }],
          }), { status: 200 })
        }
        return fetch(input, init)
      }

      const report = await runWatchdogAudit({
        serverUrl: http.url,
        stalledMinutes: 20,
        autoHeal: 'full',
        llmConfig: { baseUrl: 'http://mock-llm.local/v1', apiKey: 'test-key', model: 'deepseek-chat' },
        fetchImpl: hybridFetch,
      })

      expect(report.findings.some(f => f.kind === 'stalled_working' && f.ticketId === ticketId)).toBe(true)
      expect(llmSawTranscript).toBe(true)
      expect(report.semanticAnalysis).toContain('stuck retrying')
      expect(report.actionsTaken.some(a => a.includes('sent corrective note'))).toBe(true)
      expect(report.actionsTaken.some(a => a.includes("hot-updated prompt section 'delivery'"))).toBe(true)

      // Confirm ticket actually received the [Watchdog] note and prompt revision incremented with source='watchdog'
      const updatedTicket = runtime.store.tickets.get(ticketId)!
      expect(updatedTicket.inputs.some(i => i.kind === 'note' && i.text.includes('[Watchdog]'))).toBe(true)
      const latestPrompt = runtime.prompts.current()
      expect(latestPrompt.revision).toBe(1)
      expect(latestPrompt.source).toBe('watchdog')
      expect(latestPrompt.config.delivery).toContain('Never retry the exact same failing command')
    } finally {
      await http.close()
      await runtime.stop()
      rmDirSafe(dir)
    }
  })

  it('enforces MCP role filtering, IDE outbox round-trip, Router sleep guard, source hot-reload, Panel APIs, and CLI doctor', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-roles-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })

    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })
    const hdrs = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }

    try {
      // 1. Role-filtered MCP Server handlers
      const routerMcp = createMcpMessageHandler((m, p) => runtime.rpc(m, p), { role: 'router' })
      const workerMcp = createMcpMessageHandler((m, p) => runtime.rpc(m, p), { role: 'worker' })

      const routerList = await routerMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } }
      expect(routerList.result.tools.some(t => t.name === 'superagent_route')).toBe(true)
      expect(routerList.result.tools.some(t => t.name === 'superagent_byom_nodes')).toBe(true)
      expect(routerList.result.tools.some(t => t.name === 'superagent_watchdog')).toBe(true)
      expect(routerList.result.tools.some(t => t.name === 'superagent_worker_claim')).toBe(false)

      // Calling a Worker tool on a Router MCP returns JSON-RPC error
      const blockedCall = await routerMcp({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: { name: 'superagent_worker_claim', arguments: { ticket_id: 'x', harness: 'antigravity' } },
      }) as { error?: { code: number; message: string } }
      expect(blockedCall.error?.code).toBe(-32602)

      const workerList = await workerMcp({ jsonrpc: '2.0', id: 3, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } }
      expect(workerList.result.tools.some(t => t.name === 'superagent_worker_claim')).toBe(true)
      expect(workerList.result.tools.some(t => t.name === 'superagent_route')).toBe(false)

      // 2. Router global job_start guard rejects sleep
      await expect(runtime.rpc('job_start', { command: 'sleep 10' })).rejects.toThrow(/Router guard/)

      // 3. IDE Outbox bidirectional delivery: intake -> route with acknowledgement -> superagent_ide_outbox consumes it
      const intake = await runtime.rpc('intake', {
        harness: 'qoder',
        conversation_id: 'q-outbox-1',
        text: 'Add logging middleware',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }

      await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Add logging middleware',
          acknowledgement: 'Accepted: adding logging middleware.',
          runner_mode: 'native-ide',
          harness: 'qoder',
        }],
      })
      await runtime.passes.pump()
      await runtime.outbox.sent()

      const outboxRes = await runtime.rpc('ide_outbox', {
        harness: 'qoder',
        conversation_id: 'q-outbox-1',
        consume: true,
      }) as { entries: Array<{ text: string; kind: string }> }
      expect(outboxRes.entries).toHaveLength(1)
      expect(outboxRes.entries[0]!.text).toContain('Accepted: adding logging middleware.')

      // Second read returns empty since consumed
      const outboxAgain = await runtime.rpc('ide_outbox', {
        harness: 'qoder',
        conversation_id: 'q-outbox-1',
      }) as { entries: unknown[] }
      expect(outboxAgain.entries).toHaveLength(0)

      // 4. Panel REST APIs: /api/evals, /api/jobs, /api/outbox, hot-reload source:cron, poll source
      const [evalsRes, jobsRes, obRes] = await Promise.all([
        fetch(`${http.url}/api/evals`, { headers: hdrs }),
        fetch(`${http.url}/api/jobs`, { headers: hdrs }),
        fetch(`${http.url}/api/outbox`, { headers: hdrs }),
      ])
      expect(evalsRes.status).toBe(200)
      expect(jobsRes.status).toBe(200)
      expect(obRes.status).toBe(200)

      const revCron = runtime.store.blockRevision('source:cron')
      const cronSave = await fetch(`${http.url}/api/settings/source:cron`, {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({
          revision: revCron,
          value: {
            enabled: true,
            config: {
              jobs: [{ id: 'nightly-check', expression: '* * * * *', prompt: 'Check nightly status', enabled: true }],
            },
          },
        }),
      })
      expect(cronSave.status).toBe(200)
      expect(runtime.board.all.cron?.detail).toContain('1 active cron job')

      const pollRes = await fetch(`${http.url}/api/sources/cron/poll`, { method: 'POST', headers: hdrs, body: '{}' })
      expect(pollRes.status).toBe(200)

      // 5. CLI runDoctor diagnostic check
      const doctor = await runDoctor({ daemonUrl: http.url, stateDir, workspaceDirs: [wsDir], homeDir: dir })
      expect(doctor.ok).toBe(true)
      expect(doctor.sqlite.available).toBe(true)
      expect(doctor.daemon.reachable).toBe(true)
      expect(doctor.daemon.healthy).toBe(true)

      // 6. Compact MCP JSON serialization (no pretty indentation) + Chain-of-Recall job/<id> spill end-to-end
      const statusResp = await routerMcp({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'superagent_status', arguments: {} } }) as {
        result: { content: Array<{ text: string }>; structuredContent: { masterId: string } }
      }
      expect(statusResp.result.content[0]!.text).not.toContain('\n  ')
      expect(JSON.parse(statusResp.result.content[0]!.text).masterId).toBe(statusResp.result.structuredContent.masterId)

      const longJob = await workerMcp({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: {
          name: 'superagent_job_start',
          arguments: {
            owner_id: 'tk-mcp-spill',
            command: `${JSON.stringify(process.execPath)} -e "console.log('MCP_START:' + 'Z'.repeat(5200) + ':MCP_END')"`,
            cwd: wsDir,
            timeout_ms: 4000,
          },
        },
      }) as { result: { structuredContent: { jobId: string; stdoutTruncated: boolean; read: string } } }
      expect(longJob.result.structuredContent.stdoutTruncated).toBe(true)
      expect(longJob.result.structuredContent.read).toBe(`job/${longJob.result.structuredContent.jobId}`)

      const recalled = await routerMcp({
        jsonrpc: '2.0',
        id: 12,
        method: 'tools/call',
        params: { name: 'superagent_read', arguments: { resource: longJob.result.structuredContent.read, offset: 0, limit: 3000 } },
      }) as { result: { structuredContent: { text: string; next_offset: number | null; ticket: string } } }
      expect(recalled.result.structuredContent.text).toContain('MCP_START:')
      expect(recalled.result.structuredContent.next_offset).toBe(3000)
      expect(recalled.result.structuredContent.ticket).toBe('ticket/tk-mcp-spill')

      const jobPage = await workerMcp({
        jsonrpc: '2.0',
        id: 13,
        method: 'tools/call',
        params: { name: 'superagent_job_output', arguments: { job_id: longJob.result.structuredContent.jobId, offset: 3000, limit: 3000 } },
      }) as { result: { structuredContent: { text: string; next_offset: number | null } } }
      expect(jobPage.result.structuredContent.text).toContain(':MCP_END')
      expect(jobPage.result.structuredContent.next_offset).toBeNull()
    } finally {
      await http.close()
      await runtime.stop()
      rmDirSafe(dir)
    }
  }, 15_000)

  it('deduplicates Watchdog LLM semantic audits via stable anomaly fingerprint and persisted cooldown file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-wd-cool-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    const cooldownFile = join(stateDir, 'watchdog-cooldown.json')
    mkdirSync(wsDir, { recursive: true })

    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      // Create a stalled ticket
      const intake = await runtime.rpc('intake', { harness: 'copilot', conversation_id: 'wd-cool', text: 'Build stuck', workspace: wsDir }) as { trigger: { trigger_id: string } }
      const routed = await runtime.rpc('route', {
        decisions: [{ kind: 'accept', trigger_id: intake.trigger.trigger_id, title: 'Build stuck', runner_mode: 'native-ide', harness: 'copilot' }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      const ticketId = routed.results[0]!.ticket.ticket_id
      await runtime.passes.pump()
      await runtime.effects.idle()
      await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'copilot' })

      const baseNow = Date.now()
      const tk = runtime.store.tickets.get(ticketId)!
      tk.updatedAt = new Date(baseNow - 35 * 60_000).toISOString()
      runtime.store.tickets.save(tk)

      let llmCalls = 0
      const mockFetch: typeof fetch = async (input, init) => {
        if (String(input).includes('mock-llm.local')) {
          llmCalls++
          return new Response(JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ summary: `Audit #${llmCalls}`, actions: [] }) } }],
          }), { status: 200 })
        }
        return fetch(input, init)
      }

      const llmConfig = { baseUrl: 'http://mock-llm.local/v1', apiKey: 'k', model: 'deepseek-chat' }
      const ctrl = new WatchdogController({
        serverUrl: http.url,
        autoHeal: 'off',
        stalledMinutes: 20,
        semanticCooldownSeconds: 900,
        cooldownFile,
        llmConfig,
        fetchImpl: mockFetch,
      })

      // 1. First audit triggers LLM and persists cooldown state
      const r1 = await ctrl.runOnce(baseNow)
      expect(llmCalls).toBe(1)
      expect(r1.semanticAnalysis).toBe('Audit #1')
      expect(r1.semanticSkippedReason).toBeUndefined()
      expect(existsSync(cooldownFile)).toBe(true)

      // 2. Second audit 2 minutes later: elapsed minutes in `detail` changed (35m -> 37m), but stable fingerprint matches -> skipped!
      const r2 = await ctrl.runOnce(baseNow + 120_000)
      expect(llmCalls).toBe(1)
      expect(r2.semanticSkippedReason).toBe('cooldown')
      expect(r2.findingsFingerprint).toBe(r1.findingsFingerprint)
      expect(computeFindingsFingerprint(r2.findings)).toBe(r1.findingsFingerprint)

      // 3. One-shot call (simulating cron `--once`) reads persisted cooldownFile -> also skipped!
      const rOnce = await runWatchdogAudit({
        serverUrl: http.url,
        autoHeal: 'off',
        stalledMinutes: 20,
        semanticCooldownSeconds: 900,
        cooldownFile,
        llmConfig,
        nowMs: baseNow + 300_000,
        fetchImpl: mockFetch,
      })
      expect(llmCalls).toBe(1)
      expect(rOnce.semanticSkippedReason).toBe('cooldown')

      // 4. After cooldown expires (> 900s), LLM runs again
      const r3 = await ctrl.runOnce(baseNow + 905_000)
      expect(llmCalls).toBe(2)
      expect(r3.semanticAnalysis).toBe('Audit #2')

      // 5. Recovery (0 findings) clears cooldown; subsequent recurrence triggers LLM immediately
      const freshTk = runtime.store.tickets.get(ticketId)!
      freshTk.updatedAt = new Date(baseNow + 910_000).toISOString()
      runtime.store.tickets.save(freshTk)
      const rHealthy = await ctrl.runOnce(baseNow + 915_000)
      expect(rHealthy.healthy).toBe(true)

      const stalledAgain = runtime.store.tickets.get(ticketId)!
      stalledAgain.updatedAt = new Date(baseNow + 915_000 - 30 * 60_000).toISOString()
      runtime.store.tickets.save(stalledAgain)
      const r4 = await ctrl.runOnce(baseNow + 920_000)
      expect(llmCalls).toBe(3)
      expect(r4.semanticAnalysis).toBe('Audit #3')
    } finally {
      await http.close()
      await runtime.stop()
      rmDirSafe(dir)
    }
  })
})
