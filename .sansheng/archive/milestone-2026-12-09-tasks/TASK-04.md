# TASK-04：端到端集成测试与全仓 `pnpm check` 门禁对账

- **模块分类**：🟡 收尾门禁（`tests/integration` + 全仓门禁）
- **绑定需求**：`[REQ-01..06]`
- **遵守红线**：`[RULE-01..04]`

## 改动清单与技术契约
1. **`tests/integration/benchmark-doctor.spec.ts`（新建）**：
   - 验证 MCP Server 对字符串化数组参数（如 `allow_skills: '["a"]'`）的自动纠偏放行；
   - 启动测试 `SuperAgentRuntime` 与 Mock OpenAI/DeepSeek LLM 服务，跑通 Headless Worker 调用批处理工具（`batch_search` / `apply_edits`）并返回 `usage`（含 `prompt_cache_hit_tokens`），断言 `/api/benchmark`、`runtime.benchmarkReport()` 与 `PromptCanaryManager` 的等效 Token 统计准确更新；
   - 验证 `superagent doctor --json` 包含 `ripgrep` 探针、`mcpHandshake`（真实 `initialize` + `tools/list` 通过）与 `storageAudit` 只读体积审计字段。
2. **全量门禁回归**：
   - 执行 `pnpm check`（全仓 9 个子包 `tsc -b` 编译 + 全量 Vitest 测试套件），确保 100% 绿灯零回归。
