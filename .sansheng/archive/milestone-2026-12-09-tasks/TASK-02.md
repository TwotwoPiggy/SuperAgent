# TASK-02：四大批处理工具原语、`<50ms` 启动快照、Local+BYOM 双端下沉与 Usage 遥测

- **模块分类**：🔴 核心内核（`@superagent/executor`）
- **绑定需求**：`[REQ-02]` `[REQ-03]` `[REQ-04]`
- **遵守红线**：`[RULE-01]` `[RULE-02]` `[RULE-03]` `[RULE-04]`

## 改动清单与技术契约
1. **`packages/executor/src/fast-tools/`（新建 5 个模块）**：
   - `fuzzy-match.ts`：零依赖路径模糊子序列匹配打分器（支持 ASCII 与中文 Unicode 路径）。
   - `snapshot.ts`：`captureWorkspaceSnapshot(cwd, opts?)`，加固 Git 参数 `['--no-optional-locks', '-c', 'core.fsmonitor=false', '-c', 'gpg.program=false', '--no-pager', ...]` + `GIT_TERMINAL_PROMPT=0`，`250ms` 硬超时熔断，输出严格 `<= 1536` UTF-8 字节并带 SHA-256 `contentHash`。
   - `batch-search.ts`：`executeBatchSearch(cwd, args)`，最多 20 条并行查询（`text` | `regex` | `glob` | `fuzzy` | 白名单只读 `git`：`status`/`diff`/`log`/`show`/`branch`/`rev-parse`/`ls-files`/`blame`），`rg` 优先 + 纯 Node 有界遍历回退，`safeWorkspacePath` 边界保护，注水预算总输出 `<= 8800` UTF-8 字节。
   - `quick-outline.ts`：`executeQuickOutline(cwd, args)`，最多 40 个文件多语言启发式符号行号提取（TS/JS/Py/Go/Rust/Java/C#/MD/JSON/YAML/Vue/HTML/CSS，支持 `outline` 与 `skeleton` 模式）。
   - `apply-edits.ts`：`executeApplyEdits(cwd, args, callbacks?)`，最多 50 文件，支持 `create` XOR `hunks`、`dryRun`、`bestEffort`、`+-50` 行漂移恢复、失败时最相近行号+Tab缩进诊断、BOM/CRLF/mode 保持、`safeWorkspacePath` 越界/软链拦截、**显式拒绝修改 `.git/` 目录内部文件**、以及通过 `callbacks.runVerify` 执行受门禁保护的内联 `verify` 命令。
   - `run-checks.ts`：`executeRunChecks(cwd, args, callbacks)`，`1..12` 条命令并发池（`1..8`，默认 `4`），`CI=1`，Windows 白名单 CLI 外层冗余 `powershell -Command` 自动解包，`compact` 模式 PASS 单行折叠 + FAIL 注水保留首尾错误详情。
2. **`packages/executor/src/async-jobs.ts`**：
   - 输出清洗与内联预览接入 `normalizeTerminalOutput` 与 `truncateHeadTailWithByteNotice`。
3. **双端下沉 `packages/executor/src/runners/types.ts` & `packages/executor/src/byom.ts`**：
   - `WorkerExecutionBackend` 与 `ByomOp` 新增 `batchSearch`、`quickOutline`、`applyEdits`、`runChecks`、`workspaceSnapshot`；`createByomExecutionBackend` 遇到旧版边缘节点不支持该 `op` 时自动优雅降级；`WorkerRunResult` 增加可选 `telemetry`（`inputTokens`, `cacheReadTokens`, `outputTokens`, `eqTokens`, `turns`, `logicalOps`, `toolCalls`）。
4. **`packages/executor/src/runners/openai-compat.ts` & `packages/executor/src/hybrid-executor.ts`**：
   - `OpenAICompatRunner` 暴露四大批处理工具；`readOnlyStage` 下隐藏并拦截 `apply_edits`；`apply_edits.verify` 与 `run_checks.commands` 强制通过 `ctx.guardrail.evaluate` 与 `ctx.hookRunner`；对 `mcpHub.getEagerToolDefinitions` 按 `(server, tool.name)` 确定性字典序排序；解析 OpenAI/DeepSeek `usage` 写入 Transcript 并汇总至 `WorkerRunResult.telemetry`。
   - `HybridWorkerExecutor` 冷启动调用 `backend.workspaceSnapshot()` 注入工作树快照（按 `contentHash` 跨轮去重），并在运行完成时触发可选 `onRunTelemetry` 回调。
5. **单元测试 `packages/executor/tests/fast-tools.spec.ts`（新建）**：
   - 覆盖快照、四大原语、安全拦截（只读阶段/`.git` 写入/软链越界/Guardrail+Hook）、BYOM 单次 RPC 下沉、工具排序与 Usage 遥测，`pnpm --filter @superagent/executor build` 与 `npx vitest run packages/executor/tests` 全绿。
