/** Generic platform-agnostic Webhook SourceKind for external task systems (PingCode, Jira, Linear, custom gateways). */
import { createHmac } from 'node:crypto'
import { z } from 'zod'
import { AdmissionRowSchema, AllowedSchema, key, type Trigger } from '@superagent/core'
import type { SourceKind } from './contract.js'
import { DeliveryOutcomeUnknownError } from './delivery-policy.js'

export const WEBHOOK_SOURCE = 'webhook'

export const WebhookConfigSchema = z.object({
  defaultCallbackUrl: z.string().trim().default(''),
  allowedHosts: z.array(z.string().trim().min(1)).default([]),
  authHeaderName: z.string().trim().default('Authorization'),
  authHeaderEnv: z.string().trim().default(''),
  hmacSecretEnv: z.string().trim().default(''),
  timeoutMs: z.number().int().min(1000).max(60_000).default(10_000),
  autoAllowExternal: z.boolean().default(true),
}).strict()

export type WebhookConfig = z.infer<typeof WebhookConfigSchema>

export const WebhookPolicySchema = z.object({
  allowed: z.array(AllowedSchema).default([{ id: 'external-operator', name: 'External Platform Operator' }]),
  admission: z.record(z.string(), AdmissionRowSchema).default({}),
}).strict()

export interface WebhookTriggerParams {
  id?: string
  externalId: string
  actorId?: string
  text: string
  title?: string
  workspace?: string
  callbackUrl?: string
  url?: string
  at?: string
  human?: boolean
  meta?: Record<string, unknown>
}

export function createWebhookTrigger(params: WebhookTriggerParams): Trigger {
  const at = params.at ?? new Date().toISOString()
  const threadId = params.externalId.trim()
  const callbackUrl = params.callbackUrl?.trim()
  return {
    id: params.id ?? key('webhook', threadId, at, params.text),
    source: WEBHOOK_SOURCE,
    threads: [{ source: WEBHOOK_SOURCE, id: threadId }],
    actor: { source: WEBHOOK_SOURCE, id: params.actorId?.trim() || 'external-operator' },
    human: params.human ?? true,
    addressed: 'direct',
    at,
    text: params.text,
    channel: {
      source: WEBHOOK_SOURCE,
      thread: `${WEBHOOK_SOURCE}:${threadId}`,
      address: {
        externalId: threadId,
        ...(callbackUrl ? { callbackUrl } : {}),
      },
    },
    ...(params.url ? { url: params.url } : {}),
    meta: {
      externalId: threadId,
      ...(params.title ? { title: params.title } : {}),
      ...(params.workspace ? { workspace: params.workspace } : {}),
      ...(callbackUrl ? { callbackUrl } : {}),
      ...(params.meta ?? {}),
    },
  }
}

export function isWebhookUrlAllowed(urlStr: string, allowedHosts: readonly string[] = []): boolean {
  const trimmed = urlStr.trim()
  if (!trimmed) return false
  let parsed: URL
  try {
    parsed = new URL(trimmed)
  } catch {
    return false
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false
  if (!allowedHosts.length) return true
  const host = parsed.hostname.toLowerCase()
  return allowedHosts.some(rule => {
    const norm = rule.trim().toLowerCase()
    if (!norm) return false
    if (norm.startsWith('*.')) {
      const suffix = norm.slice(1)
      return host.endsWith(suffix) && host.length > suffix.length
    }
    return host === norm
  })
}

export function createWebhookSource(options: { fetchImpl?: typeof fetch } = {}): SourceKind<WebhookConfig> {
  const fetchFn = options.fetchImpl ?? fetch
  let activeConfig: WebhookConfig = WebhookConfigSchema.parse({})

  return {
    kind: WEBHOOK_SOURCE,
    title: { zh: '通用外部 Webhook 事件源', en: 'Generic External Webhook' },
    description: {
      zh: '平台无关的外部任务接入与待确认回调通道（可对接 PingCode / Jira / 企业自研网关），超时严格收敛为 reply_unknown 防刷屏。',
      en: 'Platform-agnostic external task intake and callback channel with reply_unknown anti-spam protection.',
    },
    schema: WebhookConfigSchema,
    health: ['webhook'],
    fields: [
      { key: 'defaultCallbackUrl', type: 'text', label: { zh: '默认回调 URL', en: 'Default callback URL' } },
      { key: 'authHeaderName', type: 'text', label: { zh: '鉴权请求头名', en: 'Auth header name' }, advanced: true },
      { key: 'authHeaderEnv', type: 'text', label: { zh: '鉴权值环境变量名', en: 'Auth header env var' }, advanced: true },
      { key: 'hmacSecretEnv', type: 'text', label: { zh: 'HMAC 签名密钥环境变量名', en: 'HMAC secret env var' }, advanced: true },
      { key: 'timeoutMs', type: 'number', min: 1000, max: 60_000, label: { zh: '回调超时 (ms)', en: 'Callback timeout (ms)' }, advanced: true },
    ],
    scope(_input, config) {
      activeConfig = config
      return { listened: true, observed: false, row: 'external' }
    },
    policy: {
      schema: WebhookPolicySchema,
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '授权外部操作者', en: 'Allowed external operators' }, columns: [{ key: 'id', type: 'text', label: { zh: '标识', en: 'ID' } }] }],
      explicit: { zh: '外部系统经 /api/intake/external 投递的任务或评论', en: 'Tasks or replies submitted via /api/intake/external' },
    },
    channel: {
      // @biz: Generic HTTP webhooks lack platform-side dedup keys; force 'none' so timeouts converge to reply_unknown instead of spamming duplicates.
      idempotency: 'none',
      allowed(address, config) {
        activeConfig = config
        const target = (address.callbackUrl || config.defaultCallbackUrl || '').trim()
        return isWebhookUrlAllowed(target, config.allowedHosts)
      },
      async send(_host, message) {
        const target = (message.channel.address.callbackUrl || activeConfig.defaultCallbackUrl || '').trim()
        if (!isWebhookUrlAllowed(target, activeConfig.allowedHosts)) return 'gone'
        const payload = {
          event: message.kind,
          receipt_id: message.id,
          ticket_id: message.ticketId ?? null,
          external_id: message.channel.address.externalId ?? null,
          thread: message.channel.thread,
          text: message.text,
          at: new Date().toISOString(),
        }
        const body = JSON.stringify(payload)
        const headers: Record<string, string> = {
          'content-type': 'application/json; charset=utf-8',
          'x-superagent-event': message.kind,
          'x-superagent-receipt-id': message.id,
        }
        if (activeConfig.authHeaderEnv && process.env[activeConfig.authHeaderEnv]) {
          headers[activeConfig.authHeaderName || 'Authorization'] = process.env[activeConfig.authHeaderEnv]!
        }
        if (activeConfig.hmacSecretEnv && process.env[activeConfig.hmacSecretEnv]) {
          const sig = createHmac('sha256', process.env[activeConfig.hmacSecretEnv]!).update(body).digest('hex')
          headers['x-superagent-signature'] = `sha256=${sig}`
        }

        const res = await fetchFn(target, {
          method: 'POST',
          headers,
          body,
          signal: AbortSignal.timeout(activeConfig.timeoutMs),
        })
        if (res.ok) return 'sent'
        if (res.status === 404 || res.status === 410) return 'gone'
        if (res.status >= 500 || res.status === 408) {
          throw new DeliveryOutcomeUnknownError(`Webhook callback HTTP ${res.status}`)
        }
        throw new Error(`Webhook callback HTTP ${res.status}`)
      },
    },
    lifecycle: {
      start(ctx) {
        const cfg = ctx.config<WebhookConfig>(WEBHOOK_SOURCE)
        if (cfg) activeConfig = cfg
        ctx.report('webhook', { state: 'ready', detail: 'Listening for generic external webhook intake & callbacks', at: new Date().toISOString() })
      },
    },
  }
}
