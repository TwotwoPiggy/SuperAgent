# 设计提案：Assignment 内多车道并行执行（Lane-based Parallel Execution）

> 状态：提案（Design Draft）
> 目标语义：**一个 task 只有一个 Ticket；处理 task 时，前后端等多个 repo 的改动由多条并行 Lane 同时执行，末端聚合为单次上报与单次交付。**

---

## 1. 背景与非目标

### 1.1 现状约束

当前架构的执行拓扑是严格的 1:1:1:1：

```
Trigger → Evaluation → Decision → Ticket → Assignment(同时刻仅 1 个 running)
        → Execution(1 个 workspaceDir + 1 个 worktree directory)
        → 1 个 worker 会话（StageCoordinator: implement → review → verify 串行）
```

关键代码位置：

| 约束 | 位置 |
| --- | --- |
| 一次评估只创建一个 Ticket | `packages/core/src/domain/evals.ts` `accept()` |
| 一个 Ticket 同时只有一个 running Assignment | `packages/core/src/domain/model.ts` `runningAssignment()` |
| Execution 只有单个 workspaceDir / directory | `packages/core/src/domain/model.ts` `Execution` |
| worktree 只从单个 base repo 创建 | `packages/executor/src/worktree.ts` `prepareTicketWorkspace()` |
| worker 会话/控制器/事件按 ticketId 单值键控 | `packages/executor/src/hybrid-executor.ts` |
| 写路径与命令 cwd 被限制在单一 ticket 目录 | `packages/executor/src/runners/types.ts` `safeWorkspacePath()` |
| 阶段状态 KV 按 ticketId 键控 | `packages/core/src/infra/kv.ts` `KV.stages` |

### 1.2 目标

1. **Ticket 语义不变**：一个 task 仍然只产生一个 Ticket、一个 Mandate、一个 attention 通道、一次终态上报与交付。
2. **执行并行化**：Router 判定任务跨多个 repo 时，accept outcome 可携带多条 Lane（每条绑定一个 workspace + 独立 worktree + 独立 worker 会话），各 Lane 的 implement（及 review/verify）并行推进。
3. **稳定聚合**：无论多少条 Lane，对外表现与单 worker 完全一致——聚合器保证 `engine.report` 的调用语义不变。
4. **强隔离**：Lane 之间无可写共享目录；每条 Lane 的读写与命令 cwd 严格限制在自己的 worktree 内。
5. **向后兼容**：不携带 `lanes` 的 Ticket 走完全现有的单车道路径；所有既有测试不修改即通过。

### 1.3 非目标（v1 明确不做）

- 不做"一个请求自动裂变为多个 Ticket"（保持单 Ticket 是本设计的前提，不是可选项）。
- 不做 Ticket 运行中动态增删 Lane（列为扩展点，见 §12）。
- Native IDE 模式（`superagent_worker_claim`）v1 仅支持单 Lane（claim 注册表按 ticketId 键控，多 Lane 需要单独扩展，见 §12）。
- 不做跨 Lane 自动冲突合并（两个 repo 天然无文件冲突；接口契约一致性由联合 verify 与人工把关）。

---

## 2. 术语与核心不变量

### 2.1 术语

- **Lane（车道）**：Assignment 内的一条并行执行道。每条 Lane 拥有：独立 workspace 绑定、独立 worktree、独立 worker 会话、独立阶段流水线、独立 transcript 标签。
- **聚合器（Aggregator）**：executor 内的新增组件。收集各 Lane 的终态/心跳，按 §4.3 的状态机合成唯一的 assignment 级 report，是**唯一**允许在多 Lane 模式下调用 `engine.report` 的组件。

### 2.2 不变量（Invariants）

> 这些不变量是"稳定"的落点，任何实现改动都不得破坏。

- **I1** 一个 Ticket 任意时刻至多一个 `running` Assignment（沿用 `runningAssignment()` 语义，不改动）。
- **I2** `engine.report(ticketId, ...)` 对同一 assignment 的终态（`ready` / `failed` / `dropped`）至多调用一次；多 Lane 下由聚合器保证。
- **I3** Lane 之间没有共享可写目录。Lane 间信息交换只允许两条通道：① ticket 级 inputs（人类追问/Router 备注，广播）；② 聚合器汇总后的 assignment report。
- **I4** Ticket 级终态（`tickets.end`）只由聚合器合成的 report 触发，任何单 Lane 不得直接触发。
- **I5** 降级等价：`execution.lanes` 缺省或长度为 1 时，行为与现有单 worker 路径逐字节等价（键控格式、KV 键、transcript 事件均保持旧格式）。
- **I6** 隔离半径不扩大：单 Lane 模式的权限边界与现在完全一致；多 Lane 下每条 Lane 的边界 = 自己的 worktree。

---

## 3. 领域模型改动（`packages/core`）

### 3.1 `domain/model.ts`：Execution 增加可选 lanes

```ts
export type LaneKind = 'repo' | 'integration'

export interface ExecutionLane {
  id: string                 // kebab-case 单词，如 'frontend' | 'backend' | 'e2e'
  kind: LaneKind             // v1 仅 'repo'
  workspaceDir: string       // 该 Lane 绑定的 base repo（绝对路径）
  directory: string          // 该 Lane 自己的 worktree（绝对路径）
  runner?: AssignmentRunner  // 每 Lane 可独立选择 runner / BYOM 节点
  state: 'pending' | 'running' | 'ended'
  report?: { state: ReportState; summary: string; at: string }
}

export interface Execution {
  // ...现有字段全部保留
  lanes?: ExecutionLane[]    // 缺省 = 单车道（I5）
}
```

**为什么挂在 Execution 而不是 Assignment 下**：Assignment 是"一次执行尝试"（retry/restart 会更换 Assignment），而执行拓扑（在哪些 repo 上开哪些车道）属于 ticket 的执行计划。`Tickets.retry()` / `restart()` 只 `newAssignment`、不重建 execution（`packages/core/src/domain/tickets.ts`），因此 retry 自然复用同一组 Lane worktree——与现状单 worktree 在 retry 后被复用的行为一致。

**持久化**：Ticket 以 JSON blob 存于 SQLite（`packages/core/src/storage/store.ts` 的 `tickets.save`），新增可选字段**无需任何迁移**；旧 Ticket 读出的 `execution.lanes === undefined`，自动走单车道。

### 3.2 `domain/ports.ts`：accept outcome 增加 lanes

```ts
| {
    kind: 'accept'; title: string; scope: string; reason: string | Reason;
    // ...现有字段
    lanes?: { name: string; workspace?: string; scope?: string; focusPaths?: string[] }[]
  }
```

约束（在 `HybridExecutor.prepare` 与 assessor schema 两端同时校验）：

- `lanes.length` ∈ [2, 4]（1 条等价于不传；上限进 `core/policy/limits.ts`，新增 `maxLanesPerTicket: { min: 1, max: 4 }`，默认 2）。
- `name` 匹配 `/^[a-z][a-z0-9]*$/`（拼进 worktree/branch 名必须安全）。
- 每条 lane 的 `workspace` 经 `resolveWorkspacePath` 必须解析到**不同**的绝对路径；解析失败或重复 → 整体降级为单 Lane 并在 `execution.assignment` 里写降级原因（fail-open 到可用状态，不拒绝工单）。

### 3.3 `domain/ports.ts`：Executor 端口不变

`Executor` 接口（start/deliver/stop）签名不变。Lane 的存在完全被 executor 内部消化——这是"领域层稳定、执行层扩展"的分界线。

### 3.4 事件（可选但建议）

`DomainEvents` 增加两条（panel / watchdog 消费）：

```ts
'lane.reported': { ticketId: string; assignmentId: string; laneId: string; state: ReportState; summary: string }
```

`assignment.started` / `assignment.ended` 的 data 增加可选 `laneIds: string[]`。不新增事件类型也可跑通（transcript 已足够），但事件对面板与 Watchdog 更友好，建议 M2 一并加上。

---

## 4. Executor 改动（`packages/executor/src/hybrid-executor.ts`）

### 4.1 `prepare()`：构建 Lane 拓扑

现位置：`hybrid-executor.ts` `prepare()`（单 workspaceDir + 单 directory）。

改为：

```ts
const lanes = outcome.lanes?.length
  ? outcome.lanes.map(lane => {
      const ws = resolveWorkspacePath(settings, {
        workspace: lane.workspace,
        repository: /* 沿用 originTrigger.meta.repository 仅当该 lane 未指定 */,
        fallback: this.host.baseRepoDir,
      })
      return {
        id: lane.name, kind: 'repo' as const,
        workspaceDir: ws ?? '',
        directory: join(executionRoot(settings, this.host.stateDir), `${name}-${lane.name}`),
        state: 'pending' as const,
      }
    })
  : undefined
```

- Lane worktree 名：`${base}-${laneId}`（base 已含 ticketId 后缀，`ticketWorktreeName()` 不变）。
- 分支名：`prepareTicketWorkspace` 中 `${prefix}${base}` 改为 `${prefix}${base}-${laneId}`，避免两 repo 各自分支撞名（`packages/executor/src/worktree.ts`）。
- `ticketEnvVariables()` 增加两个环境变量：`SUPERAGENT_LANE_ID`、`SUPERAGENT_LANE_DIRECTORY`（单车道时为空串，保持 I5）。

### 4.2 `launchAssignment()`：按 Lane 入队，天然并行

- `Executor.start()` 入队键从 `assignment.id` 改为 `${assignment.id}:${lane.id}`，payload 增加可选 `laneId`（`core/storage/effects.ts` 的 `EffectPayloads.launch`）。每条 Lane 是独立的 effect 行，独立消费 `Later` 背压与重试——某条 Lane 的 prepare 失败不会拖累其它 Lane 重试。
- handler 内按 `laneId` 取对应 Lane 的 `repoBase` / worktree / BYOM 节点，调用现有的 `prepareTicketWorkspace(ticket, settings, stateDir, laneRepoBase)`——该函数按 `ticket.execution.directory` 找目录，需改为接受 lane 目录（见 §4.5 键控）。
- 并行度：`launch` handler 的 `limit` 仍是全局 `maxWorkers`（按会话计数）。Lane 多于剩余槽位时，先到先得、其余在 effect 队列排队（`Later` 已有机制），聚合器只认 lane 终态、不关心启动时序——**不要求 lockstep**。
- BYOM：每条 Lane 独立 `byomBroker.selectNode(preferred, laneRepoBase)`、独立 `prepareWorktree`，因此前后端可以跑在不同节点上。

### 4.3 聚合器：唯一上报通道（稳定性的核心）

新增 `executor/src/lane-aggregator.ts`：

```ts
interface LaneRecord { laneId: string; state: ReportState; summary: string; question?: string }

export class LaneAggregator {
  constructor(
    private readonly ticketId: string,
    private readonly assignmentId: string,
    private readonly expected: readonly string[],          // execution.lanes 的全部 laneId
    private readonly report: (r: WorkerReport) => Ticket,  // = engine.report 柯里化
  ) {}

  onLaneReport(rec: LaneRecord): void   // 每 Lane 每 turn 调用
  onLaneAbort(laneId: string, reason: string): void  // 会话被 stop/abort 时调用
}
```

**聚合状态机**（每次 lane 登记后重算，幂等）：

设各 Lane 状态 ∈ `{progress, waiting, ready, blocked, failed, dropped}`，`settled = ready | failed | dropped | blocked | waiting`：

| 条件（按序匹配） | 聚合 report |
| --- | --- |
| 任一 Lane `failed` | `failed`，summary 汇总（"frontend: ok; backend: <reason>"），并 `executor.stop()` 其余仍在跑的 Lane |
| 任一 Lane `dropped` | `dropped` |
| 全部 Lane `ready` | `ready`，summary 拼接各 Lane 的实现摘要 + 各自 branch/PR |
| 全部 Lane settled 且存在 `blocked`/`waiting` | 对应状态；question 取第一个未决 Lane 的 question，加 `[<laneId>]` 前缀 |
| 其余（仍有 Lane 在跑） | 仅当存在新 question 时报 `progress` + question（`assignments.report` 允许 progress 携带 question，会建 attention 且不触发 `waitsForPerson` 的 hold 逻辑）；否则只写 transcript，**不上报** |

理由：

- 现状 `runWithRes retries` 在"turn 结束但无终态"时会报 `waiting`（`hybrid-executor.ts` 的 waiting 分支）。多 Lane 下若某 Lane turn 结束、其它 Lane 仍在跑，上报 waiting 会造成"整票在等"的假象，且 `requestStatus` 等 waiting 相关语义被污染。因此**单 Lane 的中间态只落 transcript**，只有全部 Lane settle 才允许非 progress 上报（I2/I4）。
- `failed` 即停其余 Lane：与现有 `tickets.end()` 会 stop 全部 assignment 的语义对齐，避免"一边已判死、另一边还在烧 token"。
- question 用 `progress` 承载是刻意的：`waitsForPerson()` 只在 `blocked`/`failed` 时 hold 自动输入（`packages/core/src/domain/model.ts`），progress + question 既让人看到提问，又不会把其它 Lane 的自动备注扣在 `undelivered` 里。

### 4.4 会话键控改造：`ticketId` → `laneKey`

`hybrid-executor.ts` 中按 ticketId 单值键控的 Map 全部改为 laneKey = `${ticketId}::${laneId}`：

- `runningControllers` / `liveSessions` / `pendingWakeEvents` / `activeDirectories` / `snapshotHashes`
- `startingTickets` → `startingLanes`
- `KV.stages.state` / `KV.stages.contextHash`（`packages/core/src/infra/kv.ts`）——**必须改**，否则两条 Lane 的阶段状态互相覆盖
- `HubCollisionTracker` 的 ticket 维度加 laneId

**I5 关键实现细节**：单车道（`execution.lanes` 为空）时 laneId 取空串，laneKey 退化为 `ticketId` 本身（`${ticketId}::` === `ticketId` 的存储格式保持不变），保证旧 Ticket 的 KV 与进行中状态无需迁移。

`startRunnerSession()` 的 `WorkerRunContext` 增加可选 `laneId?: string`；runner / StageCoordinator / transcript 条目通过 ctx 透传。

### 4.5 其余联动点

| 位置 | 改动 |
| --- | --- |
| `prepareTicketWorkspace()` | 接受显式 directory/lane 参数（或调用前临时替换 `ticket.execution.directory` 的 lane 视图）；分支名加 lane 后缀 |
| `stop()` | 遍历该 ticket 全部 laneKey，abort 所有 controller、close 所有 session、`jobs.killAll(ticketId)`（job owner 仍是 ticketId，kill-all 语义天然覆盖）、BYOM `killOwnerJobs` 不变 |
| `resumeInterrupted()` | 对 pending assignment 重启动时按 `execution.lanes` 逐 Lane 重新入队（host 重启恢复路径） |
| `resumeSessionWithEvents()` | 从 `activeDirectories.get(laneKey)` 取该 Lane 的 directory；追问续跑按 Lane 恢复 |
| `deliverWaitingInputs()` | **广播**：向该 ticket 所有 live lane session 推送同一组 events；`inputsDelivered` 只标记一次。广播摘要带 ticket 全局上下文，无关 Lane 自然空转一轮（成本可接受，语义最简单且不丢消息） |
| `activeCount()` | 统计所有 lane controller（含 starting），作为 maxWorkers 槽位口径 |
| `computeTicketFocusPaths` / snapshot / catalog fragment | 按 Lane 的 directory 与该 Lane 的 workspace 定制分别构建（zhifangsi map 本来就按 workspace 探测） |

### 4.6 StageCoordinator：每 Lane 独立流水线

- v1：每条 Lane 独立跑完整 `coding-3stage`（`packages/executor/src/stage-coordinator.ts`）。现有 rework 循环本来就是会话内闭环，无需改动即获得"前端 rework 不阻塞后端推进"。
- StageCoordinator 中所有直接 `engine.report` 的终态分支（`ready` / `failed` / `waiting` / `human`）在多 Lane 下改道聚合器：给 `WorkerRunContext.engine.report` 的包装（现有 `stageEngine.report` 包装点）加 lane 判断——有 `ctx.laneId` 时调 `aggregator.onLaneReport`，否则走原逻辑（I5）。
- `sansheng` brief、zhifangsi pre-gate、menxia `@biz` 审计：按 Lane 的 worktree/workspace 分别执行，语义不变。

---

## 5. 隔离与安全（多 Lane 下边界不变甚至更清晰）

### 5.1 cwd 与写路径

- worker 工具调用身份：`owner_id` 从裸 ticketId 扩展为 `ticketId:laneId`（MCP 工具参数加可选 `lane_id`，executor 侧从 ctx 注入）。`daemon/runtime.ts` 的 `job_start` 分支据此把 `allowedTicketRoot` 解析到**该 Lane 的 directory**。
- `safeWorkspacePath()` 本身不改（单 root 语义保留），root 的选择上移到调用方。M3 的 integration Lane 需要 root 列表时再扩展（见 §12）。
- Router / global 调用（`owner === 'global'`）完全不变。

### 5.2 守卫与凭据

- `ExternalWriteGuardrail` 的 pending/approved KV 按 laneKey 键控（`KV.guardrail`，`core/infra/kv.ts`）；越界写确认卡带 `[laneId]` 标签，发起人确认作用域为该 Lane。
- Git 凭据中继：`startScopedGitCredentialRelay` 本来就是每会话一次，Lane 各自独立，天然成立。
- `ExternalMcpHub`：`startRunnerSession` 内每会话创建，Lane 各自独立 hub（各自 workspace 的 `.mcp.json` 探测）。

### 5.3 Lane 间不可见的后果（明确写进 worker prompt）

每条 Lane 的初始 prompt 增加一段：本 Lane 只负责 `<workspace>` 中的 `<scope>`；接口契约以 ticket 原始请求为准，发现契约分歧时通过 `superagent_worker_report(question)` 上报（聚合器转 attention），**不要**猜测另一 Lane 的实现。这把"跨 Lane 协调"显式转化为人工确认点，而不是隐藏的共享状态。

---

## 6. 生命周期语义矩阵

| 事件 | 行为 |
| --- | --- |
| 人类追问 / Router 备注 | 广播到全部 live Lane；`undelivered` 标记一次 |
| 任一 Lane 内 rework（stage 门禁打回） | Lane 内部闭环，不影响其它 Lane（现有机制） |
| 任一 Lane `failed` | 聚合器报 `failed` 并 stop 其余 Lane；ticket 终态 failed |
| 人工 `retry` / `restart` | 结束当前 assignment → 新 assignment 按 `execution.lanes` 全量重启；worktree 复用（`existsSync` 分支），retry note 广播 |
| 人工 `stop` | `stop()` 遍历全部 Lane 清理；ticket 终态 stopped |
| pause | `effects` limit 归零，Lane 启动与续跑统一背压（现有机制） |
| host 重启 | `resumeInterrupted()`：running assignment → `assignmentInterrupted`（existing recovery note）；pending → 逐 Lane 重新入队 |
| BYOM 节点离线 | 单 Lane 走现有 `byomFallbackLocal` 或 `Later` 重试；聚合器只见终态，不感知节点细节 |

---

## 7. 并发与限流

- `executor.maxWorkers`（现有，默认 3 / 上限 16）：语义细化为"全局并发 worker 会话数（含 Lane）"。
- `executor.maxLanesPerTicket`（新增，默认 2 / 上限 4）：单 Ticket 的 Lane 上限，`prepare()` 与 assessor schema 双端校验。
- 背压复用 `Effects` 的 `Later` 机制：Lane 级 effect 行独立重试与排队，不引入新的锁或 barrier。**多 Lane 之间没有任何同步屏障**——聚合器是唯一汇合点，这是扩展性的关键（加 Lane 不需要改任何其它 Lane 的代码）。

---

## 8. 可观测性

- **Transcript**：`FileTranscriptStore.append(ticketId, entry)` 的 entry 增加可选 `laneId`；面板轨迹页加 Lane 过滤器。
- **面板**：Ticket 详情显示 Lane 列表（id / workspace / 状态 / 最新 summary / branch）；`activeWorkers` 计数不变（已是会话口径）。
- **Watchdog**：健康码按 ticket 聚合不变；卡死探测按 laneKey 粒度（`ProcWatch` 本来就是按进程树）。
- **遥测**：`onTicketTelemetry` 的 eqTokens/turns 按 ticket 汇总，明细按 Lane 落 transcript（canary 分流不受影响）。

---

## 9. 测试计划

新增：

1. `core/tests/lanes-model.spec.ts` — outcome lanes 校验（数量、重名、workspace 重复、解析失败降级单 Lane）。
2. `executor/tests/lane-aggregator.spec.ts` — 聚合状态机全组合：failed 优先级、全 ready、部分 settle + question 的 progress 承载、幂等重算、abort 登记。
3. `executor/tests/lanes-launch.spec.ts` — 集成：临时目录建两个 git repo 注册为两个 workspace，fake runner 并行跑两条 Lane，断言：两个 worktree 各自被修改、只有一次终态 `engine.report`、retry 复用目录、`stop()` 杀全部 Lane。
4. `executor/tests/lanes-isolation.spec.ts` — Lane A 的工具调用写 Lane B 目录 → `Path escapes ticket workspace`；`owner_id` 带 laneId 的解析。
5. `executor/tests/lanes-recovery.spec.ts` — host 重启后逐 Lane 恢复；追问广播两个 Lane 都收到且 inputs 只标记一次。

回归（必须全绿，且不允许为通过而修改断言）：

- `core/tests/core.spec.ts`、`executor/tests/executor.spec.ts`、`executor/tests/stage-pipeline.spec.ts`、`executor/tests/hooks-pruning.spec.ts`、`executor/tests/customizations-mcp.spec.ts`、`executor/tests/fast-tools.spec.ts`、`daemon/tests/systemone-assessor.spec.ts` 等——覆盖 I5（无 lanes 路径逐字节等价）。

---

## 10. 分期落地

### M1 — 核心并行（本设计的最小稳定集）

- §3 领域模型 + outcome lanes 校验
- §4.1–4.5：prepare lanes / 按 Lane 入队 / 聚合器 / laneKey 键控 / stop / resume / deliver 广播 / 隔离 lane 化
- Lane 跑 `single` 阶段流水线（先不做 per-lane 三阶段）
- 测试 1–5 + 全量回归

**验收**：注册前后端两个 git workspace → 一个请求 → 1 个 Ticket → 两个 worktree 并行改动 → 1 次终态上报与交付；任一 Lane 失败整票 failed；追问广播；旧单 workspace 行为不变。

### M2 — 完整流水线与可观测性

- per-Lane `coding-3stage` + StageCoordinator 改道聚合器
- `lane.reported` 事件、面板 Lane 视图、transcript Lane 过滤、Watchdog lane 粒度
- BYOM 每 Lane 独立选节点（代码已在 M1 预留）

### M3 — 联合验证与高级扩展

- `LaneKind = 'integration'`：联合 verify 会话，同时挂两个 Lane worktree 跑 e2e（`safeWorkspacePath` 扩展为 root 白名单，或 integration 目录内建 junction）
- Native IDE 多 Lane（claim 注册表按 laneKey）
- 运行中动态增删 Lane（worker 通过工具请求，聚合器登记新 expected lane）
- 跨 Lane 契约一致性检查（如 OpenAPI diff 对齐）

---

## 11. 风险与缓解

| 风险 | 缓解 |
| --- | --- |
| 两 Lane 对同一接口契约各自理解不一致 | §5.3 prompt 约定 + question 升级人工确认；M3 联合 verify 兜底 |
| 单 Lane turn 结束误报 waiting 污染整票状态 | 聚合器只允许"全部 settle"才非 progress 上报（§4.3） |
| KV/Map 键控遗漏导致状态互踩 | §4.4 键控清单 + `lanes-recovery.spec` 专项；laneKey 单点封装（一个工具函数，禁止手拼） |
| maxWorkers 被单票 Lane 占满饿死其它 ticket | `maxLanesPerTicket` 上限 4；Lane 启动走全局队列先到先得（与现状多 ticket 公平性一致） |
| 旧 Ticket / 旧 KV 兼容 | I5：无 lanes 时 laneKey 退化为 ticketId，零迁移 |

---

## 12. 扩展点（设计已预留，实现后置）

1. **LaneKind = 'integration'**：联合验证 Lane（§10 M3）。
2. **BYOM per-Lane 节点**：`selectNode` 已按 repoBase 选择，无需改协议。
3. **动态 Lane**：聚合器 `expected` 集合可变；新增 `lane.request` 工具（worker 申请开道，走 Router 批准）。
4. **Native IDE 多 Lane**：`NativeIdeBridge` 注册表按 laneKey，每 Lane 一次独立 claim。
5. **Lane 模板**：workspace 条目加 `role` 标签（frontend/backend），Router materialize 时按角色自动成对出 lanes——把"前后端分离"从每次人工指定变成注册时声明一次。
