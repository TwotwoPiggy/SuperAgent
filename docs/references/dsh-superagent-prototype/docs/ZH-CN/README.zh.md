# dsh-superagent 中文文档导航

本目录提供 `dsh-superagent` 官方设计、运维与架构文档（`000` ~ `008`）的完整中文版。请按编号顺序依次阅读，每一篇文档均仅依赖前序文档已引入的概念：

| 编号 | 中文版文档 | 英文原版文档 | 核心内容 |
| --- | --- | --- | --- |
| `000` | [000-philosophy.zh.md](000-philosophy.zh.md) | [000-philosophy.md](../000-philosophy.md) | **设计理念**：以“消耗最少人类注意力、交付最高价值”为核心的智能体行为准则、极简系统设计与运维者责任 |
| `001` | [001-domain.zh.md](001-domain.zh.md) | [001-domain.md](../001-domain.md) | **领域模型**：Source、Trigger、Thread、Eval、Mandate、Ticket、Assignment、Subscription 等核心概念、被否决的设计及中英术语对照表 |
| `002` | [002-authorization.zh.md](002-authorization.zh.md) | [002-authorization.md](../002-authorization.md) | **权限与准入**：Trigger 的两条路径（Eval 与 Subscription）、明确/推断强度、准入表（Admission Table）、接单模式（`off` / `observe` / `auto`）与工单恢复校验 |
| `003` | [003-execution.zh.md](003-execution.zh.md) | [003-execution.md](../003-execution.md) | **执行与恢复**：工单阶段（Stage）判定表、Executor 与后台任务/槽位管理、并发控制、自动合并、Pull Request 生命周期及故障自愈机制 |
| `004` | [004-prompts.zh.md](004-prompts.zh.md) | [004-prompts.md](../004-prompts.md) | **提示词机制**：团队可编辑段落、内置提示词片段覆盖、系统提示词组装顺序与约束优先级、内置行为原则及版本管理 |
| `005` | [005-panel.zh.md](005-panel.zh.md) | [005-panel.md](../005-panel.md) | **管控面板**：Web 面板回答的三个核心问题、六大标签页（Overview / Source / Trigger / Eval / Execution / Settings）、全局搜索与 UI 设计原则 |
| `006` | [006-deployment.zh.md](006-deployment.zh.md) | [006-deployment.md](../006-deployment.md) | **部署与运维**：专用 Profile 与账号配置（GitHub / 飞书）、安装与启动脚本、每小时外部 Watchdog 巡检、管理 API、升级与故障排查表 |
| `007` | [007-architecture.zh.md](007-architecture.zh.md) | [007-architecture.md](../007-architecture.md) | **实现架构**：Runtime、Engine 五大内部组件、Model、Policy、Store、Effects、Sources、DshExecutor、全量模块与测试文件索引表、SQLite 表结构及模型工具接口 |
| `008` | [008-cookbook.zh.md](008-cookbook.zh.md) | [008-cookbook.md](../008-cookbook.md) | **扩展开发实战指南**：从零实现并注册一个新的 Source 插件（以 `webhook` 为例的 11 步完整代码与测试教程） |
