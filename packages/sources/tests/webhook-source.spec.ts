import { describe, expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import { Effects, HealthBoard, Store, fitImText, wordCount } from '@superagent/core'
import { Commands, Outbox, SourceRegistry, createWebhookSource, createWebhookTrigger, isWebhookUrlAllowed } from '../src/index.js'

describe('Generic Webhook SourceKind & Outbox anti-spam', () => {
  it('validates webhook URLs and allowedHosts wildcards', () => {
    expect(isWebhookUrlAllowed('https://pingcode.corp.local/hooks/reply')).toBe(true)
    expect(isWebhookUrlAllowed('http://127.0.0.1:9000/cb', ['127.0.0.1'])).toBe(true)
    expect(isWebhookUrlAllowed('https://api.corp.local/cb', ['*.corp.local'])).toBe(true)
    expect(isWebhookUrlAllowed('https://evil.example.com/cb', ['*.corp.local'])).toBe(false)
    expect(isWebhookUrlAllowed('file:///etc/passwd')).toBe(false)
    expect(isWebhookUrlAllowed('')).toBe(false)
  })

  it('builds normalized webhook trigger with thread and callback address', () => {
    const trigger = createWebhookTrigger({
      externalId: 'PC-4096',
      actorId: 'alice',
      text: 'Fix payment retry bug',
      callbackUrl: 'https://gateway.corp.local/pingcode/comment',
      title: 'Payment retry bug',
    })
    expect(trigger.source).toBe('webhook')
    expect(trigger.threads).toEqual([{ source: 'webhook', id: 'PC-4096' }])
    expect(trigger.channel).toEqual({
      source: 'webhook',
      thread: 'webhook:PC-4096',
      address: { externalId: 'PC-4096', callbackUrl: 'https://gateway.corp.local/pingcode/comment' },
    })
    expect(trigger.human).toBe(true)
  })

  it('delivers signed JSON payload via Outbox and converges 503 timeouts to reply_unknown without spam', async () => {
    const prevSecret = process.env.TEST_WH_HMAC
    process.env.TEST_WH_HMAC = 'super-secret-key'
    const calls: Array<{ url: string; headers: Record<string, string>; body: string }> = []

    const mockFetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      calls.push({
        url,
        headers: (init?.headers ?? {}) as Record<string, string>,
        body: String(init?.body ?? ''),
      })
      if (url.includes('/flaky')) {
        return new Response('Service Unavailable', { status: 503 })
      }
      if (url.includes('/gone')) {
        return new Response('Not Found', { status: 404 })
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 })
    }) as unknown as typeof fetch

    const store = new Store(':memory:')
    const board = new HealthBoard()
    const effects = new Effects(store, board)
    const registry = new SourceRegistry(() => store.settings(), board)
    registry.register(createWebhookSource({ fetchImpl: mockFetch }) as never)
    store.saveSettings({
      ...store.settings(),
      sources: {
        ...store.settings().sources,
        webhook: {
          enabled: true,
          config: { hmacSecretEnv: 'TEST_WH_HMAC', allowedHosts: ['hooks.test'] },
        },
      },
    })

    const outbox = new Outbox({
      store,
      effects,
      sources: registry,
      commands: new Commands(() => ({})),
      state: {
        get: k => store.get(k),
        set: (k, v) => { if (v === undefined) store.delete(k); else store.set(k, v) },
        keys: f => store.keys(f),
      },
      paused: () => false,
    })

    effects.start()
    try {
      outbox.send({
        id: 'wh-ok-1',
        kind: 'reply',
        ticketId: 'tk-1',
        text: 'Need confirmation on API version',
        channel: {
          source: 'webhook',
          thread: 'webhook:PC-1',
          address: { externalId: 'PC-1', callbackUrl: 'https://hooks.test/ok' },
        },
      })
      await outbox.sent()
      expect(outbox.status('wh-ok-1')).toBe('sent')
      expect(calls).toHaveLength(1)
      const parsedBody = JSON.parse(calls[0]!.body) as Record<string, unknown>
      expect(parsedBody).toMatchObject({
        event: 'reply',
        receipt_id: 'wh-ok-1',
        ticket_id: 'tk-1',
        external_id: 'PC-1',
        text: 'Need confirmation on API version',
      })
      const expectedSig = `sha256=${createHmac('sha256', 'super-secret-key').update(calls[0]!.body).digest('hex')}`
      expect(calls[0]!.headers['x-superagent-signature']).toBe(expectedSig)

      outbox.send({
        id: 'wh-flaky-1',
        kind: 'reply',
        ticketId: 'tk-2',
        text: 'Timeout test',
        channel: {
          source: 'webhook',
          thread: 'webhook:PC-2',
          address: { externalId: 'PC-2', callbackUrl: 'https://hooks.test/flaky' },
        },
      })
      await outbox.sent()
      expect(outbox.status('wh-flaky-1')).toBe('reply_unknown')
      expect(calls).toHaveLength(2)

      outbox.send({
        id: 'wh-gone-1',
        kind: 'reply',
        ticketId: 'tk-3',
        text: 'Deleted issue test',
        channel: {
          source: 'webhook',
          thread: 'webhook:PC-3',
          address: { externalId: 'PC-3', callbackUrl: 'https://hooks.test/gone' },
        },
      })
      await outbox.sent()
      expect(outbox.status('wh-gone-1')).toBe('dropped')
    } finally {
      await effects.drain()
      store.close()
      if (prevSecret === undefined) delete process.env.TEST_WH_HMAC
      else process.env.TEST_WH_HMAC = prevSecret
    }
  })

  it('fitImText safely caps long multilingual messages within 100 words', () => {
    const longMsg = Array.from({ length: 130 }, (_, i) => `word${i}`).join(' ')
    const fitted = fitImText(longMsg)
    expect(wordCount(fitted)).toBeLessThanOrEqual(100)
    expect(fitted.endsWith('…')).toBe(true)
  })
})
