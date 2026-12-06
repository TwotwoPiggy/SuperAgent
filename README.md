# Universal Super Agent (`universal-superagent`)

基于 DeepSeek Harness 论文[《Super-agent 设计探索：迈向更自主的 Agent 系统》](file:///D:/Computers/AIDevelop/Agents/SuperAgent/Super-agent%20设计探索：迈向更自主的%20Agent%20系统.md) 与开源原型 [dsh-superagent-prototype](file:///D:/Computers/AIDevelop/Agents/SuperAgent/dsh-superagent-prototype) 构建的**跨平台（Windows / POSIX）、跨宿主（Antigravity / DSH / Qoder / VS Code Copilot）**自主研发智能体系统。

> 🤖 **让 AI Agent 帮你一键安装并配置**：直接在当前仓库对你的编码助手（Antigravity / Copilot / Qoder / DSH）说：  
> **“请阅读 [SETUP.md](./SETUP.md)，一步步帮我完成 Universal Super Agent 的安装与配置。”**  
> [SETUP.md](./SETUP.md) 提供了完整的环境探测、交互确认、非阻塞后台启动、HTTP Management API 配置 Schema 与验收清单。

---

## 核心特性

1. **一核四端、跨信道连续（Continuous）**：
   - 去 Cordis 化的纯 TypeScript 领域引擎（`@superagent/core`）+ Node `node:sqlite` WAL 持久化 + JSONL 持久化执行轨迹（`FileTranscriptStore`）。
   - 无论通过 Antigravity、DSH、Qoder、VS Code Copilot 还是 GitHub/飞书接入，共享同一份 `Trigger`、`Thread`、`Ticket`、`Mandate`、`Outbox` 与 `IDE Outbox`。
2. **Router + Worker 硬性角色解耦与 M:N 订阅直通（Efficient）**：
   - **Router** 专司评估、批量决策（Batching）与对外交付（IM 硬限 `<= 100` 词），支持按角色裁剪 MCP 工具（`superagent mcp --role router|worker`）与 DSH 运行时工具拦截守卫；
   - **Worker** 拥有隔离 `git worktree`、受限作用域与独立执行环境，同一 Thread 后续人类追问直通 Worker（Passthrough）。
3. **两级过滤、投机执行、全双工异步 ReAct 与低 Token 链式按需召回（Proactive, Full-Duplex & Token-Efficient）**：
   - Fast Path 确定性过滤（`SourceScope` + `Admission Table` + 路径忽略规则）+ Slow Path 语义规则评估（`off` / `observe` / `auto`）；
   - 前台命令超 **5 秒**自动转后台 `Job`（Windows `taskkill /T /F` 与 POSIX 进程组清理）；后台等待期间采用**纯事件驱动挂起（零空转 LLM 轮询）**，仅在后台 Job 完成或新人类追问/Router 备注到达时唤醒（支持 `untilQuiet` 与懒续跑）；无价值投机任务调用 `dropped` 静默关闭；
   - 同步命令输出执行 **Inline & Spill 头尾截断**（单流默认 `4000` 字符：保留头部 1000 + 尾部 3000 报错堆栈，全量日志落盘）并内联返回 **Chain-of-Recall** 指针 `read: "job/<id>"`，支持通过 `superagent_read("job/<id>", offset, limit)`（含 Worker 作用域隔离与 BYOM 透传）、`ticket/<id>/jobs` 及 `job_output(offset, limit)` 按需分页召回。
4. **混合三模执行与 BYOM 端云存算分离（Hybrid & Persistent）**：
   - **Native IDE Mode**：各 IDE 原生 Subagent 认领执行（`superagent_worker_claim` + `superagent_worker_inputs` 真实已读确认 + 单阶段 `submit_gate_result` 终态契约）；
   - **Headless Mode**：内置完整工具集 `OpenAICompatRunner`（默认自动装配 `implement -> review -> verify` 三阶段确定性旁路门禁流水线，支持 `rework` 自动打回与漏调终态单次追问重试）或 `dsh --profile headless`；
   - **Remote BYOM Mode**：支持 `runner_mode="remote-byom"` 真实派发到端侧纯出站无状态节点（`superagent node`），采用 **HTTPS 长轮询 + 单条 WebSocket 控制流（`wake_poll` / `kill_job`）** 双通道协议、`.state-* -> state.json` 原子会话续签、宿主机私有 Git 裸仓库对象缓存与任务级临时 `HOME` CLI 认证借用（SHA-256 CAS 刷新写回）。
5. **内松外紧的生产级安全铁笼、零接触凭据与企业 IM 可靠交互（Production Guardrails）**：
   - **越界写三档裁决（`ExternalWriteGuardrail`）**：Worktree 内读写/测试/`git commit` 零打扰直通（`realpathSync` 防软链/Junction 逃逸）；命中 10 类外部写命令（`git push`、`gh` 写操作、`curl` 写请求、`npm publish`、`kubectl apply` 等）自动进入「0-Token Fast Path → 60s 独立审查模型 Fail-Closed → 发起人专属确认卡」；
   - **零接触凭据与按发言人实时鉴权**：子进程统一剥离宿主 API Key / `SSH_AUTH_SOCK`，按工单生命周期启动本机一次性精确 `https` 域名 `GIT_ASKPASS` 内存凭据中继（防 HTTP 降级与钓鱼域名），群聊共享 Thread 每轮按当前发言人实时重查写权限；
   - **进程级无输出卡死看门狗（`ProcWatch`）与防损裁剪**：保留 5s 转后台 Job 全双工体验，叠加 `\r` 百分比进度行折叠、`stallTimeoutMs` 无输出强杀进程树与禁盲目重试；结构化列表工具输出采用 48 KiB 二分完整条目裁剪 + `fields`/`ids` 投影与目录上下文 `SHA-256` 去重注入；
   - **IM `reply_unknown` 三态投递机与两级澄清**：飞书持久化 `--uuid` 55m 幂等窗重试，无幂等渠道网络超时立即收敛为 `reply_unknown` 防刷屏轰炸；群聊支持发起人专属冻结草稿确认卡与「引用/`Q1:` 正则 → `>=0.75` 轻量分类」两级澄清。
6. **外部 Watchdog 分级自愈、外科手术式 RSI 进化与全功能 Web 管控台**：
   - 外部 **Watchdog**（`superagent watchdog --auto-heal off|safe|full --auto-restart --semantic-cooldown 900`）监测健康码（`0/1/2/3`）、卡死工单/评估、离线 BYOM 节点、滞留 Outbox（含 `reply_unknown` 告警）；
   - **外科手术式 RSI 与拔网线历史回放**：内置 INV/DOM 改进器提示构建、`CandidateReview` 逐字摘录核验、`StaticCheck` 防缩水（`>2/3`）与占位符防丢失拦截、50% 金丝雀灰度（`PromptCanaryManager`）一键回滚，以及零外部副作用的上游播种局部回放沙箱（`runUnpluggedEvolutionReplay`）；
   - Web 管控面板支持自动刷新、待审批候选直批、越界写人工放行/拒绝、Outbox `reply_unknown` 人工核销/升代重发、Prompt 金丝雀灰度启停与晋升/回滚、事件源热重载与 BYOM 节点管理。
7. **可选生态桥接（Three-Piece Suite Bridges，可选安装）**：
   - 自动探测并按项目软耦合注入 `zhifangsi`（代码库战略舆图）、`yongle-dadian`（经验召回/复盘）与 `sansheng-liubu`（研发门禁）；**均为可选组件，未安装时自动静默跳过，不影响核心功能使用**。

---

## 工程结构

- `packages/core`：纯 TS 领域引擎、Policy/Admission、SQLite Store、Effects、Prompts、Chain-of-Recall 资源投影与生态桥接检测
- `packages/sources`：GitHub（支持多工作区仓库独立游标）、Feishu（100 词硬限）、IDE Chat (`ide-chat` 入站 + 出站队列)、本地 Git/文件监听 (`local-git`，自动继承已注册工作区) 与 Cron (`cron`)
- `packages/executor`：跨平台命令垫片、Worktree、5s 异步 Job、持久化 Transcript、全双工 `LiveWorkerSession`、`OpenAICompatRunner`、`DshCliRunner`、`NativeIdeBridge` 与完整 BYOM Broker / Edge Node 客户端
- `packages/panel`：零依赖 XSS 安全 Web 管控面板（中英文切换、自动刷新、概览与待审批、工单/轨迹/Job、事件/Outbox、策略/桥接、提示词版本回滚、热重载事件源与 BYOM、Watchdog 分级巡检）
- `packages/watchdog`：外部 Watchdog Control Loop（健康码 `0/1/2/3`、全维度异常探测、Transcript 语义巡检与 `off/safe/full` 分级自愈）
- `packages/daemon`：核心宿主运行时、双模 Assessor、事件源热重载、Loopback/Token HTTP API（默认 `127.0.0.1:3088`）与角色裁剪 JSON-RPC 2.0 MCP Server
- `packages/adapter-dsh`：DeepSeek Harness (`dsh`) 原生 Cordis 插件（含角色工具裁剪与 `Router` 工具拦截守卫）
- `packages/adapters-ide`：Antigravity / VS Code Copilot / Qoder / DSH 一键安装与同步器
- `packages/cli`：统一 CLI (`superagent`)，含 `start`、`stop`、`status`、`panel`、`doctor`、`mcp`、`watchdog`、`node`、`install`、`bridges`

---

## 环境要求与可选组件

### 必选依赖

- **Node.js `>= 22.19.0`**（需支持内置 `node:sqlite`）
- **Git**（用于隔离 `git worktree` 执行）
- **pnpm**（推荐 `pnpm@10.x`）

### 可选外部 CLI（按需自行安装）

- `gh`（GitHub CLI）：仅在启用 GitHub 事件源时需要。
- `lark-cli`：仅在启用飞书事件源时需要。
- `dsh`（DeepSeek Harness）：仅在使用 DSH 宿主或 `dsh --profile headless` 执行器时需要。

### 可选环境变量（按需配置）

仅使用 IDE 原生 **Native Mode** 时无需配置 API Key；如需开启 **Headless 自动执行**、**Slow Path 语义评估** 或 **Watchdog 语义巡检**，可设置以下环境变量（模型项也可在 Web 面板中在线配置）：

- `SUPERAGENT_LLM_API_KEY`（或复用 `DEEPSEEK_API_KEY` / `OPENAI_API_KEY`）
- `SUPERAGENT_LLM_BASE_URL`（默认 `https://api.deepseek.com/v1`）
- `SUPERAGENT_LLM_MODEL`（默认 `deepseek-chat`）
- `SUPERAGENT_STATE_DIR`（SQLite 与状态目录，默认 `~/.superagent/state`）
- `SUPERAGENT_BYOM_TOKEN`（可选，跨机 BYOM 节点认证令牌）

### 可选生态三件套桥接（可选安装，非强依赖）

`universal-superagent` 支持与以下三套独立工具软耦合联动，**它们均不是必需依赖——未安装时自动跳过，完全不影响 Super Agent 自身运行**。本仓库不打包也不自动安装它们，如需使用可按下方步骤自行（或交由 AI Agent）单独安装：

| 生态组件 | 是否必装 | 自动探测依据（满足其一即生效） | 启用后的作用 |
| :--- | :---: | :--- | :--- |
| **兵部职方司 (`zhifangsi`)** | 可选 | 项目根目录 `CODEBASE_MAP.md` 或 `~/.gemini/antigravity/skills/zhifangsi/SKILL.md` | 引导 Worker 跨模块改动前核对架构舆图与不变量守则 |
| **永乐大典 (`yongle-dadian`)** | 可选 | `YONGLE_HOME` / `<workspace>/.planning/yongle` / `~/.yongle_knowledge` / `yongle` MCP 配置 / 多宿主 Skills 目录 | 原生 `superagent_read("yongle/...")` 分页召回（含 BYOM 透传）、命令报错毫秒级纯 FTS 去重 `[yongle hint]`、曲折 `ready` 工单自动沉淀 `.draft.md` 与面板一键转正 |
| **三省六部 (`sansheng-liubu`)** | 可选 | 项目 `.sansheng/TASK.md` 或 `~/.gemini/antigravity/skills/sansheng-liubu/SKILL.md` | 引导 Worker 在大型多任务工单中对齐研发门禁与看板 |

#### 可选快速安装步骤（按需挑选，无需全装）

1. **安装兵部职方司（`zhifangsi`）**（仓库：<https://github.com/TwotwoPiggy/zhifangsi>）
   ```powershell
   # NPM 全局安装（或改用 Git 源：npm install -g git+https://github.com/TwotwoPiggy/zhifangsi.git）
   npm install -g zhifangsi

   # 按需注入目标宿主 Skills 与 MCP 工具（免全局安装也可直接运行 npx zhifangsi --antigravity）
   zhifangsi install --antigravity   # Antigravity 全局
   zhifangsi install --copilot       # VS Code Copilot 全局
   zhifangsi install --qoder         # 当前项目 Qoder

   # （可选）在目标项目根目录生成架构舆图 CODEBASE_MAP.md 与 wiki/
   zhifangsi init
   ```

2. **安装永乐大典（`yongle-dadian`）**（仓库：<https://github.com/TwotwoPiggy/Yongle-Dadian>）
   ```powershell
   # 通过 npx 一键注入目标宿主（按需选择）
   npx yongle-dadian --global --antigravity   # Antigravity 全局
   npx yongle-dadian --global --copilot       # VS Code Copilot 全局（项目级用 --local --copilot）
   npx yongle-dadian --global --qoder         # Qoder 全局

   # 备选：源码克隆安装
   # git clone https://github.com/TwotwoPiggy/Yongle-Dadian.git && cd Yongle-Dadian && npm install && npm link
   # yongle-dadian --global --antigravity
   ```

3. **安装三省六部（`sansheng-liubu`）**（仓库：<https://github.com/TwotwoPiggy/sansheng-liubu>）
   ```powershell
   # NPM 全局安装（或改用 Git 源：npm install -g git+https://github.com/TwotwoPiggy/sansheng-liubu.git）
   npm install -g sansheng-liubu

   # 同步全局多运行时 Skills（Antigravity / Copilot / Cursor / Trae 等，不改动当前目录）
   sansheng update --skip-npm

   # （可选）配置 VS Code Copilot 全局套件 / 或进入目标业务项目根目录初始化 .sansheng/TASK.md
   sansheng copilot setup --global-only
   # sansheng init

   # （可选）若使用 DSH 宿主，可直接安装为 DSH 插件：
   # dsh plugin add sansheng-liubu
   ```

#### 验证探测与开关控制

安装完成后重载 IDE，可在 Web 管控面板的「策略 / 桥接」中随时单独开关，或运行以下命令确认探测结果（对应项出现 `"detected": true` 即表示桥接就绪）：

```powershell
node packages/cli/bin/superagent.js bridges --workspace <项目路径>
```

---

## 快速上手

### 1. 构建、类型检查与全量测试

```powershell
pnpm install
pnpm check   # 运行 tsc -b 类型检查、各包 build、vitest 全部测试
```

> 可选：如需在任意目录直接执行 `superagent` 命令，可在 `packages/cli` 下运行 `pnpm link --global`（不 link 也不影响各 IDE 接入，安装器会自动写入绝对路径）。

### 2. 环境自检（Doctor）

```powershell
node packages/cli/bin/superagent.js doctor --workspace <项目路径>
```

### 3. 启动共享守护进程与 Web 管控面板（单 Daemon 多项目路由）

```powershell
# 托管一个或多个项目，可选 --daemon 后台常驻、--byom-token 支持跨机 BYOM 节点认证
node packages/cli/bin/superagent.js start --port 3088 --workspace <项目A路径> --workspace <项目B路径>
```
浏览器打开 `http://127.0.0.1:3088` 即可进入 Web 管控面板。

### 4. 一键接入四端（Antigravity / Copilot / Qoder / DSH）

**Super Agent 本体与守护进程全局只需安装并运行一份**。不同 IDE 的接入配置文件作用域如下：

| 目标端 | 安装作用域 | 写入内容说明 |
| :--- | :--- | :--- |
| `antigravity` | 全局（安装一次，多项目通用） | 写入 `~/.gemini/antigravity/skills/` 技能与全局 `mcp_config.json`、懒加载工具 Schema（按需加载） |
| `dsh` | 全局 DSH Profile | 在 `~/.dsh/profiles/superagent/` 写入 `cordis.patch.yml` 与 `package.json` |
| `copilot` | 按 `--workspace` 写入每个项目 | 在目标项目写入 `.vscode/mcp.json`（默认 `--mcp-role split`：Router 挂载 `superagent --role router`，Worker 挂载 `superagent-worker --role worker`）、带精确 `tools:` 白名单的 `.github/agents/*.agent.md`、`.github/copilot-instructions.md` 与 Prompt |
| `qoder` | 按 `--workspace` 写入每个项目 | 在目标项目写入 `.qoder/rules/` 与 `.mcp.json`（默认 `--role router` 裁剪 Worker Schema；需 Native IDE Worker 时可传 `--mcp-role all`） |

```powershell
# 预览将要写入各端的配置与技能文件（--dry-run，不会修改磁盘）
node packages/cli/bin/superagent.js install all --workspace <项目A路径> --workspace <项目B路径> --dry-run

# 执行写入（也可将 all 替换为 antigravity / copilot / qoder / dsh，或加 --mcp-role split|router|worker|all）
node packages/cli/bin/superagent.js install all --workspace <项目A路径> --workspace <项目B路径>

# 如需以严格角色裁剪启动 MCP Server（例如只给 Router 或 Worker）
node packages/cli/bin/superagent.js mcp --role router --url http://127.0.0.1:3088
```

> 安装完成后请重载或重启对应 IDE，使新写入的 MCP 配置与 Skills/Rules 生效。

### 5. 运行外部 Watchdog 自愈环与端侧 BYOM 节点

```powershell
# 单次健康与安全自愈巡检（默认 900s 语义冷却，自动落盘 <stateDir>/watchdog-cooldown.json；设 0 可禁用冷却）
node packages/cli/bin/superagent.js watchdog --once --auto-heal safe --semantic-cooldown 900 --url http://127.0.0.1:3088

# 持续守护巡检（支持故障自动拉起 Daemon 与语义热更新）
node packages/cli/bin/superagent.js watchdog --interval 120 --semantic-cooldown 900 --auto-heal full --auto-restart --url http://127.0.0.1:3088

# 启动端侧 BYOM 无状态执行节点
node packages/cli/bin/superagent.js node --server http://127.0.0.1:3088 --node-id dev-pc --workspace <本机工作目录>
```

---

## Token 成本控制与链式按需加载

Super Agent 通过多会话隔离换取并发效率，系统内置了多层工程化机制防止无效 Token 消耗：

1. **命令输出 Inline & Spill + Chain-of-Recall 按需分页**：
   - `run_command` / `superagent_job_start` 同步完成时，单流（`stdout` / `stderr`）默认上限 `4000` 字符（保留头部 `1000` + 省略标记 + 尾部 `3000` 堆栈），避免大日志在多轮 ReAct 中反复 Prefill；
   - 全量输出始终落盘，返回中附带 `read: "job/<jobId>"` 指针；Router 或对应 Ticket 的 Worker 可随时通过 `superagent_read("job/<jobId>", offset, limit)`、`superagent_read("ticket/<id>/jobs")` 或 `job_output(job_id, offset, limit)` 按需分页召回（Local 与 BYOM 节点均支持）。
2. **后台 Job 零空转唤醒**：
   - `OpenAICompatRunner` 在等待耗时后台 Job 完成期间纯代码挂起，不再周期性注入伪造系统消息唤醒 LLM，等待阶段额外 LLM 调用为 `0`。
3. **Watchdog 稳定异常指纹冷却**：
   - Watchdog 基于结构化字段（`kind`/`severity`/`ticketId`/`threadKey`/`component`，忽略动态时长文案）计算异常指纹；同一异常组合在冷却窗口（默认 `900s`，`--semantic-cooldown` 可调）内跳过重复 LLM 语义分析，且持久化至 `<stateDir>/watchdog-cooldown.json`，异常变化或恢复后自动重置。
4. **MCP 紧凑载荷与角色裁剪**：
   - MCP 工具返回采用紧凑单行 JSON（保留 `structuredContent` 协议兼容），减少缩进与换行冗余；
   - 安装器默认对 Copilot 采用 `split`（Router/Worker 独立挂载 + 双方显式 `tools:` 白名单）、对 Qoder 采用 `--role router`（23 → 14 工具），Antigravity 使用按需懒加载 Schema。
5. **模型按角色拆分建议**：
   - 建议在面板或 `/api/settings/eval` 中为 `eval.model` 与 Watchdog 配置轻量低价模型，仅在 `executor.model` 中使用强推理模型；无需主动后台观察时可将 `eval.mode` 设为 `off`。
