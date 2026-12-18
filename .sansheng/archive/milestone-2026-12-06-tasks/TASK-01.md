# TASK-01：双层白名单合并、三源 `hooks-loader.ts`、派单契约与 `globs` 预展开引擎

- **模块分类**：🟡 顺序底座（`@superagent/core`）
- **绑定需求**：`[REQ-01]` `[REQ-03]` `[REQ-05]` `[REQ-06]`
- **遵守红线**：`[RULE-01]` `[RULE-02]` `[RULE-03]`

## 改动清单与技术契约
1. **`packages/core/src/policy/policy.ts`**：
   - 扩展 `CustomizationsConfigSchema`：新增 `enableHooks: z.boolean().default(true)`、`enableSessionStartHooks: z.boolean().default(false)`、`disabledHooks: z.array(z.string()).default([])` 以及可选白名单 `allowGlobalRules` / `allowGlobalSkills` / `allowGlobalMcpServers` / `allowGlobalHooks`（`z.array(z.string()).optional()`）。
2. **`packages/core/src/customizations/`**：
   - `types.ts`：新增 `HookEventName`（`'SessionStart' | 'PreToolUse' | 'PostToolUse' | 'Stop'`）、`ResolvedHookHandler`、`ResolvedHookGroup`、`ProjectCustomizationsOverrides`，并在 `ResolvedWorkspaceCustomizations` 中新增 `hooks: readonly ResolvedHookGroup[]` 与 `effectiveCustomizationsConfig`；
   - `shared.ts`：新增通配匹配工具 `matchesWildcardList(name, patterns)`（支持 `*` 通配、大小写不敏感）、glob 路径匹配工具 `matchesPathGlobs(candidatePaths, globs)` 与任务文本路径提取 `extractCandidatePathsFromText(texts)`，以及读取合并项目级 `.superagent/customizations.json` + `.superagent/policy.json#customizations` 的解析函数；
   - `hooks-loader.ts`：按 `Global -> Project` 顺序扫描 `~/.gemini/config/plugins/*/hooks/hooks.json`、`~/.gemini/config/hooks.json`、`~/.gemini/antigravity/hooks.json`、`~/.claude/settings.json`、`~/.superagent/hooks.json` 及项目级 `.agents/hooks.json`、`.agent/hooks.json`、`.claude/settings.json`、`.claude/settings.local.json`、`.superagent/hooks.json`；兼容命名组格式与顶层事件数组格式（Claude 风格），应用 `allowGlobalHooks` 与 `disabledHooks`；
   - `rules-loader.ts` / `skills-loader.ts` / `mcp-loader.ts` / `index.ts`：接入项目级合并后的 `allowGlobal*`（仅过滤 `scope === 'global'`）与 `disabled*`（Deny Wins），并将所有新增配置文件纳入 `computeCacheFingerprint`；新增 `pruneCustomizationsForExecution(resolved, hints)` 按工单 `allowSkills` / `allowMcpServers` 精确过滤。
3. **`packages/core/src/domain/model.ts` & `ports.ts`**：
   - `Execution` 与 `AssessmentOutcome`（`kind: 'accept'`）新增可选 `focusPaths?: string[]`、`allowSkills?: string[]`、`allowMcpServers?: string[]`。
4. **`packages/core/src/projection/result-fitter.ts` & `resources.ts`**：
   - `CatalogContextInput` 新增 `focusPaths?: readonly string[]`（纳入 SHA-256 指纹）；`buildRulesPromptSection` 对命中 `focusPaths` 的条件规则（`!alwaysApply && globs`）自动提升内联正文（共享 `24 KiB` 预算，溢出退化为 `superagent_read("rule/<id>")`）；
   - `readResource` 在 `customizations` 中输出 `hooks` 摘要，并新增 `hooks` 分页列表资源读取。
