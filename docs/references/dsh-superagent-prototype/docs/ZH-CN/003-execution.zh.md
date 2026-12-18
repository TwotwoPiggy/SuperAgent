# 003 执行与恢复（Execution）

本文档追踪一个已接单的工单（`Ticket`）如何经历执行、结果交付与异常恢复。本文档建立在 [001 领域模型](001-domain.zh.md) 与 [002 权限与准入](002-authorization.zh.md) 的基础之上。

## 工单阶段（Ticket stages）

每个处于打开状态（`open`）的 `Ticket` 都有且仅有一个阶段（Stage），由它当前正在等待什么来决定。请从上往下阅读下表，**第一个匹配的行生效**：

| 阶段（Stage） | 判定条件 | 面板显示标签 |
| --- | --- | --- |
| `person / delivery` | 向 Executor Session 投递 `Input` 失败；系统会在 2 秒后重试，随后按翻倍退避（最高 1 分钟）重试，一旦投递成功、启动新 `Assignment` 或工单结束即清除该状态 | 输入未送达（Input undelivered） |
| `person / answer` | 工单存在待人工决定的提问（`Attention`） | 等待回答（Awaiting answer） |
| `person / review` | 最新 `Report` 状态为 `ready` | 等待评审（Awaiting review） |
| `person / blocked, failed` | 最新 `Report` 状态为 `blocked` 或 `failed`，且此后尚无人工消息到达该工单 | 受阻 · 失败（Blocked · Failed） |
| `working / queued` | 尚无 `Assignment`，或最新 `Assignment` 处于 `pending` 状态 | 排队中（Queued） |
| `idle` | 最新 `Report` 状态为 `waiting`，或最新 `Assignment` 已结束（`ended`） | 等待触发（Waiting for a Trigger） |
| `working` | 其他所有情况 | 执行中（Working） |

带有 `person` 前缀的阶段意味着：如果没有人工输入，该 `Ticket` 无法继续推进。当一条新的人工消息到达处于 `blocked` 或 `failed` 状态的 `Ticket` 时，会将工单释放给其 `Executor` 继续处理，从而转移到下一个匹配的阶段（通常是 `working`）。

处于 `idle` 阶段的 `Ticket` 已完成了当前轮次的推理，且没有悬而未决的提问；已订阅 `Thread` 上的新 `Trigger` 可以随时唤醒并继续推进它。

## 执行器（The Executor）

每个 `Ticket` 都会分配一个名为 `worker-<ticket id>` 的 `Executor Session`，以及一个以工单短名称（short name）命名的独立工作目录。工作目录创建在配置的执行根目录下（默认为 `<stateDir>/work`）。

`Executor Session` 以运维者所在的操作系统用户身份免审批运行命令。其使用的 `dsh-superagent-worker` 预设包含了完成工作所需的工具，并会在前台 Shell 命令运行超过 **5 秒**后自动将其转为后台任务（background job）。这样 Worker 在下一步推理时就能及时接收新消息，而不必干等耗时命令执行完毕。

主 Session 使用 `dsh-superagent-router` 预设，同样具有 5 秒 Shell 转后台与任务等待上限，但只挂载了用于路由的精简工具集。各 Session 会一直保留创建时选定的预设。Worker 内部创建的 Subagent 则使用 DeepSeek Harness 的 `standard` 预设。

### 后台工作与 Worker 槽位（Worker slots）

当一轮推理（turn）结束时，如果仍有后台 Shell 任务或 Subagent 在运行，该 `Ticket` 会继续占用其 Worker 槽位并保持在 `working` 状态（不会汇报为 `waiting`，主 Session 也不会收到等待报告）。当后台任务或 Subagent 完成时，会直接在同一个槽位中携结果唤醒 `Executor`。只有当一轮推理结束且没有任何后台工作仍在运行时，`Executor` 才会正常汇报 `waiting`。

每轮推理结束后，后台工作最多有 **30 分钟**的运行时间。到达该上限时，后台 Shell 任务会被强制终止（killed），工单被汇报为 `waiting`（报告中会附上 `Executor` 最后的输出以及哪些任务被终止、哪些 Subagent 仍在运行；Subagent 允许继续运行）。`Executor` 会在下一轮推理中读取被终止任务的输出结果。

**转交人工（Handoff to a person）会立即释放 Worker 槽位**，并使当前 `Report` 生效。这适用于提交了 `ready` 报告或发起了提问（除非期间又有新 `Input` 到达），以及提交了 `blocked` 或 `failed` 报告的情形。

转交人工时，Subagent 会被停止；而后台 Shell 任务（例如专门启动供人工评审预览的测试服务器）可以继续运行，直到该次 `Assignment` 结束。这类后台任务不占用 Worker 槽位，也不受 30 分钟限时约束（包括后续轮次结束后）。它们结束时不会唤醒 `Executor`，`Executor` 会在下次轮次启动时读取其结果。

人工也可以直接在 `Executor Session` 中输入消息来发起一轮推理，其后台工作遵循完全相同的规则。

当一次 `Assignment` 结束时，其后台 Shell 任务会被直接终止且不会唤醒 Session；其 Subagent 会被释放，且 Subagent 完成时触发的唤醒轮次会被丢弃。待上述清理彻底完成后，接替它的新 `Assignment` 及其等待中的 `Input` 才会启动。

在 DeepSeek Harness 进程内停止或重启插件也走相同的关闭路径。尚未被纳入 Session 历史的 `Input` 会被保留。关闭过程会为每个 Worker 的后台工作等待最多 10 秒；若是整个进程重启则会直接终止这些后台任务。正在忙碌时被中断的 `Assignment` 在重启后会附带一条恢复说明（recovery note）重新启动。

Worker 的 Subagent（包括嵌套创建的 Subagent）使用具备 Worker 权限的 DeepSeek Harness `standard` 预设，仅保留 Worker 被允许使用的工作工具，并在 `Ticket` 结束时失去这些工具权限。在 `standard` 预设下，Shell 命令运行满 60 秒后转入后台；Subagent 结束时其名下的后台任务会被一并终止。

### 准备工单目录（Preparing a Ticket directory）

在首次 `Assignment` 启动前，如果工单目录尚不存在，系统会在执行根目录下用 `sh` 执行一次 `prepare` 准备命令（限时 10 分钟）。如果未配置准备命令，Worker 将在空目录中启动。

准备命令失败会导致该 `Ticket` 进入 `failed` 状态并记录命令输出。人工点击重试（Retry）或在该 `Ticket` 的 `Thread` 上发送消息，会再次尝试执行准备命令。典型的准备命令使用 `git worktree` 创建代码检出目录。当某个 Pull Request 的分支名最后一段路径与该 `Ticket` 的短名称一致时，该 Pull Request 即自动归属于该 `Ticket`。

### 并发控制（Concurrency）

一个 `Ticket` 从启动（含目录准备阶段）开始，或者从投递消息唤醒空闲 `Executor` 开始，就会占用一个 Worker 槽位，并在整个活跃推理轮次期间一直持有该槽位。

配置的并发上限（`maxWorkers`）作用于这些常规槽位，同时系统还额外预留了 **1 个优先槽位**专门供人工消息或状态查询使用。当常规槽位已满时，人工消息唤醒可以直接使用这个额外槽位，并在常规槽位空出时优先于新启动的工单接管槽位。因此，**新工单绝不会阻塞人工继续推进已有的工单**。

其他 `Input`（如 CI 结果）则需等待常规槽位。新工单的启动在槽位满时会停留在 `working / queued` 阶段排队等待。多个工单的启动过程彼此并发执行，因此某个慢速的 `prepare` 命令只会延迟它自己的 `Ticket`。

### 执行环境变量（Execution variables）

`prepare` 命令与 `Executor` 系统提示词会收到相同的执行环境变量：`prepare` 命令通过进程环境变量读取它们，`Executor` 则在提示词中读取它们的值与说明。**所有执行环境变量均不包含任何凭据（Credentials）。**

| 变量名 | 注册方 | 值说明 |
| --- | --- | --- |
| `DSH_SUPERAGENT_DIR`, `DSH_SUPERAGENT_NAME`, `DSH_SUPERAGENT_TICKET` | Executor | 工单的工作目录路径、短名称与工单 ID |
| `DSH_SUPERAGENT_BLOCKED_COMMANDS` | Executor | 禁止 Executor 运行的命令列表 |
| `DSH_SUPERAGENT_GITHUB_REPOSITORY` | GitHub | 该 Source 监听的仓库（`owner/name`） |
| `DSH_SUPERAGENT_GITHUB_ACCOUNT`, `DSH_SUPERAGENT_GITHUB_COMMIT_EMAIL` | GitHub | 智能体使用的 GitHub 账号及其 Git 提交邮箱 |
| `DSH_SUPERAGENT_GITHUB_NUMBER`, `DSH_SUPERAGENT_GITHUB_PR_HEAD` | GitHub | 发起该工单的 Issue 或 Pull Request 编号，以及（若是 PR）其 head 引用 |
| `DSH_SUPERAGENT_FEISHU_BOT`, `DSH_SUPERAGENT_FEISHU_CHAT` | Feishu | 飞书机器人标识，以及发起该工单的群聊 ID |

工单专属的变量值来自其目录与初始 `Trigger`；其余变量值来自当前部署设置。只有通过 Web 面板才能修改执行环境设置——发送给主 Session 的文本消息无法修改已配置的 Shell 准备命令。

Worker 通过智能体账号的 `gh` 访问 GitHub，通过机器人的 `lark-cli` 访问飞书。被列入禁止列表的命令在按名称调用时会直接报错失败。

需要注意：这些包装脚本（wrappers）和目录只提供默认防呆约束，并非硬性安全沙箱边界——Worker 仍然可以通过绝对路径调用系统中的程序。

## 自动合并（Merging）

自动合并（Auto-merge）由提示词中的 **交付要求（Delivery requirements）** 段落控制，宿主程序本身不包含任何与合并相关的硬编码决策逻辑。

默认情况下，`Executor` 绝不会以智能体自身的 GitHub 账号开启自动合并（因为 GitHub 会将合并操作归属给开启自动合并的账号）。如果希望启用自动合并，必须在“交付要求”提示词中指定另一个用于执行合并的账号 CLI；若未指定，则一律由人工手动合并 Pull Request。

默认指令仅允许在满足以下全部条件时，才对当前 `Ticket` 创建的 Pull Request 开启自动合并：PR 已就绪（ready）、所需的审批（approvals）已覆盖最新 head 提交，且新增与删除代码行数的总和**少于 200 行**。在推送新的提交之前，`Executor` 会先取消自动合并。

没有正文的评审（例如单纯的 Approve）也会作为 `Trigger` 到达，并唤醒正在等待评审的 `Executor`。上述指令约束的是智能体自身的行为，而非 GitHub 仓库的分支合并规则。若要强制执行审批要求，请在 GitHub 分支保护规则（Branch Protection）中开启必审要求并勾选“推送新提交后作废旧审批（Dismiss stale pull request approvals when new commits are pushed）”。省略合并 CLI 或删除自动合并段落即可强制要求人工合并。

## 工单如何结束（How a Ticket ends）

- **无 Pull Request 的就绪交付：** 当工单没有关联任何 Pull Request 时，一次 `ready` 报告即可使 `Ticket` 作为已完成（completed）结束。
- **无需处理（Nothing to do）：** 如果 `Executor` 发现没有任何需要人工采取行动的工作（例如问题无法复现，或已被其他改动取代），则会汇报 `dropped`。此时 `Ticket` 会静默结束（除非所匹配的规则要求发送消息），而后续人工在其 `Thread` 上发送消息仍可再次唤醒它。

### Pull Request 的结束判定

一旦 `Executor` 在报告中关联了发起该工单的 Pull Request，该 `Ticket` 就会跟踪（follow）该 Pull Request；同时它也会跟踪由其自身分支创建、且经 `Executor` 汇报或被 GitHub Source 发现的每一个 Pull Request。若 Pull Request 被重新打开（reopened），也会重新恢复跟踪。

当满足以下条件时，该 `Ticket` 的 Pull Request 工作即告完成：
- 如果该 `Ticket` 自己创建过 Pull Request，则它自己创建的所有 Pull Request 都已不再处于 open 状态；
- 如果它自己没有创建过 Pull Request，则它所跟踪的所有外部 Pull Request 都已关闭。

随后，该 `Ticket` 会以最后一个相关 Pull Request 关闭时的结果（`merged` 已合并 或 `closed` 已关闭）结束，同时保留其 `Subscription`，以便后续人工评论仍可唤醒它。

但若恢复执行、重试或重启恢复的工作尚未完成，Pull Request 的关闭不会立即结束 `Ticket`。同样地，如果 `Executor` 已经确认（acknowledged）或回答了某条归它所有的跟进消息，但在读取该消息后尚未提交非 `progress` 报告、也未结束当前轮次，工单也会等待。待后续提交 `ready` 报告且满足上述 Pull Request 完成条件时，工单才会正式结束。

工单因 Pull Request 合并或关闭而结束时，聊天渠道（如飞书）会收到一条最终结果通知（GitHub 页面本身已直接展示 PR 状态，故不再重复评论）。如果移除了某个 `Ticket` 对某个 Pull Request 的 `Subscription`，也会停止对该 Pull Request 的跟踪。

因此，面板上的“等待评审（Awaiting review）”实际上就代表：**已提交 `ready` 报告且仍有关联的未关闭 Pull Request**。

### 跟进消息与上下文线程（Follow-ups and context Threads）

`Executor` 负责裁决其 `Ticket` 自身 `Thread` 上的人工跟进消息：处理范围内的请求，退回超出范围或属于其他工单的请求。一旦没有任何 `Executor` 再拥有该消息的所有权，它就会成为主 Session 的候选事件。在此之前，主 Session 只能应人工要求对该跟进消息执行 `stop` 操作。

一条 `Input` 在被 Session 纳入推理步骤（step），且随后提交了报告或结束了当前轮次后，即记为**已读（read）**。当 `Ticket` 结束时，既未已读、也未被确认、未回答且未退回的消息会退回给 `Eval`（详见 [002 权限与准入](002-authorization.zh.md)）；而已读但无需采取进一步行动的消息（例如一句“谢谢”）则不会退回。

仅作为上下文关注的 `Thread` 仍会向工单投递消息，但不会赋予该 `Ticket` 对人工跟进消息的所有权，也不会唤醒已结束的 `Ticket`。这些消息可以独立进入 `Eval` 接受评估。

只要有活跃 `Ticket` 订阅了某个 `Thread`，或者在“最后一条 `Trigger` 时间”与“订阅该 `Thread` 的 `Ticket` 结束时间”两者较晚者之后的**两周内**，各 `Source` 都会主动轮询这些已订阅的 `Thread`。超过两周后，消息仅通过常规入口（GitHub 通知或飞书实时事件流）接收。

## 故障与恢复（Failure and recovery）

### Executor 受阻或失败（Blocked or failed）

当 `Executor Session` 汇报 `blocked` 或 `failed`，或者启动失败、运行出错（自动记录为 `failed`）时，该 `Ticket` 将暂停接收自动 `Input`。

对于模型服务商或网络的暂时性故障（HTTP 408、429、5xx，或连接被拒绝、重置、超时），系统会先按递增退避自动重试 **3 次**：若是启动阶段失败则重新执行启动，若是推理轮次中失败则通知 Worker 继续执行；但 `prepare` 准备命令失败不会自动重试。

一旦进入失败状态，CI 和机器人消息仍会记录在工单上，但不会投递给 Session，也不会唤醒它。

此时 `Executor Session` 的工具依然保持可用，因此人工可以直接进入该 Session 继续操作。

启动失败不会无限自行重试。当收到人工消息、提交了新的非 `blocked`/`failed` 报告，或人工点击了重试（Retry）时，该挂起状态即告解除。

该状态由持久化的 `Report` 与 `Input` 计算得出，因此进程重启后依然保持不变。

### 重试（Retry）

当处于打开状态的 `Ticket` 位于 `person / delivery`、`person / blocked` 或 `person / failed` 阶段时，均可执行重试（Retry）：系统会为其创建一个新的 `Assignment`，重新启动 Worker 并接手所有等待中的 `Input`。

一旦有人工消息到达了受阻或失败的 `Ticket`，`Executor` 就拿到了该消息，此时工单状态会变为 `working`（或当失败的启动重新排队时变为 `queued`），不再显示重试按钮（除非投递这条人工消息本身发生了失败）。

重试会结束当前的 `Assignment`，并在同一个 `Executor Session`、同一个工作目录、同一个分支及 Pull Request 中启动一个新的 `Assignment`。

Executor 的模型配置仅在首次创建 Session 时生效；已存在的 Session 在重试时保持其原有模型不变。

### 重启（Restart）

系统重启时，正在运行的 `Assignment` 会以 `"host restarted"` 结束，并按工单从旧到新的顺序启动新的 `Assignment`，同时附带一条恢复说明（recovery note），提醒 `Executor` 在重复执行任何外部写操作之前先检查工作目录、`git` 历史和 GitHub 状态。

原本处于 `waiting`、`ready`、`blocked` 或 `failed` 状态的 `Assignment` 保持原状不变（除非在该次 `Report` 之后又有新的 `Input` 到达，此时它们也会一并重新启动）。

所有的 Session、工作目录、`Subscription`、待处理消息以及下文所述的持久化待办工作（Stored work）在重启后均完整保留；每个 `Executor Session` 已将哪些消息纳入自身对话历史的记录同样会保留（推理步骤在认领消息后、调用模型前会记录该事件）：被重启中断的轮次已纳入历史的消息，在后续提交 `Report` 或结束轮次后即计为已读；而被步骤认领但在写入历史前就因取消或报错中断的消息，则仍计为未读。

无论是手动重试还是系统重启，都会将“已投递给旧 `Assignment` 但尚未被其 `Executor Session` 真正写入对话历史”的消息（可能因取消或异常中断而遗落）重新交给新 `Assignment`；同时，在新 `Assignment` 发送第一条消息前，会先清理掉残留在 Session 队列中的旧副本，确保每条消息只有唯一一份副本被处理。

### 持久化待办工作（Stored work）

`dsh-superagent` 在作出领域裁决后需要执行的所有外部动作——例如向主 Session 转发候选事件、跟进通知或报告，启动 `Assignment`，或投递 `Input`——都遵循**先落盘存储、后异步执行**的原则。

当转发（`relay`）或投递（`delivery`）失败（例如无法连接到目标 Session）时，会在 2 秒后重试，随后按翻倍退避（最高 1 分钟）持续重试；当启动（`launch`）失败时，除前文所述的暂时性模型/网络故障外，会直接将其 `Ticket` 标记为失败。

每类后台副作用工作只有在同一个条目**连续失败 3 次**后，才会在概览页（Overview）的“系统问题”中报错；而 `Input` 投递失败则直接显示在对应的 `Ticket` 上。

发往主 Session 的转发（`relay`）严格保持入队顺序，通知（`notice`）也是如此；前一条如果发送失败，会阻塞同类型的后续消息。

### 来源故障（Source failure）

GitHub Source 独立读取每个 Issue、Pull Request 和 `Thread`：某次读取失败会将错误记录在对应的 `Thread` 上，并在下一轮轮询时重试；同时计入该 `Source` 的连续失败次数（默认连续 3 次轮询失败后才将 Source 报告为异常，任意一次成功轮询即重置计数）。

由于当智能体失去对私有仓库的访问权限时 GitHub 也会返回 `404`，因此 `404` 也会按普通失败进行重试。

如果某个通过通知发现的 Issue 或 Pull Request 持续读取失败，系统会在首次读取失败满 **1 天**后放弃对它的轮询（若 GitHub 明确返回已删除则立即放弃）；此后它不再拖累轮询健康度，其 `Thread` 保留该错误记录，并在 `Source` 状态中列出。它的读取游标保持在原位，以便后续若收到新通知或恢复轮询时仍能补齐漏掉的消息。

飞书事件消费端会报告每一次连接故障，而已订阅话题的轮询则将各自的失败记录在对应 `Thread` 上。

GitHub 列表或飞书分页数据中若混入格式破损的单条记录，系统会跳过该条记录并在 `Source` 状态中统计破损条数，而不会让整批拉取失败。

### 渠道发送故障（Channel failure）

所有外发消息均作为持久化待办工作（Stored work）先落盘后发送，失败时从 5 秒开始翻倍退避重试（最高 300 秒）。

同一个 `Ticket` 发往同一个会话的多条消息严格按入队顺序依次发出，从而保证“确认接单（acknowledgement）”一定先于后续的“回答”或“结果”发出：只要同一 `Ticket` 发往同一会话的前一条消息尚未成功发出（且连续失败未满 3 次），后一条消息就会排队等待。其他 `Ticket` 的消息以及无归属工单的消息不受其阻塞。

外发消息一旦出现连续重试失败，就会作为系统问题展示在面板上，直到它最终发送成功或被撤回。

只有当对应 `Source` 不再监听目标会话，或者 `Source` 明确返回目标会话永久无法接收消息（例如 GitHub 上已删除的 Issue 或已锁定的会话，飞书上已被撤回或不存在的消息）时，外发消息才会被丢弃（dropped）；若只是 `Source` 开关处于关闭状态，消息会继续等待。

如果回复的目标代码评审评论（review comment）已不存在，系统会自动退化为直接发往该 Pull Request 的主评论区。

被丢弃的消息会保留完整的存根记录（含丢弃时间、原因及所属 `Ticket`），因此绝不会被重复入队；被丢弃的接单确认消息在系统中记为已丢弃，而非已发送。

### 暂停处理（Pause processing）

开启“暂停处理”会暂停任务派发、新 `Eval` 启动、`Eval` 超时计时、`Input` 投递以及渠道外发回复；已经在执行中的启动流程（`launch`）也会等待暂停解除后再继续。

暂停期间，各 `Source` 仍会继续抓取并记录 `Trigger`，正在运行中的 `Executor` 推理轮次也不会被强行打断。

暂停期间发往已结束 `Ticket` 的人工消息会进入等待状态：待暂停解除后的第一轮调度（pass）中，只要其 `Mandate` 在当时的策略下依然有效，就会唤醒并恢复该 `Ticket`。

正在进行中的 `Eval` 在暂停期间不会过期；解除暂停时，其截止时间会自动顺延相应的暂停时长。

### 无效配置（Invalid configuration）

如果已存储的某个 `Source` 配置未能通过其类型（`kind`）的模式校验，系统会自动禁用该 `Source` 实例。
