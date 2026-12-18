/** Dual-layer (global + project) Skills discovery, PromptConfig.skills bridge, and contained file reader. */
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { textPage } from '../projection/cards.js'
import type { PromptConfig } from '../projection/prompts.js'
import {
  candidateProjectRoots, firstParagraphPreview, isCustomizationItemAllowed, listDirEntriesSafe, normalizeSlug,
  parseFrontmatter, readTextSafe, safeContainedFile,
} from './shared.js'
import type { CustomizationScope, ResolvedSkill } from './types.js'

const IGNORED_SELF_SKILLS = new Set(['superagent', 'superagent-worker', 'superagent-watchdog'])

function registerSkillDirectory(
  target: Map<string, ResolvedSkill>,
  skillsParentDir: string,
  scope: CustomizationScope,
  skipSelfSkills = false,
): void {
  const dirs = listDirEntriesSafe(skillsParentDir)
    .filter(e => e.isDirectory)
    .sort((a, b) => a.name.localeCompare(b.name))

  for (const dir of dirs) {
    const skillDir = join(skillsParentDir, dir.name)
    const skillFile = join(skillDir, 'SKILL.md')
    const raw = readTextSafe(skillFile)
    if (!raw) continue

    const { attributes, body } = parseFrontmatter(raw)
    const rawName = typeof attributes.name === 'string' && attributes.name.trim()
      ? attributes.name.trim()
      : dir.name
    const name = normalizeSlug(rawName)
    if (skipSelfSkills && IGNORED_SELF_SKILLS.has(name)) continue

    const description = typeof attributes.description === 'string' && attributes.description.trim()
      ? attributes.description.trim()
      : firstParagraphPreview(body)

    target.delete(name)
    target.set(name, {
      name,
      description,
      scope,
      sourceKind: 'filesystem',
      sourcePath: skillFile,
      rootDir: skillDir,
    })
  }
}

export function loadSkills(params: {
  homeDir: string
  workspaceDir?: string
  worktreeDir?: string
  ecosystemCompat: boolean
  promptConfig?: Pick<PromptConfig, 'skills'>
  disabledSkills?: readonly string[]
  allowGlobalSkills?: readonly string[]
}): ResolvedSkill[] {
  const { homeDir, workspaceDir, worktreeDir, ecosystemCompat, promptConfig, disabledSkills = [], allowGlobalSkills } = params
  const skills = new Map<string, ResolvedSkill>()

  // 1. Global layer (low -> high precedence)
  if (ecosystemCompat) {
    const pluginsRoot = join(homeDir, '.gemini', 'config', 'plugins')
    const pluginDirs = listDirEntriesSafe(pluginsRoot)
      .filter(e => e.isDirectory)
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const plugin of pluginDirs) {
      registerSkillDirectory(skills, join(pluginsRoot, plugin.name, 'skills'), 'global')
    }
    registerSkillDirectory(skills, join(homeDir, '.gemini', 'antigravity', 'skills'), 'global', true)
    registerSkillDirectory(skills, join(homeDir, '.claude', 'skills'), 'global')
    registerSkillDirectory(skills, join(homeDir, '.agents', 'skills'), 'global')
  }

  for (const [rawName, inlineContent] of Object.entries(promptConfig?.skills ?? {})) {
    const text = inlineContent.trim()
    if (!text) continue
    const name = normalizeSlug(rawName)
    skills.delete(name)
    skills.set(name, {
      name,
      description: firstParagraphPreview(text),
      scope: 'global',
      sourceKind: 'prompt-config',
      sourcePath: `prompt-config:${rawName}`,
      inlineContent: text,
    })
  }

  registerSkillDirectory(skills, join(homeDir, '.superagent', 'skills'), 'global')

  // 2. Project layer (low -> high precedence; overrides global items of same name)
  for (const root of candidateProjectRoots(workspaceDir, worktreeDir)) {
    if (ecosystemCompat) {
      registerSkillDirectory(skills, join(root, '.github', 'skills'), 'project')
      registerSkillDirectory(skills, join(root, '.claude', 'skills'), 'project')
      registerSkillDirectory(skills, join(root, '.agent', 'skills'), 'project')
      registerSkillDirectory(skills, join(root, '.agents', 'skills'), 'project')
    }
    registerSkillDirectory(skills, join(root, 'skills'), 'project')
    registerSkillDirectory(skills, join(root, '.superagent', 'skills'), 'project')
  }

  return [...skills.values()].filter(skill =>
    isCustomizationItemAllowed({
      scope: skill.scope,
      identifiers: [skill.name],
      disabledPatterns: disabledSkills,
      allowGlobalPatterns: allowGlobalSkills,
    }),
  )
}

export function readResolvedSkillFile(
  skill: ResolvedSkill,
  subpath?: string,
  offset = 0,
  limit = 4000,
) {
  const cleanSubpath = subpath?.trim().replace(/^[\\/]+/, '') || 'SKILL.md'
  if (skill.sourceKind === 'prompt-config') {
    if (cleanSubpath !== 'SKILL.md') {
      throw new Error(`Prompt-config skill "${skill.name}" has no auxiliary file "${cleanSubpath}"`)
    }
    const page = textPage(`skill/${skill.name}`, skill.inlineContent ?? '', offset, limit)
    return {
      ...page,
      skill_name: skill.name,
      scope: skill.scope,
      file: 'SKILL.md',
    }
  }

  if (!skill.rootDir || !existsSync(skill.rootDir)) {
    throw new Error(`Skill directory does not exist for "${skill.name}"`)
  }
  const targetFile = safeContainedFile(skill.rootDir, cleanSubpath)
  const content = readTextSafe(targetFile)
  if (content === undefined) {
    throw new Error(`Unable to read skill file "${cleanSubpath}" for "${skill.name}"`)
  }
  const resource = cleanSubpath === 'SKILL.md' ? `skill/${skill.name}` : `skill/${skill.name}/${cleanSubpath}`
  const page = textPage(resource, content, offset, limit)
  return {
    ...page,
    skill_name: skill.name,
    scope: skill.scope,
    file: cleanSubpath,
  }
}
