import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { wordCount } from '@superagent/core'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import type { WorkerRunner } from '@superagent/executor'

async function waitFor(fn: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await fn()) return
    await new Promise(r => setTimeout(r, 30))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe('Generic External Attention Push & Reply-Back E2E', () => {
  const cleanups: Array<() => Promise<void> | void> = []

  afterEach(async () => {
    while (cleanups.length) {
      const fn = cleanups.pop()!
      await fn()
    }
  })

  it('auto-pushes Headless Worker human-gate question to Webhook callback (0-Token) and resumes Worker on /api/tickets/:id/reply', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-attn-e2e-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

    const webhookReceived: Array<Record<string, unknown>> = []
    const callbackServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const chunk of req) chunks.push(Buffer.from(chunk))
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>
      webhookReceived.push(payload)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ok: true }))
    })
    await new Promise<void>(resolve => callbackServer.listen(0, '127.0.0.1', () => resolve()))
    cleanups.push(() => new Promise<void>(resolve => callbackServer.close(() => resolve())))
    const cbAddr = callbackServer.address() as { port: number }
    const callbackUrl = `http://127.0.0.1:${cbAddr.port}/pingcode-callback`

    let runCount = 0
    const seenFollowUps: string[] = []
    const customRunner: WorkerRunner = {
      kind: 'openai-compat',
      async run(ctx) {
        runCount++
        if (runCount === 1) {
          await ctx.submitGateResult?.({
            decision: 'human',
            reason: 'Need clarification on backward compatibility',
            actionRequired: '是否需要兼容旧版 v1 接口？',
          })
          return { reported: true, summary: 'Paused for clarification' }
        }
        const events = ctx.drainEvents?.() ?? []
        for (const e of events) {
          if (e.kind === 'ticket-input') seenFollowUps.push(e.summary)
        }
        await ctx.submitGateResult?.({
          decision: 'pass',
          reason: 'Implemented with v1 compatibility',
          summary: 'Done with v1 compatibility',
        })
        return { reported: true, summary: 'Done with v1 compatibility' }
      },
    }

    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: dir,
      dbPath: ':memory:',
      skipLock: true,
      customRunner,
    })
    // Disable 3-stage pipeline so single-stage pass finishes immediately in test
    runtime.store.saveSettings({
      ...runtime.store.settings(),
      executor: { ...runtime.store.settings().executor, mode: 'headless', gatePipeline: 'off' },
    })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })
    cleanups.push(async () => {
      await http.close()
      await runtime.stop()
    })

    const apiHeaders = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }

    // 1. External platform (e.g. PingCode gateway) submits task
    const intakeRes = await fetch(`${http.url}/api/intake/external`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({
        external_id: 'PC-2026',
        title: 'API compatibility update',
        text: 'Update checkout API',
        actor_id: 'pm-zhang',
        callback_url: callbackUrl,
        auto_accept: true,
      }),
    })
    expect(intakeRes.status).toBe(200)
    const intakeJson = await intakeRes.json() as { ticket?: { ticket_id: string } }
    const ticketId = intakeJson.ticket?.ticket_id
    expect(ticketId).toBeTruthy()

    // 2. Worker asks human -> 0-Token auto-dispatch pushes to Webhook callback AND pushes worker_attention to Router inbox
    await waitFor(() => webhookReceived.length >= 1)
    expect(webhookReceived[0]).toMatchObject({
      event: 'reply',
      ticket_id: ticketId,
      external_id: 'PC-2026',
      text: '是否需要兼容旧版 v1 接口？',
    })

    const inbox = runtime.peekInbox(50)
    const attnRelay = inbox.find(m => (m.payload as { kind?: string })?.kind === 'worker_attention')
    expect(attnRelay).toBeTruthy()
    expect((attnRelay!.payload as { human_action?: string }).human_action).toBe('是否需要兼容旧版 v1 接口？')

    // 3. Human replies via /api/tickets/:id/reply -> wakes Worker to completion
    const replyRes = await fetch(`${http.url}/api/tickets/${encodeURIComponent(ticketId!)}/reply`, {
      method: 'POST',
      headers: apiHeaders,
      body: JSON.stringify({ text: '需要兼容 v1 接口', actor_id: 'pm-zhang', external_message_id: 'cmt-88' }),
    })
    expect(replyRes.status).toBe(200)

    await waitFor(() => runtime.store.tickets.get(ticketId!)?.ended?.outcome === 'completed')
    expect(runCount).toBe(2)
    expect(seenFollowUps.some(s => s.includes('需要兼容 v1 接口'))).toBe(true)
  })

  it('pushes worker_attention on Native worker_gate and safely mirrors >100-word question to IM fallback channel', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-attn-mirror-'))
    cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))

    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: dir,
      dbPath: ':memory:',
      skipLock: true,
    })
    runtime.store.saveSettings({
      ...runtime.store.settings(),
      executor: {
        ...runtime.store.settings().executor,
        mode: 'native',
        autoRelayAttention: true,
        attentionFallback: {
          mode: 'mirror',
          channel: { source: 'feishu', thread: 'feishu:oc_group_1', address: { chatId: 'oc_group_1' } },
        },
      },
    })
    await runtime.start()
    cleanups.push(() => runtime.stop())

    const intake = await runtime.rpc('intake', {
      harness: 'antigravity',
      conversation_id: 'conv-1',
      text: 'Refactor billing service',
    }) as { trigger: { trigger_id: string } }
    const routed = await runtime.rpc('route', {
      decisions: [{ kind: 'accept', trigger_id: intake.trigger.trigger_id, title: 'Refactor billing', runner_mode: 'native-ide', harness: 'antigravity' }],
    }) as { results: Array<{ ticket: { ticket_id: string } }> }
    const ticketId = routed.results[0]!.ticket.ticket_id

    await waitFor(() => runtime.executor.nativeBridge.listPending().some(p => p.ticketId === ticketId))
    await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'antigravity' })

    const longQuestion = Array.from({ length: 120 }, (_, i) => `detail${i}`).join(' ')
    await runtime.rpc('worker_gate', {
      ticket_id: ticketId,
      decision: 'human',
      reason: 'Need product decision',
      actionRequired: longQuestion,
    })

    // Verify Router inbox received structured worker_attention
    const inbox = runtime.peekInbox(50)
    expect(inbox.some(m => (m.payload as { kind?: string })?.kind === 'worker_attention')).toBe(true)

    // Verify both primary ide-chat outbox receipt and mirrored feishu receipt (capped <= 100 words) were queued
    const receipts = runtime.store.receipts.list(20)
    const primaryReceipt = receipts.find(r => r.channel.source === 'ide-chat' && r.ticketId === ticketId)
    const mirrorReceipt = receipts.find(r => r.channel.source === 'feishu' && r.ticketId === ticketId)
    expect(primaryReceipt).toBeTruthy()
    expect(mirrorReceipt).toBeTruthy()
    expect(wordCount(mirrorReceipt!.text)).toBeLessThanOrEqual(100)
  })
})
