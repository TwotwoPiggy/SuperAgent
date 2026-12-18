# 008 扩展开发实战指南（Cookbook）

本实战指南演示如何扩展 `dsh-superagent`。文中使用的术语见 [001 领域模型](001-domain.zh.md) 与 [002 权限与准入](002-authorization.zh.md)，涉及的架构组件见 [007 实现架构](007-architecture.zh.md)。

## 添加一个新的来源类型（Add a Source）

本教程将实现一个名为 `webhook` 的 Source 类型（`kind`）。它通过一个假想的 CLI 工具 `hookq` 读取一个虚构的消息队列，并将消息转化为 `Trigger`。其余所有接口均复用 `dsh-superagent` 的现有机制。

一个 Source 实现承担四项核心职责：**转换事件**、**定义接收范围与权限规则**、**提供渠道回复与线程上下文**，以及**维护轮询主循环**。下面按编号分 11 个步骤依次构建这些模块。

本示例假设外部 CLI `hookq` 具有以下调用契约：

- `hookq pull --after <n> --json` 按从旧到新的顺序输出游标位置 `n` 之后的消息：`{"me": "<智能体在该队列上的 ID>", "items": […], "next": <position>}`。每个条目包含 `id`、`conversation`、`thread`（发起该话题的首条消息 ID，首条消息自身无此字段）、`sender`（含 `id` 与布尔值 `bot`）、`mentions_me`、`text`、`at` 以及 `url`。
- `hookq reply --conversation <id> --to <message id> --key <key> --text <text>` 在指定消息下方发送回复，每个幂等键 `key` 只会发送一次。若目标会话已被删除，它会在标准错误输出（stderr）打印 `{"error": {"code": 410, "message": "…"}}` 并以非零状态码退出。
- `hookq thread --conversation <id> --root <message id> --json`（拉取后续分页时带 `--after <cursor>`）按从旧到新的顺序输出某条话题的一页消息：`{"items": […], "next": "<cursor>"}`，最后一页不含 `next`。

参照 `src/sources/github.ts`，我们将该类型及其插件入口放在 `src/sources/webhook.ts` 中。如果后续 Source 逻辑增长，也可以像飞书 Source 那样将事件转换、Channel 和轮询拆分为独立子模块。

### 1. 将外部事件映射到领域模型

在编写代码前先确定稳定的映射关系。因为 `Trigger` ID、`Thread` ID 和 `Channel` 地址都会持久化落盘，事后修改格式会导致已有历史记录断链。

| 领域概念 | 在 `webhook` 队列中的映射 |
| --- | --- |
| `Trigger`（触发） | 单条队列消息 |
| `Thread`（线程） | 同一个会话中的一条根消息及其所有回复：`<conversation>:<首条消息 ID>` |
| `Actor`（触发者） | 发送者在该队列上的 ID（与允许名单中填写的格式一致） |
| `Channel` 地址 | 回复目标所在的会话 ID（`conversation`）与被回复的消息 ID（`message`） |
| 接收范围（Receiving scope） | 单个会话（`conversation`），在准入表中各自对应一行 |

### 2. 配置定义：Schema、表单字段、事实信息与健康检查项

导入后续步骤所需的模块：

```ts
import type { Context } from '@deepseek-ai/cordis'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { key, threadKey, type OutboundMessage, type Trigger } from '../core/index.ts'
import { CliError } from '../infra/commands.ts'
import { KV } from '../kv.ts'
import { health, sourceContext, type SourceContext } from './host.ts'
import type { SourceKind } from './kind.ts'
```

```ts
const ConfigSchema = z.object({
  conversations: z.array(z.object({
    id: z.string().regex(/^[a-z0-9-]+$/),
    listen: z.enum(['mentions', 'all']),
  }).strict()).default([]),
  pollSeconds: z.number().int().min(10).max(3600).default(30),
}).strict()
export type WebhookConfig = z.infer<typeof ConfigSchema>

export const webhookKind: SourceKind<WebhookConfig> = {
  kind: 'webhook',
  title: { zh: 'Webhook 队列', en: 'Webhook queue' },
  description: { zh: '接收 webhook 队列里下列对话的消息。', en: 'Receives the messages of these conversations from the webhook queue.' },
  schema: ConfigSchema,
  fields: [
    { key: 'conversations', type: 'rows', label: { zh: '接收的对话', en: 'Conversations' }, columns: [
      { key: 'id', type: 'text', label: { zh: '对话', en: 'Conversation' }, pattern: '[a-z0-9-]+' },
      { key: 'listen', type: 'select', label: { zh: '接收', en: 'Receive' }, options: [
        { value: 'mentions', label: { zh: '仅 @', en: '@ only' } }, { value: 'all', label: { zh: '全部消息', en: 'All' } }] },
    ] },
    { key: 'pollSeconds', type: 'number', advanced: true, min: 10, max: 3600,
      label: { zh: '轮询间隔 / 秒', en: 'Polling interval / seconds' } },
  ],
  health: ['webhook'],
  // find, scope, channel, threadContext, policy 与 environment 将在后续步骤中依次补充。
}
```

- `kind` 是稳定的 Source 类型标识符，会出现在 Trigger 的 `source` 字段、Thread 键名前缀、`source:webhook` 设置块以及 Source 策略配置中。
- `schema` 校验持久化配置并提供默认值。在运维者首次保存配置前，注册表会使用默认值创建一个已启用的实例。**请务必让默认配置不接收任何消息**（本例默认监听空会话列表 `[]`）。
- `fields` 声明式生成 Web 面板上的 Source 设置表单，无需手写前端代码。`rows` 字段编辑以第一列为主键的表格行；`advanced: true` 将低频设置折叠进“高级”区域。如果该 Source 支持将内部 ID 解析为可读显示名称，可实现 `refreshLabels` 并将名称存入 `KV.sources.labels(kind)`，带有 `choose` 和 `refresh` 的列即可提供下拉选择。
- 可选的 `facts(deployment)` 用于展示 Setup 阶段探测出的事实信息（如 CLI 背后的登录账号）。目前 Setup 仅探测 `SETUP_FIELDS` 中列出的 GitHub 与飞书字段，因此本例不提供 `facts`。
- `health` 声明该 Source 的健康检查条目（初始状态为 `starting`）。注册时会认领每个名称，并拒绝与 `runtime`、`reply`、`worker` 或副作用队列名称冲突的条目。请使用 `kind` 自身名称，并将 `sync:<id>` 留给策略名单同步使用。由于上报 `error` 会使 `status` 脚本返回退出码 `2` 并触发每小时巡检告警，因此**仅在确实需要人工介入排查时才上报 `error`**。

### 3. 将外部消息转换为 Trigger

在转换前先校验 CLI 返回的 JSON 数据结构：

```ts
/** `hookq pull` 与 `hookq thread` 输出的单条消息结构。 */
const MessageSchema = z.looseObject({
  id: z.string().min(1), conversation: z.string().min(1), thread: z.string().optional(),
  sender: z.looseObject({ id: z.string(), bot: z.boolean().default(false) }), mentions_me: z.boolean().default(false),
  text: z.string(), at: z.string(), url: z.string().optional(),
})
type QueueMessage = z.infer<typeof MessageSchema>
/** `hookq pull`（其 items 会逐条解析）与 `hookq thread` 的分页响应结构。 */
const PageSchema = z.looseObject({ me: z.string(), items: z.array(z.unknown()), next: z.number().int() })
const ThreadPageSchema = z.looseObject({ items: z.array(MessageSchema), next: z.string().optional() })
```

```ts
/** 将单条队列消息转换为 Trigger；智能体自己发出的消息返回 undefined。 */
export function webhookTrigger(message: QueueMessage, me: string): Trigger | undefined {
  if (message.sender.id === me) return undefined
  const thread = `${message.conversation}:${message.thread ?? message.id}`
  return {
    id: key('webhook', message.id),
    source: 'webhook',
    threads: [{ source: 'webhook', id: thread }],
    actor: { source: 'webhook', id: message.sender.id },
    human: !message.sender.bot,
    ...(message.mentions_me ? { addressed: 'mention' as const } : {}),
    at: message.at,
    text: message.text,
    channel: { source: 'webhook', thread: `webhook:${thread}`,
      address: { conversation: message.conversation, message: message.id, ...(message.url ? { url: message.url } : {}) } },
    ...(message.url ? { url: message.url } : {}),
    meta: { conversation: message.conversation, messageId: message.id, root: message.thread ?? message.id },
  }
}
```

- **稳定的 ID：** 通过 `key('webhook', message.id)` 派生 Trigger ID。`Engine.receive` 对已存在的 ID 会返回 `duplicate`，且重复接单只会创建一个 Ticket，因此重读历史消息是完全幂等安全的。如果希望将“编辑已有消息”视作新事件，可将编辑时间戳拼入 ID（正如 GitHub 将评论的 `updated_at` 拼入 ID）。
- **关联线程（Threads）：** 数组中的第一个 Thread 是主线程（primary Thread），负责承载 `Eval`；其余 Thread 仅建立关联（Correlation）以补充上下文。Thread 的完整键名为 `webhook:<id>`。
- **发送者（Sender）：** 在 `actor` 中使用该 Source 原生的身份标识。对机器人和 CI 设置 `human: false`（白名单内的机器人最多只能产生 `inferred` 候选；像 CI 这样无发送者 ID 的事件则会匹配准入表中“不在名单内、未 `@` 智能体”的单元格）。只有当消息确实 `@` 了智能体或为私信时，才将 `addressed` 设为 `mention` 或 `direct`（这会赋予允许名单内成员 `explicit` 明确强度）。**切勿为智能体自身发出的消息生成 Trigger。**
- **回复地址与元数据：** `channel` 指明回复发往何处；`url` 指向源消息链接。`channel.thread` 用于对同一会话的外发消息进行保序排队（同一工单发往同一会话的后一条消息会等待前一条消息发出，直到前一条连续失败满 3 次；不同工单之间互不等待）。将 Source 专属字段（如所在会话 `conversation` 与话题根消息 `root`）存入 `meta`。请牢记：**`meta` 与 `text` 均属于不可信外部数据，绝不能用作权限凭据。**

实现上述转换后，智能体即可通过 `orchestrator_read trigger/<id>` 和 `thread/<key>` 读取该新 Source 的消息文本、去向（disposition）及相邻 Trigger。但新增的 Source 类型不会自动获得内置技能、原始服务记录读取资源或 Pull Request 绑定能力。

全文检索默认开箱即用。如果用户习惯使用该 Source 特有的引用格式（如消息 ID `m42`、专有 URL 或 `#12`）进行搜索，可实现 `find(query)` 返回解析出的 Thread 键名与搜索词：

```ts
  find: query => ({ threads: [], terms: [...new Set(query.match(/\bm[0-9]+\b/g) ?? [])] }),
```

### 4. 定义接收范围（`scope`）

```ts
  scope({ meta }, config) {
    const conversation = config.conversations.find(item => item.id === meta.conversation)
    if (!conversation) return { listened: false, reason: 'conversation_not_listed' }
    return { listened: true, observed: conversation.listen === 'all', row: conversation.id }
  },
```

每当有新 `Trigger` 流入时，`Engine` 都会通过 `SourceRegistry` 调用 `scope`。不在监听范围内的消息会被记录为 `filtered`（附带过滤原因码）且不会创建 `Thread`。**请在轮询循环中将消息交给 `receive` 处理，而不要在轮询循环里静默丢弃**，这样 Web 面板才能向运维者展示被过滤的统计与原因。

- `observed: true` 表示该 Source 在该范围内接收未 `@` 智能体的普通消息，从而允许准入表对这类消息进行裁决。
- `row` 指明该消息对应准入表中的哪一行。
- 工单恢复前的重新校验（Revalidation）会传入 `Mandate` 中保存的元数据调用 `scope`，因此 `scope` 的实现必须仅依赖 `meta` 与 `config`。恢复工单只要求 `listened: true`，不要求 `observed: true`。若不实现 `scope`，则该类型默认接收它产生的所有 Trigger，但 `observed` 均为 `false`。

### 5. 渠道回复（`channel`）

```ts
  channel: {
    allowed: (address, config) => config.conversations.some(item => item.id === address.conversation),
    send: sendWebhook,
    link: address => ({ url: address.url ?? '',
      label: { zh: `Webhook 对话 ${address.conversation}`, en: `Webhook conversation ${address.conversation}` } }),
  },
```

```ts
export async function sendWebhook(host: Pick<SourceContext, 'commands'>, message: OutboundMessage): Promise<'sent' | 'gone'> {
  const { conversation, message: to } = message.channel.address
  if (!conversation || !to) throw new Error('Missing webhook reply target')
  try {
    await host.commands.run('hookq', ['reply', '--conversation', conversation, '--to', to, '--key', message.id,
      '--text', message.text])
    return 'sent'
  } catch (error) {
    if (error instanceof CliError && error.code === 410) return 'gone'
    throw error
  }
}
```

- **幂等发送：** 发件箱（`Outbox`）通过 `SourceRegistry.send` 调用 `channel.send`（若对应 Source 插件尚未加载，消息会排队等待）。由于网络请求可能在远端服务已成功接收后才报错超时，重试绝不能产生重复消息。请使用 `message.id` 作为幂等键（本例中 `hookq` 支持 `--key`；GitHub 实现中使用隐藏的 HTML 注释标记；飞书实现中传入幂等 UUID）。
- **永久性失败与可重试失败：** 发送成功返回 `'sent'`；仅当目标会话永久无法接收消息（如本例中的 `410 Gone`）时才返回 `'gone'`。返回 `'gone'` 的消息会被记录为已丢弃（dropped）且不再入队，并展示在 `GET sources` 和面板“来源”页中。其他任何错误请直接抛出异常（`throw`），使 `Outbox` 按 5 秒翻倍至 300 秒的退避策略自动重试。`CliError.code` 保存了 CLI 输出中解析出的错误码。
- **允许的目标地址（`allowed`）：** `allowed(address, config)` 仅检查已保存的地址与当前配置，因此请将所有判断所需的事实都存入 `address` 中（例如飞书在 `address` 中记录了是否为私信）。已不再监听的目标地址会被直接丢弃，而当整个 Source 被禁用时消息则会保持等待。若不实现 `allowed`，则在 Source 启用期间允许发往任何地址。
- **链接展示（`link`）：** `link(address, links)` 返回面板通过 `SourceRegistry.link` 展示的跳转 URL 与多语言标签。

### 6. 为研判提供线程上下文（`threadContext`）

```ts
  threadContext: {
    messageId: trigger => String(trigger.meta.messageId ?? ''),
    // 队列话题是扁平列表：根消息及被回复的消息都在第一页中（与 GitHub 类似）。
    read: async (commands, trigger, _part, cursor) => {
      const page = ThreadPageSchema.parse(JSON.parse(await commands.run('hookq', ['thread', '--conversation',
        String(trigger.meta.conversation), '--root', String(trigger.meta.root), '--json', ...(cursor ? ['--after', cursor] : [])])))
      const messages = page.items.map(item => ({ id: item.id, from: item.sender.id, at: item.at, text: item.text,
        ...(item.sender.bot ? { bot: true as const } : {}), ...(item.url ? { url: item.url } : {}) }))
      return { messages, ...(page.next ? { next: page.next } : {}), body: { messages } }
    },
  },
```

主动工作研判（Proactive assessment）需要读取 `Trigger` 前后的对话上下文：`orchestrator_eval` 会读取初始上下文窗口，`orchestrator_eval_read` 则按需展开更多分页、根消息或父消息。实现可选的 `threadContext` 接口即可提供这些读取能力：

- `read(commands, trigger, part, cursor, config)` 返回一个 `ContextPart`。其 `messages` 数组元素遵循 `ContextMessage` 结构：`{id, from, at, text}` 以及可选的 `bot`、`deleted`、`reply_to`、`url`、`path` 和 `line` 字段。最后一页省略 `next`。`body` 是展示给研判 Session 的原始内容（本例中即为消息列表本身）。可选的 `status` 可用于描述特殊状态（如飞书的 `chat_neighbours`）。`part` 取值为 `'thread'`、`'root'` 或 `'parent'`。
- `messageId(trigger)` 用于在返回的消息列表中定位当前 `Trigger` 自身对应的那条消息。
- `images(text)` 与 `image(…)` 供消息内含图片的 Source（如飞书）使用，本例省略。

若不实现 `threadContext`，研判时将没有周围的 Thread 上下文，但 `Trigger` 自身的文本依然可读。

如果消息之间存在回复引用关系，还可以实现 `repliesTo(trigger)` 返回被回复消息对应的 `Trigger` ID，使跟进通知和 Worker `Input` 能够自动内联展示被回复的原消息（若已存储在库中）：

```ts
  repliesTo: trigger => typeof trigger.meta.replyTo === 'string' ? key('webhook', trigger.meta.replyTo) : undefined,
```

### 7. 定义谁可以发起工作：Source 策略部分（`policy`）

```ts
  policy: {
    schema: z.object({ allowed: z.array(z.object({ id: z.string().min(1), name: z.string().trim().max(100).optional() }).strict())
      .default([]) }).strict(),
    fields: [{ key: 'allowed', type: 'rows', label: { zh: '能发起工作的发送者', en: 'Senders who may originate work' }, columns: [
      { key: 'id', type: 'text', label: { zh: '发送者', en: 'Sender' } },
      { key: 'name', type: 'text', label: { zh: '名字', en: 'Name' }, optional: true }] }],
    explicit: { zh: '名单里的人在消息里 @ 智能体。', en: 'Someone on the list mentions the agent in a message.' },
    rows: stored => ConfigSchema.parse(stored).conversations.map(conversation => {
      const all = conversation.listen === 'all'
      return { id: conversation.id, label: conversation.id, note: all ? { zh: '全部消息', en: 'All' } : { zh: '仅 @', en: '@ only' },
        cells: { listedUnaddressed: all, unlistedAddressed: true, unlistedUnaddressed: all } }
    }),
  },
```

- `schema` 校验该 Source 的策略配置（含 `allowed` 允许发送者 ID 列表，ID 匹配不区分大小写）。准入表由系统统一校验并在各类型间共享结构。该策略部分保存在 `policy.sources.webhook` 下，并参与计算全局策略版本（Policy version）。
- `fields` 生成 **评估 → 在各来源上（Eval → On each Source）** 下的配置表单（以 `allowed` 开头）。`explicit` 用一句话说明如何明确呼叫智能体。可选的 `unnamed: {person, bot}` 用于为不透明 ID（如飞书的 `ou_…`）提供默认占位名称；本例因队列 ID 本身可读而省略。
- `rows(config)` 列出准入表的所有行及其开放配置的单元格。每一行的 `id` 必须与第 4 步 `scope` 返回的 `row` 一致。“未 `@` 智能体”的单元格仅在该范围开启全量接收（`all`）时开放。
- 可选的 `bots` 列出允许产生推断候选的机器人白名单（条目结构与 `allowed` 相同）；若未声明则不准入任何机器人。
- 可选的 `sync: {label, ready(part), run(host, part, signal)}` 用于在启动时及点击 **立即同步（Sync now）** 时自动同步允许名单（例如飞书从指定群聊同步群成员）。同步失败会報告在 `sync:<id>` 健康条目下，并按 1 分钟翻倍至 1 小时的退避策略自动重试直至成功。

### 8. 为 Executor 注册执行环境变量（`environment`）

```ts
  environment: {
    variables: [{ key: 'DSH_SUPERAGENT_WEBHOOK_CONVERSATION', description: {
      zh: '接下工单的 webhook 对话；工单不是从这个来源来的时为空',
      en: 'The webhook conversation that started the ticket; empty when the ticket did not start on this Source' } }],
    values: ({ trigger }) => ({
      DSH_SUPERAGENT_WEBHOOK_CONVERSATION: trigger?.source === 'webhook' ? String(trigger.meta.conversation ?? '') : '' }),
  },
```

即使该 Source 当前处于禁用状态，“执行（Execution）”设置页仍会在 `prepare` 命令旁展示其声明的 `variables`。当 Source 启用时，`values` 会根据当前部署、配置及初始 `Trigger` 为每个工单注入专属变量值。

请统一使用 `DSH_SUPERAGENT_<KIND>_…` 命名前缀；当工单并非源自本 Source 时返回空字符串 `''`；**绝不要在变量中包含任何凭据**。

### 9. 编写插件入口与轮询主循环

```ts
export const name = 'dsh-superagent-webhook'
export const inject = ['orchestrator']
export function apply(ctx: Context): void {
  ctx.effect(() => ctx.orchestrator.sources.register(webhookKind), 'webhook: source kind')
  ctx.effect(() => {
    const source = sourceContext(ctx.orchestrator, webhookKind)
    const controller = new AbortController()
    // DSH 进程遇到未捕获的 Promise rejection 会直接退出，因此需将逃逸出循环的异常捕获并转为该 Source 的健康状态。
    const running = watch(source, controller.signal)
      .catch((error: unknown) => { source.report('webhook', { state: 'error', detail: String(error) }) })
    return async () => { controller.abort(); await running }
  })
}
```

插件通过 `inject: ['orchestrator']` 注入宿主服务。第一个 `ctx.effect` 注册 `webhookKind` 并在插件卸载时自动注销；第二个 `ctx.effect` 创建 `SourceContext` 并运行轮询循环，在停止或重启卸载时通过 `controller.abort()` 终止循环并等待其安全退出。

```ts
async function watch(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  // Setup 解析完账号后会重启 dsh-superagent；在此之前 Source 不读取任何数据。
  if (!ctx.configured()) { ctx.report('webhook', health('paused', 'setupPending')); return }
  let failures = 0
  while (!signal.aborted) {
    const config = ctx.config<WebhookConfig>('webhook')
    if (!config) ctx.report('webhook', health('paused', 'sourceOff'))
    else {
      const at = new Date().toISOString()
      try {
        const { read, unreadable } = await pollQueue(ctx, signal)
        failures = 0
        ctx.report('webhook', { state: 'ready', detail: `${read} messages, ${unreadable} unreadable`, at })
      } catch (error) {
        failures += 1
        // 单次网络抖动在下一轮自动重试；连续失败满 3 次才告警请求人工介入。
        if (!signal.aborted && failures >= 3) {
          ctx.report('webhook', health('error', 'pollFailures', { count: String(failures), error: String(error) }))
        }
      }
    }
    await delay((config?.pollSeconds ?? 30) * 1000, undefined, { signal }).catch(() => {})
  }
}

/** 读取游标之后的队列消息，逐条写入系统，全部处理完毕后推进游标。 */
export async function pollQueue(ctx: SourceContext, signal: AbortSignal): Promise<{ read: number; unreadable: number }> {
  const after = ctx.state.get(KV.webhook.cursor) ?? 0
  const output = await ctx.commands.withSignal(signal).run('hookq', ['pull', '--after', String(after), '--json'])
  const page = PageSchema.parse(JSON.parse(output))
  let unreadable = 0
  for (const item of page.items) {
    if (signal.aborted) throw new Error('The webhook Source stopped during the read')
    const message = MessageSchema.safeParse(item)
    if (!message.success) { unreadable++; continue }
    const trigger = webhookTrigger(message.data, page.me)
    if (!trigger) continue
    await ctx.receive(trigger)
    const conversation = { label: { zh: '对话', en: 'Conversation' }, value: message.data.conversation }
    for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { facts: { conversation } })
  }
  ctx.state.set(KV.webhook.cursor, page.next)
  return { read: page.items.length, unreadable }
}
```

- **等待初始化与开关检查：** 先 `await ctx.ready`，且当 `ctx.configured()` 为 `false` 时不读取任何数据。每轮循环开始时读取 `ctx.config(kind)`——当该 Source 开关关闭时返回 `undefined`。
- **游标管理（Cursors）：** 使用 `KV`（`src/kv.ts`）中注册的强类型键（如 `webhook: {cursor: record<number>('webhook-cursor')}`）在 `ctx.state` 中读写游标。`tests/store.spec.ts` 强制要求所有 KV 键名字面量只能在 `src/kv.ts` 中集中定义。外部扩展包可使用导出的 `record` 和 `family` 辅助函数定义键。写入 `undefined` 即删除记录；`ctx.atomic` 可将多次写入包装在同一个数据库事务中。

  **务必在当前批次涵盖的所有 Trigger 都已成功落盘之后再推进游标**。若中途被中断，游标保持原位不变；由于 Trigger ID 是稳定幂等的，下次重放是完全安全的。若使用时间戳游标，可使用 `src/sources/poll.ts` 中的 `cursorAt(started)`（自动回退 5 秒以容忍远端延迟写入）。
- **补充线程展示元数据：** 调用 `ctx.receive(trigger)` 之后，调用 `ctx.threads.describe(key, {label, url, facts})` 填充该 Thread 在面板上的显示信息。`ctx.threads.patch(key, meta)` 用于更新或删除（设为 `undefined`）Source 维护的自定义元数据键。若对应 Thread 不存在（例如该 Trigger 被过滤了），这两个方法都会安全地空操作返回。
- **单条记录容错：** 遇到格式破损的单条消息时仅累加计数并跳过，不要让整批拉取失败（可复用 `src/infra/commands.ts` 中的 `validItems(item, list, tally)`）。对于按 Thread 独立轮询的场景，可复用 `src/sources/poll.ts` 中的 `pollThreads`（将每个失败记录为对应 Thread 上的 `pollError`，并通过 `polled` 谓词自动维持活跃订阅及结束后两周内的轮询窗口）。
- **健康上报（Health）：** 仅通过 `ctx.report` 上报已声明的健康条目。`health(state, code, values)` 提供了诸如 `setupPending`、`sourceOff` 和 `pollFailures` 等标准多语言健康消息模板。请先统计连续失败次数，达到阈值后再上报 `error`。
- **响应中止信号（Abort）：** 将 `signal` 传给 `ctx.commands.withSignal(signal)` 与 `delay`，并在处理每条消息的间隙检查 `signal.aborted`，确保停止或重启时能立即退出循环。

本例不需要发送由 Source 主动发起的通知（若需要，可调用 `ctx.notify`，由 `Outbox` 按普通回复统一投递）；也不需要将 Thread 生命周期绑定到工单完成判定（只有当外部 Thread 的关闭直接决定工单是否完成时——如 GitHub Pull Request——才调用 `ctx.tickets.bindThread` 和 `threadClosed`）。

### 10. 注册与打包插件

在 `tsdown.config.ts` 中将该模块添加为独立构建入口：

```ts
entry: { index: 'src/index.ts', 'github-watch': 'src/sources/github.ts', 'feishu-watch': 'src/sources/feishu.ts',
  'webhook-watch': 'src/sources/webhook.ts' },
```

接着在 `package.json` 的 `exports` 中添加 `"./webhook-watch": "./lib/webhook-watch.js"`，并在仓库根目录的 `cordis.patch.yml` 的 `insert` 列表中添加该插件（与飞书一样默认设为 `disabled: true`）：

```yaml
    - id: dsh-superagent-webhook
      name: dsh-superagent/webhook-watch
      disabled: true
```

在具体运行 Profile 的 `cordis.patch.yml` 中设置 `id: dsh-superagent-webhook` 与 `disabled: false` 即可启用该插件。重新构建并重启后，新的 Source 就会出现在“设置 → 来源”以及“评估 → 在各来源上”中。

最后，别忘了将该模块文件及其测试文件同步登记到 [007 实现架构](007-architecture.zh.md)（英文原版 [007-architecture.md](../007-architecture.md)）的 `Modules` 与 `Tests` 表格中——`tests/docs.spec.ts` 会自动校验这两张索引表的完整性。

### 11. 编写单元测试

参照 `tests/sources.spec.ts` 的模式创建 `tests/webhook.spec.ts`：在临时目录中创建真实的 `Store`、带 `HealthBoard` 的 `SourceRegistry`、挂载替身端口（stand-in ports）的 `Engine` 以及由 `sourceContextOf` 构建的 `SourceContext`。

通过对 `Commands.run` 和 `Commands.withSignal` 进行 `vi.spyOn` 来模拟外部 CLI 调用：

```ts
function host(overrides: Partial<SourceContextDeps> = {}) {
  const store = new Store(join(mkdtempSync(join(tmpdir(), 'webhook-')), 'db.sqlite'))
  store.saveSettings(SettingsSchema.parse({
    sources: { webhook: { enabled: true, config: { conversations: [{ id: 'ops', listen: 'mentions' }] } } },
    policy: { sources: { webhook: { allowed: [{ id: 'alice' }] } } },
  }))
  // 注册表在 HealthBoard 上认领该类型的健康条目，供测试断言读取。
  const board = new HealthBoard()
  const sources = new SourceRegistry(() => store.settings(), board)
  sources.register(webhookKind)
  const engine = new Engine({ repo: store, scope: sources, policy: () => settingsPolicy(store.settings(), sources),
    assessor: { request: vi.fn() }, executor: { start: vi.fn(), deliver: vi.fn(), stop: vi.fn() },
    outbox: { send: vi.fn(), status: () => undefined, withdraw: vi.fn() } })
  const commands = new Commands(() => testDeployment(), {}, new AbortController().signal)
  const receive = vi.fn((trigger: Trigger) => { const result = engine.receive(trigger); engine.evaluateDue(); return result })
  // Source 主动发送的通知进入 outbox，在此仅记录收据而不实际外发。
  const deps: SourceContextDeps = { store, engine, outbox: { send: message => { store.receipts.add(message) } }, commands, sources,
    deployment: testDeployment(), ready: Promise.resolve(), configured: () => true, receive, ...overrides }
  return { ...deps, store, engine, commands, receive, health: board.all, ctx: sourceContextOf(deps, webhookKind) }
}
/** 模拟 `hookq` 的返回结果。 */
function queue(h: ReturnType<typeof host>, answer: () => unknown) {
  vi.spyOn(h.commands, 'withSignal').mockReturnValue(h.commands)
  return vi.spyOn(h.commands, 'run').mockImplementation(async () => JSON.stringify(answer()))
}

it('takes in what the queue holds after the cursor, once, and moves the cursor after it', async () => {
  const h = host()
  queue(h, () => ({ me: 'agent', items: [message('m1'), { id: 'broken' }, message('m2', { conversation: 'elsewhere' })], next: 3 }))
  expect(await pollQueue(h.ctx, new AbortController().signal)).toEqual({ read: 3, unreadable: 1 })
  expect(await h.receive.mock.results[0]!.value).toBe('stored')
  expect(await h.receive.mock.results[1]!.value).toBe('filtered')
  expect(h.store.get(KV.webhook.cursor)).toBe(3)
  // 允许名单内的发送者 @ 智能体应产生 explicit 明确强度的候选事件。
  expect(h.engine.candidate(key('webhook', 'm1'))?.strength).toBe('explicit')
  await pollQueue(h.ctx, new AbortController().signal)
  expect(await h.receive.mock.results[2]!.value).toBe('duplicate')
  h.store.close()
})
```

测试用例应当至少覆盖以下方面：

- **事件转换：** 稳定的 ID、所属 Thread、触发者 `actor`、`human` 与 `addressed` 标记，以及智能体自身发出的消息不会产生 Trigger；
- **单轮轮询：** 正常消息入库一次（`stored`）、范围外消息被过滤（`filtered`）、处理完毕后游标推进、允许名单内发送者的 `@` 消息被评估为 `explicit`；
- **轮询中途中断：** 未完成整批处理时游标保持原位不变；
- **渠道发送（`send`）：** 成功返回 `'sent'`、仅在 `410` 时返回 `'gone'`、其他错误抛出异常（使用 `commandError` 构造 CLI 错误）；
- **线程上下文（`threadContext`）：** 正确返回单页消息与下一页游标（参照 `tests/registry.spec.ts` 通过 `SourceRegistry.threadContext` 测试）；
- **插件生命周期：** `apply` 注册类型并在等待初始化时上报 `setupPending`、卸载函数正确注销类型、逃逸出轮询循环的异常转为健康状态 `error` 而非未捕获 Promise rejection；
- **策略部分与准入行：** 参照 `tests/registry.spec.ts` 与 `tests/policy.spec.ts` 对飞书 Source 的测试验证 `policy` 与 `rows`。

### 核对清单（Checklist）

1. 确定 `Trigger`、`Thread`、`actor`、`Channel` 地址及接收范围的映射关系。
2. 编写 `SourceKind` 基础定义：`schema`、`fields`、`health` 以及可选的 `facts`。
3. 将外部事件转换为具有稳定 ID 的 `Trigger`，并过滤掉智能体自身发出的消息。
4. 实现仅依赖 `meta` 与 `config` 的 `scope` 方法，定义监听范围与全量观察范围。
5. 实现幂等的 `channel.send`（仅在目标会话永久不可达时返回 `'gone'`）。
6. 若支持读取上下文，实现 `threadContext` 为研判提供对话上下文窗口。
7. 实现 `policy` 定义允许名单字段与准入表行（`rows`）。
8. 注册该 Source 专属的执行环境变量（`environment`）。
9. 编写插件入口与轮询循环：等待初始化、遵循启用开关、在 `receive` 全部完成后推进游标（游标键注册在 `KV` 中）、单条容错计数、上报健康状态并响应 `AbortSignal`。
10. 添加构建入口、`package.json` 导出与 `cordis.patch.yml` 插件声明，并将新模块与测试文件登记到 `007-architecture.md` 的表格中。
11. 参照 `tests/sources.spec.ts` 编写完整的单元测试。
