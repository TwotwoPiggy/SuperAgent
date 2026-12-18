# 🏛️ 三省六部总纲看板 — Worker 跨端 Hooks 双层同步与上下文防膨胀增强

> **阶段**：`DONE` | **目标项目**：`universal-superagent` | **业务档案**：`BIZ-20261206-01`

## 1. 原子需求清单 (ALIGN 定稿)
- `[REQ-01]` 双层全局继承白名单（Workspace Allowlist）：支持全局 `settings.customizations` 与项目级 `.superagent/customizations.json`（兼容 `.superagent/policy.json#customizations`）配置 `allowGlobalRules/Skills/McpServers/Hooks`（支持 `*` 通配）；未设默认全继承，设 `[]` 全屏蔽 User 级全局项且不伤 Project 级本地项，与 `disabled*` 并存时黑名单优先（Deny Wins）
- `[REQ-02]` Worktree 未跟踪配置同步：扩展 `syncUntrackedProjectCustomizations` 镜像 `.superagent/customizations.json`、`.superagent/hooks.json`、`.agents/hooks.json`、`.agent/hooks.json`、`.claude/settings.local.json` 并写入 `info/exclude`，防软链逃逸
- `[REQ-03]` 跨 Harness 双层 Hooks 解析器（`hooks-loader.ts`）：按 `Global -> Project` 同名覆盖合并 `.superagent/hooks.json`、Antigravity `hooks.json` 与 Claude `settings(.local).json#hooks`，纳入 `computeCacheFingerprint` 指纹、`readResource` 与 Web 面板/CLI 可观测输出
- `[REQ-04]` Worker 进程外零 Token Hook 执行引擎（`HookRunner`）：跨平台净环境（`scrubChildEnvironment`）+ 超时强杀进程树运行 `PreToolUse` / `PostToolUse` / `Stop`（`SessionStart` 默认关闭，显式开启限 `2 KiB`）；退出码 `0` 无指令时 `0 Token` 静默放行，仅拦截（`deny` / `exit 2`）、覆写、非 `0` 报错（`<=1000` 字符）或 `Stop` `continue`（限 3 次防死循环）时注入上下文
- `[REQ-05]` Router 派单级能力范围契约：扩展 `Execution`、`AssessmentOutcome` 与 `superagent_route` 支持可选 `focus_paths`、`allow_skills`、`allow_mcp`，旧版持久化 Ticket 100% 兼容读取
- `[REQ-06]` 目录按需裁剪、元工具瘦身与 `globs` 预展开：按派单过滤后若可用 Skills 或 MCP 数为 `0`，自动从 `OpenAICompatRunner` 移除 `activate_skill` / `mcp_list_tools` / `mcp_call_tool` Schema；结合 `focus_paths` 与工单标题/正文自动提取路径特征，预展开命中的条件规则 `globs`（受 `24 KiB` 预算与 SHA-256 去重约束）
- `[REQ-07]` 全链路自动化验证：补齐双层白名单、Worktree 同步、三源 Hooks 零 Token 闭环、派单裁剪与 `globs` 预展开单测及集成测试，`pnpm check` 100% 绿灯

## 2. 边界铁律
- `[RULE-01]` 向后兼容与 Deny-Wins：未配置 `allowGlobal*` 时保持全量继承；黑名单始终优先于白名单；白名单仅过滤 `global` 作用域，绝不剔除 `project` 本地定制项
- `[RULE-02]` 零 Token 静默与净环境：Hook 子进程强制剥离宿主敏感环境变量并设超时强杀；正常成功放行时 LLM 上下文 `0 Token` 增量，错误/拦截摘要硬限 `<= 1000` 字符，`SessionStart` 默认不开启（开启时硬限 `2 KiB`）
- `[RULE-03]` 确定性裁剪零盲删：未显式指定 `allow_skills`/`allow_mcp` 时不做关键词黑盒盲删；归零时必须同步卸载对应元工具 Schema；预展开 `globs` 规则严格遵守 `24 KiB` 预算
- `[RULE-04]` 安全门禁与防死循环：Hook `overwrite` 严禁绕过只读阶段（`review`/`verify`）与 `ExternalWriteGuardrail`；`Stop` Hook 单工单单轮最多连续 `continue` 3 次

## 3. 执行任务队列与依赖拓扑 (PLAN)
- [x] [TASK-01]: （🟡 顺序底座 · `@superagent/core`）实现双层白名单合并、三源 `hooks-loader.ts`、派单契约与 `globs` 路径预展开引擎 `[REQ-01]` `[REQ-03]` `[REQ-05]` `[REQ-06]`
- [x] [TASK-02]: （🟢 独立模块 · `@superagent/executor`）扩展 Worktree 未跟踪配置同步与跨平台零 Token `HookRunner` 执行器 `[REQ-02]` `[REQ-04]`
- [x] [TASK-03]: （🔴 强联动 · `@superagent/executor` + `@superagent/daemon`）打通 `OpenAICompatRunner` Hook 闭环、元工具动态瘦身与 `superagent_route` 路由裁剪 `[REQ-04]` `[REQ-05]` `[REQ-06]`
- [x] [TASK-04]: （🟡 收尾门禁 · `@superagent/panel` + `@superagent/cli` + 测试矩阵）补齐面板/CLI 可观测展示、全链路单测/集成测试并通过 `pnpm check` `[REQ-03]` `[REQ-07]`

## 4. 四要素 UAT 验收清单
- [x] `[UAT-01]` (溯源: REQ-01, REQ-02) 项目配置 `.superagent/customizations.json` 设置 `allowGlobalSkills: ["zhifangsi*"]` 时，自动同步至隔离 Worktree，屏蔽其余全局技能但完整保留项目本地技能，且 `disabledSkills` 黑名单优先生效
- [x] `[UAT-02]` (溯源: REQ-03, REQ-04) 同时存在全局/项目级 Antigravity `hooks.json` 与 Claude `settings.local.json#hooks` 时正确合并；`PostToolUse` 退出码 `0` 时 LLM 消息 `0 Token` 增长，退出码非 `0` 或 `PreToolUse` `deny`/`exit 2` 时精准阻断/注入精简诊断，`Stop` `continue` 超 3 次自动熔断
- [x] `[UAT-03]` (溯源: REQ-05, REQ-06) `superagent_route` 传入 `allow_skills: []`、`allow_mcp: []` 及含路径的任务描述时，Worker 请求 `tools` 数组自动卸除 `activate_skill` 与 `mcp_*` 元工具，且命中路径 `globs` 的条件规则自动内联正文（续跑轮次 `0 byte` 去重）
- [x] `[UAT-04]` (溯源: REQ-03, REQ-07) Web 管控面板与 `superagent_customizations` 正确呈现双层 Hooks 与白名单配置，全库 `pnpm check`（类型检查 + 构建 + 全量测试）100% 绿灯
