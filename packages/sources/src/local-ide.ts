/** IDE Chat SourceKind: unifies Antigravity, DSH, Qoder, and VS Code Copilot conversations on the shared Engine. */
import { z } from 'zod'
import { AdmissionRowSchema, AllowedSchema, key, type HarnessKind, type Trigger } from '@superagent/core'
import type { SourceKind } from './contract.js'

export const IDE_SOURCE = 'ide-chat'

export const IdeChatConfigSchema = z.object({
  harnesses: z.array(z.enum(['antigravity', 'dsh', 'copilot', 'qoder'])).default(['antigravity', 'dsh', 'copilot', 'qoder']),
  autoAllowLocalUser: z.boolean().default(true),
}).strict()

export type IdeChatConfig = z.infer<typeof IdeChatConfigSchema>

export const IdeChatPolicySchema = z.object({
  allowed: z.array(AllowedSchema).default([{ id: 'local-operator', name: 'Local IDE Operator' }]),
  admission: z.record(z.string(), AdmissionRowSchema).default({}),
}).strict()

export interface IdeOutboundEntry {
  id: string
  harness: HarnessKind
  conversationId: string
  ticketId?: string
  kind: 'acknowledgement' | 'reply' | 'notice'
  text: string
  at: string
}

export function createIdeTrigger(params: {
  id?: string
  harness: Exclude<HarnessKind, 'headless' | 'byom'>
  conversationId: string
  actorId?: string
  text: string
  workspace?: string
  at?: string
}): Trigger {
  const at = params.at ?? new Date().toISOString()
  const threadId = `${params.harness}:${params.conversationId}`
  return {
    id: params.id ?? key('ide', threadId, at, params.text),
    source: IDE_SOURCE,
    threads: [{ source: IDE_SOURCE, id: threadId }],
    actor: { source: IDE_SOURCE, id: params.actorId ?? 'local-operator' },
    human: true,
    addressed: 'direct',
    at,
    text: params.text,
    channel: {
      source: IDE_SOURCE,
      thread: `${IDE_SOURCE}:${threadId}`,
      address: { harness: params.harness, conversationId: params.conversationId },
    },
    meta: {
      harness: params.harness,
      conversationId: params.conversationId,
      ...(params.workspace ? { workspace: params.workspace } : {}),
    },
  }
}

export function createIdeChatSource(): SourceKind<IdeChatConfig> {
  return {
    kind: IDE_SOURCE,
    title: { zh: 'IDE 对话源 (Antigravity / DSH / Qoder / Copilot)', en: 'IDE Chat Conversations' },
    description: { zh: '统一接入四端 IDE 对话请求与工单回传队列。', en: 'Connects Antigravity, DSH, Qoder, and VS Code Copilot sessions to the shared Engine.' },
    schema: IdeChatConfigSchema,
    health: ['ide-chat'],
    fields: [
      { key: 'autoAllowLocalUser', type: 'switch', label: { zh: '自动信任本地 IDE 开发者', en: 'Trust local IDE operator' } },
    ],
    scope({ meta }, config) {
      const harness = String(meta.harness ?? '')
      if (harness && !(config.harnesses as string[]).includes(harness)) {
        return { listened: false, reason: 'harness_disabled' }
      }
      return { listened: true, observed: false, row: harness || 'ide' }
    },
    policy: {
      schema: IdeChatPolicySchema,
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '授权 IDE 用户', en: 'Allowed IDE operators' }, columns: [{ key: 'id', type: 'text', label: { zh: '标识', en: 'ID' } }] }],
      explicit: { zh: 'IDE 对话中直接触发或提及 Super Agent', en: 'Direct request inside an IDE conversation' },
    },
    channel: {
      async send(host, message) {
        const harness = (message.channel.address.harness || 'antigravity') as HarnessKind
        const conversationId = message.channel.address.conversationId || 'default'
        const inboxKey = `ide-outbox:${harness}:${conversationId}` as never
        const existing = host.state.get<IdeOutboundEntry[]>(inboxKey) ?? []
        const entry: IdeOutboundEntry = {
          id: message.id,
          harness,
          conversationId,
          ticketId: message.ticketId,
          kind: message.kind,
          text: message.text,
          at: new Date().toISOString(),
        }
        if (!existing.some(e => e.id === entry.id)) {
          host.state.set(inboxKey, [...existing.slice(-49), entry])
        }
        return 'sent'
      },
    },
    lifecycle: {
      start(ctx) {
        ctx.report('ide-chat', { state: 'ready', detail: 'Listening for Antigravity / DSH / Qoder / Copilot MCP events', at: new Date().toISOString() })
      },
    },
  }
}
