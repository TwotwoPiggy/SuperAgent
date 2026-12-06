# 🏛️ 三省六部总纲看板 — 通用外部任务待确认（Attention）自动推送与回流机制

> **阶段**：`UAT / DONE` | **目标项目**：`universal-superagent`

## 1. 原子需求清单 (ALIGN 定稿)
- `[REQ-01]` 修复 `worker_attention` 两处转发断点：`stage-coordinator.ts` 漏传 `question`；`runtime.ts` `worker_gate`/`worker_report` 漏推 `reportRelay` 至 `inbox`
- `[REQ-02]` `Settings` 扩展 `executor.autoRelayAttention`（默认 `true`）与 `executor.attentionFallback`（`off` / `fallback` / `mirror` + `ChannelRef`）
- `[REQ-03]` 实现 0-Token `autoDispatchAttention` 机制（Headless / Native / BYOM 均自动入队 Outbox）及跨渠道兜底/镜像（IM 100 词安全裁剪）
- `[REQ-04]` 新增内置平台无关通用 `webhook` `SourceKind`（`packages/sources/src/webhook-source.ts`），`idempotency: 'none'` 走 `reply_unknown` 防刷屏
- `[REQ-05]` 新增 `POST /api/intake/external` 与 `POST /api/tickets/:id/reply`（及对应 RPC）打通外部任务接入与人类答复直通唤醒闭环
- `[REQ-06]` Web 管控面板 `Attention Queue` 展示 `attention.question` 与直答输入框；补齐单测/集成测并通过全量 `pnpm check`

## 2. 边界铁律
- `[RULE-01]` 零平台硬编码：不引入 PingCode/Jira 专有字段或 SDK，保持 `webhook` 契约完全平台中立
- `[RULE-02]` 0-Token 确定性推送与防刷屏：自动推送不调 LLM，`webhook` 超时收敛 `reply_unknown` 绝不自动重发轰炸
- `[RULE-03]` IM 100 词硬限保护：跨渠道兜底/镜像发往 IM 时先经 `fitImText` 安全裁剪，绝不阻断主渠道推送
- `[RULE-04]` 零破坏向后兼容：既有 `Settings` 无需迁移平滑加载，全量 `pnpm check` 100% 绿灯

## 3. 执行任务队列与依赖拓扑 (PLAN)
- [x] [TASK-01]: （🟡 顺序底座 · `@superagent/core`）扩展 `ExecutorConfigSchema` 与 `fitImText` 安全裁剪 `[REQ-02]`
- [x] [TASK-02]: （🟢 独立模块 · `@superagent/sources`）新增 `webhook-source.ts`、注册内置信源并补齐单测 `[REQ-04]`
- [x] [TASK-03]: （🔴 强联动 · `@superagent/executor` + `@superagent/daemon`）修复两处断点、实现 `autoDispatchAttention` 及 `/api/intake/external` + `/api/tickets/:id/reply` `[REQ-01]` `[REQ-03]` `[REQ-05]`
- [x] [TASK-04]: （🟡 收尾验收 · `@superagent/panel` + 测试矩阵）Web 面板 `Attention Queue` 直答交互、端到端集成测试与 `pnpm check` `[REQ-06]`

## 4. 四要素 UAT 验收清单
- [ ] `[UAT-01]` (溯源: REQ-01, REQ-03, REQ-04) 外部任务经 `/api/intake/external` 入站，Worker 提交 `human` 后 0-Token 自动 POST 到 `callback_url`
- [ ] `[UAT-02]` (溯源: REQ-02, REQ-03) 无回调任务或 `mirror` 模式跨渠道推送到 IM，超 100 词问题自动安全裁剪不报错
- [ ] `[UAT-03]` (溯源: REQ-04) Webhook 回调超时收敛为 `reply_unknown`，不触发重复轰炸
- [ ] `[UAT-04]` (溯源: REQ-05, REQ-06) 通过 `POST /api/tickets/:id/reply` 或 Web 面板答复，立即唤醒挂起 Worker
