/** Unified dual-layer resolver for global & project Rules, Skills, and external MCP Servers. */
import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { loadExternalMcpServers } from './mcp-loader.js'
import { loadEffectivePolicyRules, loadInstructionRules } from './rules-loader.js'
import {
  candidateProjectRoots, collectMarkdownFiles, listDirEntriesSafe,
  resolveHomeDir, statStamp,
} from './shared.js'
import { loadSkills, readResolvedSkillFile } from './skills-loader.js'
import type { ResolveCustomizationsOptions, ResolvedWorkspaceCustomizations } from './types.js'

export * from './types.js'
export { readResolvedSkillFile }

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
  ecosystemCompat: boolean,
  enableExternalMcp: boolean,
): string {
  const watchedStamps: string[] = [
    statStamp(join(homeDir, '.superagent', 'AGENTS.md')),
    dirFilesStamp(join(homeDir, '.superagent', 'rules')),
    skillsDirStamp(join(homeDir, '.superagent', 'skills')),
    statStamp(join(homeDir, '.superagent', 'mcp.json')),
  ]
  if (ecosystemCompat) {
    watchedStamps.push(
      statStamp(join(homeDir, '.gemini', 'GEMINI.md')),
      statStamp(join(homeDir, '.claude', 'CLAUDE.md')),
      statStamp(join(homeDir, '.gemini', 'config', 'mcp_config.json')),
      statStamp(join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')),
      statStamp(join(homeDir, '.cursor', 'mcp.json')),
      statStamp(join(homeDir, '.claude.json')),
      skillsDirStamp(join(homeDir, '.gemini', 'antigravity', 'skills')),
      skillsDirStamp(join(homeDir, '.claude', 'skills')),
      skillsDirStamp(join(homeDir, '.agents', 'skills')),
      ...listDirEntriesSafe(join(homeDir, '.gemini', 'config', 'plugins'))
        .filter(e => e.isDirectory)
        .map(d => skillsDirStamp(join(homeDir, '.gemini', 'config', 'plugins', d.name, 'skills'))),
    )
  }
  for (const root of candidateProjectRoots(options.workspaceDir, options.worktreeDir)) {
    watchedStamps.push(
      statStamp(join(root, 'AGENTS.md')),
      statStamp(join(root, '.superagent', 'policy.json')),
      dirFilesStamp(join(root, '.superagent', 'rules')),
      skillsDirStamp(join(root, '.superagent', 'skills')),
      skillsDirStamp(join(root, 'skills')),
      statStamp(join(root, '.superagent', 'mcp.json')),
    )
    if (ecosystemCompat) {
      watchedStamps.push(
        statStamp(join(root, '.github', 'copilot-instructions.md')),
        dirFilesStamp(join(root, '.qoder', 'rules')),
        dirFilesStamp(join(root, '.cursor', 'rules')),
        dirFilesStamp(join(root, '.agent', 'rules')),
        statStamp(join(root, 'CLAUDE.md')),
        statStamp(join(root, 'CLAUDE.local.md')),
        statStamp(join(root, '.vscode', 'mcp.json')),
        statStamp(join(root, '.mcp.json')),
        skillsDirStamp(join(root, '.github', 'skills')),
        skillsDirStamp(join(root, '.claude', 'skills')),
        skillsDirStamp(join(root, '.agent', 'skills')),
        skillsDirStamp(join(root, '.agents', 'skills')),
      )
    }
  }

  return createHash('sha256')
    .update(JSON.stringify({
      homeDir,
      workspaceDir: options.workspaceDir,
      worktreeDir: options.worktreeDir,
      ecosystemCompat,
      enableExternalMcp,
      customizations: options.settings?.customizations ?? null,
      policyRules: options.settings?.policy?.rules ?? null,
      promptSkills: options.promptConfig?.skills ?? null,
      watchedStamps,
    }))
    .digest('hex')
}

export function resolveCustomizations(options: ResolveCustomizationsOptions = {}): ResolvedWorkspaceCustomizations {
  const homeDir = resolveHomeDir(options.homeDir)
  const cfg = options.settings?.customizations
  const ecosystemCompat = cfg?.ecosystemCompat ?? true
  const enableExternalMcp = cfg?.enableExternalMcp ?? true

  const cacheKey = `${homeDir}|${options.workspaceDir ?? ''}|${options.worktreeDir ?? ''}`
  const fingerprint = computeCacheFingerprint(homeDir, options, ecosystemCompat, enableExternalMcp)
  if (!options.bypassCache) {
    const cached = resolutionCache.get(cacheKey)
    if (cached && cached.fingerprint === fingerprint) {
      return cached.value
    }
  }

  const warnings: string[] = []
  const instructionRules = loadInstructionRules({
    homeDir,
    workspaceDir: options.workspaceDir,
    worktreeDir: options.worktreeDir,
    ecosystemCompat,
    disabledRules: cfg?.disabledRules,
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
    disabledSkills: cfg?.disabledSkills,
  })
  const mcpServers = enableExternalMcp
    ? loadExternalMcpServers({
        homeDir,
        workspaceDir: options.workspaceDir,
        worktreeDir: options.worktreeDir,
        ecosystemCompat,
        disabledMcpServers: cfg?.disabledMcpServers,
        warnings,
      })
    : []

  const value: ResolvedWorkspaceCustomizations = {
    ...(options.workspaceDir ? { workspaceDir: options.workspaceDir } : {}),
    ...(options.worktreeDir ? { worktreeDir: options.worktreeDir } : {}),
    homeDir,
    resolvedAt: new Date().toISOString(),
    instructionRules,
    effectivePolicyRules,
    skills,
    mcpServers,
    warnings,
  }

  if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = resolutionCache.keys().next().value
    if (firstKey !== undefined) resolutionCache.delete(firstKey)
  }
  resolutionCache.set(cacheKey, { fingerprint, value })
  return value
}

export function clearCustomizationsCache(): void {
  resolutionCache.clear()
}
