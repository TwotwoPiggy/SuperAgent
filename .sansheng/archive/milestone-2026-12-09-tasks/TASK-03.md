# TASK-03：MCP 数组纠偏、`/api/benchmark`、IDE 模板、Web 面板效能视图与 `benchmark`/`doctor` CLI

- **模块分类**：🔴 协议与交互面（`@superagent/daemon` + `@superagent/adapters-ide` + `@superagent/panel` + `@superagent/cli`）
- **绑定需求**：`[REQ-04]` `[REQ-05]` `[REQ-06]`
- **遵守红线**：`[RULE-03]` `[RULE-04]`

## 改动清单与技术契约
1. **`packages/daemon/src/mcp/server.ts`, `packages/daemon/src/runtime.ts`, `packages/daemon/src/http.ts`**：
   - MCP `tools/call` 入参预处理：根据工具 `inputSchema.properties` 对声明为 `type: 'array'` 的字段若收到字符串则用 `parseMaybeJsonArray` 自动反序列化，校验失败附 1 行示例。
   - `SuperAgentRuntime` 连接 `executor` 的遥测回调至 `this.canary.recordTicketTelemetry(ticketId, { eqTokens, turns })`；新增 `async benchmarkReport(opts?: { recent?: number })` 扫描最近工单与 Transcript 聚合 `BenchmarkReport`；`rpc` 支持 `'benchmark'`；`stateView()` 与 `/api/prompts` 暴露 `canaryEvaluation` 及 `bridges.agyFast`。
   - `http.ts` 新增 `GET /api/benchmark`（支持 `?recent=N`）。
2. **`packages/adapters-ide/src/templates.ts`**：
   - `ANTIGRAVITY_WORKER_SKILL`、`COPILOT_WORKER_AGENT`、`QODER_WORKER_RULE` 增补精简批处理工具优先与 `>150k` 多模态图片委派子代理导引。
3. **`packages/panel/src/client-script.ts`**：
   - Web 面板新增 Token/Cache 效能基准卡片（打包比、`Turns / 10 Ops`、Cache 命中率、`eq_tokens`）、Canary 成本晋升对比展示，以及 Settings 页 `agy-fast` 桥接开关。
4. **`packages/cli/src/index.ts`**：
   - 新增 `superagent benchmark [--recent <N>] [--json]` 子命令（优先调在线 Daemon `/api/benchmark`，离线时直接读本地 `<stateDir>/transcripts` 计算）。
   - 升级 `superagent doctor [--json]`：新增 `ripgrep (rg)` 版本探测、子进程真实 `superagent mcp` JSON-RPC `initialize` + `tools/list` 冒烟握手检查、以及 `<stateDir>`（`work`、`transcripts`、`job-logs`）文件数/字节数/`>30d` 陈旧项只读审计。
