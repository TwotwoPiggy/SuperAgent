# 002 权限与准入（Authorization）

权限机制决定了**谁可以发起工作**以及**这项工作可以包含什么内容**。本文档建立在 [001 领域模型](001-domain.zh.md) 的基础之上。

宿主程序（Host）强制执行允许名单、规则与授权（`Mandate`）。消息、评论以及引用的文档只是决策的输入数据，绝不能修改或越过这些权限边界。

## Trigger 的两条处理路径

### 路径一：Eval（决定是否启动新工作）

`Source` 会记录一条消息是否直接指向智能体：提及机器人或智能体账号记为 `mention`，私信记为 `direct`。准入层（`Gate`）检查发送者身份与该 `Source` 的 `Policy`：

- 允许名单内的人员直接向智能体发消息（`@` 或私信），构成**明确请求（`explicit` request）**。
- 人工在已有 `Ticket` 的 `Thread` 上发送跟进消息，按下方规则处理。
- 其他人工消息根据其所在接收范围（receiving scope）查询**准入表（Admission Table）**。
- 位于该 `Source` 机器人白名单内的机器人最多只能产生**推断候选（`inferred` candidate）**，绝不能构成明确请求；其他机器人的消息一律不予准入。

### 路径二：Subscription（继续已有工作）

已订阅 `Thread` 上的每一条消息都会作为上下文送达订阅它的 `Ticket`（包括来自机器人和 CI 的消息）。这种扇出投递绕过准入层（`Gate`），且**不授予任何新权限**——每个 `Ticket` 仍然严格受限于其原有的 `Mandate`。

人工在某个 `Ticket` 自身的 `Thread` 上发送的消息，归该 `Ticket` 的 `Executor` 先行判断处理；主 Session 通过 `attach` 附加到某个 `Ticket` 的消息也是如此。在 `Executor` 拥有该消息所有权（Ownership）期间，该消息不会进入 `Eval`，也不会产生 `Decision`。每个拥有所有权的 `Executor` 要么在自身 `Ticket` 范围内处理该请求，要么将其退回（hand back）以便路由到其他地方。

只要 `Ticket` 处于活跃状态，哪怕人工移除了它的 `Subscription`，它对已接收消息的所有权依然持续；对于尚未被人工停止（`stop`）且正等待该消息唤醒恢复的已结束 `Ticket`，同样拥有该消息的所有权。

主 Session 会收到一条跟进通知（`follow-up` notice）。当消息仍归 `Executor` 所有时，主 Session 只能应人工要求执行停止（`stop`）操作；接单（`accept`）、附加（`attach`）、忽略（`ignore`）和重新入队（`requeue`）都会被拒绝。`stop` 操作仍需经过准入层检验下文所述的跟进强度。

### 退回（Handing back）与释放跟进消息

当跟进消息请求的工作超出了当前 `Ticket` 的范围、或者属于另一个 `Ticket` 时，`Executor` 会将该消息退回（hand back）一次，同时 `Ticket` 保留原有的 `Subscription`。如果某个被附加（attached）的 `Thread` 与当前工作无关，`Executor` 也会退回自己在该 `Thread` 上拥有的消息。

只有当没有任何 `Ticket` 再拥有某条消息时，该消息才会进入一次全新的 `Eval`。其候选卡片会附带各 `Executor` 给出的退回理由。准入层将其视作该 `Thread` 上的一条普通消息进行判定，主 Session 可以对其接单、附加到别处或忽略。如果退回的是一条该 `Ticket` 原本就不拥有所有权的消息（例如机器人消息，或已被人工手动送交 `Eval` 的消息），则不会触发任何入队操作。

当一个 `Ticket` 结束时，它会释放其 `Executor` 尚未读取或未接手处理的跟进消息——包括从未投递给 `Executor` 的消息，以及在最后一次 `Report` 或最后一轮推理结束后才投递、且 `Executor` 既未确认（acknowledge）、未回答也未退回的消息。当没有其他 `Ticket` 拥有这些被释放的消息时，它们会进入 `Eval`。人工停止（`stop`）只会终止被停止的那个 `Ticket` 的工作。

被人工停止的 `Ticket` 不会把触发停止的那条消息再次送入 `Eval`（除非另一个 `Ticket` 退回了它）。执行停止操作的主 Session 可以将该消息中剩余的请求内容作为新工作接单。

人工可以在 Web 面板中将仍归 `Executor` 所有的跟进消息强制送交 `Eval`。如果随后主 Session 又将其附加回某个活跃 `Ticket`，`Executor` 会再次收到它。当某条消息没有任何有效裁决覆盖时，面板也会提供“重新评估（Evaluate again）”操作。

### 仅上下文订阅（Context-only subscriptions）

`Executor` 可以为了获取上下文而关注（follow）一个关联的 `Thread`（例如另一个 Issue 或 Pull Request）。该 `Thread` 上的消息会送达 `Ticket`，但不会赋予任何权限或跟进强度。除非主 Session 明确将该 `Thread` 中的某条消息附加（attach）过来，否则那里的人工消息不会唤醒已结束的 `Ticket`。主 Session 发来的关于其他工单的便签（`note`）同样仅作为上下文。

未到达任何 `Ticket` 的人工消息（包括其关联 `Ticket` 已被人工停止的 `Thread`）走 `Eval` 路径。机器人消息无论是否被扇出给已订阅的 `Ticket`，都会独立走 `Eval` 路径。

## 强度（Strength）

| 强度 | 触发情形 |
| --- | --- |
| `explicit`（明确） | 允许名单内的人员直接向智能体发消息（`@` 或私信），或在已有 `Ticket` 的 `Thread` 上继续发言跟进；或者命中准入表中设为 `explicit`（明确请求）的单元格 |
| `inferred`（推断） | 不在允许名单内的人员在已有 `Ticket` 的 `Thread` 上跟进（除非其命中的准入表单元格设为 `explicit`）；命中准入表中设为 `inferred`（推断候选）的单元格；或 `Source` 机器人白名单内的机器人在直接 `@` 智能体或全量接收范围内发出的消息 |
| 不予准入（not admitted） | 其他任何机器人的消息、准入表设为 `ignore`（忽略）的所有消息，以及当接单模式为 `off` 时的所有 `inferred` 情形 |

对于不在允许名单内的人员，如果准入表对应单元格设为 `explicit`，则即使在已有 `Ticket` 的 `Thread` 上也优先按 `explicit` 处理，且在所有接单模式下均生效；否则其跟进消息算作 `inferred`，在 `off` 模式下不予准入。仅作为上下文关注的 `Thread` 上的消息使用准入表判定，而不享有跟进强度。

## 准入表（Admission）

每个 `Source` 的 `Policy` 都包含一张准入表。表中的每一行代表一个**接收范围（receiving scope）**：

- **飞书（Feishu）：** 每个已配置的群聊、机器人收到 `@` 提及的其他群聊，以及私信。只有当飞书卡片上的 **其他群** 设为 **仅 @** 时，才会接收来自其他群聊的提及。
- **GitHub：** 新建 Issue、新建 Pull Request、评论以及默认分支的 CI。

每一行最多包含三个单元格，每个单元格决定对应条件下的消息是成为明确请求（`explicit`）、推断候选（`inferred`）还是直接忽略（`ignore`）：

| 单元格 | 可选项 | 默认值 |
| --- | --- | --- |
| 在名单内，未 `@` 智能体 | `inferred`, `ignore` | `inferred` |
| 不在名单内，`@` 了智能体 | `explicit`, `inferred`, `ignore` | `ignore` |
| 不在名单内，未 `@` 智能体 | `inferred`, `ignore` | `ignore` |

“未 `@` 智能体”的两个单元格仅在该接收范围开启了**全量接收**时可用（例如飞书群聊设为 **全部消息**，或 GitHub 对应范围开启了全量接收开关）。CI 结果没有发送者，因此它所在行只提供最后一个单元格。机器人消息使用机器人白名单判定，不使用这些单元格。

将“不在名单内，`@` 了智能体”设为 `explicit`，即可允许该范围内的任何人通过 `@` 智能体来发起工作（这在专门的技术支持群中非常实用）。`inferred` 候选仍然受接单模式（accept mode）控制。已有 `Ticket` 的跟进消息通常绕过此表，唯一的例外是：若表中单元格设为 `explicit`，仍会赋予明确强度。

准入表是策略版本（Policy version）的一部分。收紧某个单元格不会立即停止此前已据此接单的活跃 `Ticket`，但当已结束的 `Ticket` 在恢复前重新校验（revalidate）时，可能会因此吊销其 `Mandate`。

### 机器人与自动化代码评审员

宿主程序将 GitHub App、用户名以 `[bot]` 结尾的账号以及飞书机器人识别为机器人（Bot）。每个 `Source` 可以配置机器人白名单（如 `dependabot[bot]`），使其消息可以成为 `inferred` 候选。这些机器人必须直接 `@` 智能体，或者在开启了全量接收的范围内发言；它们不能发起 `explicit` 请求，也不能停止 `Ticket`。

使用普通人类账号运行的自动化评审工具会被宿主程序视作普通人类用户，其评论会送达已订阅的 `Ticket` 并产生跟进通知。团队必须在提示词（Communication 部分）中指明哪些普通账号属于自动化评审机器人。

## 路由候选事件（Routing candidates）

主 Session 使用 `orchestrator_route` 工具路由 `explicit` 候选事件。单次调用可以批量包含多个 `accept`、`attach`、`stop` 或 `ignore` 决定。每个条目独立处理：某个条目被拒绝或缺少字段不会阻碍同批次其他条目的执行。

`inferred` 候选事件通常需要经过完整的研判流程（Assessment）。但有一条快捷路径：如果从候选卡片就能明显看出它与任何已启用的规则都无关（例如日常闲聊或无关讨论），主 Session 可以直接将其忽略，此时 `Decision` 会记录 `ignoredFromCard` 以区别于正式的规则研判。主 Session 可在其系统提示词的 `Policy` 段落中读取当前已启用的规则列表。

对 `inferred` 候选事件接单（`accept`）始终需要经过正式研判流程。直接接单（Direct accept）会拒绝任何未被准入层判定为 `explicit` 的 `Trigger`。

## 接单模式与规则（Accept mode and rules）

接单模式是 `Policy` 的一部分：

| 模式 | 效果 |
| --- | --- |
| `off` | 任何推断性质的事件都不会成为候选（包括未 `@` 智能体的消息、机器人消息、或名单外人员的跟进消息） |
| `observe`（默认） | 对 `inferred` 候选进行研判；若研判结论为应当接单，则记录为带有“本会接单（would accept）”标记的 `ignore`，不实际创建工单 |
| `auto` | 当 `inferred` 候选通过研判时，正式接单并创建工单 |

`explicit` 请求在所有模式下均可正常工作。建议先从默认的 `observe` 模式起步，审查一段时间记录下的 `Decision` 确认无误后，再切换到 `auto` 模式。每次研判都会对每一条已启用规则恰好评估一次（无论是否匹配）。主动接单（Proactive accept）要求至少匹配一条已启用规则。

每条规则描述一类主动工作。`Ticket` 的 `Mandate` 会记录所匹配的规则，其 `Executor` 也会收到这些规则的名称与指令。

在该 `Ticket` 中，匹配规则所规定的流程与沟通要求优先于默认规范。例如，一条静默规则可以免除首次接单确认消息；一条评审规则可以指定合并前必须由谁审批通过。适用于所有工单的通用要求则应当写在团队提示词段落中。

## 策略版本（Policy version）

规则、接单模式以及各 `Source` 的专属策略共同构成了**策略版本（Policy version）**。每个 `Mandate` 都记录了它被接单时的策略版本。

策略版本发生变更时，正在运行的 `Eval` 会被丢弃，其 `Trigger` 重新入队；同时系统会向每个受影响的活跃 `Ticket` 发送一条策略变更 `Input`，说明具体变更原因：

- 所匹配的某条规则发生了修改（附带新规则文本）或已被禁用；
- 发起人不再具备发起工作的权限；或者
- 系统不再接受主动工作（例如接单模式从 `auto` 改为了其他模式）。

未受影响的 `Ticket` 不会收到通知。策略变更不会立即吊销活跃 `Ticket` 的 `Mandate`。

`Source` 的连接与监听配置独立于 `Policy`。它控制什么事件能进入系统：读取哪些群聊、某个范围是接收全部消息还是仅接收 `@`。`Mandate` 会记录其来源 `Source` 与接收范围。恢复已结束的 `Ticket` 要求对应 `Source` 仍在监听该 `Thread`，但不要求该范围仍然开启“接收全部消息”。

当某个 `Source` 关闭时，发往该来源的回复会排队等待；如果该 `Source` 不再监听目标会话地址，对应的回复会被丢弃（dropped）。

关于 `Executor` 如何处置自身产出结果的条件（例如满足什么条件才允许自动合并），并不决定“谁有权授权工作”，因此属于智能体指令（Prompts）的一部分，而不属于 `Policy`。

## 恢复与停止（Resume and stop）

已结束的 `Ticket` 保留其 `Mandate`。任何人在该 `Ticket` 自身的 `Thread` 上发送消息，都可以在无需重新执行 `Eval` 或 `Decision` 的情况下唤醒并继续同一项工作（无论发送者是谁）。机器人和 CI 不会唤醒已结束的 `Ticket`。唤醒后由 `Executor` 判断新请求是否仍在工单范围内，若超出范围则结束本轮并退回。

只有三种操作会改变 `Mandate`：接单（`accept`）创建它、人工停止（`stop`）撤回它、恢复前的重新校验失败吊销它。被人工停止的 `Ticket` 将保持结束状态且不再接收任何消息；若要在该处继续开展工作，必须经过新的 `accept`。

### 恢复前的重新校验（Revalidation before resume）

首先，对应 `Source` 必须仍在监听原始 `Thread`。其余检查取决于该 `Mandate` 当初的准入依据（`basis`）：

- 基于明确跟进（`explicit` follow-up）创建的 `Mandate` 直接通过。
- 基于推断（`inferred`）创建的 `Mandate` 要求当前处于 `auto` 模式，且当初匹配的规则仍然启用。
- 通过准入表单元格准入的 `Mandate`，在当前的准入表配置与发送者名单下，必须仍能获得不低于当初的强度（因此将发送者移出允许名单可能会吊销当初通过“名单内发送者”单元格接单的 `Mandate`）。
- 机器人的 `Mandate` 要求该机器人仍在对应 `Source` 的机器人白名单中；推断性质的准入表或机器人 `Mandate` 同样要求当前处于 `auto` 模式且匹配规则仍启用。
- 其他 `Mandate` 要求发送者仍在该 `Source` 的允许名单内。

如果重新校验失败，`Ticket` 保持已结束状态，且不会接手任何正在等待唤醒它的消息。每条等待消息都会被视作未到达任何 `Ticket`；若没有其他 `Ticket` 拥有它，就会进入 `Eval`（主 Session 不会收到所谓“已送达 worker”的通知）。暂停处理（Pause processing）解除后的恢复同样遵循此规则。向校验失败的 `Ticket` 附加（`attach`）消息会被拒绝，后续工作必须重新接单。

- **人工在 `Thread` 中说“停止（stop）”是一条普通的 `Trigger`，** 由 `Eval` 裁决为 `stop`。`Executor` 不能自行宣布用户要求它停止。
- **在 Web 面板中点击停止是一条直接命令，** 直接作用于 `Ticket` 并记录为手动停止（manual stop）。
- **等待条件属于 `Source` 的职责。** 诸如“Issue 超过 N 小时无人认领”之类的条件应当实现为一个自己等待并再次检查的 `Source`；`Eval` 绝不等待。

## 当 Eval 未能完成时

`Eval` 的超时计时从候选事件送达主 Session 时才开始起算。排队等待投递的时间不计入超时，尚未投递的候选事件永远不会过期。

过期的 `Eval` 会将其 `Trigger` 重新入队再试。连续重试两次后，第三次过期将记录为 `unavailable`（未完成）。研判过程报错同样记录为 `unavailable`；后续到达的新 `Trigger` 可以启动新的 `Eval`。若期间发生 `Policy` 变更或针对旧版 `Policy` 提交了裁决，也会记录为 `unavailable`，并立即在当前策略版本下将该批次重新入队。

健康检查项 `evals` 会报告过去一小时内尚未解决的 `unavailable` 决定，`scripts/dsh-superagent status` 输出中也包含该错误。

只有当 `unavailable` 决定产生未满 24 小时、仍然是其所在 `Thread` 上的最新 `Decision`、未被人工忽略（dismissed），且该 `Thread` 当前既未排队也未在评估中时，Web 面板才会将其列入待人工关注事项。人工可以选择重新评估该 `Trigger` 或忽略该问题。
