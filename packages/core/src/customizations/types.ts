/** Shared types for dual-layer (global + project) Rules, Skills, Hooks, and external MCP Servers. */
import type { CustomizationsConfig, Rule, Settings } from '../policy/policy.js'
import type { PromptConfig } from '../projection/prompts.js'

export type CustomizationScope = 'global' | 'project'
export type CustomizationRole = 'orchestrator' | 'worker'
export type HookEventName = 'SessionStart' | 'PreToolUse' | 'PostToolUse' | 'Stop'
export type HookSourceFormat = 'superagent' | 'antigravity' | 'claude'

export interface ResolvedRuleFile {
  readonly id: string
  readonly name: string
  readonly scope: CustomizationScope
  readonly sourcePath: string
  readonly description?: string
  readonly globs?: readonly string[]
  readonly alwaysApply: boolean
  readonly roles?: readonly CustomizationRole[]
  readonly content: string
  readonly byteLength: number
}

export interface ResolvedSkill {
  readonly name: string
  readonly description: string
  readonly scope: CustomizationScope
  readonly sourceKind: 'filesystem' | 'prompt-config'
  readonly sourcePath: string
  readonly rootDir?: string
  readonly inlineContent?: string
}

export interface ResolvedMcpToolSummary {
  readonly name: string
  readonly description?: string
}

export interface ResolvedMcpServer {
  readonly name: string
  readonly scope: CustomizationScope
  readonly sourcePath: string
  readonly transport: 'stdio' | 'http'
  readonly command?: string
  readonly args?: readonly string[]
  readonly env?: Readonly<Record<string, string>>
  readonly cwd?: string
  readonly url?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly eager?: boolean
  readonly trust?: 'default' | 'readonly'
  readonly disabled?: boolean
  readonly cachedToolSummaries?: readonly ResolvedMcpToolSummary[]
}

export interface ResolvedHookHandler {
  readonly event: HookEventName
  readonly matcher?: string
  readonly type: 'command'
  readonly command: string
  readonly timeoutSeconds: number
  readonly workingDir: string
  readonly pluginRoot?: string
}

export interface ResolvedHookGroup {
  readonly id: string
  readonly name: string
  readonly scope: CustomizationScope
  readonly format: HookSourceFormat
  readonly sourcePath: string
  readonly enabled: boolean
  readonly handlers: readonly ResolvedHookHandler[]
}

export interface ExecutionPruningHints {
  readonly focusPaths?: readonly string[]
  readonly allowSkills?: readonly string[]
  readonly allowMcpServers?: readonly string[]
}

export interface ResolvedWorkspaceCustomizations {
  readonly workspaceDir?: string
  readonly worktreeDir?: string
  readonly homeDir: string
  readonly resolvedAt: string
  readonly effectiveCustomizationsConfig: CustomizationsConfig
  readonly instructionRules: readonly ResolvedRuleFile[]
  readonly effectivePolicyRules: readonly Rule[]
  readonly skills: readonly ResolvedSkill[]
  readonly mcpServers: readonly ResolvedMcpServer[]
  readonly hooks: readonly ResolvedHookGroup[]
  readonly warnings: readonly string[]
}

export interface ResolveCustomizationsOptions {
  readonly workspaceDir?: string
  readonly worktreeDir?: string
  readonly homeDir?: string
  readonly settings?: Pick<Settings, 'policy' | 'customizations'>
  readonly promptConfig?: Pick<PromptConfig, 'skills'>
  readonly bypassCache?: boolean
}
