# TASK-01 — Core 链式召回 Job Log 端口与资源投影

- **绑定需求**：`[REQ-02]`
- **关联铁律**：`[RULE-01]`, `[RULE-02]`
- **改造范围**：
  1. `packages/core/src/domain/ports.ts`：定义 `JobLogSnapshot` 与 `JobLogProvider` 接口。
  2. `packages/core/src/projection/cards.ts`：在 `ticketDetails` 中补充 `jobs: "ticket/${ticket.id}/jobs"` 指针。
  3. `packages/core/src/projection/resources.ts`：
     - `RESOURCES` 新增 `job/<id>`（`executor: true`）与 `ticket/<id>/jobs`（`executor: true`）；
     - `ResourceContext` 增加可选 `jobs?: JobLogProvider`；
     - `readResource` 实现 `job/<id>` 分页读取（安全钳制 `offset` / `limit`，严格校验 `workerTicketId` 只能读 `snap.ownerId === workerTicketId` 的日志，返回 `textPage` + `job_id`/`owner_id`/`command`/`status`/`exit_code` + 反向指针 `ticket: "ticket/<ownerId>"`）；
     - `readResource` 实现 `ticket/<id>/jobs` 列表返回每条 Job 摘要与 `read: "job/<id>"`。
- **单测边界**：正常分页、越界/负 `offset` 钳制、缺失 `job/<id>` 报错、跨 Ticket Worker 越权读取拒绝。
