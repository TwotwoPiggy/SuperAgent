# SETUP — Universal Super Agent 自动化安装与配置指引

> **人类用户**：无需手动逐条敲命令，直接在当前仓库打开你的 AI 编码助手（Antigravity / VS Code Copilot / Qoder / DSH 等），发送下面这句话即可：
>
> > 请阅读 `universal-superagent/SETUP.md`，一步步帮我完成 Universal Super Agent 的安装与配置。
>
> **AI Agent**：请严格按照下文 6 个阶段执行。先探测环境、再确认需求、后执行落盘与 API 配置，最后验收交付。

---

## 执行原则（Agent 必读）

1. **先探测，再提问，后执行**：先完成第 1 步静默探测；在拿到用户对计划的一次确认前，**不要**写入 IDE 配置、**不要**安装全局包、**不要**启动守护进程。
2. **低打扰、给默认推荐**：把需要用户拍板的事项压缩成一次清晰提问，并为每项标出推荐默认值；已有良好默认值的细节直接列在计划中，不必逐条盘问。
3. **秘钥红线**：**严禁**在对话中向用户索要明文 LLM API Key、GitHub Token、飞书 App Secret 或 BYOM Token。凡涉及登录授权或环境变量设置，统一列成“用户手动步骤”让用户自行在终端执行。
4. **绝不阻塞终端**：
   - 启动守护进程**必须**加 `--daemon` 后台分离启动，禁止直接运行前台阻塞的 `start`。
   - 若用户要求安装可选生态三件套，禁止在非交互终端执行会等待 stdin 的交互式命令（例如 `sansheng init`）。
5. **先预览再写入**：执行 `install` 写入宿主配置前，先运行 `--dry-run` 确认目标文件清单。
6. **单核多项目原则**：`universal-superagent` 代码与 Daemon 守护进程全局只需安装并运行**一份**；多个业务项目统一托管在同一个 Daemon 下，仅 Copilot / Qoder 需要按 `--workspace` 向各项目写入轻量入口配置。

---

## 第 1 步：静默环境探测（Probe）

在 `universal-superagent` 仓库根目录执行一次探测，结果留作内部判断依据（不必把整段原始日志丢给用户）：

### Windows (PowerShell)
```powershell
node -v; pnpm -v; git --version
if (-not (Test-Path .\packages\cli\dist\index.js)) { Write-Output "BUILD_REQUIRED=true" }
else { node .\packages\cli\bin\superagent.js doctor --workspace . }
```

### macOS / Linux (Bash)
```bash
node -v; pnpm -v; git --version
if [ ! -f ./packages/cli/dist/index.js ]; then echo "BUILD_REQUIRED=true";
else node ./packages/cli/bin/superagent.js doctor --workspace .; fi
```

### 探测结果解读
- **前置硬条件**：Node.js `>= 22.19.0`（含内置 `node:sqlite`）、`pnpm`、`git`。若缺失，将其列入安装计划的首项。
- **是否需要构建**：若 `BUILD_REQUIRED=true`（`packages/cli/dist/index.js` 不存在），在安装阶段先运行 `pnpm install && pnpm build` 后再运行 `doctor`。
- **已有守护进程**：若 `doctor` 返回 `daemon.reachable: true`，先执行 `GET http://127.0.0.1:3088/api/settings`（带请求头 `x-orchestrator-request: 1`）读取现有配置，向用户确认是增量调整还是保持现状。
- **可选 CLI 与三件套**：记录 `binaries`（`gh` / `lark-cli` / `dsh`）与 `installations.workspaces[0].bridges`（`zhifangsi` / `yongle` / `sansheng`），用于跳过不需要问的问题。

---

## 第 2 步：收集用户配置偏好（Questions）

向用户发送**一条简洁消息**，确认以下 5 项（已通过探测明确的项可直接跳过或给出预填）：

1. **目标宿主端**：要接入哪些 IDE / Harness？可选 `antigravity`、`copilot`、`qoder`、`dsh`、`all`。[推荐：仅选你日常使用的端，例如 `antigravity`]
2. **托管的工作区路径**：要交给 Super Agent 管理哪些本地项目目录（绝对路径，可填多个）？[推荐：当前需要托管的 1~2 个主力仓库路径]
3. **Worker 执行模式（`executor.mode`）**：
   - `native`：仅由 IDE 原生 Agent 认领执行（**无需 LLM API Key，最轻量**）
   - `hybrid`：IDE 优先，超时后自动回退 Headless 后台执行（需配置 LLM API Key）[推荐]
   - `headless` / `byom`：纯后台模型执行，或派发到端侧 BYOM 节点
4. **事件源（按需开启）**：
   - 仅 IDE 对话（`ide-chat`，默认内置、零额外配置）[推荐起步]
   - 本地 Git / 文件监听（`local-git`）或定时巡检（`cron`）
   - GitHub 仓库（需 `gh` CLI 已登录，提供 `owner/name`、Bot 登录名与允许发指令的 GitHub 用户名）
   - 飞书群 / 私信（需 `lark-cli` 已登录，提供群 `chat_id` 与允许发言的 `open_id`）
5. **可选生态三件套桥接**（`zhifangsi` 架构舆图 / `yongle-dadian` 经验库 / `sansheng-liubu` 研发门禁）：
   - 均为**可选组件**。若探测已就绪则默认保持启用；若未安装，询问是否顺手安装其中某几项。[推荐：暂不安装，后续按需开启]

### 良好默认值（无需逐条提问，直接写入第 3 步计划声明）
- Daemon 监听地址：`http://127.0.0.1:3088`
- 状态与 SQLite 数据目录：`~/.superagent/state`（可通过环境变量 `SUPERAGENT_STATE_DIR` 覆盖）
- 主动评估模式（`eval.mode`）：`observe`（只观察记录候选工单，不自动开干；跑顺后再切为 `auto`）
- 最大并发 Worker（`executor.maxWorkers`）：`3`，Worktree 分支前缀：`agent/`
- 生态三件套桥接开关（`bridges`）：`{ zhifangsi: true, yongle: true, sansheng: true }`（未安装的项会自动静默跳过）

---

## 第 3 步：呈现完整计划并等待确认（Plan）

收集完回答后，用一份简明清单汇报：
- 要执行的构建与安装命令（含目标宿主端和托管工作区列表）
- 需要用户自行在终端执行的步骤（若有：如设置 `SUPERAGENT_LLM_API_KEY`、`gh auth login`、`lark-cli` 登录）
- 将通过 Management API 写入的配置块摘要及默认值

**等待用户回复确认后，再进入第 4 步。**

---

## 第 4 步：执行安装与后台启动（Execute）

所有命令均在 `universal-superagent` 根目录运行。

### 4.1 构建产物（若第 1 步未构建）
```powershell
pnpm install
pnpm build
```
*(如需顺带验证代码健康，可运行 `pnpm check` 执行类型检查、构建与全量单元测试。)*

### 4.2 （按需）安装用户选定的可选生态三件套
仅当用户在第 2 步明确要求安装且探测为 `false` 时执行（**全部为非交互命令**）：

- **兵部职方司（`zhifangsi`）**：
  ```powershell
  npm install -g zhifangsi
  zhifangsi install --antigravity   # 按目标端替换为 --copilot / --qoder
  ```
- **永乐大典（`yongle-dadian`）**：
  ```powershell
  npx yongle-dadian --global --antigravity   # 按目标端替换为 --copilot / --qoder
  ```
- **三省六部（`sansheng-liubu`）**：
  ```powershell
  npm install -g sansheng-liubu
  sansheng update --skip-npm        # 非交互同步全局多运行时 Skills
  # 如接入 Copilot 全局套件：sansheng copilot setup --global-only
  ```
  > ⚠️ **禁止在 Agent 非交互终端中直接运行 `sansheng init`**，该命令内置交互式询问会阻塞终端。如需在某业务仓库初始化 `.sansheng/`，请在交付时提示用户自行在该仓库终端运行。

### 4.3 （按需）等待用户完成账号登录 / 秘钥设置
如果用户选择了 `hybrid`/`headless` 或 GitHub/飞书源，且当前环境未就绪，发一条消息给出精确命令并等待用户完成：

- **LLM API Key（以 PowerShell 当前用户持久化为例）**：
  ```powershell
  # OpenAI 兼容 / DeepSeek 默认（也可设置 DEEPSEEK_API_KEY 或 OPENAI_API_KEY）
  [Environment]::SetEnvironmentVariable("SUPERAGENT_LLM_API_KEY", "<你的API_KEY>", "User")
  # 如需自定义网关或模型（默认 https://api.deepseek.com/v1 与 deepseek-chat）：
  # [Environment]::SetEnvironmentVariable("SUPERAGENT_LLM_BASE_URL", "https://api.deepseek.com/v1", "User")
  # [Environment]::SetEnvironmentVariable("SUPERAGENT_LLM_MODEL", "deepseek-chat", "User")
  ```
  *(注意：Windows 写入 User 环境变量后，新启动的进程才会生效；如果是在当前已打开的终端会话里由 Agent 启动 Daemon，需提示用户在新终端重启 Daemon，或仅在面板中引用已生效的环境变量名。)*
- **GitHub CLI**：`gh auth login`，随后 Agent 用 `gh api user --jq .login` 校验。
- **飞书 CLI**：按 `lark-cli` 文档完成登录授权。

### 4.4 预览并写入宿主端配置
```powershell
# 1. 预览将要写入的文件（不落盘）
node packages/cli/bin/superagent.js install <target> --workspace <项目A绝对路径> --workspace <项目B绝对路径> --dry-run

# 2. 确认无误后正式写入（<target> 可为 antigravity / copilot / qoder / dsh / all）
node packages/cli/bin/superagent.js install <target> --workspace <项目A绝对路径> --workspace <项目B绝对路径>
```
> 若仅安装 `antigravity` 或 `dsh`，且暂不指定单仓库，也可直接执行 `install antigravity`。

### 4.5 后台启动共享守护进程（必须带 `--daemon`）
若探测显示 Daemon 尚未运行：
```powershell
node packages/cli/bin/superagent.js start --daemon --port 3088 --workspace <项目A绝对路径> --workspace <项目B绝对路径>
```
启动后等待 1~2 秒，确认守护进程健康就绪（退出码为 `0`）：
```powershell
node packages/cli/bin/superagent.js status --url http://127.0.0.1:3088
```

---

## 第 5 步：通过 Management API 写入配置（Configure）

不要让用户手动去网页里逐个点表单；Agent 应直接通过本地 HTTP Management API 完成所有配置写入。

### API 调用规则（严格遵守）
1. **必备请求头**：所有 `/api/*` 请求**必须携带** `x-orchestrator-request: 1`（否则会返回 `403 Forbidden`）。
2. **乐观锁写入流程**：
   - 先请求 `GET http://127.0.0.1:3088/api/settings`，取得当前 `{ settings, revisions }`；
   - 在现有 `settings[block]` 基础上合并修改（**注意：后端所有 Schema 均启用了 Zod `.strict()`，禁止传入未定义字段**）；
   - 发送 `PUT http://127.0.0.1:3088/api/settings/<block>`，Body 为：
     ```json
     { "revision": 0, "value": { "...": "..." } }
     ```
   - 若返回 `409 Conflict`，重新 `GET /api/settings` 获取最新 `revision` 后重试；若返回 `400`，按响应体中的 `issues` 修正字段。

### 推荐调用方式（跨平台 Node.js 一行脚本，避开 Shell 转义坑）
```powershell
node -e "
const base = 'http://127.0.0.1:3088';
const headers = { 'content-type': 'application/json', 'x-orchestrator-request': '1' };
const { settings, revisions } = await (await fetch(base + '/api/settings', { headers })).json();
const nextExecutor = { ...settings.executor, mode: 'native' };
const res = await fetch(base + '/api/settings/executor', {
  method: 'PUT',
  headers,
  body: JSON.stringify({ revision: revisions.executor, value: nextExecutor }),
});
console.log(res.status, await res.text());
"
```

### 各配置块精确 Schema 速查

#### 1. 动态注册 / 管理工作区（`POST /api/workspaces`）
不需要传 `revision`，直接新增、设为默认或移除：
```json
// 注册新工作区（path 必须为绝对路径）
{ "path": "D:\\Projects\\RepoA", "repository": "owner/repo-a", "default": true }

// 设为默认 / 移除工作区
{ "action": "default", "path": "D:\\Projects\\RepoA" }
{ "action": "remove",  "path": "D:\\Projects\\RepoA" }
```

#### 2. 执行器配置（`PUT /api/settings/executor`）
```json
{
  "mode": "hybrid",
  "runner": "auto",
  "model": {
    "provider": "openai-compat",
    "model": "deepseek-chat",
    "baseUrl": "https://api.deepseek.com/v1",
    "apiKeyEnv": "SUPERAGENT_LLM_API_KEY"
  },
  "maxWorkers": 3,
  "directory": "",
  "prepare": "",
  "blockedCommands": [],
  "worktreePrefix": "agent/",
  "nativeClaimTimeoutMs": 45000,
  "backgroundWaitMs": 600000,
  "byomFallbackLocal": false
}
```
- `mode`：`hybrid` | `headless` | `native` | `byom`
- `runner`：`auto` | `dsh-cli` | `openai-compat`
- `model`：若使用环境变量默认模型或纯 `native` 模式，可设为 `null`；自定义时 `apiKeyEnv` **只填环境变量名**，禁止填明文 Key。
- `directory`：空字符串表示默认 `<stateDir>/work`，填写时必须为绝对路径。

#### 3. 评估器配置（`PUT /api/settings/eval`）
```json
{
  "mode": "observe",
  "timeoutSeconds": 120,
  "model": null,
  "autoAssessHeadless": true
}
```
- `mode`：`off`（关闭主动评估）| `observe`（仅记录候选，推荐起步）| `auto`（自动放行投机工单）

#### 4. 生态三件套桥接开关（`PUT /api/settings/bridges`）
```json
{ "zhifangsi": true, "yongle": true, "sansheng": true }
```

#### 5. 事件源配置（`PUT /api/settings/source:<kind>`）
所有事件源的 `value` 统一格式为 `{ "enabled": true, "config": { ... } }`：

- **`source:local-git`**（本地 Git 与文件监听）：
  ```json
  {
    "enabled": true,
    "config": {
      "workspaces": [],
      "inheritRegisteredWorkspaces": true,
      "excludeDirs": ["node_modules", ".git", "dist", "build", "logs", ".sansheng", ".superagent"],
      "debounceMs": 1500,
      "watchFiles": true,
      "pollGitSeconds": 30
    }
  }
  ```
- **`source:github`**（GitHub Issue / PR 监听）：
  ```json
  {
    "enabled": true,
    "config": {
      "repository": "owner/name",
      "inheritWorkspaceRepos": false,
      "agentLogin": "<agent-github-login>",
      "cli": "gh",
      "pollIntervalSeconds": 60,
      "observeAll": true,
      "branchPrefix": "agent/"
    }
  }
  ```
- **`source:feishu`**（飞书群 / 私信监听）：
  ```json
  {
    "enabled": true,
    "config": {
      "cli": "lark-cli",
      "chats": ["oc_xxxxxxxxxxxxxxxx"],
      "allowDirectMessages": true,
      "observeChats": false,
      "pollIntervalSeconds": 20,
      "readPageSize": 30
    }
  }
  ```
- **`source:cron`**（5 段式定时巡检）：
  ```json
  {
    "enabled": true,
    "config": {
      "jobs": [
        { "id": "daily-check", "expression": "0 9 * * *", "prompt": "检查待处理回归问题并汇总", "enabled": true }
      ]
    }
  }
  ```

#### 6. 准入策略与白名单（`PUT /api/settings/policy`）
**必须先读取并保留现有的 `settings.policy.rules`**，再合并 `sources` 下的白名单：
```json
{
  "rules": [ "...保留原 settings.policy.rules..." ],
  "sources": {
    "github": {
      "allowed": [{ "id": "<operator-github-login>" }],
      "bots": [],
      "admission": {}
    },
    "feishu": {
      "allowed": [{ "id": "<operator-open-id>" }],
      "bots": [],
      "admission": {}
    }
  }
}
```
> 启用 `source:github` 或 `source:feishu` 后，再保存 `policy` 块；无需启用的源不要往 `policy.sources` 里塞空配置。

---

## 第 6 步：验收与交付（Verify & Handover）

### 1. 自动验收检查
依次运行以下命令：
```powershell
node packages/cli/bin/superagent.js doctor --workspace <项目A绝对路径>
node packages/cli/bin/superagent.js status --url http://127.0.0.1:3088
node packages/cli/bin/superagent.js bridges --workspace <项目A绝对路径>
```

**验收通过标准（Definition of Done）**：
- `doctor` 输出中：`ok === true`、`daemon.reachable === true`、`daemon.healthy === true`（`exitCode === 0`）
- `doctor` 的 `installations` 中，用户选定的所有目标宿主（如 `antigravity` / `workspaces[].copilot` / `workspaces[].qoder` / `dsh`）均为 `true`
- `status` 返回退出码 `0` 且无 `critical` 告警
- 若配置了外部源，调用 `GET /api/sources` 确认目标源 `enabled === true`

### 2. 向用户交付（简明总结）
向用户汇报以下 4 项即可结束：
1. **已生效摘要**：已安装的宿主端、已托管的工作区列表、当前执行模式与已启用的事件源/桥接状态。
2. **Web 管控面板**：`http://127.0.0.1:3088`（可在网页实时查看工单、轨迹、Job 与在线热改策略）。
3. **关键提示**：请**重载或重启对应 IDE**，使新写入的 MCP Server 与 Skills/Rules 生效；重载后可在 IDE 对话框让助手调用 `superagent_status` 做一次端到端冒烟验证。
4. **常用运维命令**：
   - 停止守护进程：`node packages/cli/bin/superagent.js stop`
   - 启动外部 Watchdog 守护：`node packages/cli/bin/superagent.js watchdog --interval 120 --auto-heal safe --auto-restart --url http://127.0.0.1:3088`

---

## 常见排障速查（Troubleshooting）

| 现象 / 报错 | 原因 | 解决方法 |
| :--- | :--- | :--- |
| API 返回 `403 Forbidden` | 缺少防 CSRF 请求头，或 `Host` 非本机环回地址 | 所有 `/api/*` 请求必须加请求头 `x-orchestrator-request: 1`，地址使用 `127.0.0.1:<port>` 或 `localhost:<port>` |
| `PUT /api/settings/*` 返回 `409 Conflict` | 乐观锁 `revision` 过期 | 重新 `GET /api/settings` 获取最新 `revisions[block]` 后重试 |
| `PUT /api/settings/*` 返回 `400 Validation failed` | 传入了未知字段（Schema 为 `.strict()`）或路径非绝对路径 | 查看响应体 `issues` 数组，修正字段名或使用绝对路径 |
| `start --daemon` 后 `status` 仍不可达 | 端口被占用，或旧的 `daemon.pid.json` 残留 | 先执行 `stop`，再排查 `3088` 端口或换 `--port <新端口>` 启动 |
| `doctor` 显示 `llm.apiKeyConfigured: false` | 未设置 LLM 环境变量 | 仅用 `native` 模式可忽略；使用 `hybrid`/`headless` 请用户自行配置 `SUPERAGENT_LLM_API_KEY` 后重启 Daemon |
| GitHub / npm 拉取依赖或三件套超时 | 本机访问 GitHub / npm 网络受限 | 按当前网络环境配置 HTTP/SOCKS5 代理后再执行 |
