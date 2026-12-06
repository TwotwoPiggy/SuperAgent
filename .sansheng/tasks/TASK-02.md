# TASK-02 — Watchdog 语义巡检稳定指纹去重与冷却持久化

- **绑定需求**：`[REQ-04]`
- **关联铁律**：`[RULE-01]`, `[RULE-04]`
- **改造范围**：
  1. `packages/watchdog/src/index.ts`：
     - 新增 `computeFindingsFingerprint(findings)`：按 `kind|severity|ticketId|threadKey|component` 去重排序拼接，绝不使用易变 `detail`；
     - 新增 `WatchdogCooldownState`、`semanticCooldownSeconds`（默认 `900`）、`cooldownState`、`cooldownFile`、`nowMs` 选项与报告字段 `findingsFingerprint`、`semanticSkippedReason?: 'cooldown'`；
     - 同一指纹在冷却期内跳过 LLM 调用；异常变化/冷却到期/异常清空后再现立即恢复调用；LLM 调用失败不写入冷却以免吞掉故障；
     - `WatchdogController` 自动维护内存态冷却并透传 `cooldownFile` / `semanticCooldownSeconds`。
  2. `packages/cli/src/index.ts`：
     - `watchdog` 命令新增 `--semantic-cooldown <sec>`（默认 `900`，`0` 禁用）；
     - `--once` 与常驻模式默认透传 `cooldownFile: join(stateDir, 'watchdog-cooldown.json')`。
- **单测边界**：同指纹动态分钟变化仍命中冷却、异常新增打破冷却、恢复归零后复现打破冷却、`cooldownFile` 跨次生效、`cooldown=0` 禁用冷却。
