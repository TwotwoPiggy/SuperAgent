# TASK-04 — Executor 输出截断 Spill、Chain-of-Recall 分页与零空转等待

- **绑定需求**：`[REQ-01]`, `[REQ-02]`, `[REQ-03]`
- **关联铁律**：`[RULE-01]`, `[RULE-02]`, `[RULE-03]`
- **改造范围**：
  1. `packages/executor/src/async-jobs.ts`：
     - 新增 `truncateInlineOutput(text, maxChars, jobId, stream)`（默认 `maxChars = 4000`：头 1000 + 截断提示含 `job/<id>` + 尾 3000）；
     - `runCommand` 同步返回时截断超限 `stdout`/`stderr`，附加 `stdoutTruncated`/`stderrTruncated`、`stdoutTotalChars`/`stderrTotalChars` 与 `read: "job/<id>"`；
     - 新增 `readLogPage(jobId, offset, limit)` 与 `readJobLog(jobId)`（实现 `@superagent/core` 的 `JobLogProvider`），日志文件不存在时安全降级；
     - `get(jobId)` 附带 `read: "job/<id>"`。
  2. `packages/executor/src/runners/types.ts` & `packages/executor/src/byom.ts`：
     - `WorkerExecutionBackend.jobOutput` 扩展可选 `offset?: number, limit?: number`；
     - Local 与 BYOM 节点在传入分页参数时走 `readLogPage`，未传时保持 `get/list` 向后兼容。
  3. `packages/executor/src/runners/openai-compat.ts`：
     - `TOOL_DEFS.job_output` 补充 `offset` / `limit`；
     - `superagent_read` 传入 `jobs: ctx.jobs`，且对 BYOM 后端读取 `job/<id>` 时透明委托 `backend.jobOutput(jobId, ctx.ticket.id, offset, limit)`；
     - `[Async Job Completed]` 提示附带 `read: "job/<jobId>"` 指针；
     - 重构后台等待逻辑为纯代码 `while` 循环（可配 `backgroundPollSliceMs`，默认 `60_000`），彻底移除定时注入 `[System] Background job(s) are still running...` 的空转 LLM 唤醒，并在 `!hasRunningJobs` 时补一次 `drainEvents()` 防竞态丢失。
  4. `packages/daemon/src/runtime.ts` & `packages/daemon/src/mcp/tools.ts`：
     - `read` RPC 传入 `jobs: this.executor.jobs`；
     - `job_output` RPC 与 `superagent_job_output` MCP Schema 支持 `offset` / `limit` 分页读取。
- **单测边界**：超长 stdout/stderr 保头保尾截断 + `read` 指针、`superagent_read("job/<id>")` 分页拼回完整原文 + 越权拦截、多等待分片 0 额外 LLM 调用、Abort/超时干净退出。
