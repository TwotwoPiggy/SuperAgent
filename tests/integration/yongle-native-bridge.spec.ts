import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  Prompts, Store, detectEcosystemBridges, detectToolExternalWrite, readResource,
  type Ticket,
} from '@superagent/core'
import { AsyncJobManager, OpenAICompatRunner, StageCoordinator, createLocalExecutionBackend } from '@superagent/executor'
import { SuperAgentRuntime, YongleKnowledgeBridge, startDaemonHttpServer } from '@superagent/daemon'

const dirs: string[] = []
function makeTmp(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  dirs.push(dir)
  return dir
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop()!
    try { rmSync(d, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

describe('Yongle Dadian native integration with Universal SuperAgent', () => {
  it('detects Yongle across non-Antigravity environments and allows readonly MCP tools in ExternalWriteGuardrail', () => {
    const ws = makeTmp('sa-yongle-ws-')
    const fakeHome = makeTmp('sa-yongle-home-')

    // Empty environment: not detected
    const empty = detectEcosystemBridges(ws, undefined, fakeHome)
    expect(empty.yongle.detected).toBe(false)

    // Create only ~/.yongle_knowledge/config.json (no Antigravity directory at all)
    const userYongle = join(fakeHome, '.yongle_knowledge')
    mkdirSync(userYongle, { recursive: true })
    writeFileSync(join(userYongle, 'config.json'), JSON.stringify({ embedding: { enabled: false } }), 'utf8')

    const detected = detectEcosystemBridges(ws, undefined, fakeHome)
    expect(detected.yongle.detected).toBe(true)
    expect(detected.yongle.mode).toBe('core')
    expect(detected.yongle.levels).toContain('user')

    // Readonly ecosystem MCP whitelist covers yongle_search / yongle_recall / yongle_read / yongle_status
    for (const tool of ['yongle_search', 'yongle_recall', 'yongle_read', 'yongle_status']) {
      const m = detectToolExternalWrite({
        actionSource: 'external-mcp',
        tool: `yongle:${tool}`,
        args: { query: 'utf8' },
      })
      expect(m.matched).toBe(false)
    }
  })

  it('supports superagent_read("yongle/...") search & paginated entry reading (including BYOM remote workers)', async () => {
    const ws = makeTmp('sa-yongle-read-ws-')
    const fakeHome = makeTmp('sa-yongle-read-home-')
    const memDir = join(ws, '.planning', 'yongle', 'memory')
    mkdirSync(memDir, { recursive: true })
    const longBody = '# UTF8 Fix\n\n' + 'PowerShell UTF8 encoding fix details. '.repeat(25)
    writeFileSync(
      join(memDir, '20261205-ps-utf8.md'),
      `---\nid: "20261205-ps-utf8"\ndate: "2026-12-05"\nresolution_type: "bug-fix"\ntags:\n  - powershell\n  - utf8\ncause_summary: "Set OutputEncoding to UTF8 to fix mojibake"\n---\n\n${longBody}\n`,
      'utf8',
    )

    const bridge = new YongleKnowledgeBridge(ws, fakeHome)
    const store = new Store(':memory:')
    const prompts = new Prompts(store)

    const searchRes = await readResource(
      { store, prompts, knowledge: bridge },
      'yongle/search:OutputEncoding',
      0,
      5,
    )
    expect(searchRes.available).toBe(true)
    const hits = searchRes.hits as Array<{ id: string; read: string }>
    expect(hits.length).toBe(1)
    expect(hits[0]!.read).toBe('yongle/project/20261205-ps-utf8')

    const page1 = await readResource(
      { store, prompts, knowledge: bridge },
      'yongle/project/20261205-ps-utf8',
      0,
      150,
    )
    expect(page1.found).toBe(true)
    expect(page1.truncated).toBe(true)
    expect(typeof page1.nextOffset).toBe('number')

    // Graceful degradation when knowledge bridge is not configured
    const unavail = await readResource({ store, prompts }, 'yongle/project/20261205-ps-utf8')
    expect(unavail.available).toBe(false)
    store.close()
  })

  it('deduplicates millisecond FTS [yongle hint] on repeated failing commands in OpenAICompatRunner', async () => {
    const ws = makeTmp('sa-yongle-hint-ws-')
    const fakeHome = makeTmp('sa-yongle-hint-home-')
    const memDir = join(ws, '.planning', 'yongle', 'memory')
    mkdirSync(memDir, { recursive: true })
    writeFileSync(
      join(memDir, '20261205-enoent-fix.md'),
      `---\nid: "20261205-enoent-fix"\ncause_summary: "Run pnpm build before starting worker"\n---\n\nMissing dist folder ENOENT_CUSTOM_XYZ fix.\n`,
      'utf8',
    )

    const bridge = new YongleKnowledgeBridge(ws, fakeHome)
    const store = new Store(':memory:')
    const prompts = new Prompts(store)
    const jobs = new AsyncJobManager(join(ws, 'jobs'))
    const ticket: Ticket = {
      id: 'tkt-hint-1',
      title: 'Test hint dedup',
      origin: { triggerId: 'trg-1', triggerIds: ['trg-1'], thread: 'ide:1', at: new Date().toISOString() },
      mandate: {
        actor: { source: 'ide', id: 'dev' },
        strength: 'explicit',
        scope: 'fix',
        basis: {},
        policyVersion: 'v1',
        admittedAt: new Date().toISOString(),
      },
      execution: { name: 'hint-test', directory: ws, workspaceDir: ws, assignment: 'fix' },
      assignments: [{ id: 'asgn-1', state: 'running', startedAt: new Date().toISOString() }],
      inputs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    store.tickets.save(ticket)

    const seenToolOutputs: string[] = []
    let turn = 0
    const mockFetch = (async (_url: unknown, init?: { body?: string }) => {
      turn++
      if (init?.body) {
        const body = JSON.parse(init.body) as { messages: Array<{ role: string; content?: string }> }
        const toolMsgs = body.messages.filter(m => m.role === 'tool').map(m => m.content || '')
        if (toolMsgs.length) seenToolOutputs.push(toolMsgs[toolMsgs.length - 1]!)
      }
      if (turn <= 2) {
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: null,
              tool_calls: [{
                id: `call-${turn}`,
                type: 'function',
                function: { name: 'run_command', arguments: JSON.stringify({ command: 'node -e "console.error(\'ENOENT_CUSTOM_XYZ\'); process.exit(1)"' }) },
              }],
            },
          }],
        }), { status: 200 })
      }
      return new Response(JSON.stringify({
        choices: [{
          message: {
            content: null,
            tool_calls: [{
              id: 'call-3',
              type: 'function',
              function: { name: 'superagent_worker_report', arguments: JSON.stringify({ state: 'ready', summary: 'done' }) },
            }],
          },
        }],
      }), { status: 200 })
    }) as unknown as typeof fetch

    const runner = new OpenAICompatRunner(6)
    await runner.run({
      ticket,
      assignment: ticket.assignments[0]!,
      directory: ws,
      settings: store.settings(),
      engine: {
        report: () => {},
        reply: () => ({ id: 'r1', channel: { source: 'ide', id: '1' }, text: '', kind: 'reply', status: 'sent', at: '' }),
        markUnrelated: () => {},
        handback: () => {},
        followForContext: () => {},
        bindThread: () => {},
      } as never,
      store,
      prompts,
      jobs,
      env: {},
      backend: createLocalExecutionBackend(ws, jobs),
      knowledge: bridge,
      errorHintLookup: (err, tid, w) => bridge.lookupErrorHint(err, tid, w),
      initialPrompt: 'Run command twice',
      signal: new AbortController().signal,
      llmFetch: mockFetch,
      appendTranscript: () => {},
    })

    expect(seenToolOutputs.length).toBeGreaterThanOrEqual(2)
    expect(seenToolOutputs[0]).toContain('[yongle hint]')
    expect(seenToolOutputs[1]).not.toContain('[yongle hint]')
    store.close()
  })

  it('ignores .planning/yongle/ in StageCoordinator diff tracking and supports strict-gate draft distillation + HTTP confirm', async () => {
    const ws = makeTmp('sa-yongle-e2e-ws-')
    const stateDir = makeTmp('sa-yongle-e2e-state-')
    const fakeHome = makeTmp('sa-yongle-e2e-home-')

    // 1. Verify StageCoordinator ignores writes to .planning/yongle/
    const coordinator = new StageCoordinator()
    const store = new Store(':memory:')
    const prompts = new Prompts(store)
    const jobs = new AsyncJobManager(join(stateDir, 'jobs'))
    let reportCalled = false
    const dummyTicket: Ticket = {
      id: 'tkt-diff-1',
      title: 'Yongle diff filter',
      origin: { triggerId: 'trg-d', triggerIds: ['trg-d'], thread: 'ide:d', at: new Date().toISOString() },
      mandate: {
        actor: { source: 'ide', id: 'dev' },
        strength: 'explicit',
        scope: 'test',
        basis: {},
        policyVersion: 'v1',
        admittedAt: new Date().toISOString(),
      },
      execution: { name: 'diff-filter', directory: ws, workspaceDir: ws, assignment: 'test' },
      assignments: [{ id: 'a1', state: 'running', startedAt: new Date().toISOString() }],
      inputs: [],
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    store.tickets.save(dummyTicket)
    await coordinator.run(
      {
        kind: 'openai-compat',
        async run(ctx) {
          await ctx.backend!.writeFile('.planning/yongle/drafts/temp.draft.md', 'draft content')
          await ctx.submitGateResult!({ decision: 'pass', reason: 'done', summary: 'ok' })
          return { reported: true, summary: 'ok' }
        },
      },
      {
        ticket: dummyTicket,
        assignment: dummyTicket.assignments[0]!,
        directory: ws,
        settings: store.settings(),
        engine: {
          report: () => { reportCalled = true; return dummyTicket },
          reply: () => ({} as never),
          markUnrelated: () => {},
          handback: () => {},
          followForContext: () => {},
          bindThread: () => {},
        } as never,
        store,
        prompts,
        jobs,
        env: {},
        backend: createLocalExecutionBackend(ws, jobs),
        initialPrompt: 'test',
        signal: new AbortController().signal,
        appendTranscript: () => {},
      },
      'headless',
    )
    expect(reportCalled).toBe(true)
    store.close()

    // 2. Verify strict-gate distillation (dropped skipped, rework recovered -> draft) + HTTP /api/yongle/drafts & confirm
    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: ws, skipLock: true })
    await runtime.ready
    const droppedRes = await runtime.yongle.maybeDistillTicketDraft({
      ticket: dummyTicket,
      outcome: 'dropped',
      stageState: { pipeline: 'coding-3stage', currentStage: 'implement', reworkCount: 1, maxReworks: 2, history: [] },
      workspaceDir: ws,
      settings: runtime.store.settings(),
    })
    expect(droppedRes.skipped).toBe(true)

    const zeroFrictionRes = await runtime.yongle.maybeDistillTicketDraft({
      ticket: dummyTicket,
      outcome: 'completed',
      stageState: { pipeline: 'coding-3stage', currentStage: 'verify', reworkCount: 0, maxReworks: 2, history: [] },
      workspaceDir: ws,
      settings: runtime.store.settings(),
    })
    expect(zeroFrictionRes.skipped).toBe(true)

    const distilled = await runtime.yongle.maybeDistillTicketDraft({
      ticket: dummyTicket,
      outcome: 'completed',
      originText: 'Fix timeout in worker',
      summary: 'Increased backoff and verified tests pass',
      stageState: {
        pipeline: 'coding-3stage',
        currentStage: 'verify',
        reworkCount: 1,
        maxReworks: 2,
        history: [{ stage: 'review', decision: 'rework', reason: 'Missing retry jitter', at: new Date().toISOString() }],
      },
      workspaceDir: ws,
      settings: runtime.store.settings(),
    })
    expect(distilled.ok).toBe(true)
    expect(distilled.draftPath && existsSync(distilled.draftPath)).toBe(true)

    const http = await startDaemonHttpServer(runtime, { port: 0 })
    try {
      const listResp = await fetch(`${http.url}/api/yongle/drafts?workspace=${encodeURIComponent(ws)}`, {
        headers: { 'x-orchestrator-request': '1' },
      })
      expect(listResp.status).toBe(200)
      const listJson = await listResp.json() as { drafts: Array<{ id: string }> }
      expect(listJson.drafts.some(d => d.id === distilled.id)).toBe(true)

      const confirmResp = await fetch(`${http.url}/api/yongle/drafts/confirm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
        body: JSON.stringify({ draftId: distilled.id, targetLevel: 'project', workspace: ws }),
      })
      expect(confirmResp.status).toBe(200)
      const confirmJson = await confirmResp.json() as { ok: boolean; filepath: string }
      expect(confirmJson.ok).toBe(true)
      expect(existsSync(confirmJson.filepath)).toBe(true)
    } finally {
      await http.close()
      await runtime.stop()
      void fakeHome
    }
  })
})
