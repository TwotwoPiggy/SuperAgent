/** Dual-layer (global + project) instruction rules & proactive policy rules loader. */
import { basename, extname, join } from 'node:path'
import { PolicyConfigSchema, RuleSchema, type Rule, type Settings } from '../policy/policy.js'
import {
  candidateProjectRoots, collectMarkdownFiles, isCustomizationItemAllowed, normalizeSlug, parseFrontmatter,
  readJsonSafe, readTextSafe,
} from './shared.js'
import type { CustomizationRole, CustomizationScope, ResolvedRuleFile } from './types.js'

const SELF_COPILOT_BLOCK_RE = /<!--\s*superagent:start\s*-->[\s\S]*?<!--\s*superagent:end\s*-->/gi
const SELF_QODER_RULE_RE = /^superagent-(?:router|worker)\.md$/i

function parseRuleMarkdown(
  id: string,
  name: string,
  scope: CustomizationScope,
  sourcePath: string,
  raw: string,
): ResolvedRuleFile | undefined {
  const { attributes, body } = parseFrontmatter(raw)
  const content = body.trim()
  if (!content) return undefined

  const description = typeof attributes.description === 'string' && attributes.description.trim()
    ? attributes.description.trim()
    : undefined

  let globs: string[] | undefined
  if (Array.isArray(attributes.globs)) {
    globs = attributes.globs.map(g => String(g).trim()).filter(Boolean)
  } else if (typeof attributes.globs === 'string' && attributes.globs.trim()) {
    globs = attributes.globs.split(',').map(g => g.trim()).filter(Boolean)
  }

  let roles: CustomizationRole[] | undefined
  const rawRoles = Array.isArray(attributes.roles)
    ? attributes.roles.map(r => String(r).trim())
    : typeof attributes.roles === 'string' && attributes.roles.trim()
      ? attributes.roles.split(',').map(r => r.trim())
      : undefined
  if (rawRoles?.length) {
    const valid = rawRoles.filter((r): r is CustomizationRole => r === 'orchestrator' || r === 'worker')
    if (valid.length) roles = valid
  }

  const explicitAlways = typeof attributes.alwaysApply === 'boolean' ? attributes.alwaysApply : undefined
  const alwaysApply = explicitAlways !== undefined ? explicitAlways : !(globs && globs.length > 0)

  return {
    id,
    name,
    scope,
    sourcePath,
    ...(description ? { description } : {}),
    ...(globs?.length ? { globs } : {}),
    alwaysApply,
    ...(roles ? { roles } : {}),
    content,
    byteLength: Buffer.byteLength(content, 'utf8'),
  }
}

function addSingleRuleFile(
  target: Map<string, ResolvedRuleFile>,
  opts: { id: string; name: string; scope: CustomizationScope; filePath: string; transform?: (raw: string) => string },
): void {
  const raw = readTextSafe(opts.filePath)
  if (!raw) return
  const text = opts.transform ? opts.transform(raw) : raw
  const parsed = parseRuleMarkdown(opts.id, opts.name, opts.scope, opts.filePath, text)
  if (!parsed) return
  target.delete(opts.id)
  target.set(opts.id, parsed)
}

function addRuleDirectory(
  target: Map<string, ResolvedRuleFile>,
  opts: { dirPath: string; scope: CustomizationScope; idPrefix: string; skipFile?: (fileName: string) => boolean },
): void {
  for (const filePath of collectMarkdownFiles(opts.dirPath)) {
    const fileName = basename(filePath)
    if (opts.skipFile?.(fileName)) continue
    const stem = basename(fileName, extname(fileName))
    const slug = normalizeSlug(stem)
    addSingleRuleFile(target, {
      id: `${opts.idPrefix}:${slug}`,
      name: stem,
      scope: opts.scope,
      filePath,
    })
  }
}

export function loadInstructionRules(params: {
  homeDir: string
  workspaceDir?: string
  worktreeDir?: string
  ecosystemCompat: boolean
  disabledRules?: readonly string[]
  allowGlobalRules?: readonly string[]
}): ResolvedRuleFile[] {
  const { homeDir, workspaceDir, worktreeDir, ecosystemCompat, disabledRules = [], allowGlobalRules } = params
  const rules = new Map<string, ResolvedRuleFile>()

  // 1. Global layer (low -> high precedence)
  if (ecosystemCompat) {
    addSingleRuleFile(rules, {
      id: 'gemini-global',
      name: 'GEMINI.md (Global)',
      scope: 'global',
      filePath: join(homeDir, '.gemini', 'GEMINI.md'),
    })
    addSingleRuleFile(rules, {
      id: 'claude-global',
      name: 'CLAUDE.md (Global)',
      scope: 'global',
      filePath: join(homeDir, '.claude', 'CLAUDE.md'),
    })
  }
  addSingleRuleFile(rules, {
    id: 'superagent-global-agents',
    name: 'AGENTS.md (Global)',
    scope: 'global',
    filePath: join(homeDir, '.superagent', 'AGENTS.md'),
  })
  addRuleDirectory(rules, {
    dirPath: join(homeDir, '.superagent', 'rules'),
    scope: 'global',
    idPrefix: 'rule',
  })

  // 2. Project layer (low -> high precedence; overrides global items of same ID)
  for (const root of candidateProjectRoots(workspaceDir, worktreeDir)) {
    if (ecosystemCompat) {
      addSingleRuleFile(rules, {
        id: 'copilot-instructions',
        name: 'copilot-instructions.md',
        scope: 'project',
        filePath: join(root, '.github', 'copilot-instructions.md'),
        transform: raw => raw.replace(SELF_COPILOT_BLOCK_RE, '').trim(),
      })
      addRuleDirectory(rules, {
        dirPath: join(root, '.qoder', 'rules'),
        scope: 'project',
        idPrefix: 'qoder',
        skipFile: name => SELF_QODER_RULE_RE.test(name),
      })
      addRuleDirectory(rules, {
        dirPath: join(root, '.cursor', 'rules'),
        scope: 'project',
        idPrefix: 'rule',
      })
      addRuleDirectory(rules, {
        dirPath: join(root, '.agent', 'rules'),
        scope: 'project',
        idPrefix: 'rule',
      })
      addSingleRuleFile(rules, {
        id: 'project-claude',
        name: 'CLAUDE.md',
        scope: 'project',
        filePath: join(root, 'CLAUDE.md'),
      })
      addSingleRuleFile(rules, {
        id: 'project-claude-local',
        name: 'CLAUDE.local.md',
        scope: 'project',
        filePath: join(root, 'CLAUDE.local.md'),
      })
    }

    addSingleRuleFile(rules, {
      id: 'project-agents',
      name: 'AGENTS.md',
      scope: 'project',
      filePath: join(root, 'AGENTS.md'),
    })
    addRuleDirectory(rules, {
      dirPath: join(root, '.superagent', 'rules'),
      scope: 'project',
      idPrefix: 'rule',
    })
  }

  return [...rules.values()].filter(rule =>
    isCustomizationItemAllowed({
      scope: rule.scope,
      identifiers: [rule.id, rule.name],
      disabledPatterns: disabledRules,
      allowGlobalPatterns: allowGlobalRules,
    }),
  )
}

export function loadEffectivePolicyRules(params: {
  settings?: Pick<Settings, 'policy'>
  workspaceDir?: string
  worktreeDir?: string
  warnings?: string[]
}): Rule[] {
  const baseRules = params.settings?.policy?.rules ?? PolicyConfigSchema.parse({}).rules
  const merged = new Map<string, Rule>(baseRules.map(rule => [rule.id, rule]))

  for (const root of candidateProjectRoots(params.workspaceDir, params.worktreeDir)) {
    const policyPath = join(root, '.superagent', 'policy.json')
    const parsed = readJsonSafe(policyPath, params.warnings)
    if (parsed === undefined) continue

    const rawList = Array.isArray(parsed)
      ? parsed
      : (parsed && typeof parsed === 'object' && Array.isArray((parsed as { rules?: unknown }).rules))
        ? (parsed as { rules: unknown[] }).rules
        : undefined

    if (!rawList) {
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && 'customizations' in parsed && !('rules' in parsed)) {
        continue
      }
      params.warnings?.push(`Ignored invalid project policy at ${policyPath}: expected array or { rules: [...] }`)
      continue
    }

    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue
      const candidateObj = item as Record<string, unknown>
      const existing = typeof candidateObj.id === 'string' ? merged.get(candidateObj.id) : undefined
      const combined = existing ? { ...existing, ...candidateObj } : candidateObj
      const res = RuleSchema.safeParse(combined)
      if (!res.success) {
        params.warnings?.push(`Skipped invalid rule in ${policyPath}: ${res.error.issues.map(i => i.message).join('; ')}`)
        continue
      }
      merged.set(res.data.id, res.data)
    }
  }

  return [...merged.values()]
}
