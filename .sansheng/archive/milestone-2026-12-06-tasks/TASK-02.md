# TASK-02：Worktree 未跟踪配置同步与跨平台零 Token `HookRunner`

- **模块分类**：🟢 独立模块（`@superagent/executor`）
- **绑定需求**：`[REQ-02]` `[REQ-04]`
- **遵守红线**：`[RULE-02]` `[RULE-04]`

## 改动清单与技术契约
1. **`packages/executor/src/worktree.ts`**：
   - 扩展 `UNTRACKED_CUSTOMIZATION_FILES` 纳入 `.superagent/customizations.json`、`.superagent/hooks.json`、`.agents/hooks.json`、`.agent/hooks.json`、`.claude/settings.local.json`（及 `.claude/settings.json` 若未跟踪），确保复制到隔离 Worktree 时校验不越界（拒绝软链逃逸）并登记 Git `info/exclude`。
2. **`packages/executor/src/hook-runner.ts`（新建）**：
   - 实现 `HookRunner` 类，支持运行 `SessionStart`、`PreToolUse`、`PostToolUse`、`Stop` 事件：
     - **跨平台执行与安全**：Windows 使用 `cmd.exe /d /s /c`、POSIX 使用 `sh -c`，`cwd` 设为 Hook 所在配置根目录（并通过 payload `cwd` 传入 Worker 工作目录），使用 `scrubChildEnvironment` 剥离宿主密钥，注入 `PLUGIN_ROOT`（若来自插件），超时（默认 `30s`，尊重 handler `timeout`）调用 `killProcessTree` 强杀进程树；
     - **零 Token 静默契约**：
       - `PreToolUse`：解析 stdout JSON（`decision: "allow" | "deny" | "ask" | "force_ask"`、`reason`、`overwrite`）及 Claude 退出码 `2`（视为 `deny`，取 stderr/reason 截断至 `<= 1000` 字符）；`ask`/`force_ask` 在后台无人值守下转为带原因的受控拦截或交由上层决策；退出码 `0` 且无 `overwrite`/`deny` 时完全静默；
       - `PostToolUse`：退出码 `0` 且无 `overwriteResult` 时返回空效果（`0 Token`）；若返回 `overwriteResult` 则按规则替换/附加（截断保护），若退出码非 `0` 则提取精简 `stderr || stdout`（`<= 1000` 字符）作为 `diagnostic` 附加至工具返回结果驱动模型自愈；
       - `Stop`：传入 `executionNum`、`terminationReason`、`continuationActive`；若返回 `decision: "continue"` 且单轮连续续跑次数 `< 3`（硬上限防死循环），返回续跑系统提示；
       - `SessionStart`：仅当 `enableSessionStartHooks === true` 时运行，聚合 `injectSteps` 文本并硬限 `2048` 字节截断。
