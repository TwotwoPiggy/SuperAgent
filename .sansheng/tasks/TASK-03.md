# TASK-03 — MCP 紧凑载荷序列化与 Copilot/Qoder 角色裁剪

- **绑定需求**：`[REQ-05]`, `[REQ-06]`
- **关联铁律**：`[RULE-01]`
- **改造范围**：
  1. `packages/daemon/src/mcp/server.ts`：`tools/call` 成功返回时将 `content[0].text` 改为 `JSON.stringify(data)`，保留 `structuredContent: data`。
  2. `packages/adapters-ide/src/templates.ts`：为 `COPILOT_WORKER_AGENT` 补齐显式 `tools:` 白名单（含内置代码编辑/搜索/命令工具集与 12 个 Worker/Shared MCP 工具，不含 Router 工具）。
  3. `packages/adapters-ide/src/installer.ts`：
     - 新增 `InstallMcpRole = 'router' | 'worker' | 'all' | 'split'` 与 `InstallOptions.mcpRole`；
     - `installCopilot` 默认 `split`（`servers.superagent` 用 `--role router` + `servers['superagent-worker']` 用 `--role worker`，非 split 模式自动清理旧 `superagent-worker` 键保持幂等）；
     - `installQoder` 默认 `router`（`split` 映射为 `router` 防重复注册 `shared` 工具；显式 `all` 暴露全量）；
     - `installAntigravity` 保持默认 `all`（按需懒加载 Schema），支持显式 `router`/`worker`。
  4. `packages/cli/src/index.ts`：`install` 命令新增 `--mcp-role router|worker|all|split` 并对非法值返回非零退出码与清晰报错。
- **单测边界**：MCP 响应紧凑无换行且可 parse、Copilot 默认双 server 与 Worker 白名单、Qoder 默认 `--role router`、重跑 `--mcp-role all` 幂等清理、非法 `--mcp-role` 报错。
