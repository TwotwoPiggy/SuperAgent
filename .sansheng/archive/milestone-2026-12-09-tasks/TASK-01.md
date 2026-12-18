# TASK-01：高信噪比输出过滤、参数容错、`agy-fast` 第四桥接、Benchmark 聚合与 RSI 成本感知模型

- **模块分类**：🟡 顺序底座（`@superagent/core`）
- **绑定需求**：`[REQ-01]` `[REQ-04]` `[REQ-05]`
- **遵守红线**：`[RULE-02]` `[RULE-03]` `[RULE-04]`

## 改动清单与技术契约
1. **`packages/core/src/infra/output-filter.ts`（新建）**：
   - `stripAnsi(text: string): string`：剥离 CSI/OSC/单字符 ANSI 转义序列。
   - `normalizeTerminalOutput(text: string): string`：处理 `\r\n` 归一化、同行 `\r` 进度条覆盖帧与 `\x1b[2K`/`\x1b[0K` 行擦除序列，再执行 `stripAnsi`。
   - `filterHighSignalLogLines(text: string, opts?: { dropJsonInfo?: boolean; dropDownloadProgress?: boolean }): string`：剔除 Pino/Bunyan info/debug JSON 噪音行、Maven/npm 下载进度残影与连续多余空行。
   - `computeWaterFillBudgets(sizes: readonly number[], totalBudget: number, minFloor?: number): number[]`：注水算法动态分配各槽位字节预算，小结果按实际大小分配并将剩余预算匀给大结果。
   - `sliceUtf8Bytes(text: string, maxBytes: number): string`、`sliceUtf8BytesTail(text: string, maxBytes: number): string`、`truncateHeadTailWithByteNotice(text: string, maxBytes: number, headRatio?: number): { text: string; truncated: boolean; originalBytes: number }`：基于 `Buffer` 与 UTF-8 码点边界安全裁剪，严禁产生 `U+FFFD` 乱码或截断半个多字节字符。
2. **`packages/core/src/infra/arg-validation.ts`（新建）**：
   - `parseMaybeJsonArray<T = unknown>(raw: unknown, fieldName?: string): T[]`：若输入已是数组直接返回；若是首尾为 `[...]` 的 JSON 字符串则 `JSON.parse` 并确认结果为数组；否则抛出附带单行合法示例的错误（配合 `withValidationExample(msg, example)`）。
3. **`packages/core/src/projection/benchmark.ts`（新建）**：
   - 定义 `TranscriptStepTelemetry` 与 `BenchmarkReport`；提供 `extractUsageFromOpenAIResponse(usage: unknown)`（兼容 `prompt_tokens`、`completion_tokens`、`prompt_tokens_details?.cached_tokens ?? prompt_cache_hit_tokens ?? 0`）、`computeEquivalentTokens({ inputTokens, cacheReadTokens, outputTokens })`（`uncached * 1.0 + cached * 0.1 + output * 5.0`），以及从 Transcript 条目列表聚合 `aggregateBenchmarkMetrics(ticketsTranscripts)`（输出逻辑操作打包比、`turnsPer10LogicalOps`、`cacheHitRate`、`readonlySearchShellRatio`、`duplicateEditFileRatio`、`totalEqTokens` 与 `recommendations`）。
4. **`packages/core/src/policy/policy.ts` & `packages/core/src/infra/bridges.ts`**：
   - `BridgesConfigSchema` 增加 `agyFast: z.boolean().default(true)`；
   - `EcosystemBridgeStatus` 与 `detectEcosystemBridges` 增加 `agyFast: BridgeDetection`（探测 `~/.gemini/config/plugins/agy-fast`、`<workspace>/.agents/plugins/agy-fast`、宿主 MCP 配置中的 `agy-fast`/`agy-fast_fast` 或 `PATH` 中的 `agy-fast-mcp`）；`buildWorkerBridgeGuidance` 在 `bridges.agyFast` 开启且命中时输出精简批处理与 `>150k` 多模态图片委派规则。
5. **`packages/core/src/evolution/rsi.ts`**：
   - `PromptCanaryState.stats` 扩展向后兼容成本字段（`baselineEqTokens`, `baselineTurns`, `baselineCostSamples`, `candidateEqTokens`, `candidateTurns`, `candidateCostSamples`，读取旧数据时缺省补 `0`）；
   - `PromptCanaryManager` 新增 `recordTicketTelemetry(ticketId: string, sample: { eqTokens: number; turns: number }): void` 与 `evaluateCanary(): CanaryEvaluationResult`（含 `recommendation: 'insufficient_data' | 'promote' | 'rollback' | 'hold'` 及原因说明）。
6. **`packages/core/src/projection/prompts.ts` & `packages/core/src/index.ts`**：
   - `WORKER_TEXT` 增补精简混合批处理工具路由说明；`packages/core/src/index.ts` 导出上述新模块与类型。
7. **单元测试 `packages/core/tests/fast-optimizations.spec.ts`（新建）**：
   - 全覆盖测试上述所有函数与边界，`pnpm --filter @superagent/core build` 与 `npx vitest run packages/core/tests` 全绿。
