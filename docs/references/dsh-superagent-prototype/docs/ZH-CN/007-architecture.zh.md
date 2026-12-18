# 007 实现架构（Architecture）

本文档是面向开发者的代码实现指南，将 [001 领域模型](001-domain.zh.md) 至 [006 部署与运维](006-deployment.zh.md) 中的概念映射到具体的类、接口与源码文件。建议先阅读 `Runtime` 与 `Engine` 部分，随后将下方的模块表（Modules）与测试表（Tests）作为代码索引使用。

## 核心类与胶水层（Core classes and glue）

核心类（Core classes）在精简的接口背后承载领域概念与外部边界；胶水层（Glue）负责将工具参数、HTTP 请求、各 Source 载荷以及 DeepSeek Harness 事件转换为对核心类的调用，再将返回结果渲染为卡片、前端视图和消息。

```mermaid
flowchart TB
  plugins[Source plugins 来源插件] -->|SourceContext| engine
  tools[Session tools 会话工具] --> engine
  http[Management routes 管理路由] --> engine
  engine[Engine 领域引擎] -->|Repositories| store[Store 存储]
  engine -->|Policy| policy[Policy 策略]
  engine -->|SourceScope| registry[SourceRegistry 来源注册表]
  engine -->|Assessor| assessor[MasterAssessor 主研判器]
  engine -->|Executor| executor[DshExecutor 执行器]
  assessor -->|decide| engine
  engine -->|Outbox| outbox[Outbox 发件箱]
  executor -->|assignmentStarted, inputsDelivered, report| engine
  settings[Settings 设置] -->|policyChanged| engine
  assessor & executor & sessions[Sessions 会话管理] & outbox -->|enqueue| effects[Effects 副作用队列]
  effects --> store
```

`Runtime`（`src/app/runtime.ts`）负责组装整个应用、注入依赖并管理启动与停机生命周期。`Engine` 负责构建其自身的内部子模块。由于 `Executor` 和 `Assessor` 需要回调 `Engine`，`Runtime` 通过传入 getter 函数来解除循环构造依赖。

### Runtime（运行时组合根）

`Runtime` 是应用的组合根（composition root），本身不包含任何领域业务规则。其构造函数负责锁定状态目录（`stateDir`）、打开 `Store` 数据库并构建各个组件；若构造失败，会自动关闭 `Store` 并释放目录锁。

启动流程（Startup）依次注册管理 API 路由并运行 `Setup`。待 `Setup` 解析通过后，挂载 Session 与 Executor 钩子，确保主 Session 存在，启动策略名单同步（Policy syncs），恢复中断的 `Assignment`，并启动调度轮次（`Passes`）与副作用队列（`Effects`）。`ready` Promise 标志着启动完成。

停机流程（Shutdown）依次取消正在进行的推理轮次，等待 `Passes`、`Effects` 与各智能体收尾完毕，恢复进程环境变量，关闭 `Store` 并释放目录锁。各 Source 插件通过窄接口 `SourceHost` 将 `Runtime` 作为 `orchestrator` 服务注入使用。

| 组件 | 所在模块 | 职责说明 |
| --- | --- | --- |
| `Setup` | `src/app/setup.ts` | 按照 Worker Shell 的实际运行方式探测 CLI 以解析代码仓库与账号信息，写入并应用 Worker 执行环境与命令垫片（shims），并记录初始化问题；`Settings` 在修改账号时通过它执行校验，并通过它触发重启以重新运行初始化 |
| `Passes` | `src/app/passes.ts` | 串行调度器（同一时刻最多运行一轮，每 2 秒定时触发或在命令请求时立即触发）：先执行到期的 `Effects`，再调用 `Engine.evaluateDue`；来自 Source 的 `Trigger` 经由它推进评估 |
| `Outbox` | `src/app/outbox.ts` | 实现 `Engine` 的 `Outbox` 端口，也是外发消息收据（receipts）的唯一写入者：`send` 在同一个数据库事务中记录消息收据并入队一条 `reply` 副作用，随后由副作用处理器调用 `SourceRegistry.send` 实际发送；当对应 Source 关闭时消息保持等待，当目标会话消失或不再监听时标记为丢弃（dropped） |
| `Notices` | `src/app/notices.ts` | 将领域事件与 Worker 活动转换为发往主 Session 的消息：`eventNotice` 处理领域通知；`reportRelay` 立即转发人工提问、将普通进展留在工单上、并转发其他状态报告；`followupRelay` 告知主 Session 某条人工跟进消息当前归哪些 Ticket 所有。在同一轮推理期间到达的多条转发消息会通过 DeepSeek Harness 收件箱在下一步推理时合并投递 |

### Engine（领域引擎）

`Engine`（`src/core/engine.ts`）是 `Trigger`、`Thread`、`Decision`、`Ticket` 与 `Assignment` 的**唯一写入者**。它从 `src/core/ports.ts` 接收以下端口依赖：`Repositories`、当前 `Policy` 的 getter、`SourceScope`、`Assessor`、`Executor` 与 `Outbox`（可选依赖为 `prepareTicket`、`now` 与 `emit`）。

`Engine` 的所有方法均为**同步方法**。每个写命令都在单个数据库事务内修改相关聚合根（`evaluateDue` 则为它修改的每个 `Eval` 或 `Ticket` 分别使用独立事务）。端口在事务内部将外部副作用入队，适配器在事务成功提交（commit）之后才实际执行外部动作。非法请求统一抛出 `UserError`。

`Engine` 对外暴露统一入口，对内委托给五个内部子模块（均继承自提供配置项与共享只读方法的 `EnginePart` `src/core/part.ts`）。子模块之间的依赖关系严格单向流动：

| 内部子模块 | 核心职责 | 依赖的子模块 |
| --- | --- | --- |
| `Intake` | 接收来自 Source 的 `Trigger`：连同其去向（disposition）幂等存储一次，记录到所属 `Thread` 及其关联关系中，扇出给已订阅的 `Ticket`；除非它是已送达某个 `Ticket` 的人工跟进消息，否则将其在主 `Thread` 上入队等待 `Eval` | `Tickets` |
| `Evals` | 管理各 `Thread` 上的 `Eval`：批处理合并、计算准入层赋予的强度/触发者/准入依据及主触发事件（`primary`）、从候选卡片送达起算的超时截止时间及暂停顺延、过期 `Eval` 的重入队、候选查询、人工重评与退回重评、策略变更时的重入队，以及最终记录四种 `Decision`（`accept`、`stop`、`ignore` 或 `unavailable`） | `Tickets` |
| `Tickets` | 管理 `Ticket` 完整生命周期：在 `accept` 时连同 `Mandate`、`Subscription` 与首次 `Assignment` 一并创建，维护所跟踪的 `Thread` 及其关闭状态（`followsDone`）、附加的 `Thread` 与仅关注上下文的 `Thread`、`Input` 与便签、工单恢复及拒绝恢复的消息处理、重试、重启恢复、停止与结束、退订操作，以及向受影响的活跃工单发送策略变更通知 | `Replies` |
| `Assignments` | 处理 `Executor` 及其 Worker 汇报的事实：`Assignment` 已启动、`Input` 已送达或投递失败、宿主重启中断了运行中的派工，以及 Worker 提交的 `Report`（含向人工发起的提问） | `Tickets`, `Replies` |
| `Replies` | 通过 `Outbox` 执行渠道写入：按规则发送接单确认（`acknowledgement`）、回答（`answer`）、最终结果（`result`）与待人工决定提问（`attention`） | 无 |

命名规范：发起请求的命令使用祈使句动词（如 `stopTicket`）；由适配器回报已发生事实的方法使用过去式（如 `assignmentStarted`）；纯查询方法使用名词（如 `candidate`）。

不同调用方仅接收按自身角色裁剪后的 `Engine` 子集接口（`Pick`）：`EngineForSources`、`EngineForMainSession`、`EngineForPeople`、`EngineForSettings` 或 `EngineForExecutor`。

| 调用角色 | 方法名 | 行为与效果说明 |
| --- | --- | --- |
| Sources | `receive(trigger)` | 幂等存储一次 `Trigger` 并返回 `'stored'`、`'duplicate'` 或 `'filtered'`（无任何 Source 接收时）；将其扇出给订阅了所属 `Thread` 的 `Ticket`（若为人工消息且未处于暂停状态，会立即唤醒已结束的 `Ticket`）；除非它是已到达某个 `Ticket` 的人工消息（归该工单自行裁决），否则将其在主 `Thread` 上入队等待 `Eval` |
| Sources | `bindThread(ticketId, thread, own)` | 让处于打开状态的 `Ticket` 跟踪某个 Source 的 `Thread`（如某个 Pull Request；若是该工单自己创建的则 `own: true`；已关闭的 Thread 若重新打开并再次绑定则恢复为未关闭）。此类工单由所跟踪 Thread 的关闭事件（而非单纯的 `ready` 报告）触发结束 |
| Sources | `threadClosed(thread, outcome, at)` | 报告某个 `Thread` 已关闭：所有跟踪它的打开状态 `Ticket` 记录此次关闭，并在满足 `followsDone` 条件（自己创建的 Thread 已全部关闭；若未创建过则跟踪的所有外部 Thread 已全部关闭）时结束。工单以最后一次相关关闭的结果（`merged` 或 `closed`）结束——除非关闭后又有恢复执行的工作尚未汇报 `ready`，或者其 `Executor` 确认/回答了最后一次非 `progress` 报告（或上一轮结束）之后收到的人工跟进消息但尚未汇报完成（此后若汇报 `dropped` 仍按该关闭结局结束） |
| Main Session | `candidate(triggerId)` | 查询持有该 `Trigger` 的 `Eval` 候选视图（供研判器读取） |
| Main Session | `candidateDelivered(evalId)` | 标记该 `Eval` 的候选卡片已送达主 Session，从此刻起开始计算评估超时截止时间 |
| Main Session | `decide(triggerId, outcome)` | 记录一次 `Eval` 裁决，或针对 `explicit` 请求记录直接裁决。`accept` 会在单个事务内原子创建 `Ticket`、`Mandate`、`Assignment`、`Subscription` 与接单确认消息。根据卡片直接忽略的 `inferred` 候选会在原因前记录 `ignoredFromCard`。当 `followupOwners` 仍拥有某条人工跟进消息时，仅允许执行 `stop` |
| Main Session | `attach(ticketId, triggerId, note?)` | 将一条 `Trigger` 路由附加到它所指向的现有 `Ticket`（由其 `Executor` 作为跟进消息裁决），并结束当前持有它的 `Eval`（同批次的其他 `Trigger` 重新排队等待新 `Eval`）；若目标工单已结束且当前未暂停，则在其原有 `Mandate` 下立即恢复。仍归某个 `Executor` 裁决的跟进消息、或试图附加回曾退回过它的原工单的请求均会被拒绝 |
| Main Session | `requestStatus(ticketId)` | 向处于等待状态的 `Executor Session` 请求当前状态，并返回是否已发出请求 |
| Main Session | `note(ticketId, text)` | 将来自其他工单的事实作为纯文本 `Input` 发送给目标工单的 `Executor`（仅作上下文，不授予任何权限） |
| Main Session, Executor | `reply(request)` | 按指定用途（`acknowledgement`、`answer`、`result` 或 `attention`）将一条外发消息排入对应 `Channel` 队列 |
| People | `stopTicket(ticketId, reason?)` | 人工手动停止工单，同时撤回其 `Mandate` |
| People | `retryTicket(ticketId)` | 结束因 `failed`/`blocked` 报告或 `Input` 投递失败而等待人工处理的停滞 `Assignment`（`canRetry`），并启动一个新的 `Assignment` |
| People | `reevaluate(triggerId)` | 将一条已存储的 `Trigger` 重新排入队列进行全新 `Eval` |
| People | `unsubscribe(thread)` | 移除指定 `Thread` 上的所有 `Subscription`，且此前跟踪它的工单不再跟踪它（但各工单仍继续裁决此前已在该处收到的人工跟进消息） |
| People | `dismiss(decisionId)` | 忽略一条 `unavailable` 决定所报告的系统问题（记录在该 `Decision` 上） |
| Executor | `assignmentStarted(ticketId, assignmentId)` | 记录 `Assignment` 已启动运行，并触发投递其等待中的 `Input` |
| Executor | `inputsDelivered(ticketId, assignmentId, inputIds)` | 记录指定 `Input` 已送达 `Assignment` 的 `Executor Session`（等待推理步骤认领） |
| Executor | `inputsRead(ticketId, inputIds)` | 记录 `Executor Session` 已将携带这些 `Input` 的消息正式写入对话历史（收到 `user/message` 事件，模型已可见；仅被步骤认领但在写入前取消或报错的不算）。一旦后续提交了 `Report` 或结束了当前轮次（含重启后），这些 `Input` 即正式计为已读（`read`），工单结束时不会再将它们释放回 `Eval` |
| Executor | `turnEnded(ticketId, assignmentId)` | 记录 `Executor Session` 的一轮推理已结束（当无后台任务运行或转交人工时触发，也可紧随 `Report` 之后触发），此前已被步骤写入历史的输入即在此时确认为已读 |
| Executor | `deliveryFailed(ticketId, assignmentId, error)` | 记录 `Input` 投递失败；工单会一直展示该错误，直到投递成功、启动新 `Assignment` 或工单结束 |
| Executor | `report(ticketId, report)` | 记录 Worker 提交的 `Report` 及其向人工提出的问题；`dropped` 直接结束工单，`ready` 则完成未绑定外部 `Thread` 的工单（或结束已满足 `followsDone` 的工单） |
| Executor | `markUnrelated(ticketId, thread, reason)` | 仅移除该工单对某个被判定为无关的附加 `Thread` 的订阅，并附带理由退回该工单在该 `Thread` 上负责裁决的跟进消息 |
| Executor | `followForContext(ticketId, thread)` | 让打开状态的工单订阅某个关联 `Thread` 仅用于获取上下文：消息会送达工单，但不赋予跟进强度，也不会唤醒已结束的工单 |
| Executor | `handback(ticketId, triggerId, reason)` | 记录工单退回一条已到达它的 `Trigger`（理由随候选卡片传递）；若该工单原本拥有其裁决权且退回后已无其他工单拥有它，则将其入队进行全新 `Eval`，并返回是否已入队。每个工单对同一条 `Trigger` 最多退回一次，且保留原有订阅 |
| Executor | `assignmentInterrupted(ticketId, assignmentId)` | 处理宿主停机时正在运行的 `Assignment`：凡是在工作途中被中断、或在最新 `Report` 之后又收到过 `Input` 的派工，都会像重试一样附带恢复说明及未被写入历史的 `Input` 重新启动；其余已汇报完毕的派工保留原 Session。`DshExecutor` 在启动时（`resume`）按工单从旧到新依次调用此方法，并将等待中的启动重新入队 |
| Passes | `evaluateDue()` | 在未暂停处理时：为有排队 `Trigger` 的 `Thread` 启动 `Eval`（每个 `Thread` 同一时刻运行一个，期间到达的 `Trigger` 合并为同一批次）；将超时的 `Eval` 重新入队（连续两次，第三次记录为 `unavailable`）；并在解除暂停后唤醒暂停期间收到人工消息且 `Mandate` 仍有效的已结束工单。候选卡片尚未送达主 Session 的 `Eval` 不会过期；暂停期间所有 `Eval` 均不过期，解除暂停后截止时间按暂停时长顺延 |
| Settings | `policyChanged(from, to, effects)` | 向受策略变更影响的每个活跃工单发送说明通知（由 `src/policy.ts` 中的 `policyEffects` 计算），并在新策略版本下重启正在进行中的 `Eval` |

`Engine` 将批处理、权限校验、扇出、恢复和待人工决定（Attention）生命周期规则封装在内部，通过以下几个共享谓词函数保持规则高度一致：

- `waitsForPerson`（`src/core/model.ts`）：最新 `Assignment` 汇报了 `blocked` 或 `failed`，且此后尚无人工消息到达。在此期间，自动 `Input` 投递与失败的启动均保持挂起。
- `followupOwners`：当前仍对自己 `Thread` 上某条人工跟进消息负有裁决责任的 `Ticket` 集合（包括活跃工单，以及未被人工停止且正等待唤醒恢复的已结束工单）。调用 `handback` 退回消息即终止该所有权。
- `settled`：已有有效 `Decision` 解决了该请求（`stop`、`unavailable`、`routed` 以及被拒绝的 `stop` 均不算作已解决）。
- `ticketStage`（`src/core/stage.ts`）：精确实现 [003 执行与恢复](003-execution.zh.md) 中的工单阶段判定表。

当一个 `Ticket` 结束时，未读的跟进消息会退回给 `Eval`（除非仍有其他 `Ticket` 拥有它们，或已有其他去向解决了它们；已确认、已回答和已退回的消息除外；对于没有确认去向记录的旧数据，由发件箱收据补充该事实）。最终 `Report` 也会覆盖该次 `Assignment` 启动时已在等待的消息（包括唤醒该工单的那条消息）。触发停止工单的那条 `stop` 消息不会自动重新进入 `Eval`。

每次状态变更后，`Engine` 都会发出 `src/core/ports.ts` 中 `DomainEvents` 定义的领域事件：
`trigger.received`、`eval.started`、`decision.recorded`、`ticket.created`、`ticket.resumed`、`ticket.ended`、`assignment.started`、`assignment.ended`、`thread.subscribed`、`thread.unsubscribed`、`trigger.requeued` 或 `policy.changed`。

`Runtime` 将 `ticket.ended`、`trigger.requeued` 与 `thread.unsubscribed` 转换为通知（notices）；送达工单的人工 `trigger.received` 转换为跟进转发（`followupRelay`）；当工单以 `merged` 或 `closed` 结束时，`pullEndNotices` 使用稳定幂等 ID 向聊天渠道发送一条最终通知。其余事件目前尚无消费者。

### Model（领域模型与类型）

`src/core/model.ts` 定义了所有核心领域类型，`src/core/stage.ts` 定义了工单阶段。每个 `Decision` 将裁决理由记录为 `reason`（`Reason` 数组，定义在 `src/core/reasons.ts` 中）：每个元素包含原因码 `code`、参数 `values` 以及（针对批次中单条触发事件时）对应的 `triggerId`。

核心原因码（如 `timeout`、`policyChanged`、`routed`、`startedTicket`）定义在 `REASONS` 中，智能体通过 `reasonText` 读取其英文描述；准入层或各 Source 的 `scope` 提供各自的原因码（如 `not_a_member`）；`said` 则承载研判模型或人工编写的自由文本说明。前端面板通过多语言键 `reason.<code>` 渲染每个原因码，被 Source 过滤的 `Trigger` 也以同样方式记录过滤原因码。

每个 `Ticket` 只在一处记录每项事实：只要没有 `ended` 字段（记录结束时间、结束者、原因与结局），它就处于打开状态；它的最新发言是其最新 `Assignment` 的报告（`latestReport`）；其 `Executor Session` 根据工单 ID 命名（`src/executor/dsh.ts` 中的 `workerSessionId`）。

`Ticket` 的核心强类型字段包括：
- `origin`：赋予该批次评估强度的准入 `Trigger` 及其批次列表（`triggerId`、`triggerIds`）；
- `execution`：由 `Executor` 选定的执行信息（短名称 `name`、目录 `directory` 与派工文本 `assignment`）；
- `delivery`：最近一次失败的 `Input` 投递错误（`error`、`at`），在后续投递成功、启动新派工或工单结束时清除；
- `follows`：由 Source 绑定要求工单跟踪的 `Thread` 列表，每项为 `{thread, own, closed?}`（工单自己创建时 `own: true`，关闭后记录 `closed: {at, outcome}`）。只有 `Tickets` 子模块会写入 `follows`；GitHub Source 通过 `pullsOf` 和 `pullOf`（`src/sources/github-pull.ts`）读取关联的 Pull Request。

携带 `Trigger` 的 `Input` 会记录该事件是否由人类编写（供 `waitsForPerson` 读取）。`Thread` 还在 `context` 字段中列出仅关注其上下文的订阅工单，并在 `expired` 字段中统计排队 `Trigger` 连续评估过期的次数；`Evaluation` 记录其主触发事件 `primary` 以及候选卡片送达时间 `delivered`。

`Trigger` 的去向（`Disposition`）记录了它通过扇出或附加到达了哪些 `Ticket`、是否被人工重新入队、哪些 `Ticket` 附带什么理由退回了它，以及哪些 `Ticket` 的 `Executor` 确认或回答了它。

`Mandate` 的 `basis`（`MandateBasis`）记录了准入层当初是如何放行该 `Trigger` 的。工单恢复前的重新校验会读取其中的接收 `source`、`scope` 与 `row`、名单内发送者 `sender`、匹配规则 `rules` 以及准入途径 `via`：

| `via` 取值 | 准入依据说明 |
| --- | --- |
| `addressed` | 允许名单内的发送者直接 `@` 或私信了智能体 |
| `followup` | 消息到达了已有工单的 `Thread` |
| `admission` | 命中准入表单元格（其中 `observation` 标记推断候选） |
| `bot` | 白名单内的机器人产生了推断候选 |

`Trigger` 与 `Thread` 上的 `meta` 字段完全归对应 `Source` 所有，核心层不解释其内部结构。

### Policy（策略与准入计算）

`src/policy.ts` 定义了各设置块的校验 Schema、权限准入与研判规则转换。`settingsPolicy(settings, scope)` 在每次调用时返回一个无状态的 `Policy` 实例：

- `version`、`paused` 与 `evalTimeoutMs` 描述当前策略状态；
- `gate(trigger, thread, tickets)` 计算并返回准入强度与依据（`basis`）；
- `revalidate(mandate)` 校验已有的 `Mandate` 在当前策略下是否依然有效；
- `admitsInferred(rules)` 仅在 `auto` 模式且存在已启用的匹配规则时允许主动接单。

`assessmentOutcome(assessment, settings, strength)` 将大模型输出的研判结构转换为 `Engine` 裁决结果：要求对每条已启用规则都给出了明确判定、方向无冲突、存在匹配规则且有明确意图证据。在非 `auto` 模式下，推断接单会被自动转为带有 `"would accept"` 标记的忽略记录。

`policyEffects(tickets, old, now, scope)` 计算策略变更影响了哪些打开状态的工单及具体影响方式，`Engine.policyChanged` 仅通知受影响的工单。`policyVersion` 对规则、接单模式及各 Source 的策略部分（含机器人白名单）计算哈希值。

### Store（SQLite 持久化存储）

`Store`（`src/app/store.ts`）管理唯一的 SQLite 数据库文件。`Runtime` 在打开数据库前会先获取目录锁，防止第二个进程同时迁移或写入同一份状态。

其接口按职责分组：

- **领域仓储（Domain repositories）：** `atomic` 事务包装器，以及 `triggers`、`threads`、`tickets` 和 `decisions`（各提供 `get`、`save` 与列表查询）。带索引的活跃工作集查询包括 `threads.active()`、`tickets.open()`、`tickets.active()` 与 `read.subscribedThreads`。
- **只读查询（Read queries）：** `read` 通过 `threadTriggers`、`triggerStats`、`search`、`droppedReplies` 等只读方法服务于前端视图、模型工具与 Source 轮询，绝不执行写入。
- **来源元数据（Source metadata）：** `threads.describe` 与 `threads.patchMeta` 更新由 Source 维护的 Thread 展示信息与元数据。
- **设置管理（Settings）：** `settings`、`saveSettings`、`blockRevision` 与 `settingsHistory`。设置与提示词均使用带编号的快照版本管理 `Versions`（`src/app/versions.ts`）。
- **发件箱收据（Outbox receipts）：** `replyStatus` 与 `receipts`，仅由 `Outbox` 写入，提供 `get`、`waiting`、`behind`、`add`、`settle` 与 `withdraw`。`behind` 检查同一工单发往同一会话的前序消息是否仍在等待（且连续失败未满 3 次）。撤回的消息以 `channelGone` 或 `channelIgnored` 结清。只读查询通过 `failingReplies`、`droppedReplies` 和 `droppedSince` 暴露失败与丢弃的回复。
- **强类型键值记录（Typed key-value records）：** `get`、`set`、`delete` 与 `keys`，严格使用 `KV` 中定义的键条目。

`afterCommit` 确保回调动作仅在数据库事务成功提交后执行（回滚时绝不执行）。`Runtime` 直接按当前格式读取记录；启动时 Schema 11 迁移器会自动将受支持的旧版记录一次性升级到最新格式。

### Effects（持久化副作用队列）

`Effects`（`src/app/effects.ts`）是持久化的异步副作用队列。领域命令在数据库事务内部调用 `enqueue(kind, key, payload)`，事务提交后才开始异步执行。

每对 `(kind, key)` 在表中只有唯一一行：对仍在等待中的相同 `key` 再次入队会直接替换其 `payload` 并将其设为立即到期，同时保持原有排队顺序不变。`handle(kind, run, options)` 为每种类型注册唯一处理器，按到期时间从旧到新、在并发上限内依次执行。

执行失败时按指数退避重试；若处理器抛出 `Later`（例如当前没有空闲的 Worker 槽位），则会推迟执行且**不计入失败次数**。`start` 在初始化完成后启动队列处理，`drain` 在停机时停止拉取并保留未完成行，`pending`/`idle` 暴露队列状态。

| 副作用类型 (`kind`) | 处理器 | 执行动作 | 最大并发数 | 重试策略 |
| --- | --- | --- | --- | --- |
| `assessment` | `MasterAssessor` | 将 `Eval` 的候选卡片注入主 Session 的推理轮次，随后调用 `Engine.candidateDelivered` 启动超时计时 | 4（暂停时为 0） | 2 秒起翻倍退避，最高 60 秒 |
| `launch` | `DshExecutor` | 启动处于 `pending` 的 `Assignment`：运行 `prepare` 命令、创建 `Executor Session`、发送初始派工消息 | 空闲 Worker 槽位数（暂停时为 0） | 模型服务商或网络的暂时性故障按 5 秒翻倍至 300 秒重试 3 次；其他错误及 `prepare` 命令失败直接将工单标为失败。因暂停或槽位已满而延后的任务每 5 秒重新检查 |
| `delivery` | `DshExecutor` | 将工单等待中的 `Input` 按顺序投递给正在运行的 `Assignment` | 4（暂停时为 0） | 2 秒起翻倍退避，最高 60 秒；等待空闲槽位时每 2 秒重试 |
| `relay` | `Sessions` | 将 Worker 的报告、提问或人工跟进通知注入主 Session 的推理轮次 | 1（严格按入队顺序） | 2 秒起翻倍退避，最高 60 秒 |
| `notice` | `Sessions` | 将系统通知静默注入主 Session（不唤醒主 Session） | 1（严格按入队顺序） | 2 秒起翻倍退避，最高 60 秒 |
| `reply` | `Outbox` | 等待同一工单发往同一会话的前序消息（连续失败未满 3 次）发出后，通过对应 Source 发送渠道消息；撤回消息会取消该任务 | 1（暂停时为 0） | 5 秒起翻倍退避，最高 300 秒；当 Source 关闭或排在前序消息之后时每 5 秒重试 |

每种副作用类型在健康看板上都有同名条目：当某一项连续失败满 3 次时上报 `error`（唯一的例外是 `delivery`，其投递失败直接展示在对应工单上）。`relay` 与 `notice` 各自严格保序，前一条失败会阻塞同类型的后续条目。

### Sources（来源扩展机制）

各事件来源通过 `src/sources/kind.ts` 中定义的 `SourceKind` 协议扩展宿主系统。每个 `SourceKind` 声明其唯一标识 `kind`、标题、描述、配置 `schema` 与表单 `fields`、派生事实 `facts` 以及健康条目 `health`；可选能力包括 `scope`、`channel`（`allowed`、`send`、`link`）、`threadContext`、`find`、`policy`、`environment` 与 `refreshLabels`。

`SourceRegistry`（`src/sources/registry.ts`）管理所有已注册的 `SourceKind` 与已存储的实例配置，并实现 `Engine` 的 `SourceScope` 端口。注册时会在 `HealthBoard` 上认领健康条目（拒绝重复认领或占用保留的 `sync:` 前缀）。`SourceContext` 只能写入本次注册所认领的健康条目，因此插件注销后的迟到上报不会产生任何副作用。

通用业务代码一律通过注册表访问各 Source 的行为：`send(message, commands)` 调用对应类型的 Channel 并返回 `'sent'`、`'gone'` 或 `'waiting'`（当插件未安装时）；`link` 解析渠道跳转链接；`threadContext` 将类型的上下文读取器与当前配置配对。若数据库中存储的某份实例配置校验失败，注册表会自动禁用该实例。

来源插件注入 `SourceHost`（包含注册表与 `context(kind)`），而具体的 `SourceKind` 实现代码只接触由 `sourceContextOf`（`src/app/source-context.ts`）构造的窄接口 `SourceContext`。

### DshExecutor（执行器实现）

`DshExecutor`（`src/executor/dsh.ts`）为每个 `Ticket` 提供独立的 DSH Session 与工作目录。`start` 与 `deliver` 负责将 `launch` 和 `delivery` 副作用入队；`stop` 通过 `Store.afterCommit` 取消推理轮次（确保事务若发生回滚不会误停 Worker）。

`prepare(ticket, outcome)` 提供 `Engine` 的 `prepareTicket` 钩子：生成短名称、工作目录路径与初始派工文本 `ticketExecution`。`workerSessionId(ticket.id)` 派生会话 ID。

`WorkerSlots` 在启动工单或投递消息唤醒空闲 Worker 前预留并发槽位。人工消息可以使用超出 `maxWorkers` 的 1 个额外优先槽位，且唤醒已有工单优先于启动新工单。`activeCount` 为前端面板提供实时负载计数。

暂时性的模型或网络故障最多重试 3 次（启动阶段复用副作用退避；推理轮次失败则在 15、30 和 60 秒后发送继续执行消息）。`inputMessage` 根据当前工单状态渲染每条 `Input`，`mandateInstructions` 为推断工单追加匹配规则范围限制说明。

### MasterAssessor（主研判器）

`MasterAssessor`（`src/app/assessment.ts`）供主 Session 对主动工作候选事件进行研判。`request` 将 `assessment` 副作用入队；`release` 在 `Eval` 结束时清理缓存状态。

其 `context`、`read` 与 `decide` 方法分别支撑 `orchestrator_eval`、`orchestrator_eval_read` 与 `orchestrator_eval_decide` 三个工具：通过 `SourceRegistry.threadContext` 提供有界对话上下文窗口、代码仓库文件读取以及裁决结果提交。

### Settings、Prompts 与 Sessions

- **`Settings`（`src/app/settings.ts`）：** 读写带修订号的设置块。每次保存都必须声明来源（`panel`、`tool` 或 `sync`），只有 `panel` 有权修改执行环境与 `SETUP_FIELDS` 中的账号初始化字段。策略版本变更时自动计算 `policyEffects` 并调用 `Engine.policyChanged`。
- **`Prompts`（`src/app/prompts.ts`）：** 将提示词配置存储为不可变的 `Versions` 快照，提供校验、预览、保存以及系统提示词组装（`compose`）和技能注册（`skills`）。
- **`Sessions`（`src/app/sessions.ts`）：** 管理主 Session 与 Executor Session 的创建、事件监听、提示词/技能/工具动态注册，以及基于请求 ID 幂等去重的消息投递（`AgentDelivery`）。

### Glue（胶水层映射表）

| 胶水层模块 | 转换职责 |
| --- | --- |
| `src/app/runtime.ts` | 组合根：按窄接口组装所有模块，注册 HTTP 路由与 Source 宿主，控制启停生命周期 |
| `src/app/notices.ts` | 将领域事件与 Worker 报告转换为发往主 Session 的通知（notices）与转发消息（relays） |
| `src/app/tools/main.ts`, `src/app/tools/executor.ts` | 将主 Session 与 Executor Session 的工具调用参数转换为核心类方法调用，并将结果格式化为紧凑卡片 |
| `src/app/http.ts`, `src/app/views/`, `src/app/api.ts` | 将 HTTP 请求转换为内部调用，将 `Store` 只读查询转换为面板视图数据结构；`api.ts` 为所有前后端路由提供端到端类型定义 |
| `src/app/resources.ts`, `src/app/links.ts`, `src/app/cards.ts` | 将资源路径解析为数据读取、将源消息解析为 URL 链接、将数据库记录渲染为供模型阅读的紧凑卡片 |
| `src/sources/github*.ts`, `src/sources/feishu*.ts`, `src/sources/poll.ts` | 将 GitHub 与飞书原始载荷转换为 `Trigger` 与 `Thread` 事实，并将外发消息转换为外部 CLI 调用 |
| `src/deployment.ts`, `src/setup.ts`, `src/infra/` | 初始化探测与问题报告、CLI 子进程传输层、智能体进程执行环境与命令垫片 |

## 依赖规则（Dependency rules）

- **显式窄接口依赖：** 每个类只接收声明了其实际所需方法的窄接口（大多基于 `Pick` 构造，如 `ExecutorHost`、`AssessorHost`、`EngineForMainSession` 等）。`Runtime` 绝不将自身完整实例直接暴露给下层。
- **严格的模块导入边界：**
  - `src/core` 除 Node 内置哈希模块外不导入任何外部模块，且**不执行任何 I/O**；
  - `src/sources` 绝不导入 `src/app` 中的任何内容；
  - 前端面板（`src/client`）仅从宿主侧导入纯类型，以及 `src/admission.ts`、`src/limits.ts`、`src/setup.ts`、`src/navigation.ts`、`src/sources/host.ts`、`src/core/errors.ts`、`src/core/reasons.ts` 和 `src/app/api.ts` 中的纯常量值。
- **单一写入者原则（One writer per state）：** 每一种状态在全系统中只有唯一一个写入者，其他模块只能读取或请求该写入者修改：

  | 状态数据 | 唯一写入者 |
  | --- | --- |
  | `Triggers`, `Threads`, `Decisions`, `Tickets`, `Assignments` | `Engine` |
  | 各 Source 的读取游标及其在 `Thread` 上维护的元数据（`label`, `url`, `facts`, `meta`） | 对应的 `Source`（通过 `SourceContext`） |
  | 设置块及其修订历史 | `Settings` |
  | 提示词版本历史 | `Prompts` |
  | 副作用队列行（`effect` 表） | `Effects` |
  | 发件箱收据（`outbox` 表） | `Outbox` |
  | 健康看板条目（`HealthBoard`） | 在 `HealthBoard` 上认领了该条目的唯一模块（拒绝二次认领） |

- **请求与事实命名区分：** 请求执行某事且可能被拒绝的方法使用祈使句动词（如 `stopTicket`、`bindThread`）；记录适配器已完成事实的方法使用过去式（如 `assignmentStarted`、`deliveryFailed`）。
- **固定错误码与拒绝消息：** 人工或智能体可能触发的业务拒绝统一抛出 `UserError(code, values)`（定义在 `src/core/errors.ts` 的 `USER_ERRORS` 中）。管理 API 对 `missing` 返回 `404`，对其余业务拒绝返回 `400`，面板根据错误码渲染对应语言的提示。初始化问题使用 `SetupError`（`src/setup.ts`），健康状态文本使用 `HealthCode`（`src/sources/host.ts`）。

### 与特定 Source 耦合的通用逻辑（Source-specific dependencies）

目前仍有少数通用模块直接引用了 GitHub 或飞书专有逻辑：

- `Outbox` 应用了飞书聊天消息的字数上限；
- `src/app/links.ts` 解析飞书消息链接与 `repliedTo`，并与 `Runtime` 一起通过 `feishuSettings` 读取飞书配置；
- `src/app/resources.ts` 读取 `feishu/` 与 `github/` 原始记录；`src/app/cards.ts` 使用 `pullOf` 渲染工单卡片；
- `Runtime` 为已合并或已关闭的工单发送 `pullEndNotices` 通知；
- Executor 工具利用 `Runtime` 暴露的 GitHub 上下文，通过 `readPull` 和 `claimPull` 绑定汇报的 Pull Request；
- `MasterAssessor` 通过 `readRepositoryPath` 读取目标代码仓库文件；
- `Sessions` 与 `Prompts` 仅为 GitHub 和飞书注册内置技能，数据库迁移器也针对它们的 Schema 10 旧记录进行转换；
- `Setup` 仅探测 `SETUP_FIELDS` 中列出的 GitHub 与飞书账号字段，也只有这两个 Source 会通过 `SourceContext.problem` 收到账号初始化问题。

## 模块索引表（Modules）

| 路径 | 职责说明 |
| --- | --- |
| `src/index.ts` | 主插件入口：读取机器配置、启动 `Runtime`，并向其注入在保存 Source 账号配置时触发的自重启回调 |
| `src/deployment.ts` | 插件 `Config` 与 `Machine` 定义；`resolveDeployment` 与 `resolveFeishuBot` 以 Executor Shell 的方式调用 CLI 解析代码仓库与账号；`SETUP_FIELDS` 列出 Setup 读取的 Source 字段。代码中不包含任何硬编码的人名、账号或组织名 |
| `src/setup.ts` | 初始化问题定义：`SetupError`，包含错误码、修复位置以及供日志、主 Session 和面板共用的英文描述 |
| `src/policy.ts` | 策略模块：按配置块划分的设置 Schema、策略版本哈希计算、准入层（Gate）与 `Mandate` 重新校验 |
| `src/admission.ts` | 准入表取值定义、各单元格可选项与默认值（前后端共享） |
| `src/limits.ts` | 用户可配置项的数值边界（供设置 Schema 校验与前端表单限制共用） |
| `src/kv.ts` | `KV` 注册表：统一定义所有 `kv` 记录族的键名、值类型与所属模块，以及 `Store` 和 `SourceContext.state` 使用的 `Key` 与 `Family` 类型 |
| `src/navigation.ts` | 在宿主目录列出对应会话后，支持从 Web 面板直接跳转打开 DeepSeek Harness Session |
| `src/core/model.ts` | 核心领域类型定义（含强类型 `Ticket` 与 `MandateBasis`），以及 `threadKey`、`ticketOutcome`、`reached`、`followupOwners`、`settled`、`waitsForPerson`、`liveTicket`、`runningAssignment`、`latestAssignment` 和 `latestReport` 等纯函数 |
| `src/core/ports.ts` | 核心层端口接口：`Repositories`、`Policy`、`SourceScope`、`Assessor`、`Executor`、`Outbox` 及领域事件 `DomainEvents` |
| `src/core/engine.ts` | `Engine` 核心入口及按角色裁剪的接口：`EngineForSources`、`EngineForMainSession`、`EngineForPeople`、`EngineForSettings` 和 `EngineForExecutor` |
| `src/core/part.ts` | `EnginePart`（`Engine` 内部子模块基类）与 `EngineOptions` |
| `src/core/intake.ts` | `Intake`：处理来自各 Source 的 `Trigger` 入库、扇出投递给已订阅 `Ticket` 以及（除已送达工单的人工消息外）入队等待 `Eval` |
| `src/core/evals.ts` | `Evals`：管理各 `Thread` 上的评估流程与裁决决定（`Decision`） |
| `src/core/tickets.ts` | `Tickets`：管理 `Ticket` 生命周期、跟踪的 `Thread`、`Subscription` 与 `Input` |
| `src/core/assignments.ts` | `Assignments`：处理 `Executor` 状态事实与 Worker 提交的 `Report` |
| `src/core/replies.ts` | `Replies`：处理 `Engine` 的渠道外发写入 |
| `src/core/stage.ts` | `ticketStage` 与 `canRetry`：实现 [003 执行与恢复](003-execution.zh.md) 中的工单阶段判定表 |
| `src/core/errors.ts` | `UserError` 与固定业务拒绝错误表 `USER_ERRORS` |
| `src/core/reasons.ts` | `Reason`、`REASONS` 与 `reasonText`：以结构化原因码记录为什么核心层作出了某项 `Decision` 或搁置了某条 `Trigger` |
| `src/core/ids.ts` | `key`：由输入确定性派生唯一 ID（相同输入必定得到相同 ID） |
| `src/core/memory.ts` | `MemoryRepositories`：供领域层单元测试使用的内存版仓储实现，严格保持与 SQLite `Store` 相同的排序和嵌套事务回滚语义 |
| `src/core/index.ts` | 核心层统一导出入口 |
| `src/app/runtime.ts` | `Runtime` 组合根及其启停控制 |
| `src/app/setup.ts` | `Setup` 执行器及 `setupChanged`（判断某次设置保存是否修改了需要重新运行初始化检查的字段） |
| `src/app/passes.ts` | `Passes` 定时与按需调度器 |
| `src/app/outbox.ts` | `Outbox` 发件箱：实现 `Engine` 的 `Outbox` 端口、收据管理与发送 `reply` 副作用 |
| `src/app/notices.ts` | 主 Session 的通知与转发构造器：`eventNotice`、`reportRelay`、`resultRelay` 与 `followupRelay` |
| `src/app/store.ts` | SQLite `Store` 实现及发件箱收据 `Receipt` |
| `src/app/store-read.ts` | `storeReads`：服务于前端视图、模型工具与 Source 轮询的纯只读查询集合 |
| `src/app/migration.ts` | Schema 11 数据库迁移器：将 Schema 10 一次性迁移为当前存储格式 |
| `src/app/effects.ts` | `Effects` 持久化副作用队列 |
| `src/app/versions.ts` | `Versions`：带编号快照与当前版本指针的版本化记录管理器（供设置与提示词共用） |
| `src/app/cache.ts` | `TextCache`：有界内存 LRU 文本缓存 |
| `src/app/settings.ts` | `Settings` 设置管理服务 |
| `src/app/settings-history.ts` | `policyHistory`：对比相邻设置版本以生成每次保存的变更摘要 |
| `src/app/prompts.ts` | `Prompts` 服务、团队可覆盖的内置片段表 `builtInParts` 以及各角色提示词组装顺序 `promptParts` |
| `src/app/context.ts` | 从 `prompts/` 读取内置提示词文本及会话历史记录条目 |
| `src/app/skill-files.ts` | 打包文本加载器：`promptFile`（将单句成行的文件拼接为段落）与内置技能加载 |
| `src/app/sessions.ts` | `Sessions` 会话管理与工具/提示词动态挂载 |
| `src/app/delivery.ts` | `AgentDelivery`：按请求 ID 幂等地向 DeepSeek Harness 智能体投递消息（跨会话恢复依然保持幂等） |
| `src/app/retry-health.ts` | `RetryHealth`：跟踪正在等待模型额度/限流重试的 Session，驱动 `models` 健康条目 |
| `src/app/role-models.ts` | 解析 Eval 与 Executor 角色所使用的模型，并在创建新 Session 时注入对应角色模型 |
| `src/app/assessment.ts` | `MasterAssessor` 主研判器、研判结果 Schema 及 `orchestrator_eval` 返回的上下文窗口 |
| `src/app/execution-environment.ts` | 执行环境管理：注册变量、计算工单变量值、工作目录根路径以及填充到 `runtime/environment` 模板中的文本行 |
| `src/app/source-context.ts` | `sourceContextOf`：为每个 `SourceKind` 构造专属的 `SourceContext` |
| `src/app/links.ts` | `sourceLink`、Trigger 源消息分页读取与候选卡片 `candidateCard` |
| `src/app/cards.ts` | 面向大模型的紧凑型 Trigger、Ticket、Thread、Decision 卡片渲染器、封闭工单状态集 `TICKET_STATES` 及文本分页器 `textPage` |
| `src/app/resources.ts` | `RESOURCES` 与 `readResource`：定义各角色可通过 `orchestrator_read` 读取的资源路由 |
| `src/app/tools/tool.ts` | `Tool` 类型定义、双角色共用的 `readTool`（`orchestrator_read`）及接单确认参数 Schema `AcknowledgementSchema` |
| `src/app/tools/main.ts` | 主 Session 的 14 个应用层工具定义 |
| `src/app/tools/executor.ts` | Executor Session 的 6 个应用层工具定义 |
| `src/app/http.ts` | `/orchestrator/api` HTTP 路由层：同源与本地回环校验、请求体大小限制及错误状态码映射 |
| `src/app/api.ts` | `Api` 前后端共享路由契约定义（仅导入纯类型，可直接打包进前端面板） |
| `src/app/views/text.ts` | 视图文本的两种安全形态：单行纯文本 `preview` 与无 HTML 的 `markdown`；以及 `plain` 和 `readable` 辅助函数 |
| `src/app/views/records.ts` | 各视图共用的行数据结构（Trigger、Ticket、Thread、Decision、Channel 链接）及跟进消息拥有者查询 `ownersOf` |
| `src/app/views/tickets.ts` | 按阶段筛选的工单列表、工单详情页视图、`Mandate` 准入依据展示及 Executor 负载视图 |
| `src/app/views/threads.ts` | 线程列表、线程时间线分页、全局搜索及裁决列表视图 |
| `src/app/views/sources.ts` | 来源状态视图：各 Source 实例状态、过去 24 小时统计计数、被过滤的 Trigger 与被丢弃的外发消息 |
| `src/app/views/settings.ts` | 设置页视图：各配置块及其修订号、各 Source 表单配置及执行环境展示 |
| `src/app/views/overview.ts` | 概览页视图：待人工处理的工单、系统问题、过去 24 小时流转统计与 Executor 负载 |
| `src/executor/dsh.ts` | `DshExecutor`、`WorkerSlots`、`ticketExecution`、`inputMessage` 与 `mandateInstructions` |
| `src/executor/background.ts` | 管理 Worker 在 DeepSeek Harness 中的后台任务（`ctx.jobs`）与 Subagent（`ctx.subagents`）：`runningJobs`、`untilQuiet`、`killJobs`、`collectJobs`、`stopSubagents`、`stopBackground`、`until` 及 `cancelled` |
| `src/infra/commands.ts` | `Commands` CLI 子进程调用层：`run`、限定在当前仓库且带 Schema 校验的 GitHub `api` 与 `pages`、以机器人身份执行的 `lark`、以及 `git`。`CliError` 携带命令输出报告的状态码；`validItems` 跳过并统计列表中格式破损的条目 |
| `src/infra/environment.ts` | 智能体进程执行环境：生成命令垫片（shims）、专属 `git` 配置与凭据助手、`runAsWorker` 以及运行环境与工单目录安全检查 |
| `src/infra/paths.ts` | 解析插件包根目录路径 |
| `src/infra/text.ts` | 词数统计与群聊消息字数上限校验、`fill` 模板占位符替换与 `sameName` |
| `src/infra/health.ts` | `HealthBoard` 健康看板：每个模块认领并独占写入自己的健康条目 |
| `src/sources/kind.ts` | `SourceKind` 扩展协议接口定义 |
| `src/sources/registry.ts` | `SourceRegistry` 来源注册表 |
| `src/sources/host.ts` | `SourceHost`、`SourceContext`、`Health`、`health` 构造器及固定健康状态文案 |
| `src/sources/poll.ts` | GitHub 与飞书轮询共享逻辑：`POLL_HORIZON_MS`、`polled`、`cursorAt` 与 `pollThreads`（将失败记录为对应 Thread 上的 `pollError`） |
| `src/sources/github.ts` | GitHub `SourceKind` 与插件入口（导出为 `./github-watch`）：轮询账号通知、打开工单关联的 Pull Request 及其 CI 状态、以及已订阅 Thread |
| `src/sources/github-trigger.ts` | 将 GitHub 评论、代码评审、Issue 正文和 CI 状态变更转换为 `Trigger` 及 GitHub 渠道地址 |
| `src/sources/github-pull.ts` | Pull Request 跟踪与结束规则：`claimPull`、`observePull`、向 `Engine` 报告关闭事件，以及发送工单合并/关闭聊天通知 `pullEndNotices` |
| `src/sources/github-channel.ts` | GitHub 渠道发送实现：发送评论与代码评审线程回复，返回 `'sent'` 或 `'gone'` |
| `src/sources/github-read.ts` | CI 快照、代码仓库文件读取、`github/` 资源读取以及 `githubThreadContext`（分页读取 Issue 或 PR 对话） |
| `src/sources/feishu.ts` | 飞书 `SourceKind` 与插件入口（导出为 `./feishu-watch`） |
| `src/sources/feishu-trigger.ts` | 按统一规则将飞书实时事件、历史消息分页与话题分页转换为 `Trigger` |
| `src/sources/feishu-loops.ts` | 飞书后台循环：长连接事件消费、断线历史补齐、群名称解析与已订阅话题轮询 |
| `src/sources/feishu-channel.ts` | 飞书渠道发送实现：话题回复，返回 `'sent'` 或 `'gone'` |
| `src/sources/feishu-read.ts` | 读取飞书 `Trigger` 原消息、根消息、父消息与话题的 `feishu/` 资源，并通过 `feishuThreadContext` 连同图片提供给研判流程 |
| `src/sources/admission-context.ts` | 构建研判初始有界上下文窗口：读取 `Trigger` 所在 `Thread` 的前几页及 `Trigger` 前后相邻消息 |
| `src/sources/feishu-image.ts` | 将飞书消息中的图片下载读取为供研判 Session 查看的附件 |
| `src/client/index.tsx` | 前端客户端插件入口：注册侧边栏入口、主管控面板及 DeepSeek Harness 插件管理器配置页 |
| `src/client/app.tsx` | 面板主框架：顶栏、全局搜索、术语表弹窗、标签栏及当前路由页面容器 |
| `src/client/provider.tsx` | 前端全局上下文 Provider：多语言文案、API 调用封装、会话跳转、通知提示、状态轮询以及重启期间的快速轮询 `restart` |
| `src/client/api.ts` | 强类型管理 API 客户端调用与轮询 Hook，以及评估页的 `Decision` 筛选器 |
| `src/client/route.ts` | 标签页、设置分组、由 `parseRoute` 解析的强类型路由及上次打开的设置分组记忆 |
| `src/client/overview.tsx` | “概览（Overview）”标签页组件 |
| `src/client/source.tsx`, `trigger.tsx`, `eval.tsx`, `execution.tsx` | 各工作流阶段对应的标签页组件（展示状态及快捷设置入口） |
| `src/client/thread.tsx`, `ticket.tsx` | 单条记录详情页：Thread 时间线详情页与 Ticket 授权/输入/派工详情页 |
| `src/client/settings.tsx` | “设置（Settings）”标签页：左侧分组导航与当前设置组内容 |
| `src/client/settings-kit.tsx` | 设置表单通用构建块：`useBlockDraft`、通用字段渲染器（含动态渲染 `SourceKind.fields`）与保存历史列表 |
| `src/client/prompts.tsx` | 提示词设置页：管理“编辑（Edit）”、“完整提示词（Full prompt）”与“历史（History）”三个子标签页，展示默认内容更新对比并提供保留/重置操作 |
| `src/client/prompt-config.ts` | 提示词配置的纯函数处理逻辑：按段落拆分、内置片段覆盖合成（`withOverride`）以及完整提示词按行 Diff 计算 |
| `src/client/deployment.tsx` | 部署设置页（同时嵌入在 DeepSeek Harness 插件管理器中展示） |
| `src/client/draft.tsx` | 设置草稿状态机：`draftReducer`、与新保存修订号的自动合并、保存栏文案 `saveBarText` 及底部保存栏组件 |
| `src/client/controls.tsx` | 遵循 DeepSeek Harness DOM 结构、键盘交互与设计令牌的本地基础 UI 控件副本（无外部上下文依赖） |
| `src/client/widgets.tsx` | 读取面板上下文的共用小组件：区块容器、页头、加载态、相对时间、外部链接、二次确认按钮、初始化检查横幅与安全 Markdown 渲染器 |
| `src/client/rows.tsx` | 列表共用行组件：Ticket 行、Thread 行、Decision 行、Thread 标签胶囊以及连续自动化消息折叠组件 |
| `src/client/markdown.ts` | 面向报告与提问的受限安全 Markdown 解析器（支持块级与行内语法及裸 URL 自动识别） |
| `src/client/text.ts` | 多语言文案键值查找，以及领域枚举值、原因码、发送者与时间的格式化文案 |
| `src/client/marks.ts` | 状态视觉标记映射：将 Ticket 阶段、Thread 阶段、Source 状态和 Decision 结果映射为状态圆点、图标、色调与标签 |
| `src/client/locales.ts` | 中英双语全量界面文案，以及与 [001 领域模型](001-domain.zh.md) 一致的双语术语表数据 |
| `src/client/client.css`, `css.d.ts` | 面板样式表（以纯文本方式加载注入）及其类型声明 |

`src/sources/github.ts` 与 `src/sources/feishu.ts` 同时也是两个独立 Source 插件的入口，由 `tsdown.config.ts` 独立打包并在 `package.json` 中导出为 `./github-watch` 和 `./feishu-watch`。仓库根目录的 `cordis.patch.yml` 声明了全部三个插件（其中飞书默认禁用）。

## 测试索引表（Tests）

| 测试文件 | 覆盖范围 |
| --- | --- |
| `tests/core-engine.spec.ts` | 基于内存仓储的领域核心规则全量测试：事件接收、`Eval`、扇出、工单恢复与停止、中断派工恢复、暂停处理、策略变更、报告与工单结局、附加线程、渠道回复、投递失败与忽略问题 |
| `tests/stage.spec.ts` | 逐行验证工单阶段（Ticket stages）判定表 |
| `tests/policy.spec.ts` | Source 监听范围、准入层（Gate）、准入表、Mandate 重新校验、策略版本计算、设置迁移与研判结果转换 |
| `tests/registry.spec.ts` | `SourceRegistry`：实例管理、配置校验、Source 策略部分、Channel 转发与 Thread 上下文读取 |
| `tests/sources.spec.ts` | 在 `SourceContext` 上测试飞书与 GitHub Source：事件转换、轮询与游标推进、Pull Request 绑定与关闭规则、健康状态上报 |
| `tests/commands.spec.ts` | 以部署账号身份调用外部 CLI、Channel 返回码解析以及限定仓库范围的 GitHub API 调用 |
| `tests/feishu-read.spec.ts`, `tests/github-read.spec.ts` | 飞书与 GitHub 原始资源读取测试 |
| `tests/admission-context.spec.ts`, `tests/feishu-image.spec.ts` | 研判上下文窗口构建与飞书图片附件读取 |
| `tests/assessment.spec.ts` | `MasterAssessor` 在单次 `Eval` 期间维护的状态及释放时机 |
| `tests/background.spec.ts` | 等待 Worker 后台 Shell 任务与 Subagent：完成唤醒与宿主停机清理 |
| `tests/bundle-patch.spec.ts` | 校验插件包的 `cordis.patch.yml` 结构及定义的智能体预设配置 |
| `tests/effects.spec.ts` | 副作用队列：同键合并（coalescing）、并发限制、指数退避重试、健康状态上报与停机排空 |
| `tests/passes.spec.ts` | `Passes` 调度器：单实例串行执行、执行期间的新请求合并为下一轮、以及异常时的 `runtime` 健康上报 |
| `tests/outbox.spec.ts` | 运行时 `Outbox` 测试：暂停处理或对应 Source 未安装时的消息等待行为 |
| `tests/cache.spec.ts` | `TextCache` LRU 缓存测试 |
| `tests/queue.spec.ts` | `Runtime` 通过副作用队列执行的异步工作及旧版本遗留数据兼容 |
| `tests/followups.spec.ts` | 人工跟进消息全流程：发往主 Session 的通知、允许操作的工具、突发消息洪峰开销、Worker 退回与关注上下文、以及主 Session 便签 |
| `tests/health.spec.ts` | 各模块独立健康条目及下次成功运行时的自动恢复清除 |
| `tests/delivery.spec.ts` | `AgentDelivery` 幂等消息投递测试 |
| `tests/retry-health.spec.ts`, `tests/role-models.spec.ts` | 模型限流重试状态监控，以及双角色模型解析 |
| `tests/runtime.spec.ts` | 在模拟的 DeepSeek Harness 宿主上通过工具调用与 HTTP 接口对整个应用进行端到端集成测试 |
| `tests/tools.spec.ts` | 会话工具测试：各角色通过 `orchestrator_read` 可读取的范围，以及主 Session 其余工具的参数校验与返回结构 |
| `tests/runtime-concurrency.spec.ts` | 并发交错场景测试：调度轮次中途流入新 `Trigger`、在投递与启动中途工单状态发生变更 |
| `tests/http.spec.ts` | 同源与本地回环安全检查、各类失败的 HTTP 状态码映射、请求体大小上限、路径参数与查询参数解析 |
| `tests/settings.spec.ts` | 设置保存与模型/账号检查的竞态处理、设置保存超越正在进行的策略同步、以及暂停/同步/配置块的拒绝逻辑 |
| `tests/views.spec.ts` | 管理视图从 `Store` 派生的数据结构（如被丢弃消息所属的 Thread 解析） |
| `tests/timeline.spec.ts` | Thread 时间线按时间与 ID 的分页游标连续性及统一时间格式 |
| `tests/migration.spec.ts` | Schema 11 数据库迁移测试及对更旧版本 Schema 的拒绝启动 |
| `tests/store.spec.ts` | SQLite 与内存仓储一致性、索引工作集、`KV` 键名唯一性约束、设置历史与只读查询 |
| `tests/prompts.spec.ts` | 提示词校验、组装拼接与版本管理 |
| `tests/cards.spec.ts` | 逐文件校验内置提示词文本必须声明的核心规则 |
| `tests/model-surface.spec.ts` | 模型表面契约测试：校验各角色的工具、提示词、技能与输入卡片是否符合工具 Schema、执行环境变量、术语表（禁用废弃旧术语）及字符数预算上限 |
| `tests/deployment.spec.ts`, `tests/environment.spec.ts`, `tests/index.spec.ts` | 插件配置与初始化检查、智能体进程执行环境与垫片、插件主入口测试 |
| `tests/service-script.spec.ts` | 使用模拟的 `ps`、`tmux` 与 `dsh` 测试运维脚本 `scripts/dsh-superagent` |
| `tests/client.spec.tsx`, `tests/navigation.spec.ts`, `tests/controls.spec.tsx` | 前端插件注册与轮询、会话跳转与路由记忆、本地 UI 控件及前端模块无循环依赖检查 |
| `tests/panel-overview.spec.tsx`, `panel-source.spec.tsx`, `panel-trigger.spec.tsx`, `panel-eval.spec.tsx`, `panel-execution.spec.tsx` | 对接模拟管理 API 测试面板五大工作流标签页 |
| `tests/panel-settings.spec.tsx`, `panel-prompts.spec.tsx`, `panel-deployment.spec.tsx`, `panel-panel.spec.tsx` | 测试设置分组、草稿与保存历史、提示词编辑器、部署设置页以及顶部搜索、术语表与路由记忆 |
| `tests/draft.spec.ts`, `tests/prompt-config.spec.ts`, `tests/markdown.spec.ts`, `tests/marks.spec.ts` | 草稿状态机与并发合并、提示词分段与行级 Diff、安全 Markdown 解析、以及所有视图状态标记测试 |
| `tests/locales.spec.ts`, `tests/styles.spec.ts` | 中英双语文案对齐校验与样式表测试 |
| `tests/class-docs.spec.ts` | 校验 `src/` 下每一个 `class` 声明前都带有 JSDoc 注释块 |
| `tests/docs.spec.ts` | 校验编号文档仅单向引用前序文档、所有本地相对链接均存在、无 Git 合并冲突标记，且本文档的 `Modules` 与 `Tests` 表格完整列出了所有源码文件与测试文件 |

`tests/fixtures/` 存放多个测试共享的辅助夹具：`host.ts`（模拟 DeepSeek Harness 宿主）、`panel-server.ts` 与 `panel.tsx`（模拟管理 API 与面板外层容器）、`deployment.ts`（已解析的测试部署配置）、`git.ts`（隔离的测试用 Git 环境变量）以及 `async.ts`。

## 持久化表结构（Persistence）

所有数据存储在单个 SQLite 文件 `<stateDir>/orchestrator.sqlite` 中，且仅由 `Store` 打开。

| 表名 | 存储内容 | 唯一写入方 |
| --- | --- | --- |
| `trigger` | 每条 `Trigger` 及其接收时间 `at`（统一使用 `Date#toISOString` 格式，支持直接按字符串字典序比较时间） | `Engine` |
| `disposition` | 每条 `Trigger` 的去向轨迹：被过滤（`filtered` 及原因码）、所属 `Eval` 与 `Decision`、通过扇出或附加到达的 `Ticket`、是否被重新入队、退回它的 `Ticket` 及理由、以及已确认或回答它的 `Ticket` | `Engine` |
| `trigger_thread` | 记录每条 `Trigger` 属于哪些 `Thread`（含时间与是否为人工消息），支持按 `<at>|<id>` 游标高效分页读取某个 `Thread` 的时间线而无需全表扫描 | `Store`（随每条 `Trigger` 同步写入） |
| `thread` | 各 `Thread` 记录：`Subscription`、仅关注上下文的工单、排队的 `Trigger`、正在运行的 `Eval`、连续过期次数与 `meta`；包含两个生成列（generated columns）`active`（有排队 Trigger 或正在运行 Eval 时非空）与 `subscribed`（有工单订阅时记录其 Source） | `Engine`（`meta` 由各 Source 写入） |
| `ticket` | 各 `Ticket` 记录：含 `Mandate`、`origin`、`execution`、`Assignment`、`Channel`、`Input` 与所跟踪的 `Thread`；包含两个生成列 `open`（未结束时非空）与 `active`（有未送达 Input 或最新 Assignment 处于 pending/running 时非空） | `Engine` |
| `decision` | 按 `Thread` 索引的裁决记录（`Decision`） | `Engine` |
| `effect` | 持久化副作用队列：按 `(kind, key)` 存储载荷、入队顺序、失败次数、最近一次错误及到期时间 | `Effects`（及 Schema 11 迁移器） |
| `outbox` | 渠道外发消息收据（按消息 ID 主键存储）：记录所属工单及状态（`pending`、`sent` 或 `dropped`），确保同一 ID 绝不重复入队；包含生成列 `dropped` 记录丢弃时间与原因码 | `Outbox` |
| `kv` | 其他所有通用键值记录 | 在 `KV` 中声明拥有该键的模块 |

表中的生成列（generated columns）由行内 JSON 字段自动计算得出，并在集合外取值为 `NULL`，同时建有部分索引（partial index），从而保证每次后台调度（pass）只扫描活跃记录。

`KV`（`src/kv.ts`）集中定义了每类键值记录的拥有者、键名格式与值类型：

| 记录分类 | 键名格式或内容说明 |
| --- | --- |
| 数据库 Schema 版本 | 当前 `SCHEMA_VERSION` 整数 |
| 设置历史版本 | `settings-revision`、`settings-version:<n>`、`settings-block-revision:<block>`（快照包含修改来源、策略版本及受影响工单） |
| 提示词历史版本 | `prompt-revision`、`prompt-version:<n>` |
| 主 Session 标识 | `master-id` |
| 会话提示词使用记录 | `session-prompts:<session id>` |
| Source 内部状态 | 读取游标（如 `github-cursor:<number>`）、PR CI 指纹、已读飞书话题消息等；键名以 Source `kind` 或 `thread-` 加 Thread key 开头 |
| 显示名称缓存 | `source-labels:<source id>` |

目前系统尚未实现历史记录自动清理（GC），因此以下数据会随运行时间持续增长：`trigger`、`disposition` 与 `decision` 表行；已结束的 `Ticket` 及其 `Thread`；`outbox` 收据；以及 `kv` 表中保存的历次设置版本、提示词版本、各 Session 使用过的提示词版本记录和各 Source 按 Thread/Issue/PR 记录的游标元数据。

`SCHEMA_VERSION` 只增不减：旧版本程序拒绝打开由新版本创建的数据库；`src/app/migration.ts` 会在启动时将预发布版的 Schema 10 数据库一次性升级为 Schema 11，并拒绝更早期的数据库版本。

## 面向模型的接口（Model-facing interfaces）

### 主 Session 工具集（Main Session tools）

主 Session 挂载了 14 个应用层专用工具：

| 功能分类 | 工具名称 |
| --- | --- |
| 读取与路由 | `orchestrator_read`, `orchestrator_route` |
| 工单管理 | `orchestrator_ticket_retry`, `orchestrator_ticket_request_status`, `orchestrator_ticket_note` |
| 重新评估 | `orchestrator_trigger_requeue` |
| 主动工作研判 | `orchestrator_eval`, `orchestrator_eval_read`, `orchestrator_eval_decide` |
| 沟通与退订 | `orchestrator_reply`, `orchestrator_thread_unsubscribe` |
| 配置管理 | `orchestrator_settings_save`, `orchestrator_policy_sync`, `orchestrator_prompts_save` |

`orchestrator_route` 单次调用可按顺序处理 1～20 条裁决（每条 `accept`、`attach`、`stop` 或 `ignore` 作为独立的 `Engine` 命令运行），并支持根据候选卡片直接忽略明显无关的推断候选。`orchestrator_ticket_note` 仅向工单发送事实上下文，不授予任何权限。

此外，主 Session 还拥有 DeepSeek Harness 内置的 `skill`、`bash`、`read`、`read_image`、`job_output`、`job_list` 和 `job_kill` 工具（“主 Session 不直接阅读业务代码”是通过提示词约束的，而非禁用底层工具）。

### 预设与等待限时（Presets and wait limits）

新建的主 Session 使用 `dsh-superagent-router`（`ROUTER_PRESET`）预设，Shell 命令与任务等待均在 **5 秒**后返回。`src/app/sessions.ts` 中的 `noWait` 守卫会直接拒绝主 Session 执行 `sleep` 命令、设置超过 30 秒的 Shell `timeoutMs` 或超过 5 秒的 `job_output` 等待——因为报告与后台任务结果都会自动推送，原地阻塞只会延误新候选事件的处理。

### Executor 工具集（Executor tools）

每个 Executor Session 挂载了 6 个应用层专用工具：

| 工具名称 | 用途说明 |
| --- | --- |
| `orchestrator_read` | 读取当前工单权限范围内可见的资源 |
| `orchestrator_ack` | 发送接单确认回复 |
| `orchestrator_report` | 汇报进展或最终结果（并按规则绑定 Pull Request） |
| `orchestrator_thread_unrelated` | 移除某个无关的附加 `Thread` 订阅，退回其上归本工单裁决的跟进消息，并向主 Session 说明原因 |
| `orchestrator_thread_follow` | 订阅某个关联 `Thread` 以获取上下文，并告知主 Session |
| `orchestrator_trigger_handback` | 将某条消息退回一次（退回理由随候选卡片传递给主 Session） |

Worker 预设通过 `WORKER_PRESET` 选择，`src/app/sessions.ts` 中的 `WORK_TOOLS` 为其保留了文件读写、搜索、Shell、后台任务、网页访问、技能、待办事项（todo）及 Subagent 工具；同时移除了所有向人类直接提问、展示 UI、修改 Profile、脱离 Worker 槽位调度任务、跨会话发消息或编辑外部文档的工具。一旦 `Ticket` 结束，其所有工具调用均会被拒绝。

### 只读资源路径（Read resources）

`src/app/resources.ts` 中的 `RESOURCES` 定义了 `orchestrator_read` 支持读取的所有资源路径：

| 资源路径模式 | 返回内容 |
| --- | --- |
| `tickets`, `triggers`, `threads`, `decisions` | 分页列表 `{items, next_offset}`（活动列表按时间倒序排列） |
| `decision/<id>` | 单条 `Decision` 详情 |
| `thread/<key>` | 线程标签、关联工单、近期裁决及一页 `Trigger` |
| `trigger/<id>` | 消息全文、被回复的 `Trigger` 及前后相邻消息（不含 CI 运行记录） |
| `ticket/<id>` | 关联 ID、初始批次 `Trigger`、订阅 `Thread`，以及第一页 `Assignment` 与 `Input` |
| 工单子资源 | `/assignments`, `/inputs`, `/assignment`, `/result`, `/report/<assignment id>`, `/transcript`, `/message/<n>`, `/input/<id>` |
| `settings`, `settings/<block>` | 各设置块修订号与摘要，或可直接用于修改保存的单个完整设置块 |
| `prompts`, `prompts/<revision>`, `prompts/current`, `prompts/defaults`, `prompt-preview/<id>` | 提示词配置版本与组装后的完整文本预览 |
| `models`, `models/<provider>` | 可用模型列表 |
| `feishu/<trigger id>/…`, `github/…` | 原始来源记录（具体子路径在对应 Source 的内置技能中说明） |

权限隔离：`Executor Session` 只能读取它所属的 `Ticket`、该工单关联的 `Thread`、送达该工单或包含在初始请求中的 `Trigger`、该会话工作期间使用过的提示词版本以及原始来源记录；返回给它的页面会自动隐去它无权读取的 `Decision` 和其他 `Ticket` 的 ID。

页面上展示的每一个对象 ID 都可以通过上述资源路径之一继续读取，从而支持智能体顺着引用关系逐跳展开上下文（即**链式召回 Chain of Recall**）；而无法用于读取的内部哈希值（如 `Eval` ID 或策略版本哈希）则不会出现在返回页面中。

文本分页默认每页 `4,000` 个 UTF-16 代码单元（上限 `8,000`）；列表分页默认每页 `20` 条（上限 `50` 条）。旧版本的资源路径前缀（`event/`、`task/` 与 `observation/`）仍保持向后兼容解析。

### 投递给各 Session 的消息格式

以下消息会被主动注入（steer）并唤醒主 Session 的推理轮次：

| 消息类型 | 包含内容 |
| --- | --- |
| 候选事件（Candidate） | 批次 `Trigger` 卡片、所属 `Thread`、最多 8 个关联工单 `related_tickets` 及总数 `tickets_total`、已扇出投递的工单 `delivered_to`、Issue/PR 链接引用的工单、各 Executor 的退回理由 `handed_back` 以及下一步操作提示 |
| 跟进通知（`follow_up`） | Executor 视角看到的单条跟进消息、被回复消息 `replies_to`、接收该消息的工单列表，以及“由 Executor 自行裁决、主 Session 仅可应要求执行 `stop`”的提醒 |
| Worker 报告（`worker_report`） | 工单卡片、初始 `Trigger`、报告状态及最多 600 字符的摘要（超长截断时附带总字符数 `chars` 与资源续读指针） |
| Worker 提问（`worker_attention`） | 携带具体提问内容的工单卡片 |

其他系统通知则静默注入主 Session（不唤醒推理轮次）：包括 `ticket_ended`、`settings_saved`、提示词保存、Trigger 重新入队、退订通知以及关注上下文通知。对于主 Session 自己刚刚执行的保存、重新入队、退订或附加操作，系统不会再向它发送重复通知。

Worker 直接以内联方式接收初始派工（最多 1,500 字符正文 + 源 Trigger 卡片）与后续 `Input`（最多 600 字符的 Trigger 卡片及 `replies_to`，或纯文本输入），仅在内容超长被截断时才附带资源续读指针。

### 仅限 Web 面板执行的操作（Panel-only actions）

以下四项操作仅能由人工在 Web 面板上触发，不提供对应的模型工具：
1. 忽略（dismiss）一条 `unavailable` 决定；
2. 重新运行初始化检查（Setup check）；
3. 刷新 Source 的可读显示名称（refresh labels）；
4. 将当前仍归某个 `Executor` 所有的人工跟进消息强制送交 `Eval`（`orchestrator_trigger_requeue` 工具会明确拒绝此操作）。

面板上的其余所有操作均有等价的模型工具。

## 配置热重载（Configuration reload）

除 `stateDir` 外的所有插件级配置键均支持热更新。在面板“部署（Deployment）”页或 DeepSeek Harness 插件管理器中修改机器限制参数时，宿主会更新 `cordis.patch.yml` 并原位刷新内存值，`dsh-superagent` 在每次使用时实时读取这些限制值，因此**无需重启即可生效**。

如果保存设置时修改了 `Setup` 依赖的 Source 账号或仓库字段（或当前正处于等待初始化状态），则会触发 `dsh-superagent` 自动重启，并在重启完成后通知 DeepSeek Harness 重新加载设置表单。

## 使用真实历史数据安全验证改动（Reviewing a change against real data）

若需基于真实生产库验证代码改动：将环境变量 `DSH_HOME` 指向一个临时目录并在其中创建新 Profile；从备份中复制 `orchestrator.sqlite` 数据库文件；禁用所有 Source、开启“暂停处理”并删除 `kv` 表中的 `master-id`；同时将 GitHub 与飞书 CLI 替换为只读替身脚本。

## 开放问题（Open questions）

- **信任边界细化（Trust）：** 进一步明确 `Trigger` 中哪些字段属于受信任的宿主事实（如 Source 提供的 `actor` 与 `Thread` 归属），哪些属于完全不可信的外部输入（如消息正文与引用内容）。
- **部署环境隔离（Deployment isolation）：** 让智能体的专用 Profile 运行在独立锁定版本的 DeepSeek Harness 安装实例上，避免升级日常使用的 DeepSeek Harness 时意外影响智能体服务。
