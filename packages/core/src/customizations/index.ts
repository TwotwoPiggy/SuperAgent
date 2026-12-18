/** Unified dual-layer resolver for global & project Rules, Skills, Hooks, and external MCP Servers. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { z } from 'zod'
import { CustomizationsConfigSchema, type CustomizationsConfig } from '../policy/policy.js'
import { loadHooks } from './hooks-loader.js'
import { loadExternalMcpServers } from './mcp-loader.js'
import { loadEffectivePolicyRules, loadInstructionRules } from './rules-loader.js'
import {
  candidateProjectRoots, collectMarkdownFiles, extractCandidatePathsFromText,
  listDirEntriesSafe, matchesAnyWildcard, matchesPathGlobs, matchesWildcardPattern,
  readJsonSafe, resolveHomeDir, statStamp,
} from './shared.js'
import { loadSkills, readResolvedSkillFile } from './skills-loader.js'
import type {
  ExecutionPruningHints, ResolveCustomizationsOptions, ResolvedWorkspaceCustomizations,
} from './types.js'

export * from './types.js'
export {
  extractCandidatePathsFromText,
  matchesAnyWildcard,
  matchesPathGlobs,
  matchesWildcardPattern,
  readResolvedSkillFile,
}

const ProjectCustomizationsPartialSchema = z.object({
  ecosystemCompat: z.boolean().optional(),
  enableExternalMcp: z.boolean().optional(),
  enableHooks: z.boolean().optional(),
  enableSessionStartHooks: z.boolean().optional(),
  enableGlobalEcosystemHooks: z.boolean().optional(),
  disabledRules: z.array(z.string()).optional(),
  disabledSkills: z.array(z.string()).optional(),
  disabledMcpServers: z.array(z.string()).optional(),
  disabledHooks: z.array(z.string()).optional(),
  allowGlobalRules: z.array(z.string()).nullable().optional(),
  allowGlobalSkills: z.array(z.string()).nullable().optional(),
  allowGlobalMcpServers: z.array(z.string()).nullable().optional(),
  allowGlobalHooks: z.array(z.string()).nullable().optional(),
}).strict()

function unionStringList(a: readonly string[], b?: readonly string[]): string[] {
  if (!b?.length) return [...a]
  return [...new Set([...a, ...b])]
}

function mergeAllowList(
  prev: string[] | undefined,
  next: string[] | null | undefined,
): string[] | undefined {
  if (next === undefined) return prev
  if (next === null) return undefined
  return [...next]
}

export function loadEffectiveCustomizationsConfig(params: {
  base?: Partial<CustomizationsConfig>
  workspaceDir?: string
  worktreeDir?: string
  warnings?: string[]
}): CustomizationsConfig {
  const baseParsed = CustomizationsConfigSchema.safeParse(params.base ?? {})
  let merged: CustomizationsConfig = baseParsed.success
    ? baseParsed.data
    : CustomizationsConfigSchema.parse({})

  const applyRawOverride = (rawObj: unknown, sourceLabel: string) => {
    const parsed = ProjectCustomizationsPartialSchema.safeParse(rawObj)
    if (!parsed.success) {
      params.warnings?.push(`Ignored invalid customizations config in ${sourceLabel}: ${parsed.error.issues.map(i => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`)
      return
    }
    const patch = parsed.data
    const nextAllowRules = mergeAllowList(merged.allowGlobalRules, patch.allowGlobalRules)
    const nextAllowSkills = mergeAllowList(merged.allowGlobalSkills, patch.allowGlobalSkills)
    const nextAllowMcp = mergeAllowList(merged.allowGlobalMcpServers, patch.allowGlobalMcpServers)
    const nextAllowHooks = mergeAllowList(merged.allowGlobalHooks, patch.allowGlobalHooks)

    merged = {
      ecosystemCompat: patch.ecosystemCompat ?? merged.ecosystemCompat,
      enableExternalMcp: patch.enableExternalMcp ?? merged.enableExternalMcp,
      enableHooks: patch.enableHooks ?? merged.enableHooks,
      enableSessionStartHooks: patch.enableSessionStartHooks ?? merged.enableSessionStartHooks,
      enableGlobalEcosystemHooks: patch.enableGlobalEcosystemHooks ?? merged.enableGlobalEcosystemHooks,
      disabledRules: unionStringList(merged.disabledRules, patch.disabledRules),
      disabledSkills: unionStringList(merged.disabledSkills, patch.disabledSkills),
      disabledMcpServers: unionStringList(merged.disabledMcpServers, patch.disabledMcpServers),
      disabledHooks: unionStringList(merged.disabledHooks, patch.disabledHooks),
      ...(nextAllowRules !== undefined ? { allowGlobalRules: nextAllowRules } : {}),
      ...(nextAllowSkills !== undefined ? { allowGlobalSkills: nextAllowSkills } : {}),
      ...(nextAllowMcp !== undefined ? { allowGlobalMcpServers: nextAllowMcp } : {}),
      ...(nextAllowHooks !== undefined ? { allowGlobalHooks: nextAllowHooks } : {}),
    }
  }

  // Dual-entry project overrides (low -> high precedence: policy.json#customizations -> customizations.json)
  for (const root of candidateProjectRoots(params.workspaceDir, params.worktreeDir)) {
    const policyPath = join(root, '.superagent', 'policy.json')
    const rawPolicy = readJsonSafe(policyPath)
    if (rawPolicy && typeof rawPolicy === 'object' && !Array.isArray(rawPolicy) && 'customizations' in rawPolicy) {
      const block = (rawPolicy as { customizations?: unknown }).customizations
      if (block !== undefined) {
        applyRawOverride(block, `${policyPath}#customizations`)
      }
    }

    const custPath = join(root, '.superagent', 'customizations.json')
    const rawCust = readJsonSafe(custPath, params.warnings)
    if (rawCust !== undefined) {
      applyRawOverride(rawCust, custPath)
    }
  }

  return merged
}

interface CachedResolution {
  readonly fingerprint: string
  readonly value: ResolvedWorkspaceCustomizations
}

const resolutionCache = new Map<string, CachedResolution>()
const MAX_CACHE_ENTRIES = 64

function dirFilesStamp(dirPath: string): string {
  const files = collectMarkdownFiles(dirPath)
  if (!files.length) return statStamp(dirPath)
  return files.map(f => `${f}:${statStamp(f)}`).join('|')
}

function skillsDirStamp(skillsParentDir: string): string {
  const dirs = listDirEntriesSafe(skillsParentDir).filter(e => e.isDirectory).sort((a, b) => a.name.localeCompare(b.name))
  if (!dirs.length) return statStamp(skillsParentDir)
  return dirs.map(d => `${d.name}:${statStamp(join(skillsParentDir, d.name, 'SKILL.md'))}`).join('|')
}

function computeCacheFingerprint(
  homeDir: string,
  options: ResolveCustomizationsOptions,
): string {
  const pluginEntries = listDirEntriesSafe(join(homeDir, '.gemini', 'config', 'plugins')).filter(e => e.isDirectory)
  const watchedStamps: string[] = [
    statStamp(join(homeDir, '.superagent', 'AGENTS.md')),
    dirFilesStamp(join(homeDir, '.superagent', 'rules')),
    skillsDirStamp(join(homeDir, '.superagent', 'skills')),
    statStamp(join(homeDir, '.superagent', 'mcp.json')),
    statStamp(join(homeDir, '.superagent', 'hooks.json')),
    statStamp(join(homeDir, '.gemini', 'GEMINI.md')),
    statStamp(join(homeDir, '.claude', 'CLAUDE.md')),
    statStamp(join(homeDir, '.gemini', 'config', 'mcp_config.json')),
    statStamp(join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')),
    statStamp(join(homeDir, '.gemini', 'config', 'hooks.json')),
    statStamp(join(homeDir, '.gemini', 'antigravity', 'hooks.json')),
    statStamp(join(homeDir, '.cursor', 'mcp.json')),
    statStamp(join(homeDir, '.claude.json')),
    statStamp(join(homeDir, '.claude', 'settings.json')),
    skillsDirStamp(join(homeDir, '.gemini', 'antigravity', 'skills')),
    skillsDirStamp(join(homeDir, '.claude', 'skills')),
    skillsDirStamp(join(homeDir, '.agents', 'skills')),
    ...pluginEntries.flatMap(d => [
      skillsDirStamp(join(homeDir, '.gemini', 'config', 'plugins', d.name, 'skills')),
      statStamp(join(homeDir, '.gemini', 'config', 'plugins', d.name, 'hooks', 'hooks.json')),
      statStamp(join(homeDir, '.gemini', 'config', 'plugins', d.name, 'hooks.json')),
    ]),
  ]

  for (const root of candidateProjectRoots(options.workspaceDir, options.worktreeDir)) {
    watchedStamps.push(
      statStamp(join(root, 'AGENTS.md')),
      statStamp(join(root, '.superagent', 'policy.json')),
      statStamp(join(root, '.superagent', 'customizations.json')),
      dirFilesStamp(join(root, '.superagent', 'rules')),
      skillsDirStamp(join(root, '.superagent', 'skills')),
      skillsDirStamp(join(root, 'skills')),
      statStamp(join(root, '.superagent', 'mcp.json')),
      statStamp(join(root, '.superagent', 'hooks.json')),
      statStamp(join(root, '.github', 'copilot-instructions.md')),
      dirFilesStamp(join(root, '.qoder', 'rules')),
      dirFilesStamp(join(root, '.cursor', 'rules')),
      dirFilesStamp(join(root, '.agent', 'rules')),
      statStamp(join(root, 'CLAUDE.md')),
      statStamp(join(root, 'CLAUDE.local.md')),
      statStamp(join(root, '.vscode', 'mcp.json')),
      statStamp(join(root, '.mcp.json')),
      statStamp(join(root, '.agents', 'hooks.json')),
      statStamp(join(root, '.agent', 'hooks.json')),
      statStamp(join(root, '.claude', 'settings.json')),
      statStamp(join(root, '.claude', 'settings.local.json')),
      skillsDirStamp(join(root, '.github', 'skills')),
      skillsDirStamp(join(root, '.claude', 'skills')),
      skillsDirStamp(join(root, '.agent', 'skills')),
      skillsDirStamp(join(root, '.agents', 'skills')),
    )
  }

  return createHash('sha256')
    .update(JSON.stringify({
      homeDir,
      workspaceDir: options.workspaceDir,
      worktreeDir: options.worktreeDir,
      customizations: options.settings?.customizations ?? null,
      policyRules: options.settings?.policy?.rules ?? null,
      promptSkills: options.promptConfig?.skills ?? null,
      watchedStamps,
    }))
    .digest('hex')
}

export function resolveCustomizations(options: ResolveCustomizationsOptions = {}): ResolvedWorkspaceCustomizations {
  const homeDir = resolveHomeDir(options.homeDir)
  const cacheKey = `${homeDir}|${options.workspaceDir ?? ''}|${options.worktreeDir ?? ''}`
  const fingerprint = computeCacheFingerprint(homeDir, options)
  if (!options.bypassCache) {
    const cached = resolutionCache.get(cacheKey)
    if (cached && cached.fingerprint === fingerprint) {
      return cached.value
    }
  }

  const warnings: string[] = []
  const effectiveCfg = loadEffectiveCustomizationsConfig({
    base: options.settings?.customizations,
    workspaceDir: options.workspaceDir,
    worktreeDir: options.worktreeDir,
    warnings,
  })
  const { ecosystemCompat, enableExternalMcp, enableHooks, enableGlobalEcosystemHooks } = effectiveCfg

  const instructionRules = loadInstructionRules({
    homeDir,
    workspaceDir: options.workspaceDir,
    worktreeDir: options.worktreeDir,
    ecosystemCompat,
    disabledRules: effectiveCfg.disabledRules,
    allowGlobalRules: effectiveCfg.allowGlobalRules,
  })
  const effectivePolicyRules = loadEffectivePolicyRules({
    settings: options.settings,
    workspaceDir: options.workspaceDir,
    worktreeDir: options.worktreeDir,
    warnings,
  })
  const skills = loadSkills({
    homeDir,
    workspaceDir: options.workspaceDir,
    worktreeDir: options.worktreeDir,
    ecosystemCompat,
    promptConfig: options.promptConfig,
    disabledSkills: effectiveCfg.disabledSkills,
    allowGlobalSkills: effectiveCfg.allowGlobalSkills,
  })
  const mcpServers = enableExternalMcp
    ? loadExternalMcpServers({
        homeDir,
        workspaceDir: options.workspaceDir,
        worktreeDir: options.worktreeDir,
        ecosystemCompat,
        disabledMcpServers: effectiveCfg.disabledMcpServers,
        allowGlobalMcpServers: effectiveCfg.allowGlobalMcpServers,
        warnings,
      })
    : []
  const hooks = enableHooks
    ? loadHooks({
        homeDir,
        workspaceDir: options.workspaceDir,
        worktreeDir: options.worktreeDir,
        ecosystemCompat,
        includeGlobalEcosystemHooks: enableGlobalEcosystemHooks,
        disabledHooks: effectiveCfg.disabledHooks,
        allowGlobalHooks: effectiveCfg.allowGlobalHooks,
        warnings,
      })
    : []

  const value: ResolvedWorkspaceCustomizations = {
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
    ...(options.worktreeDir ? { worktreeDir: options.worktreeDir } : {}),
    homeDir,
    resolvedAt: new Date().toISOString(),
    effectiveCustomizationsConfig: effectiveCfg,
    instructionRules,
    effectivePolicyRules,
    skills,
    mcpServers,
    hooks,
    warnings,
  }

  if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = resolutionCache.keys().next().value
    if (firstKey !== undefined) resolutionCache.delete(firstKey)
  }
  resolutionCache.set(cacheKey, { fingerprint, value })
  return value
}

/**
 * Mandate-scoped capability pruning: deterministically narrows available Skills and External MCP Servers
 * when explicit `allowSkills` / `allowMcpServers` hints are attached to a Ticket Execution.
 */
export function pruneCustomizationsForExecution(
  resolved: ResolvedWorkspaceCustomizations,
  hints?: ExecutionPruningHints,
): ResolvedWorkspaceCustomizations {
  if (!hints || (hints.allowSkills === undefined && hints.allowMcpServers === undefined)) {
    return resolved
  }
  // @biz BIZ-20261206-01 [RULE-03]: 仅在显式传入 allowSkills/allowMcpServers 时裁剪，不做黑盒关键词盲删
  const skills = hints.allowSkills !== undefined
    ? resolved.skills.filter(s => hints.allowSkills!.length > 0 && matchesAnyWildcard([s.name], hints.allowSkills!))
    : resolved.skills
  const mcpServers = hints.allowMcpServers !== undefined
    ? resolved.mcpServers.filter(m => hints.allowMcpServers!.length > 0 && matchesAnyWildcard([m.name], hints.allowMcpServers!))
    : resolved.mcpServers

  return {
    ...resolved,
    skills,
    mcpServers,
  }
}

export function clearCustomizationsCache(): void {
  resolutionCache.clear()
}
