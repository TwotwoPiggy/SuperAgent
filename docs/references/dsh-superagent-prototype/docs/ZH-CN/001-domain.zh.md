# 001 领域模型（Domain model）

本文档定义了 `dsh-superagent` 的核心概念以及每个概念所遵循的规则。代码、智能体调用的工具、Web 面板以及后续所有文档均严格使用这些术语，不引入其他同义词。遵循 [000 设计理念](000-philosophy.zh.md)，模型仅保留工作所必需的概念，具体业务需求则作为这些概念的属性存在。

## 核心流转（Flow）

工作流从触发（`Trigger`）流向评估（`Eval`），再流向执行（Execution）。来源（`Source`）产生 `Trigger`；`Trigger` 作为上下文扇出（Fan-out）给订阅了其所属线程（`Thread`）的工单（`Ticket`）。通过这种方式到达某个 `Ticket` 的人工消息将归属于该 `Ticket` 处理；其他所有 `Trigger` 则进入 `Eval`，由 `Eval` 判断它是否请求了新的工作。当 `Eval` 接单（`accept`）时，会创建一个带有授权（`Mandate`）的 `Ticket`。派工（`Assignment`）将 `Ticket` 交给执行器（`Executor`），最终结果通过渠道（`Channel`）写回 `Source`。

```mermaid
flowchart LR
  S[Source 来源] -->|Trigger 触发| T[Thread 线程]
  T -->|batch 批处理| E[Eval 评估]
  T -->|Subscription fan-out 订阅扇出| K[Ticket 工单]
  E -->|accept with Mandate 授权接单 / stop 停止| K
  E -->|ignore 忽略 / unavailable 未完成| X[recorded 已记录]
  P[Policy change 策略变更] -->|notice 通知| K
  K -->|Assignment 派工| W[Executor 执行器]
  K -->|Channel 渠道| S
```

## 领域概念（Concepts）

`Source`、`Thread`、`Eval`、`Mandate` 与 `Subscription` 构成了核心领域，其余概念围绕并支撑它们运作。

| 概念 | 定义 | 遵循的规则 | 存在原因 |
| --- | --- | --- | --- |
| Source（来源） | 事件流。Source 类型（`kind`）是可复用的实现；Source 实例（`instance`）是某一类型的一份配置（是否启用及监听范围） | 维护自身的读取游标（read position）和机器人身份。定义什么构成一次事件（包括随时间成立的条件）。在进入领域层之前丢弃机器人自身发出的消息以及监听范围之外的 Trigger。将每个 Trigger 转换为其所属的 Thread 以及用于回复的 Channel 地址 | 重启绝不能重复回放历史事件 |
| Trigger（触发） | 带有 Source 元数据（如触发者 `actor`）的单个不可变事件 | 归属于一个或多个 Thread。对同一个 Trigger 接单两次只会创建一个 Ticket | 审计与幂等的基本单位 |
| Thread（线程） | 按时间排序的 Trigger 序列；由 Source 定义哪些 Trigger 构成同一条 Thread | 同一时刻最多只有一个 Eval 在其上运行。可关联多个 Ticket。持有自身的 Subscription、正在运行的 Eval 以及 Decision 历史 | 为 Eval 提供一致的视图与上下文 |
| Correlation（关联） | 同一个 Trigger 所属的多个 Thread 之间的关系 | 仅补充上下文，绝不参与路由 | 让 Eval 能够顺着关联线索追踪背景证据 |
| Channel（渠道） | Thread 的写入端；由 Source 定义其地址格式 | 一个 Thread 可以有多个 Channel；一个 Ticket 持有一组 Channel | 确认接单、回复提问、提交 Pull Request 及解决评审评论本质上都是渠道写入 |
| Policy（策略） | 版本化的研判规则（assessment rules）以及各 Source 的专属策略部分：谁可以通过该 Source 发起工作（使用该 Source 原生身份标识）、允许名单如何同步、以及哪些机器人可以产生候选事件 | 策略版本（Policy version）涵盖规则、接单模式（accept mode）和各 Source 策略部分。当策略变更影响到活跃 Ticket（例如当初接单所依据的规则发生变化）时，会将通知投递给其 Assignment，但不会立即吊销其 Mandate。不同 Source 上的身份标识绝不互相映射 | 当规则变更时，正在运行的 Eval 必须作废并按新策略重跑 |
| Eval（评估） | 对一批 Trigger 的评判过程，分为两层：准入（`Gate`）与研判（`Assessment`） | 输入：Trigger 批次、Thread 快照、该 Thread 上的所有 Ticket（含已结束的）以及当前 Policy。输出：一个 `Decision`。自身不保存状态 | 决定新工作是否启动、继续还是停止 |
| Mandate（授权） | 一次接单（`accept`）所赋予的权限：策略版本、范围（`Scope`）、强度（`Strength`）、命中的规则、发送者在该 Source 上的身份，以及 Source 接收该 Trigger 的方式 | 不可变；若需扩大工作范围则必须创建新 Ticket。Ticket 结束并不会终止 Mandate：只有人工停止（`stop`）才会撤回它，或者当策略不再支持它时将其吊销。已结束的 Ticket 在恢复执行（resume）前会对照当前 Policy 重新校验（revalidate）Mandate | 阐明为什么允许执行这项工作，以及允许推进到什么程度 |
| Ticket（工单） | 经授权的工作单元 | 仅由 Eval 创建。引用其 Mandate，持有自身的 Channel 和 Input。状态从 `open` 变为 `ended`；当有人在其关联 Thread 上发消息且未被人工停止时，可从 `ended` 重新回到 `open`。自己定义状态，而不跟随 Executor 的状态 | 拥有执行过程及其汇报记录的所有权 |
| Assignment（派工） | 将一个 Ticket 绑定到一个 Executor 实例的记录 | 一个 Ticket 在生命周期内可以有多次 Assignment。状态独立于 Ticket 按 `pending → running → ended` 流转。在 Executor 侧，只有最终报告可以结束 Ticket | Executor 位于核心领域之外，但“由谁执行”必须记录在领域之内 |
| Subscription（订阅） | Ticket 与 Thread 之间的多对多关系，由 Thread 持有 | 匹配的 Trigger 会扇出给所有订阅了该 Thread 的活跃 Ticket，且不检查发送者身份；人工消息通过这种方式到达 Ticket 时无需经过 Eval。Executor 仅为获取上下文而关注（follow for context）的 Thread 同样通过此机制送达，但不会赋予权限，也不会唤醒已结束的 Ticket。已结束的 Ticket 保留其 Subscription（包括已关闭或已合并的 Pull Request）：人工消息可在同一 Mandate 下直接唤醒它（无需 Eval 或 Decision）；但机器人和 CI 消息不会送达已结束的 Ticket，因为 Executor 在恢复时会重新读取其 Thread。被人工停止（`stop`）的 Ticket 不再接收任何消息。主 Session 只有在消息明确指向某个现有 Ticket 时，才会将该 Thread 附加（attach）到该 Ticket。人工可以移除某个 Thread 上的所有 Subscription；Executor 只能移除自己 Ticket 上被判定为无关的附加 Thread 订阅（不能移除发起该 Ticket 的原始 Thread 以及 Source 强制绑定的 Thread，如其自身的 Pull Request） | 使后续讨论无需再次 `@` 智能体即可直通对应的 Executor |

“人（Person）”不是领域概念。Trigger 仅携带 Source 原样提供的触发者标识符（`actor`）。允许名单是某个 Source 在 Policy 中的一部分，直接使用该 Source 的身份体系。“同一个人拥有多个 Source 上的账号”属于提示词文本，由智能体在需要时读取。

`Executor` 及其内部的 Session 和工作目录位于领域核心之外，通过 `Assignment` 与领域核心连接。

**聚合根（Aggregates）：**
- `Source` 持有自身的读取位置。
- `Thread` 持有自身的 `Subscription`、正在串行运行的 `Eval`（运行期间新到达的 Trigger 会合并进下一批次）以及 `Decision` 历史。
- `Ticket` 持有自身的 `Assignment`、`Channel` 和 `Input`，并通过 ID 引用 `Decision`。

## 被否决的概念（Rejected concepts）

| 被否决的设计 | 否决原因 |
| --- | --- |
| 将用户主体（Principal）或成员关系（Membership）作为实体，或跨 Source 映射身份 | 人只是 Trigger 的元数据；允许名单是各 Source 在 Policy 中的一部分；跨 Source 身份映射写在提示词文本中即可 |
| 让 Eval 自行调度延迟触发的 Trigger | 需要等待的条件本身就是一个普通的 Source，这样 Eval 永远不会反向依赖 Source |
| 在 Eval 中引入 `waiting` 或 `revoked` 状态 | 等待属于 Source 的职责；超时的 Eval 要么将其 Trigger 重新入队，要么以 `unavailable` 结束 |
| 限制每个 Thread 最多只能有一个活跃 Ticket | 同一个 Thread 完全可能承载多项彼此独立的工作；研判阶段会参考已有 Ticket 列表来避免重复建单 |
| 引入“追加到现有 Ticket（append to Ticket）”的 Decision 类型 | 追加消息本身就是 Subscription 扇出，不需要经过 Eval |
| 在 Subscription 上做准入检查 | Subscription 覆盖整个 Thread；Mandate 已经将“授权范围”与“上下文输入”解耦 |
| 让 Correlation 参与事件路由 | 路由由 Subscription 负责；Correlation 只用于补充上下文 |
| 让 Ticket 状态直接跟随 DSH Session 状态 | 一个 Ticket 可能会转交人工、恢复执行或先后由多个 Executor 实例运行，因此它必须定义自己的独立状态 |
| 允许 Executor 自行宣告“用户要求停止” | 只有 Eval 有权决定终止的强度（是否是人工明确叫停） |
| 当 Policy 变更时直接取消正在运行的 Ticket | 强行取消会留下半途而废的现场；正确做法是记录变更并将其作为通知投递给正在运行的 Ticket |
| 当 Executor Session 失败或受阻时锁定其全部工具 | 锁定工具会阻止人工直接进入该 Session 排查，也会阻止恢复后的状态汇报；只需暂停自动输入投递即可 |
| 从报告的自由文本中推断“正在等待人工回复” | 状态分类需要结构化事实支撑；Executor 必须通过结构化字段（`human_action`）发起提问 |

## 可复用边界（What is reusable）

上述领域概念及其规则是通用的。具体的 `Source` 实现、`Policy` 内容、`Executor` 以及 `Channel` 实现则属于具体部署（Deployment）。每个 `Source` 在内部保留自己的术语（如消息、群聊、通知），并在边界处统一转换为 `Trigger`。

| 模块 | 本仓库中的具体实现 |
| --- | --- |
| Source | **飞书（Feishu）：** 实时事件流、历史消息补齐、已订阅话题轮询。<br>**GitHub：** 账号通知、已订阅的 Issue 与 Pull Request、CI 状态变更、Pull Request 合并或关闭；以及在开启开关时监听仓库内所有新建 Issue、新建 Pull Request、评论及默认分支 CI |
| Policy | 研判规则，以及各 Source 的允许名单、名单同步配置、机器人白名单和准入表（Admission Table） |
| Executor | 每个 Ticket 分配一个 DSH Executor Session 和独立目录，运行在由 Executor 与各 Source 共同注册了环境变量的执行环境中 |
| Channel | 飞书话题回复、GitHub 评论及代码评审线程（Review Thread）回复 |

## 术语表（Glossary）

下表列出了本文档及后续文档使用的全部术语及其官方中文译名；后文会详细解释尚未在上面展开的术语。Web 面板每次显示一种语言，点击面板右上角的 `(?)` 按钮即可打开包含中英双语的术语表。智能体在 GitHub 和飞书上向人类发送的消息使用日常自然语言，而不使用这些内部术语。

| Term | 中文 | 含义说明 |
| --- | --- | --- |
| Agent | 智能体 | `dsh-superagent` 运行的自动化团队成员，通过 GitHub 账号、飞书机器人等身份在各 Source 上行动 |
| Main Session | 主 Session | 负责评估 Trigger、接单派发 Ticket 并对外回复的 DSH Session；在代码和提示词中称为 `orchestrator` |
| Executor Session | 执行器 Session | Executor 为单个 Ticket 运行的 DSH Session；在代码和提示词中称为 `worker` |
| Source | 来源 | 事件流：由插件提供的一种类型（`kind`），加上一份实例配置 |
| Trigger | 触发 | 来自某个 Source 的单个不可变事件 |
| Thread | 线程 | 按时间排序的 Trigger 序列；也是 Eval 串行执行的基本单位 |
| Correlation | 关联 | 共享同一个 Trigger 的多个 Thread 之间的关系；仅用于补充上下文 |
| Channel | 渠道 | Thread 的写入端 |
| Policy | 策略 | 版本化的接单规则，以及各 Source 的专属策略部分（例如谁可以在该来源发起工作） |
| Policy version | 策略版本 | 规则、各 Source 策略部分与接单模式这一特定组合的唯一标识；每个 Mandate 都会记录它 |
| Eval | 评估 | 将一批 Trigger 转化为一个 Decision 的过程 |
| Gate | 准入 | Eval 的第一层确定性过滤：判断谁可以发起工作，以及请求的强度（Strength） |
| Assessment | 研判 | Eval 过程中由大模型作出的判断 |
| Decision | 决定 | Eval 的最终结果 |
| Mandate | 授权 | 一次接单（`accept`）所授予的权限：包含强度、范围及所依据的策略版本 |
| Ticket | 工单 | 经授权的工作单元 |
| Assignment | 派工 | 将一个 Ticket 绑定到一个 Executor 实例的记录 |
| Subscription | 订阅 | Ticket 与 Thread 之间的关联关系 |
| Fan-out | 扇出 | 将已订阅 Thread 上的 Trigger 作为上下文投递给对应 Ticket |
| Executor | 执行器 | 负责运行 Assignment 的端口：为每个 Ticket 提供一个 Executor Session 和一个独立工作目录 |
| Execution environment | 执行环境 | Executor Session 与 `prepare` 命令运行的环境：由 Executor 和各 Source 注册的一组环境变量（含键名、值与描述） |
| Report | 报告 | Assignment 向其所属 Ticket 汇报的状态 |
| Attention | 待人工决定 | Ticket 上等待人工回答的具体问题 |
| Disposition | 去向 | 一个 Trigger 被过滤、被评估或被扇出的轨迹记录 |
| Input | 输入 | 投递给 Ticket 的上下文：包括扇出的 Trigger、策略变更通知、恢复通知及附加文本 |
| Scope | 范围 | 一个 Mandate 所允许执行的工作边界 |
| Strength | 强度 | Mandate 或 Eval 所依据的触发基础有多明确 |

| 枚举分组 | 取值与中文对照 |
| --- | --- |
| Decision（决定） | `accept` 接单 · `stop` 停止 · `ignore` 忽略 · `unavailable` 未完成 |
| Strength（强度） | `explicit` 明确 · `inferred` 推断 |
| Assignment（派工） | `pending` 待启动 · `running` 执行中 · `ended` 已结束 |
| Report（报告） | `progress` 进展 · `waiting` 等待 · `ready` 就绪 · `blocked` 受阻 · `failed` 失败 · `dropped` 无需处理 |
