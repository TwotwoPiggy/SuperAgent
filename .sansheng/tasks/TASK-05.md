# TASK-05 — 自动化测试矩阵补齐、README 同步与全量门禁

- **绑定需求**：`[REQ-01]` ~ `[REQ-07]`
- **关联铁律**：`[RULE-01]` ~ `[RULE-04]`
- **改造范围**：
  1. `packages/core/tests/core.spec.ts`：补充 `job/<id>` & `ticket/<id>/jobs` 链式召回分页与 Worker 作用域隔离测试。
  2. `packages/executor/tests/executor.spec.ts`：补充超长输出截断 + `readLogPage` + `OpenAICompatRunner` 多等待分片零空转 LLM 唤醒测试。
  3. `tests/integration/full-features.spec.ts` & `tests/integration/protocol.spec.ts`：补充 Watchdog 冷却去重/持久化测试、MCP 紧凑序列化断言、Copilot `split` + Worker 白名单 & Qoder `--role router` + `superagent_read("job/<id>")` 端到端集成测试。
  4. `README.md`：同步更新核心特性、快速上手 CLI（`--mcp-role`、`--semantic-cooldown`）与新增「Token 成本控制与链式按需加载」章节。
- **验收门禁**：`pnpm check`（全量类型检查 + 全包构建 + 全部 Vitest 套件 100% 绿灯）。
