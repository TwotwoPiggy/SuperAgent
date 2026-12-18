# TASK-03：`OpenAICompatRunner` Hook 闭环、元工具动态瘦身与路由贯通

- **模块分类**：🔴 强联动（`@superagent/executor` + `@superagent/daemon`）
- **绑定需求**：`[REQ-04]` `[REQ-05]` `[REQ-06]`
- **遵守红线**：`[RULE-02]` `[RULE-03]` `[RULE-04]`

## 改动清单与技术契约
1. **`packages/executor/src/runners/openai-compat.ts`**：
   - 对 `customizations` 应用 `pruneCustomizationsForExecution(customizations, ctx.ticket.execution)`：若裁剪后 `skills.length === 0`，不向 `activeTools` 推入 `ACTIVATE_SKILL_TOOL_DEF`；若 `mcpServers.length === 0 && !backend.mcpListTools`，不推入 `MCP_LIST_TOOLS_DEF` 与 `MCP_CALL_TOOL_DEF`；
   - 实例化 `HookRunner`（当 `customizations.hooks.length > 0` 且开启 `enableHooks`）：
     - 可选首轮 `SessionStart`（默认关闭，开启时限 `2 KiB`）；
     - `execTool` 前执行 `PreToolUse`：若被 `deny` 直接返回 `{ blocked: true, error }` 并记录 Transcript；若有 `overwrite` 浅层合并参数后，**依然严格经过后续只读检查（`isSubStageReadOnly`/`forceReadOnlyTurn`）与 `ExternalWriteGuardrail`**，绝不允许 Hook 覆写绕过安全铁笼；
     - `execTool` 后执行 `PostToolUse`：退出码 `0` 无 `overwriteResult` 时 `0 Token` 不改动消息；有诊断报错时附加 `hookDiagnostic` 字段供模型立即修复；
     - 回合即将自然结束时执行 `Stop` Hook（带 `maxStopContinuations = 3` 与 `continuationActive` 防死循环保护）。
2. **`packages/executor/src/hybrid-executor.ts`**：
   - `prepare()` 保存 `focusPaths` / `allowSkills` / `allowMcpServers` 至 `ticket.execution`；
   - `launchAssignment()` 与 `deliverWaitingInputs()`：对 `resolveCustomizations` 结果执行 `pruneCustomizationsForExecution`，并从 `ticket.execution.focusPaths` + `ticket.title` + `ticket.execution.assignment` + `originTrigger.text` 提取候选路径传入 `computeCatalogContextInjection`。
3. **`packages/daemon/src/mcp/tools.ts` & `packages/daemon/src/runtime.ts`**：
   - `superagent_route` MCP Schema 与 `rpc('route')` 新增可选 `focus_paths: string[]`、`allow_skills: string[]`、`allow_mcp: string[]`；
   - `inspectCustomizations(workspaceHint, ticketId)` 在传入 `ticketId` 时同步应用 `pruneCustomizationsForExecution`，确保 Native IDE Worker 认领工单时获得一致的裁剪视图。
