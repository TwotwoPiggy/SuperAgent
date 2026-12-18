# 006 部署与运维（Deployment）

本指南介绍如何安装、配置和运维 `dsh-superagent`，涵盖账号准备、启动检查、版本升级与故障排查，建立在 [001 领域模型](001-domain.zh.md) 至 [005 管控面板](005-panel.zh.md) 的基础之上。

## 运行组件概览（What runs）

- **一个专用的 DeepSeek Harness 配置档案（Profile）**，本指南中称为 `superagent`。它基于 Web 档案模板创建，负责加载本插件包并在 `127.0.0.1` 上提供管控面板。**请务必将它与你日常个人使用的 Profile 隔离开来**：因为本插件会修改进程级的 `PATH` 与 `git` 配置，且其进程需要独立重启和升级。
- **一个专用的智能体 GitHub 账号。** 智能体通过仅登录了该账号的 GitHub CLI，以该账号的身份发表评论、推送分支并创建 Pull Request。
- **可选：** 一个用于接收群聊或私信工作请求的飞书机器人（Feishu bot）。

插件级配置文件仅保存状态目录路径（`stateDir`）和机器限制参数；其余所有配置均通过 Web 面板完成：在 **来源（Sources）** 中配置代码仓库与账号，在 **策略（Policy）** 中配置允许名单，在 **执行（Execution）** 中配置 Worker 目录与准备命令。

### 权限与隔离说明

本插件包为 Executor 定义了 `dsh-superagent-worker` 预设，为主 Session 定义了 `dsh-superagent-router` 预设。它们会出现在 DeepSeek Harness 的预设列表中，但**仅供 `dsh-superagent` 内部使用**——请勿在个人手动会话中选择它们，也不要在配置中禁用这两行，否则应用将无法创建和恢复其会话。

在 Web UI 中打开空白托管会话时可能会默认选中当前 Profile 的默认预设，`dsh-superagent` 会在第一轮推理开始前自动将其恢复为角色对应的专用预设。

这两个预设均以当前运维者的操作系统用户身份、按 `danger-full-access`（完全访问权限）运行，并读取已订阅 `Thread` 中的外部消息。账号包装脚本（wrappers）只是默认选用智能体凭据，**并不提供操作系统级的进程隔离**——Worker 仍然可以通过绝对路径执行程序并读取当前操作系统用户的家目录。如果需要强安全隔离，请使用仅存放了智能体凭据的独立操作系统用户来运行本服务。

## 环境前置要求（Prerequisites）

- Node.js 22.19+ 或 24+、`pnpm`、`git` 2.32+、Python 3.8+ 以及 `tmux`
- GitHub CLI (`gh`) 2.48 或更高版本。Source 中的 CLI 字段必须指向 `gh` 或 `lark-cli` 包装脚本；宿主程序依赖它们的子命令与输出格式。
- 一个位于 `github.com` 上的代码仓库（不支持 GitHub Enterprise Server）。为了给每个 `Ticket` 创建独立的代码检出目录，请在本地保留一份基础克隆仓库，供 `prepare` 命令通过 `git worktree` 添加工作树。若该仓库使用了 Git LFS，请一并安装 `git-lfs`。
- 已为 DeepSeek Harness 配置好大模型服务商。除非在“评估（Eval）”或“执行（Execution）”设置中另有指定，否则 `dsh-superagent` 默认使用该 Profile 的默认模型。
- 如需接入飞书：需安装 `lark-cli`（已测试版本为 `1.0.90`），并准备一个启用了机器人能力的飞书或 Lark 企业自建应用。

## 账号配置（Accounts）

### 智能体 GitHub 账号

1. 为智能体专门注册一个普通的 GitHub 用户账号，并授予它对目标代码仓库的写入权限（Write access）。**不能使用 GitHub App 作为智能体账号**，因为 `dsh-superagent` 需要读取该账号的通知流（Notifications）。
2. 为该账号创建一个仅使用其独立凭据目录的 GitHub CLI 包装脚本：

   ```sh
   mkdir -p ~/.local/bin
   cat > ~/.local/bin/gh-agent <<'EOF'
   #!/bin/sh
   GH_CONFIG_DIR="$HOME/.config/gh-agent" exec gh "$@"
   EOF
   chmod +x ~/.local/bin/gh-agent
   gh-agent auth login
   gh-agent api user --jq .login
   ```

   使用智能体账号完成登录；最后一条命令会输出其登录名（login），`dsh-superagent` 启动时也会用同样的方式读取该登录名。

### 飞书机器人（可选）

1. 在飞书开放平台创建一个企业自建应用并开启**机器人（Bot）**能力。授予其接收消息事件、读取与发送群聊/私信消息以及读取群成员列表的权限，然后发布应用版本。
2. 为机器人配置独立的 `lark-cli` 配置目录（强制限定为 `bot` 身份模式）以及包装脚本：

   ```sh
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config init --app-id <cli_…> --app-secret-stdin
   LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent" lark-cli config strict-mode bot --global
   cat > ~/.local/bin/lark-bot <<'EOF'
   #!/bin/sh
   export LARKSUITE_CLI_CONFIG_DIR="$HOME/.lark-cli-dsh-superagent"
   exec lark-cli "$@"
   EOF
   chmod +x ~/.local/bin/lark-bot
   ```

   第一条命令从标准输入读取 App Secret。**请务必使用独立的配置目录**：因为 `lark-cli` 对每个 App ID 只允许保存一份配置，而你的个人配置目录中可能已经保存了该应用的用户态（User）登录信息。

   宿主程序会拒绝任何能够以普通用户身份行事的 `lark-cli` 配置，并会从机器人配置中读取 App ID、飞书/Lark 品牌标识以及机器人的 `open_id`。

   注意：个人配置与机器人配置会共享系统钥匙串（Keychain）中同一个 App ID 的 Secret 条目。若只需移除机器人配置，直接删除其配置目录即可，**切勿运行 `lark-cli config remove`**，以免误删共享钥匙串中的 Secret。

## 安装步骤（Install）

在尚未创建 `superagent` Profile 的机器上执行一次以下命令：

```sh
npm install -g @deepseek-ai/dsh@0.2.1-rc.3
git clone <this repository> dsh-superagent && cd dsh-superagent
pnpm install && pnpm build
dsh superagent --from-default-profile web --dump-config > /dev/null
dsh plugin --profile superagent add "link:$PWD"
```

上方锁定的版本号为公开可用版本；若使用其他版本，必须满足 `package.json` 中 `engines.dsh` 的版本范围要求。

第四条命令基于 DeepSeek Harness 的 Web 模板创建 `~/.dsh/profiles/superagent`；第五条命令将当前仓库作为插件安装进去。可通过设置环境变量 `DSH_HOME` 修改默认的 `~/.dsh` 目录位置。

**注意：第四条创建 Profile 的命令仅限全新安装时执行一次！** 如果该 Profile 已存在，再次运行该命令会覆盖整个 Profile 并删除其中的 `cordis.patch.yml`（包括机器配置）。升级时切勿运行该命令。

## 机器配置（Machine configuration）

将 [examples/profile.cordis.patch.yml](../../examples/profile.cordis.patch.yml) 复制并覆盖到 `~/.dsh/profiles/superagent/cordis.patch.yml`，并将其中所有的 `<placeholder>` 替换为实际值。如需启用飞书，还需将该文件中 `dsh-superagent-feishu` 的 `disabled` 设为 `false`。`webserver` 配置项用于指定面板监听的端口。

| 配置键 | 是否必填 | 含义说明 |
| --- | --- | --- |
| `stateDir` | 是 | 绝对路径：用于存放 SQLite 数据库、进程锁、`worker-bin` 下的命令包装器（shims）、智能体的专属 `git` 配置，以及默认的 `work` 工单工作目录。**升级前请务必备份该目录** |
| `promptMaxChars`, `admissionContextMaxPages`, `admissionContextTimeoutMs` | 否 | 允许保存的最大提示词总字符数，以及单次研判在多长超时时间内最多读取多少页 Thread 上下文 |

首次启动成功后，可以在面板的 **设置 → 部署（Settings → Deployment）** 或 DeepSeek Harness 插件管理器中直接修改机器限制参数，保存后无需重启即刻生效（但 `stateDir` 无法在面板中修改）。若配置文件中存在无效值或未知配置键，服务将拒绝启动并在日志中指出具体的键名。

## 启动与停止（Start and stop）

```sh
scripts/dsh-superagent start
scripts/dsh-superagent status
```

- `start` 会在名为 `dsh-superagent`（或 `dsh-<profile>`）的 `tmux` 会话中启动 `dsh --profile superagent`，并等待最多 1 分钟，直到运行时就绪或报告缺少初始化配置。首次运行时它会打印缺失的初始化项。它会自动拒绝重复启动的实例（包括未通过该脚本手动启动的实例）。
- `stop` 与 `restart` 会发起优雅停机（graceful shutdown），并最多等待 Executor 5 分钟以完成收尾。它们绝不会强制强杀（force-kill）进程，也不会触碰其他无关的 `tmux` 会话。
- `status` 打印进程 ID、各模块健康状态以及待解决的初始化问题。若使用非默认 Profile 或端口，可通过 `--profile` 和 `--url` 参数指定，或设置环境变量 `DSH_SUPERAGENT_PROFILE` 和 `DSH_SUPERAGENT_URL`。

`status`、`start` 与 `restart` 的退出码（Exit code）共有以下四种：

| 退出码 | 含义说明 |
| --- | --- |
| `0` | 服务运行完全正常 |
| `1` | 服务未运行、存在重复实例、无响应，或 `runtime` 核心报错；**执行重启可能会修复此类问题** |
| `2` | 服务正在运行，但 `runtime` 之外的某个模块（如某个 Source 或策略名单同步 `sync:<source id>`）报告错误；**单纯重启无法修复此类问题** |
| `3` | 服务正在运行并等待完成初始化配置（Setup）；**单纯重启无法修复此类问题** |

正在启动中的 Source 视为正常运行；初始化阶段因尚未配置而未检查的飞书机器人也视为正常。

`status` 会在 `errors` 字段下返回故障模块及其详情，在 `setup` 字段下返回待完成的初始化要求。`start` 和 `restart` 会将这些问题描述逐行打印出来；如果服务始终未能启动成功，则返回退出码 `1`。只有人工主动执行 `stop` 才会写入停止标记并暂停自动恢复。

每个 Profile 的日志与控制文件保存在仓库的 `.artifacts/` 目录下：

- **启动日志：** `dsh-superagent-<profile>-<date>-<time>-<pid>.log`（其中 `pid` 为启动脚本的进程 ID），自动保留最新的 20 份日志。
- **控制文件：** `control/profiles/<profile>/`，包含手动停止标记（stop marker）、锁文件与进程 ID。

在浏览器中打开启动日志打印出的 URL，然后在侧边栏中选择 **Superagent** 即可进入管控面板。

### 每小时外部巡检（Hourly check / Watchdog）

请在**你日常使用的 DeepSeek Harness Profile**（而非 `superagent` Profile）中创建每小时定时巡检任务，以确保当 `superagent` 服务宕机时巡检智能体仍然在线。向你日常 Profile 中的智能体发送以下指令（将 `<checkout>` 替换为实际仓库路径）来创建每小时定时任务：

```text
Check dsh-superagent: run `scripts/dsh-superagent --profile superagent status` in <checkout>. Exit 0: do nothing and say nothing. Exit 2: do not restart; tell me each part under `errors` with its detail, unless you already told me about the same ones. Exit 3: do not restart; tell me what `setup` says setup needs, unless you already told me. If it reports manually_stopped: true, leave it stopped. Otherwise (exit 1) run `scripts/dsh-superagent --profile superagent --respect-stop restart`, which exits the same way: 0 means it recovered, so say nothing; 2 and 3 are reported as above; if it exits 1 or fails otherwise, read the newest .artifacts/dsh-superagent-superagent-*.log and the Troubleshooting section of docs/006-deployment.md, fix what you can, and tell me what was wrong and what you did.
```

`--respect-stop` 参数会尊重人工主动执行的停机操作：只有 `stop` 命令会写入停止标记，`start` 会清除该标记，而 `restart` 不会写入该标记，因此当某次重启因停机超时而卡住时，定时巡检依然能够将其救活。

## 初始设置（Settings）

在开始事件轮询或接单工作之前，初始化检查（Setup）必须全部通过。“概览”页会列出所有缺失的配置项并提供跳转链接。每次保存设置都会重新触发初始化检查；如果你在应用外部修复了某个问题（例如完成了 CLI 登录认证），点击面板上的 **重新检查（Check again）** 即可。

1. **来源（Sources）：** 设置 GitHub 仓库（`owner/name`）与智能体 CLI 路径（如 `/home/me/.local/bin/gh-agent`）。工作请求通常通过智能体账号的 GitHub 通知流入。新建 Issue 或评论中若 `@` 了智能体账号，会在下一轮轮询时到达；但**通过编辑已有 Issue 正文事后补加的 `@` 不会产生通知**，请直接发一条新评论。对于飞书，请设置机器人 CLI 路径、监听群聊列表、每个群聊的接收模式（全部消息 / 仅 `@`）以及是否接收私信。
2. **策略（Policy）：** 内置的两条示例规则可以按需编辑或删除。在 **在各来源上（On each Source）** 下添加允许发起工作的 GitHub 账号与飞书用户——在允许名单为空之前，任何请求都不会创建工单。接入飞书时，可以选择一个群聊作为名单同步源，在启动时或点击 **立即同步（Sync now）** 时自动同步群成员到允许名单。
3. **执行（Execution）：** 配置工单目录根路径与 `prepare` 准备命令。例如，使用以下命令为每个工单创建一个基于最新远端引用的 Git Worktree 检出目录：

   ```sh
   git -C /home/me/src/widgets fetch --no-tags "https://github.com/$DSH_SUPERAGENT_GITHUB_REPOSITORY.git" "${DSH_SUPERAGENT_GITHUB_PR_HEAD:-HEAD}:refs/dsh-superagent/$DSH_SUPERAGENT_TICKET" &&
   git -C /home/me/src/widgets worktree add -b "agent/$DSH_SUPERAGENT_NAME" "$DSH_SUPERAGENT_DIR" "refs/dsh-superagent/$DSH_SUPERAGENT_TICKET"
   ```

   同时，请将登录了你个人账号的 CLI 工具列入“禁止执行的命令（blocked commands）”。
4. **提示词（Prompts）：** 配置团队专属段落：GitHub 身份声明行、自动化评审机器人账号、Git 提交作者以及自动合并条件。

### 管理 API（Management API）

Web 面板底层调用一套本地 HTTP API，智能体同样可以调用它。`SETUP.md` 通过该 API 保存配置，运维脚本 `scripts/dsh-superagent` 也通过读取 `GET state` 获取状态。

请求统一发送至 `http://127.0.0.1:<port>/orchestrator/api/`，并携带请求头 `x-orchestrator-request: 1`。`Host` 必须为 `127.0.0.1:<port>` 或 `localhost:<port>`；缺少请求头或携带了跨站 `Origin` 的请求会直接收到 `403`。

通过管理 API 保存设置拥有与 Web 面板完全相同的权限——它可以修改执行环境变量与初始化账号字段（而主 Session 的内部工具无权修改这些敏感字段）。

智能体可以稳定依赖下方列出的路由与字段；`src/app/api.ts` 中的其余路由仅服务于前端面板展示，会随界面演进而调整。

| 请求路由 | 返回内容说明 |
| --- | --- |
| `GET state` | 所有页面共读的全局状态：`setup`（含 `problem` 与 `feishuProblem`，无问题时为 `null`，有问题时包含 `place`、`code`、`values` 与 `detail`；以及初始化通过后解析出的 `accounts`）；`health`（各模块健康状态条目，含 `state`：`starting` / `ready` / `paused` / `error`、`detail` 与时间戳 `at`）；`load`（正在运行的 Executor Session 数 `running`、排队工单数 `queued` 与并发上限 `maxWorkers`）；`paused`（是否已暂停处理）；以及主 Session ID `masterId` |
| `GET settings` | `blocks`：`policy`、`eval` 与 `executor` 三大配置块（各含当前值 `value` 与修订号 `revision`）；`sources`：各 Source 实例（含 `id`、`kind`、`installed`、配置块值 `{"enabled": …, "config": {…}}`、修订号 `revision`、该类型的表单结构定义以及初始化问题 `problem`）；当前策略版本 `policyVersion`；以及执行环境 `environment`（根目录 `root` 与环境变量列表 `variables`） |
| `GET sources` | 各 Source 的运行状态：`state`（`missing` / `off` / `error` / `setup` / `starting` / `paused` / `ready`）、子项健康状态 `health`、初始化问题 `problem`、过去 24 小时统计 `stats`、过去 24 小时被过滤的 `filtered` Trigger 列表，以及过去 24 小时被丢弃的外发消息 `dropped`（按丢弃时间倒序，包含 `channel`、`preview`、关联 `ticket`、`thread` 以及 `dropped.at` 和原因码 `channelGone` / `channelIgnored`） |
| `PUT settings/<block>`（请求体 `{"value": …, "revision": n}`） | 保存单个配置块：返回 `saved`、新修订号 `revision`、`policy_changed` 及 `restarting`。`value` 必须传入该配置块的完整对象（与 `GET settings` 返回结构一致，缺省键取默认值） |
| `POST executor/pause`（请求体 `{"paused": true}` 或 `false`） | 暂停或恢复系统处理：返回最新 `paused` 状态 |
| `POST setup/check` | 通过重启 `dsh-superagent` 重新执行初始化检查：返回 `restarting: true`（当前无待修复初始化问题时会拒绝调用） |
| `POST policy-sync/<source id>` | 立即同步指定 Source 的允许名单：返回保存后的该 Source 策略部分 `policy` |
| `GET prompts`, `PUT prompts`（请求体 `{"config", "baseRevision"}`） | 读取或保存提示词配置：读取时返回当前配置 `current`（含 `revision` 与 `config`）、默认值 `defaults`、团队段落顺序 `sections`、技能命名正则 `skillName`、保留内置技能名 `builtin` 及技能加载前缀 `skillPrefix`；保存时返回新修订号 `revision` |
| `POST tickets/<id>/retry`, `POST tickets/<id>/stop` | 重试或停止指定工单（与面板按钮行为完全一致） |

健康检查条目（Health entries）按职责划分如下：

| 健康条目名 | 监控范围 |
| --- | --- |
| `runtime` | 应用程序自身主循环 |
| `models` | 正在等待模型额度/限流重试的 Session |
| `evals` | 过去 1 小时内产生、且尚无后续裁决或人工忽略的 `unavailable` 评估 |
| `assessment`, `launch`, `delivery`, `relay`, `notice`, `reply` | [003 执行与恢复](003-execution.zh.md) 中描述的持久化副作用队列（其中 `delivery` 仅用于统计等待项，而 `reply` 监控渠道外发消息） |
| `worker` | Executor Session 事件处理（仅在发生首次失败后出现） |
| `github`, `feishu`, `history` | 各 Source 的轮询、实时事件流与历史消息补齐 |
| `sync:<source id>` | 允许名单自动同步 |

当请求被拒绝时，API 返回对应的 HTTP 状态码与英文错误信息 `error`：

- `400`：参数值无效（附带 `issues` 数组及各自的字段路径 `path`）、账号初始化检查失败（附带 `setup` 详情）、触发固定业务拒绝规则（附带 `code` 与 `values`），或者请求体不是合法 JSON / 超过大小限制。
- `404`：请求的目标资源不存在。
- `409`：修订号（`revision`）已过期，存在并发修改冲突。
- `500`：其他内部错误。

**各配置块的数据结构：**

- `source:github`, `source:feishu`：`{"enabled": true, "config": {…}}`。GitHub 的 `config` 包含 `repository`、`cli`，以及默认关闭的四个全量监听开关 `observeIssues`、`observePulls`、`observeComments` 和 `observeCi`；飞书的 `config` 包含 `cli`、群聊列表 `chats`（格式为 `[{"chatId": "oc_…", "name": "…", "listen": "mentions" | "all"}]`）、私信开关 `directMessages` 以及其他群设置 `otherChats`（`"none"` 或 `"mentions"`）。
- `policy`：`{"rules": […], "sources": {"github": {"allowed": [{"id": "<login>"}], "bots": [{"id": "dependabot[bot]"}]}, "feishu": {"allowed": [{"id": "ou_…", "name": "…"}], "syncChat": "oc_…", "admission": {"oc_…": {"unlistedAddressed": "explicit"}}}}}`。其中 `bots` 列出允许产生推断候选的机器人白名单；`admission` 准入表在飞书下按群聊 ID、`other` 或 `direct` 索引，在 GitHub 下按 `issues`、`pulls`、`comments` 或 `ci` 索引（未设置的单元格自动取默认值，详见 [002 权限与准入](002-authorization.zh.md)）。
- `eval`：包含接单模式 `mode`、超时秒数 `timeoutSeconds` 与研判模型 `model`。
- `executor`：包含 Worker 模型 `model`、最大并发数 `maxWorkers`、工作目录根路径 `directory`、准备命令 `prepare` 与禁止命令列表 `blockedCommands`。暂停开关是独立的 `paused` 设置，通过 `POST executor/pause` 修改。

修改代码仓库或账号 CLI 时会先自动运行对应的初始化验证：若验证失败则直接返回 `400` 及 `setup` 错误详情；若账号修改验证成功（或在等待初始化状态下保存了任何配置），则返回 `restarting: true` 并自动重启生效（重启期间 API 会短暂不可用）。

**调用示例：**

```sh
api=http://127.0.0.1:3082/orchestrator/api
rev=$(curl -s -H 'x-orchestrator-request: 1' $api/settings | jq '.sources[] | select(.id == "github") | .revision')
curl -s -X PUT -H 'x-orchestrator-request: 1' -H 'content-type: application/json' $api/settings/source:github \
  -d "{\"value\": {\"enabled\": true, \"config\": {\"repository\": \"acme/widgets\", \"cli\": \"$HOME/.local/bin/gh-agent\"}}, \"revision\": $rev}"
```

## 启动初始化检查（Setup checks）

Setup 使用与 Worker Shell 相同的 DeepSeek Harness 子进程服务运行，并会自动剔除名称中包含 `KEY`、`PASSWORD`、`SECRET` 或 `TOKEN` 的环境变量。

Setup 会验证 GitHub 目标仓库及智能体账号的推送权限（push access），生成 Worker 运行环境，并校验 `git` 访问 `github.com` 时仅使用智能体凭据。飞书初始化检查失败只会禁用飞书 Source，不会阻塞 GitHub 工作。

Setup 写入并应用的进程运行环境包括：

- **命令垫片（Command shims，位于 `<stateDir>/worker-bin`，置于 `PATH` 最前端）：** 调用 `gh` 时自动转发给智能体的 GitHub CLI；调用 `lark-cli` 时自动转发给飞书机器人的 CLI；调用被禁止的命令时直接报错失败。每个垫片在启动目标程序前会将 `worker-bin` 目录自身从 `PATH` 中移除，防止递归调用。
- **专属 Git 配置（位于 `<stateDir>/worker-gitconfig`）：** 替代运维者个人的全局（global）与系统（system）`git` 配置。它将智能体 CLI 设为 `github.com` 的凭据助手（credential helper），将 GitHub SSH 地址自动重写为 HTTPS 地址，并配置 Git LFS 过滤器。运维者个人的 `git` 配置（如 HTTP 代理等）不会生效；此处不设置默认提交者身份，禁用 `git` 交互式凭据弹窗，并移除 `GH_TOKEN` 和 `GITHUB_TOKEN`。

如果 `<stateDir>/worker-bin` 或 `<stateDir>/worker-gitconfig` 中存在非 `dsh-superagent` 写入的文件，Setup 会立即停止并报错。如果某个工单目录所在的 `git` 仓库在自身的 `.git/config` 中私自配置了凭据或认证头，该工单也会立即报错失败。

## 快速上手验证（Try it）

使用允许名单中的 GitHub 账号，在目标仓库新建一个 Issue 或发表一条包含 `@<智能体登录名> <你的请求>` 的评论。在一个轮询周期（默认 1 分钟）内，面板“概览”页就会出现一个新工单。智能体会回复确认接单，在独立的 Session 和目录中完成工作，并在原会话中交付结果。若使用飞书，在已配置的群聊中 `@` 机器人即可。

## 版本升级（Upgrade）

1. 等待所有正在执行推理轮次的 Executor 完成当前轮次。
2. 备份 `<stateDir>/orchestrator.sqlite` 数据库文件。
3. 运行 `git pull && pnpm install && pnpm build`。
4. 运行 `scripts/dsh-superagent restart` 并检查 `status` 状态。

重启会结束正在运行的 `Assignment` 并附带恢复说明启动新派工。团队编写的提示词段落与已覆盖的内置片段会被完整保留；未覆盖的片段自动更新为新版本默认内容。升级后请检查面板中标记为 **默认内容已更新（Default updated）** 的提示词片段。

被新版本迁移升级过的 SQLite 数据库无法被旧版本打开，因此若需回滚版本，必须同时恢复升级前备份的数据库文件。升级 DeepSeek Harness 宿主程序本身后，也请重启正在运行的实例以加载匹配的前端资源。

### 智能体预设注意事项

Worker 与 Router 预设负责在 5 秒后将前台 Shell 命令转入后台。Session 缺少对应预设将无法加载。只要仍有相关 Session 在使用中，请务必保留 `cordis.patch.yml` 中的 `dsh-superagent-worker` 与 `dsh-superagent-router` 配置行，否则恢复会话时会报 `agent-preset/not-found` 错误。

## 故障排查（Troubleshooting）

初始化问题会以当前面板语言直接显示在“概览”页并提供修复跳转链接；日志与 API 则返回下表中的英文原文：

| 错误现象 / 日志原文 | 原因与修复方法 |
| --- | --- |
| `The agent GitHub CLI is not set.` | 在 GitHub 来源卡片上设置智能体的 GitHub CLI 路径 |
| `The agent GitHub CLI was not found.` | 填写包装脚本的绝对路径，或确保命令名位于 `PATH` 中 |
| `The agent GitHub CLI cannot read its account` | 使用 `auth login` 为该包装脚本登录智能体账号 |
| `@… cannot read …` 或 `@… cannot push to …` | 在 GitHub 仓库设置中授予智能体账号写入权限（Write access） |
| `The GitHub Source names no repository.` | 在 GitHub 来源卡片上填写目标仓库（`owner/name`） |
| 工单失败并提示 `The prepare command failed: …` | 报错输出中包含了具体失败原因（如本地基础克隆路径错误）；修正 `prepare` 命令后点击工单的 **Retry** |
| `git does not read the github.com credential configuration dsh-superagent writes` | 升级安装 `git` 2.32 或更高版本 |
| 工单失败并提示 `The git configuration of the repository in … sets …` | 从本地基础克隆仓库的 `.git/config` 中移除报错点名的凭据配置或 `http.*.extraheader` |
| `… was not written by dsh-superagent` | 将报错点名的外部文件移出 `<stateDir>/worker-bin` 或 `<stateDir>/worker-gitconfig`，或更换另一个 `stateDir` |
| `The bot lark-cli allows user identities` | 按前文“飞书机器人”小节的说明，将飞书 Source 指向启用了 `strict-mode bot` 的独立配置目录 |
| `The bot lark-cli does not work.` 或 `The bot identity of app … is …` | 检查飞书配置的 App ID 与 App Secret 是否正确 |
| `The Feishu bot is not a member of the chat.` | 在飞书群设置中将该机器人添加进群聊，下一轮尝试即可自动恢复 |
| `status` 退出码为 `2` | 某个子模块报告了重启无法修复的错误：`errors` 字段会列出故障模块名（见管理 API 表格）及具体原因；外部问题修复后对应模块会在下次成功运行时自动清除错误 |
| `status` 退出码为 `3` | 正在等待完成初始化配置：`setup` 字段会说明缺失项，概览页也会提供对应设置项的跳转链接 |
| `status` 退出码为 `1` | 服务未运行、重复运行、无响应或运行时核心报错；查看命令输出及最新的 `.artifacts/` 日志即可定位原因 |
| `… timed out after 90 s`、`… was stopped by …`、`… exited with code …` 或 `… could not run: …` | 某个外部 CLI 失败但未输出原因；以运维者操作系统用户身份在终端手动运行该命令即可查看其详细报错 |
| 面板提示 `dsh-superagent is not answering` | 服务正在重启中，或因配置错误未能启动；查看 DeepSeek Harness 日志即可定位原因 |
| 日志提示 `dsh-superagent configuration has keys it does not use` | 从配置文件中移除报错点名的废弃键名（报错消息会提示每个配置项如今迁移到了何处） |
| 日志提示插件与当前运行的 `dsh` 版本不兼容 | 安装符合 `package.json` 中 `engines.dsh` 范围的 DeepSeek Harness 版本 |
| 升级 DeepSeek Harness 后面板显示 `"Failed to load plugins"` | 重启正在运行的 `dsh-superagent` 实例 |
| `@` 智能体后没有任何反应 | 检查发送者是否已加入该 Source 的允许名单、该 Source 开关是否已开启、以及系统是否处于“暂停处理”状态。注意：在 GitHub 上通过编辑已有 Issue 正文补加的 `@` 不会产生通知，请直接发一条新评论 `@` 智能体 |
