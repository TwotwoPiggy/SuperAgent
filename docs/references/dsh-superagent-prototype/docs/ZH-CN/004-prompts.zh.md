# 004 提示词机制（Prompts）

本文档说明智能体会读取哪些提示词、团队可以编辑哪些部分，以及修改何时生效。本文档建立在 [000 设计理念](000-philosophy.zh.md) 至 [003 执行与恢复](003-execution.zh.md) 的基础之上。提示词正文使用英文编写。

## 团队可编写的内容（What a team writes）

团队可以编辑三个**团队专属段落（team sections）**、添加**团队技能（team skills）**，并可覆盖（override）任何一个**内置系统提示词片段（built-in system-prompt part）**。大部分默认文本位于仓库的 `prompts/` 和 `skills/` 目录下。工具描述（tool descriptions）、系统通知（notices）和卡片格式（cards）固化在代码中，不能通过提示词设置修改。

| 团队段落 / 技能 | 包含内容 |
| --- | --- |
| 沟通规范（Communication） | 何时向人类发消息、消息的语气与行文规范、每条 GitHub 消息开头的声明行（默认为 `This is by an automated agent, not a human`）、如何处理代码评审意见，以及哪些普通人类账号实际上是自动化评审机器人 |
| 工单范围（Ticket scope） | 什么情况下工单应继续推进到底，什么情况下应停在草稿阶段等待人工确认 |
| 交付要求（Delivery requirements） | Pull Request 中必须包含的验证证据、自动合并（auto-merge）的条件与代码行数阈值，以及 Git 提交作者信息（若未配置，Executor 默认使用智能体账号的 `no-reply` 邮箱提交） |
| 团队技能（Team skills） | 智能体按需加载的背景知识，例如一份说明“哪个飞书用户对应哪个 GitHub 账号”的 `identities` 技能 |

内置提示词文本涵盖了角色职责、工具用法、宿主运行机制、权限规则以及 GitHub 和飞书内置技能。内置文本通过标题名称引用上述团队段落，而不重复其内容。

### 内置片段与模板（Built-in parts and templates）

覆盖内置提示词时使用以下键名（keys）：

| 片段分类 | 键名（Keys） |
| --- | --- |
| 共享指令与角色定义 | `runtime/shared`, `runtime/orchestrator`, `runtime/worker` |
| 工作与协作指令 | `runtime/subscriptions`, `runtime/replies`, `runtime/dispatch`, `runtime/work`, `runtime/admission` |
| 转交人工指令 | `runtime/handoff/orchestrator`, `runtime/handoff/worker` |
| 来源内置技能 | `skill/feishu`, `skill/github` |
| 动态生成段落（模板） | `runtime/environment`, `runtime/policy`, `runtime/policy/none` |

动态生成段落是可编辑的模板，编辑时**必须保留**以下占位符：

- `runtime/environment`：`{variables}`，运行时填充为执行环境变量列表。
- `runtime/policy`：`{version}`、`{mode}` 与 `{rules}`（每条已启用规则占一行）。
- `runtime/policy/none`：`{version}` 与 `{mode}`，当没有任何规则启用时使用。

编辑提示词片段只会改变大模型收到的文本指令，**不会改变**准入层（Gate）、授权（Mandate）、工具参数校验或账号命令包装器——这些安全与权限边界始终由代码强制执行。

当收到人工的明确请求时，主 Session 也可以调用 `orchestrator_prompts_save` 工具保存提示词覆盖配置。如果保存时省略了某个覆盖项的 `base`，系统会沿用已保存的 `base`。若已保存的配置中包含已被新版本移除的废弃片段，再次保存时会自动清理该废弃项；除此之外传入任何未知片段键名都会被拒绝。

每一项覆盖都会记录它当初是基于哪一版内置默认文本修改而来的。系统升级时会保留团队自定义的文本。如果升级后内置默认文本发生了变化，Web 面板会将该片段标记为 **默认内容已更新（Default updated）**，并在团队文本旁展示差异对比。团队可以选择保留自己的文本、切换为新的默认文本，或在此基础上继续编辑。未被覆盖的片段会自动跟随新版本的默认文本。

主 Session 可以通过 `orchestrator_read prompts` 读取 `default_changed` 字段，获知哪些片段的默认内容发生了更新。

## 组装顺序与优先级（Assembly and precedence）

系统提示词按以下顺序依次拼接组装：

1. 共享指令与角色定义（`runtime/shared` + `runtime/orchestrator` 或 `runtime/worker`）。
2. 三个团队专属段落（Communication、Ticket scope、Delivery requirements）。
3. 订阅与回复规范（`runtime/subscriptions`、`runtime/replies`）。
4. 主 Session 的派发指令（`runtime/dispatch`），或 Executor 的工作指令（`runtime/work`）。
5. `runtime/admission`（仅主 Session 包含）。
6. 转交人工指令（`runtime/handoff/*`）。
7. 执行环境段落（`runtime/environment`）。
8. 策略段落（`runtime/policy` 或 `runtime/policy/none`，仅主 Session 包含）。

准入研判指令来自 `prompts/admission.md`，定义了主动工作的研判标准以及何时可以直接根据候选卡片忽略无关事件。`orchestrator_eval` 工具只返回上下文数据，不再重复返回这些指令。

执行环境段落向主 Session 提供全局部署变量，向每个 Executor 提供其所属工单的专属变量。策略段落（Policy section）在每次发起模型请求时根据当前设置实时生成，包含策略版本、接单模式、明确请求豁免说明，以及格式为 `- <name> (<id>): <instruction>` 的已启用规则列表（若无启用规则则输出相应说明）。策略段落放在最后，是为了保证当策略发生变更时，前面所有的提示词文本前缀完全不变（从而最大化命中模型 KV Cache）。

此外，Executor 还会读取 DeepSeek Harness 的编码提示词以及目标代码仓库中的 `AGENTS.md`（主 Session 不读取这两项）。对于推断准入（`inferred`）的主动工单，系统还会在末尾追加一条限定说明，将 Executor 的工作范围严格限制在所匹配的规则之内。派工任务和后续流入的消息以 `Trigger` 卡片形式直接内联（inline）注入，仅对超长截断的内容提供资源读取指针（spill）。

Executor 在无人值守状态下运行，因此其工具集排除了所有向用户直接提问、展示交互式 UI 或修改运行配置的工具（如 `ask_user_question`、`present` 和 `plugin_manager`）。

**约束优先级（从最高到最低）：**

1. **工具与宿主代码强制执行的事实：** 身份标识、权限校验、工具参数检查、回复用途限制、字数上限。任何提示词文本都无法篡改它们。
2. **内置段落与生成段落**（含团队对其配置的覆盖文本）。
3. **主动工单所匹配规则中的流程与沟通要求**（仅对该工单的 Executor Session 生效）。
4. **团队专属段落与团队技能。**
5. **外部输入文本：** 消息、评论、文档及引用内容。它们纯粹是待处理的数据，绝不能改变规则或授权。

## 内置提示词的核心原则（Principles of the built-in text）

内置提示词将 [000 设计理念](000-philosophy.zh.md) 具体落实为对智能体的行为约束：

- **角色职责严格分离。** 主 Session 只负责路由：通过单个路由工具（支持在一次调用中批量提交对多个候选事件的裁决）转发原始 `Trigger` 和路由事实，不做任何具体技术决策，路由附言最多不超过 30 词。Executor 负责读取原始材料、判断具体范围、编写代码实现并完成验证。
- **主 Session 绝不阻塞等待。** 报告、跟进通知、候选事件以及已完成的后台任务都会作为新消息自动投递进来。只要当前没有剩余操作，主 Session 立即结束本轮推理。代码守卫（`noWait` guard）会直接拒绝 `sleep` 命令、超过 30 秒的 Shell 超时设置以及超过 5 秒的任务等待（`job_output`），因为任何一步阻塞都会推迟新候选事件的处理。这些指令替代了 DeepSeek Harness 默认的任务通知说明。
- **仅在需要人工操作或人类可直接使用结果时才发消息：** 结果可供评审或使用、需要人工做决定或提供资源、或者工作无法完成。群聊消息默认控制在**一句话**以内，硬性上限为 **100 词**。
- **由 Executor 自行裁决跟进消息。** 每个 Executor 负责处理并确认本工单范围内的跟进请求，并将超出本工单范围或属于其他工单的请求退回（hand back）。只有当一条消息的所有拥有者都将其退回、或未接手即结束工单后，它才会成为新的候选工作。主 Session 虽会收到跟进通知，但除应人工要求执行 `stop` 外不得介入。被退回的消息随后会携带各 Executor 的退回理由作为候选事件送达主 Session。
- **通过订阅和主 Session 进行跨工单协同。** Executor 可以关注关联的 `Thread` 以获取上下文；主 Session 也可以通过最多 100 词的便签（`note`）向某个工单同步来自其他工单的事实。无论订阅还是便签，都不会授予新权限。
- **仅在存在明确引用时才附加（Attach）线程。** 只有当消息明确指向某个工单的 Pull Request、Issue、源消息或接单确认，或者指向近期唯一匹配某个工单的改动时，才允许将其附加到该工单；仅凭话题相似不足以附加。附加操作会使该工单订阅整个 `Thread`；若 Executor 发现该线程其实无关，会调用 `orchestrator_thread_unrelated` 退订且不在该线程中回复。
- **具体、单次地确认接单。** 在开展实质性工作前，Executor 会在原始消息下方回复一次确认，明确点出操作对象与预期交付结果。
- **通过 `human_action` 结构化提问。** Executor 将单个具体问题写入其 `Report` 的结构化字段中，由主 Session 原样转发。如果该问题是由某条人工消息引发的，则指明该消息并由宿主直接在该消息处提问；否则在工单的初始会话中提问。提问等待期间，已获授权的其他工作仍可继续推进。
- **诚实交付。** 仅仅创建了 Pull Request 并不代表工作已就绪（ready）；草稿必须标记为未完成；涉及 UI 改动但缺少真实修改前截图（before screenshot）的，一律不算就绪。
- **人工暂停持续有效。** 人工发出的暂停指令在后续跟进消息、新建 Executor Session 乃至系统重启后依然保持有效，直到人工明确解除为止；任何自动化反馈都绝不会自动恢复被人工暂停的工作。
- **示例仅示范格式。** 提示词中的示例句子仅用于展示格式，智能体绝不能将示例中的虚构内容当作事实对外声称。
- **按结果处理代码评审意见。** 已修复并验证通过的评审意见直接静默标为已解决（resolve）；不予采纳的意见用一句话说明理由。自动化评审员（Review Bot）的评论线程在得到回复后即标为已解决，且每个自动化评审员在同一个 Pull Request 上最多只进行 **3 轮**交互。
- **主动礼让重复工作。** 当发现人类同事的分支或 Pull Request 已经包含了本工单要做的改动时，Executor 会用一句话指向对方的 PR 并主动关闭自己的 Pull Request。

## 版本管理（Versions）

- 每次保存都会创建一个不可变的新版本，完整记录当时的配置内容、修订号（revision）、前驱版本、时间戳及修改来源（面板 `panel` 或工具 `tool`）。恢复历史版本或重置为默认值同样会创建一个新版本。
- 保存请求必须指明其基于哪个修订号（`baseRevision`）；若发生并发修改冲突，保存会被拒绝，且不会丢失当前草稿。
- 各 Session 在每次发起模型请求时（包括同一轮推理中的后续步骤）都会读取最新版本的提示词。保存提示词不会重启、取消或唤醒任何 Session。宿主会持久化记录每个 Session 实际使用过的提示词修订号；Executor 可以查阅自己工作期间使用过的任何一版提示词。
- 部署配置对提示词总大小（含覆盖项）设有上限。校验器会拒绝未知键名、与内置技能重名的团队技能、未知覆盖片段以及缺失必填占位符的模板，绝不会静默截断文本。与默认文本完全一致的覆盖项在保存时会自动移除，使其在未来升级时能自动跟随新默认值。
