/** Feishu SourceKind: chat-scoped trigger intake, admission table rows, and <=100-word IM reply channel. */
import { z } from 'zod'
import { AdmissionRowSchema, AllowedSchema, checkedImText, health, key, type Trigger } from '@superagent/core'
import { CliError } from './commands.js'
import type { ContextMessage, ContextPart, SourceContext, SourceKind } from './contract.js'
import { withInboundAckDeadline } from './delivery-policy.js'

export const FEISHU_SOURCE = 'feishu'

export const FeishuConfigSchema = z.object({
  cli: z.string().trim().default('lark-cli'),
  chats: z.array(z.string().trim().min(1)).default([]),
  allowDirectMessages: z.boolean().default(true),
  observeChats: z.boolean().default(false),
  pollIntervalSeconds: z.number().int().min(10).max(3600).default(20),
  readPageSize: z.number().int().min(10).max(100).default(30),
}).strict()

export type FeishuConfig = z.infer<typeof FeishuConfigSchema>

export const FeishuPolicySchema = z.object({
  allowed: z.array(AllowedSchema).default([]),
  bots: z.array(AllowedSchema).default([]),
  admission: z.record(z.string(), AdmissionRowSchema).default({}),
}).strict()

const FeishuMessageSchema = z.object({
  message_id: z.string(),
  root_id: z.string().optional(),
  parent_id: z.string().optional(),
  chat_id: z.string().optional(),
  chat_type: z.string().optional(),
  create_time: z.string().optional(),
  sender: z.object({ id: z.string().optional(), sender_type: z.string().optional() }).optional(),
  body: z.object({ content: z.string().optional() }).optional(),
  mentions: z.array(z.object({ id: z.object({ open_id: z.string().optional() }).optional(), name: z.string().optional() })).optional(),
}).passthrough()

export function normalizeFeishuTrigger(msg: z.infer<typeof FeishuMessageSchema>, chatId: string, botId?: string): Trigger {
  const root = msg.root_id || msg.message_id
  const threadId = `${chatId}:${root}`
  const isDirect = msg.chat_type === 'p2p'
  const mentioned = !!botId && (msg.mentions?.some(m => m.id?.open_id === botId) ?? false)
  const rawText = msg.body?.content ?? ''
  let text = rawText
  try {
    const parsed = JSON.parse(rawText) as { text?: string }
    if (typeof parsed?.text === 'string') text = parsed.text
  } catch { /* plain text */ }
  const atMs = Number(msg.create_time)
  const at = Number.isFinite(atMs) && atMs > 0 ? new Date(atMs > 1e12 ? atMs : atMs * 1000).toISOString() : new Date().toISOString()

  return {
    id: key('feishu', msg.message_id),
    source: FEISHU_SOURCE,
    threads: [{ source: FEISHU_SOURCE, id: threadId }],
    actor: { source: FEISHU_SOURCE, id: msg.sender?.id ?? 'unknown' },
    human: msg.sender?.sender_type !== 'app',
    ...(isDirect ? { addressed: 'direct' as const } : mentioned ? { addressed: 'mention' as const } : {}),
    at,
    text,
    channel: {
      source: FEISHU_SOURCE,
      thread: `${FEISHU_SOURCE}:${threadId}`,
      address: { chatId, replyTo: msg.message_id },
    },
    meta: {
      chatId,
      rootId: root,
      messageId: msg.message_id,
      ...(msg.parent_id ? { parentId: msg.parent_id } : {}),
      direct: isDirect,
    },
  }
}

export function createFeishuSource(): SourceKind<FeishuConfig> {
  let timer: ReturnType<typeof setInterval> | undefined

  const pollOnce = async (ctx: SourceContext): Promise<void> => {
    const cfg = ctx.config<FeishuConfig>(FEISHU_SOURCE)
    if (!cfg || !cfg.chats.length) {
      ctx.report('feishu', health('paused', 'sourceOff'))
      return
    }
    try {
      const botId = ctx.deployment.feishu?.botId
      for (const chatId of cfg.chats) {
        const res = z.object({ items: z.array(FeishuMessageSchema).default([]) }).parse(
          await ctx.commands.larkJson(['im', 'messages', 'list', '--chat-id', chatId, '--page-size', String(cfg.readPageSize)]),
        )
        for (const msg of res.items) {
          if (botId && msg.sender?.id === botId) continue
          const trigger = normalizeFeishuTrigger(msg, chatId, botId)
          if (!ctx.triggers.get(trigger.id)) {
            await withInboundAckDeadline(() => ctx.receive(trigger))
          }
        }
      }
      ctx.report('feishu', { state: 'ready', detail: `Watching ${cfg.chats.length} Feishu chat(s)`, at: new Date().toISOString() })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const missingCli = error instanceof CliError && msg.includes('not found in PATH')
      ctx.report('feishu', missingCli ? health('error', 'feishuCliUnset') : { state: 'error', detail: msg, at: new Date().toISOString() })
    }
  }

  return {
    kind: FEISHU_SOURCE,
    title: { zh: '飞书消息源 (Feishu)', en: 'Feishu IM' },
    description: { zh: '接入飞书群聊与私信，强制执行 100 词低打扰回复上限。', en: 'Integrates Feishu group threads and DMs with a strict 100-word reply cap.' },
    schema: FeishuConfigSchema,
    health: ['feishu'],
    fields: [
      { key: 'cli', type: 'text', label: { zh: 'lark-cli 路径', en: 'lark-cli path' } },
      { key: 'allowDirectMessages', type: 'switch', label: { zh: '接收私信', en: 'Allow direct messages' } },
      { key: 'observeChats', type: 'switch', label: { zh: '观察群内非 @ 消息', en: 'Observe unmentioned group messages' } },
    ],
    scope({ meta }, config) {
      const chatId = String(meta.chatId ?? '')
      if (meta.direct === true) {
        return config.allowDirectMessages ? { listened: true, observed: false, row: 'direct' } : { listened: false, reason: 'dm_disabled' }
      }
      if (!config.chats.includes(chatId)) return { listened: false, reason: 'chat_unlisted' }
      return { listened: true, observed: config.observeChats, row: chatId }
    },
    policy: {
      schema: FeishuPolicySchema,
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许发言的飞书成员', en: 'Allowed Feishu members' }, columns: [{ key: 'id', type: 'text', label: { zh: 'Open ID', en: 'Open ID' } }] }],
      explicit: { zh: '@机器人或私信机器人', en: '@mentions the bot or sends a DM' },
      rows: config => {
        const chats = z.array(z.string()).catch([]).parse(config.chats ?? [])
        return [
          { id: 'direct', label: { zh: '私信', en: 'Direct messages' }, note: { zh: '私信机器人', en: 'Direct messages' }, cells: { listedUnaddressed: false, unlistedAddressed: true, unlistedUnaddressed: false } },
          ...chats.map(id => ({ id, label: id, note: { zh: '飞书群聊', en: 'Feishu group chat' }, cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true } })),
        ]
      },
    },
    channel: {
      idempotency: 'uuid-window',
      allowed(address, config) {
        const chatId = address.chatId
        return !chatId || config.chats.includes(chatId) || config.allowDirectMessages
      },
      async send(host, message) {
        const safeText = checkedImText(message.text)
        const replyTo = message.channel.address.replyTo
        const chatId = message.channel.address.chatId
        if (!chatId && !replyTo) return 'gone'
        const sendUuid = message.sendKey || message.id
        try {
          const args = replyTo
            ? ['im', 'messages', 'reply', '--message-id', replyTo, '--uuid', sendUuid, '--msg-type', 'text', '--text', safeText]
            : ['im', 'messages', 'send', '--chat-id', chatId!, '--uuid', sendUuid, '--msg-type', 'text', '--text', safeText]
          await host.commands.larkJson(args)
          return 'sent'
        } catch (error) {
          if (error instanceof CliError && (error.code === 230002 || error.code === 230011)) return 'gone'
          throw error
        }
      },
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.messageId ?? trigger.id),
      async read(commands, trigger, _part, cursor, config): Promise<ContextPart> {
        const chatId = String(trigger.meta.chatId ?? '')
        if (!chatId) return { messages: [], body: {} }
        const res = z.object({ items: z.array(FeishuMessageSchema).default([]), page_token: z.string().optional() }).parse(
          await commands.larkJson([
            'im', 'messages', 'list', '--chat-id', chatId, '--page-size', String(config.readPageSize),
            ...cursor ? ['--page-token', cursor] : [],
          ]),
        )
        const messages: ContextMessage[] = res.items.map(m => ({
          id: m.message_id,
          from: m.sender?.id ?? 'unknown',
          at: m.create_time ?? '',
          text: m.body?.content ?? '',
          bot: m.sender?.sender_type === 'app' ? true : undefined,
          reply_to: m.parent_id,
        }))
        return { messages, next: res.page_token, body: { chatId } }
      },
    },
    lifecycle: {
      start(ctx) {
        const cfg = ctx.config<FeishuConfig>(FEISHU_SOURCE)
        if (!cfg || !cfg.chats.length) {
          ctx.report('feishu', health('paused', 'sourceOff'))
          return
        }
        void pollOnce(ctx)
        timer = setInterval(() => { void pollOnce(ctx) }, (cfg.pollIntervalSeconds ?? 20) * 1000)
        timer.unref?.()
      },
      stop() {
        clearInterval(timer)
        timer = undefined
      },
      pollNow: pollOnce,
    },
  }
}
