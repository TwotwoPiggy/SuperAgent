import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import { Store } from '@superagent/core'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import {
  ClarifySessionRouter,
  DeliveryOutcomeUnknownError,
  FEISHU_UUID_RETRY_WINDOW_MS,
  FrozenDraftManager,
  InboundAckTimeoutError,
  classifyDeliveryFailure,
  parseNumberedClarifyAnswers,
  withInboundAckDeadline,
  type SourceKind,
} from '@superagent/sources'

describe('Phase 3B: IM reply_unknown State Machine, 2.5s Inbound Ack Guard, Frozen Drafts & 2-Stage Clarify Router', () => {
  it('distinguishes uuid-window retries from non-idempotent reply_unknown suppression and enforces 2.5s inbound deadline', async () => {
    const startMs = 1_700_000_000_000
    const timeoutErr = new DeliveryOutcomeUnknownError('HTTP request timed out after write')

    // Feishu (`uuid-window`): retries with same sendKey within 55m, settles to `reply_unknown` past 55m
    const withinWindow = classifyDeliveryFailure({
      error: timeoutErr,
      idempotency: 'uuid-window',
      firstAttemptAtMs: startMs,
      attempts: 1,
      nowMs: startMs + 10 * 60_000,
    })
    expect(withinWindow.action).toBe('retry')

    const pastWindow = classifyDeliveryFailure({
      error: timeoutErr,
      idempotency: 'uuid-window',
      firstAttemptAtMs: startMs,
      attempts: 5,
      nowMs: startMs + FEISHU_UUID_RETRY_WINDOW_MS + 1000,
    })
    expect(pastWindow.action).toBe('reply_unknown')

    // Non-idempotent channel (`none`, e.g. DingTalk sessionWebhook): NEVER auto-retries indeterminate errors!
    const unkeyed = classifyDeliveryFailure({
      error: timeoutErr,
      idempotency: 'none',
      firstAttemptAtMs: startMs,
      attempts: 1,
      nowMs: startMs + 500,
    })
    expect(unkeyed.action).toBe('reply_unknown')

    // Definite unsent error (e.g. 429 rate limit) retries up to 3 times then `reply_failed`
    expect(classifyDeliveryFailure({
      error: new Error('HTTP 429 rate limit'),
      idempotency: 'none',
      firstAttemptAtMs: startMs,
      attempts: 2,
    }).action).toBe('retry')
    expect(classifyDeliveryFailure({
      error: new Error('HTTP 429 rate limit'),
      idempotency: 'none',
      firstAttemptAtMs: startMs,
      attempts: 3,
    }).action).toBe('reply_failed')

    // 2.5s inbound ack deadline throws status=500 InboundAckTimeoutError when slow
    await expect(withInboundAckDeadline(
      () => new Promise(resolve => setTimeout(resolve, 120)),
      30,
    )).rejects.toThrow(InboundAckTimeoutError)
  })

  it('settles unkeyed channel timeout into reply_unknown without duplicate sends, and supports confirm / generation+1 resend via HTTP API', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-outbox-unknown-'))
    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: dir,
      dbPath: ':memory:',
      skipLock: true,
    })

    const sentAttempts: Array<{ sendKey?: string; gen?: number }> = []
    let failIndeterminate = true

    const webhookSource: SourceKind = {
      kind: 'dingtalk',
      title: { zh: '钉钉', en: 'DingTalk' },
      description: { zh: '钉钉会话回复', en: 'DingTalk session webhook' },
      schema: z.object({}).passthrough(),
      fields: [],
      health: ['dingtalk'],
      channel: {
        idempotency: 'none',
        async send(_host, message) {
          sentAttempts.push({ sendKey: message.sendKey, gen: message.deliveryGeneration })
          if (failIndeterminate) {
            throw new DeliveryOutcomeUnknownError('sessionWebhook socket hang up after write')
          }
          return 'sent'
        },
      },
    }
    const unreg = runtime.sources.register(webhookSource)
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })
    const hdrs = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }

    try {
      runtime.outbox.send({
        id: 'msg-dt-1',
        channel: { source: 'dingtalk', thread: 'dingtalk:chat-1', address: { webhook: 'ok' } },
        text: 'Deployment check finished.',
        kind: 'reply',
      })
      await runtime.outbox.sent()

      // Only 1 send attempt occurred — auto-retry was suppressed and receipt settled into `reply_unknown`!
      expect(sentAttempts).toHaveLength(1)
      const firstSendKey = sentAttempts[0]!.sendKey
      expect(firstSendKey).toBeTruthy()
      expect(runtime.outbox.status('msg-dt-1')).toBe('reply_unknown')

      // Operator triggers `/api/outbox/msg-dt-1/resend` -> bumps generation to 2 with a brand-new sendKey!
      failIndeterminate = false
      const resendRes = await fetch(`${http.url}/api/outbox/msg-dt-1/resend`, { method: 'POST', headers: hdrs, body: '{}' })
      expect(resendRes.status).toBe(200)
      await runtime.outbox.sent()

      expect(sentAttempts).toHaveLength(2)
      expect(sentAttempts[1]!.gen).toBe(2)
      expect(sentAttempts[1]!.sendKey).not.toBe(firstSendKey)
      expect(runtime.outbox.status('msg-dt-1')).toBe('sent')

      // Also verify `/api/outbox/:id/confirm` settles `reply_unknown` -> `sent` with 0 network sends
      failIndeterminate = true
      runtime.outbox.send({
        id: 'msg-dt-2',
        channel: { source: 'dingtalk', thread: 'dingtalk:chat-1', address: { webhook: 'ok' } },
        text: 'Second message.',
        kind: 'reply',
      })
      await runtime.outbox.sent()
      expect(runtime.outbox.status('msg-dt-2')).toBe('reply_unknown')

      const confirmRes = await fetch(`${http.url}/api/outbox/msg-dt-2/confirm`, { method: 'POST', headers: hdrs, body: '{}' })
      expect(confirmRes.status).toBe(200)
      expect(runtime.outbox.status('msg-dt-2')).toBe('sent')
      expect(sentAttempts).toHaveLength(3)
    } finally {
      unreg()
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('enforces requester-only frozen draft cards and 2-stage group-chat clarification routing (0-token fast path + >=0.75 classifier + speaker-bound confirm)', async () => {
    const store = new Store(':memory:')
    try {
      // 1. Frozen Draft Card: blocks non-requester & freezes after first click
      const drafts = new FrozenDraftManager(store)
      drafts.createDraft({
        draftId: 'dr-1',
        ticketId: 'tk-1',
        threadKey: 'feishu:oc_1:om_1',
        requesterActorId: 'ou_alice',
        fingerprint: 'fp-123',
        summary: 'git push origin main',
      })

      const bystanderClick = drafts.handleAction({ draftId: 'dr-1', senderId: 'ou_mallory', action: 'confirm' })
      expect(bystanderClick.accepted).toBe(false)
      if (!bystanderClick.accepted) expect(bystanderClick.reason).toBe('not_requester')

      const ownerClick = drafts.handleAction({ draftId: 'dr-1', senderId: 'ou_alice', action: 'confirm' })
      expect(ownerClick.accepted).toBe(true)

      const duplicateClick = drafts.handleAction({ draftId: 'dr-1', senderId: 'ou_alice', action: 'confirm' })
      expect(duplicateClick.accepted).toBe(false)
      if (!duplicateClick.accepted) expect(duplicateClick.reason).toBe('already_settled')

      // 2. Numbered answer parser (`Q1:`, `第2题：`, `3.`)
      const parsed = parseNumberedClarifyAnswers('Q1: 使用 PostgreSQL\n补充在主库\n第2题：保留 30 天', 2)
      expect(parsed).toEqual([
        { questionNumber: 1, text: '使用 PostgreSQL\n补充在主库' },
        { questionNumber: 2, text: '保留 30 天' },
      ])

      // 3. Two-Stage ClarifySessionRouter
      let classifierCalls = 0
      let mockClsResult = { ok: true, question: 2, guess: 2, confidence: 0.55 }
      const router = new ClarifySessionRouter(store, async () => {
        classifierCalls++
        return mockClsResult
      })

      router.openSession({
        sessionId: 'cl-1',
        ticketId: 'tk-1',
        threadKey: 'feishu:oc_1:om_1',
        title: 'Database backup policy',
        botMessageId: 'om_bot_q',
        questions: ['Which database engine?', 'How many days retention?'],
      })

      // Fast Path (`Q1:` regex): 0 classifier calls!
      const r1 = await router.routeReply({
        threadKey: 'feishu:oc_1:om_1',
        speakerId: 'ou_alice',
        text: 'Q1: PostgreSQL 16',
        isGroup: true,
      })
      expect(classifierCalls).toBe(0)
      expect(r1.handled && r1.kind === 'recorded' && r1.path === 'fast-path').toBe(true)

      // Ambiguous unnumbered reply in group chat -> invokes classifier (confidence 0.55 < 0.75) -> asks speaker-bound confirmation!
      const r2 = await router.routeReply({
        threadKey: 'feishu:oc_1:om_1',
        speakerId: 'ou_bob',
        text: '30 days is enough',
        isGroup: true,
      })
      expect(classifierCalls).toBe(1)
      expect(r2.handled && r2.kind === 'ask_confirm' && r2.guessedQuestion === 2).toBe(true)

      // Different user clicking/saying "确认" is ignored (`wrong_confirmer`)!
      const wrongUserConfirm = await router.routeReply({
        threadKey: 'feishu:oc_1:om_1',
        speakerId: 'ou_mallory',
        text: '确认',
        isGroup: true,
      })
      expect(wrongUserConfirm).toEqual({ handled: false, reason: 'wrong_confirmer' })

      // Original speaker `ou_bob` replies "确认" -> settles Q2 & completes session with 0 extra classifier calls!
      const bobConfirm = await router.routeReply({
        threadKey: 'feishu:oc_1:om_1',
        speakerId: 'ou_bob',
        text: '确认',
        isGroup: true,
      })
      expect(classifierCalls).toBe(1)
      expect(bobConfirm.handled && bobConfirm.kind === 'recorded' && bobConfirm.allAnswered).toBe(true)
    } finally {
      store.close()
    }
  })
})
