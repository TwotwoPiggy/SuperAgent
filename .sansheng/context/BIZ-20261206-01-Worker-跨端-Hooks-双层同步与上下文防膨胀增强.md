---
id: BIZ-20261206-01
title: Worker 跨端 Hooks 双层同步与上下文防膨胀增强
status: active
createdAt: 2026-12-06
updatedAt: 2026-12-09
externalRef: ""
reqs: []
rules: []
supersedes: []
supersededBy: []
relatedBiz: []
files:
  - packages/core/src/customizations/index.ts
  - packages/core/src/projection/result-fitter.ts
  - packages/executor/src/hook-runner.ts
  - packages/executor/src/runners/openai-compat.ts
  - packages/adapter-dsh/tsconfig.tsbuildinfo
  - packages/adapters-ide/tsconfig.tsbuildinfo
  - packages/cli/src/index.ts
  - packages/cli/tsconfig.tsbuildinfo
  - packages/core/src/customizations/mcp-loader.ts
  - packages/core/src/customizations/rules-loader.ts
  - packages/core/src/customizations/shared.ts
  - packages/core/src/customizations/skills-loader.ts
  - packages/core/src/customizations/types.ts
  - packages/core/src/domain/model.ts
  - packages/core/src/domain/ports.ts
  - packages/core/src/policy/policy.ts
  - packages/core/src/projection/resources.ts
  - packages/core/tests/customizations.spec.ts
  - packages/core/tsconfig.tsbuildinfo
  - packages/daemon/src/mcp/tools.ts
  - packages/daemon/src/runtime.ts
  - packages/daemon/tsconfig.tsbuildinfo
  - packages/executor/src/hybrid-executor.ts
  - packages/executor/src/index.ts
  - packages/executor/src/worktree.ts
  - packages/executor/tsconfig.tsbuildinfo
  - packages/panel/src/client-script.ts
  - packages/panel/tsconfig.tsbuildinfo
  - packages/sources/tsconfig.tsbuildinfo
  - packages/watchdog/tsconfig.tsbuildinfo
  - tests/integration/customizations-e2e.spec.ts
  - vitest.config.ts
  - packages/core/src/customizations/hooks-loader.ts
  - packages/executor/tests/hooks-pruning.spec.ts
  - packages/adapters-ide/src/templates.ts
  - packages/core/src/evolution/rsi.ts
  - packages/core/src/index.ts
  - packages/core/src/infra/bridges.ts
  - packages/core/src/projection/index.ts
  - packages/core/src/projection/prompts.ts
  - packages/daemon/src/http.ts
  - packages/daemon/src/mcp/server.ts
  - packages/executor/src/async-jobs.ts
  - packages/executor/src/byom.ts
  - packages/executor/src/runners/types.ts
  - packages/executor/src/stage-coordinator.ts
  - tests/integration/attention-push.spec.ts
  - tests/integration/e2e.spec.ts
  - packages/core/src/infra/arg-validation.ts
  - packages/core/src/infra/output-filter.ts
  - packages/core/src/projection/benchmark.ts
  - packages/core/tests/fast-optimizations.spec.ts
  - packages/executor/src/fast-tools/
  - packages/executor/tests/fast-tools.spec.ts
  - tests/integration/benchmark-doctor.spec.ts
symbols: []
commits: [0c36c97]
yongleSynced: false
---

# [BIZ-20261206-01] Worker 跨端 Hooks 双层同步与上下文防膨胀增强

## 业务背景 (Why)
- 打通跨 Harness (Antigravity/Claude/Copilot/Qoder) User+Project 双层 Hooks 与全局白名单隔离，解决全局工具过多与 Hook 输出导致的 Worker 上下文膨胀问题；采用双入口 customizations.json、零 Token 静默 HookRunner 与派单级元工具动态瘦身+globs预展开。

## 关键决策与取舍 (Decisions)
- （暂无特殊方案取舍）

## 特殊逻辑与边界红线 (Special Logic)
- （暂无特殊逻辑说明）
