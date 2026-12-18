# 🏛️ 三省六部总纲看板 — 借鉴 agy-fast 的全栈执行效率与上下文降本升级

> **阶段**：`DONE` | **目标项目**：`universal-superagent` | **业务档案**：`BIZ-20261208-01` | **执行模型**：`flash` 子代理

## 1. 原子需求清单 (ALIGN 定稿)
- `[REQ-01]` 高信噪比终端/工具输出过滤与参数容错底座：实现 `stripAnsi`、`normalizeTerminalOutput`（处理 `\r` 与 `\x1b[2K`/`\x1b[0K` 进度擦除帧）、`filterHighSignalLogLines`、`computeWaterFillBudgets` 注水字节重分配、UTF-8 码点安全首尾截断 `truncateHeadTailWithByteNotice`，以及兼容字符串化 JSON 数组的 `parseMaybeJsonArray` + 1 行修复示例
- `[REQ-02]` 四大批处理工具原语与双端（Local + Remote BYOM）原生下沉：在 `@superagent/executor` 实现 `batch_search`（最多 20 查询，`rg` 优先 + 纯 Node 回退 + 白名单只读 `git`）、`quick_outline`（最多 40 文件多语言启发式大纲）、`apply_edits`（最多 50 文件内存预校验/`bestEffort`/`+-50` 行漂移恢复/BOM&CRLF保持/内联 `verify`）、`run_checks`（`1..8` 并发池 + `compact` 1 行 PASS 折叠 + Windows PowerShell 冗余包装解包），同步下沉至 `WorkerExecutionBackend` 与 `ByomOp`（旧版 BYOM 节点自动优雅降级），保留单次轻量工具混合兼容
- `[REQ-03]` `<50ms` Worktree 冷启动快照：实现 `captureWorkspaceSnapshot`（`250ms` 硬熔断、加固非交互 `git` 参数、输出严格 `<= 1.5 KB`、含分支/脏状态/最近提交/脚本/2级骨架），冷启动注入 `HybridWorkerExecutor` 并按 SHA-256 `contentHash` 在同工单续跑时 0 字节去重
- `[REQ-04]` Prompt Cache 前缀稳定、Token/Cache 遥测与 RSI 成本感知闭环：`OpenAICompatRunner` 对外部 MCP `eagerDefs` 按 `(server, tool.name)` 确定性排序；兼容解析 OpenAI `cached_tokens` 与 DeepSeek `prompt_cache_hit_tokens` 落盘 `FileTranscriptStore`；实现 `BenchmarkReport` 等效 Token（`1 : 0.1 : 5`）聚合与 `PromptCanaryManager` 成本感知晋升判定（完成率不降且单单 `eq_tokens` 更优）
- `[REQ-05]` `agy-fast` 第四生态桥接与多端导引：`BridgesConfigSchema` 新增 `agyFast: true`，`detectEcosystemBridges` 自动探测 `agy-fast` 插件/MCP/CLI，向 Worker Prompt 与 Antigravity/Copilot/Qoder 模板注入精简批处理路由及 `>150k` 多模态委派防 TTFT 雪崩导引
- `[REQ-06]` MCP 协议容错、Web 面板效能看板与 CLI `benchmark` / `doctor` 升级：Daemon MCP `tools/call` 顶层数组参数自动反序列化纠偏；提供 `GET /api/benchmark`、Web 面板效能卡片/Canary 成本对比/`agy-fast` 开关、`superagent benchmark` CLI，以及 `superagent doctor` 的 `rg` 探针、`superagent mcp` 真实 JSON-RPC 握手冒烟与 `<stateDir>` 只读存储审计；全仓 `pnpm check` 100% 绿灯

## 2. 边界铁律 (门下省核定)
- `[RULE-01]` 安全门禁零绕过：只读阶段（`stageSpec.readOnly` / `forceReadOnlyTurn`）必须双重隐藏并拦截 `apply_edits`；所有批处理路径必须经 `safeWorkspacePath` 软链逃逸校验且拒绝写入 `.git/` 内部元数据；`apply_edits.verify` 与 `run_checks.commands` 必须逐条经 `ExternalWriteGuardrail` 与 `HookRunner` 校验
- `[RULE-02]` UTF-8 码点完整性与预算硬护栏：工作树快照硬上限 `<= 1.5 KB`（`250ms` 熔断），批处理输出硬上限 `<= 8.8 KB`；首尾截断严禁切碎多字节中文/Emoji 字符
- `[RULE-03]` 向后兼容与优雅降级：保留单文件轻量工具；远端旧版 BYOM 节点不支持新 `ByomOp` 时自动降级回退；`PromptCanaryState` 读取旧版 SQLite 记录缺省成本字段自动补 `0`；`doctor` 存储审计纯只读绝不删数据
- `[RULE-04]` 保护既有未提交工作树：严禁回滚或覆盖工作区内上一里程碑 `BIZ-20261206-01` 的已完成改动

## 3. 执行任务队列与依赖拓扑 (门下省 100% 覆盖放行)
- [x] [TASK-01]: （🟡 顺序底座 · `@superagent/core`）高信噪比输出过滤、参数容错、`agy-fast` 第四桥接、Benchmark 聚合与 RSI 成本感知模型 + 单测 `[REQ-01]` `[REQ-04]` `[REQ-05]`
- [x] [TASK-02]: （🔴 核心内核 · `@superagent/executor`）四大批处理工具原语、`<50ms` 启动快照、Local+BYOM 双端下沉、缓存前缀稳定与 Usage 遥测 + 单测 `[REQ-02]` `[REQ-03]` `[REQ-04]`
- [x] [TASK-03]: （🔴 协议与交互面 · `@superagent/daemon` + `@superagent/adapters-ide` + `@superagent/panel` + `@superagent/cli`）MCP 数组纠偏、`/api/benchmark`、IDE 模板、Web 面板效能视图与 `benchmark`/`doctor` CLI `[REQ-04]` `[REQ-05]` `[REQ-06]`
- [x] [TASK-04]: （🟡 收尾门禁 · `tests/integration` + 全仓门禁）端到端 Benchmark/Doctor/MCP 握手集成测试与 `pnpm check` 全绿对账 `[REQ-01..06]`

## 4. 四要素 UAT 验收清单
- [x] `[UAT-01]` (溯源: REQ-01, REQ-02, RULE-01) Worker 调用 `batch_search`/`quick_outline`/`apply_edits`/`run_checks` 在 Local 与 Remote BYOM 下单次往返完成批处理；只读阶段、`..`/软链越界、`.git/config` 写入均被精准阻断，`verify` 与 `run_checks` 触发 Guardrail 与 Hooks
- [x] `[UAT-02]` (溯源: REQ-01, REQ-03, RULE-02) Worker 首次启动自动携带 `<= 1.5 KB` Worktree 快照，同工单续跑哈希不变自动跳过；含 ANSI 擦除帧与中文/Emoji 的超长终端输出清洗后零乱码、PASS 检查折叠为 1 行
- [x] `[UAT-03]` (溯源: REQ-04, REQ-05, RULE-03) 外部乱序 MCP 工具经 `OpenAICompatRunner` 输出恒定字典序；OpenAI `cached_tokens` 与 DeepSeek `prompt_cache_hit_tokens` 均被采集并驱动 `BenchmarkReport` 与 `PromptCanaryManager.evaluateCanary()` 晋升建议；`agy-fast` 桥接探测正常
- [x] `[UAT-04]` (溯源: REQ-06, RULE-03) MCP 字符串化数组参数自动纠偏；Web 面板 `/api/benchmark`、`superagent benchmark` 与升级版 `superagent doctor`（含真实 `superagent mcp` JSON-RPC 握手与只读存储审计）运行正常，全仓 `pnpm check` 100% 绿灯
