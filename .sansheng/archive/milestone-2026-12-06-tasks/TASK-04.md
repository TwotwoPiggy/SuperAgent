# TASK-04：面板/CLI 可观测性、全链路测试矩阵与 `pnpm check` 门禁

- **模块分类**：🟡 收尾门禁（`@superagent/panel` + `@superagent/cli` + `tests`）
- **绑定需求**：`[REQ-03]` `[REQ-07]`
- **遵守红线**：`[RULE-01]` `[RULE-02]` `[RULE-03]` `[RULE-04]`

## 改动清单与技术契约
1. **`packages/panel/src/client-script.ts` & `packages/cli/src/index.ts`**：
   - Web 面板 `Global & Project Customizations` 卡片补充 `enableHooks`、`disabledHooks` 与 `allowGlobal*` 可视化编辑及 `Lifecycle Hooks` 解析明细表；
   - CLI `doctor` / `customizations` 输出新增 `hooks` 统计与列表。
2. **自动化单测与端到端集成测试**：
   - `@superagent/core` 单测（`packages/core/tests/customizations.spec.ts`）：验证项目 `.superagent/customizations.json` 与 `policy.json#customizations` 双入口、`allowGlobal*` 通配白名单 + `disabled*` Deny-Wins、项目本地项豁免、三源 Hooks（`.superagent` + Antigravity + Claude）解析覆盖、任务路径提取与 `globs` 条件规则自动内联（含 `24 KiB` 溢出退化与 SHA-256 指纹去重）；
   - `@superagent/executor` 单测（`packages/executor/tests/customizations-mcp.spec.ts` 或新建 `hooks-pruning.spec.ts`）：验证 Worktree 未跟踪定制/Hook 文件同步、`HookRunner` 跨平台执行（`PreToolUse` `deny`/`exit 2`/`overwrite` + 安全护栏不绕过、`PostToolUse` 退出码 `0` 零 Token 静默 vs 非 `0` 报错注入、`Stop` 最多 3 次防死循环）、派单 `allow_skills: []` / `allow_mcp: []` 动态卸载元工具 Schema；
   - `tests/integration/customizations-e2e.spec.ts`：验证通过 `superagent_route` 传入 `focus_paths` / `allow_skills` / `allow_mcp` 到 Worker 执行与 `inspectCustomizations` 的端到端闭环。
3. **全量质量门禁**：运行 `pnpm check` 确保全仓库 `tsc -b`、`build`、`vitest` 100% 绿灯。
