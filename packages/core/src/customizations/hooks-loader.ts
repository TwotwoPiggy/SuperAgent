/** Dual-layer (global + project) cross-harness Hooks loader (.superagent, Antigravity hooks.json, Claude settings#hooks). */
import { dirname, join } from 'node:path'
import {
  candidateProjectRoots, expandPlaceholders, isCustomizationItemAllowed, listDirEntriesSafe,
  normalizeSlug, readJsonSafe,
} from './shared.js'
import type {
  CustomizationScope, HookEventName, HookSourceFormat, ResolvedHookGroup, ResolvedHookHandler,
} from './types.js'

const VALID_HOOK_EVENTS: readonly HookEventName[] = ['SessionStart', 'PreToolUse', 'PostToolUse', 'Stop']
const VALID_HOOK_EVENT_SET = new Set<string>(VALID_HOOK_EVENTS)
const DEFAULT_HOOK_TIMEOUT_SEC = 30

function normalizeTimeoutSeconds(raw: unknown): number {
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    return Math.min(Math.max(1, Math.round(raw)), 600)
  }
  return DEFAULT_HOOK_TIMEOUT_SEC
}

function validateMatcherRegex(matcher: string | undefined, filePath: string, groupName: string, warnings?: string[]): boolean {
  if (!matcher || matcher === '*') return true
  try {
    // Validate regex syntax eagerly so invalid matchers never throw mid-turn in HookRunner
    new RegExp(matcher)
    return true
  } catch (err) {
    warnings?.push(`Skipped hook handler in ${filePath} (${groupName}): invalid matcher regex "${matcher}" (${err instanceof Error ? err.message : String(err)})`)
    return false
  }
}

function parseEventHandlers(
  event: HookEventName,
  rawList: unknown,
  ctx: {
    filePath: string
    groupName: string
    workingDir: string
    pluginRoot?: string
    vars: Readonly<Record<string, string | undefined>>
    warnings?: string[]
  },
): ResolvedHookHandler[] {
  if (!Array.isArray(rawList)) return []
  const out: ResolvedHookHandler[] = []

  const pushCommandObj = (obj: Record<string, unknown>, matcher?: string) => {
    const rawType = typeof obj.type === 'string' ? obj.type.trim() : 'command'
    if (rawType !== 'command') {
      ctx.warnings?.push(`Skipped unsupported hook type "${rawType}" in ${ctx.filePath} (${ctx.groupName}:${event})`)
      return
    }
    const rawCmd = typeof obj.command === 'string' ? obj.command.trim() : ''
    if (!rawCmd) {
      ctx.warnings?.push(`Skipped hook handler missing command in ${ctx.filePath} (${ctx.groupName}:${event})`)
      return
    }
    if (!validateMatcherRegex(matcher, ctx.filePath, ctx.groupName, ctx.warnings)) {
      return
    }
    const expandedCmd = expandPlaceholders(rawCmd, ctx.vars)
    out.push({
      event,
      ...(matcher && matcher !== '*' ? { matcher } : {}),
      type: 'command',
      command: expandedCmd,
      timeoutSeconds: normalizeTimeoutSeconds(obj.timeout),
      workingDir: ctx.workingDir,
      ...(ctx.pluginRoot ? { pluginRoot: ctx.pluginRoot } : {}),
    })
  }

  for (const item of rawList) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    if (Array.isArray(rec.hooks)) {
      const matcher = typeof rec.matcher === 'string' ? rec.matcher.trim() : undefined
      for (const nested of rec.hooks) {
        if (!nested || typeof nested !== 'object' || Array.isArray(nested)) continue
        pushCommandObj(nested as Record<string, unknown>, matcher)
      }
    } else if ('command' in rec) {
      const matcher = typeof rec.matcher === 'string' ? rec.matcher.trim() : undefined
      pushCommandObj(rec, matcher)
    }
  }
  return out
}

function parseHooksContainer(
  target: Map<string, ResolvedHookGroup>,
  rawContainer: Record<string, unknown>,
  opts: {
    filePath: string
    scope: CustomizationScope
    format: HookSourceFormat
    defaultGroupId: string
    defaultGroupName: string
    workingDir: string
    pluginRoot?: string
    vars: Readonly<Record<string, string | undefined>>
    warnings?: string[]
  },
): void {
  const keys = Object.keys(rawContainer)
  if (!keys.length) return

  // Detect flat event-keyed container (Claude `settings.json#hooks` or top-level `{ PreToolUse: [...] }`)
  const hasTopLevelEvent = keys.some(k => VALID_HOOK_EVENT_SET.has(k))
  if (hasTopLevelEvent) {
    const enabled = rawContainer.enabled !== false && rawContainer.disabled !== true
    const handlers: ResolvedHookHandler[] = []
    for (const event of VALID_HOOK_EVENTS) {
      if (event in rawContainer) {
        handlers.push(...parseEventHandlers(event, rawContainer[event], {
          filePath: opts.filePath,
          groupName: opts.defaultGroupName,
          workingDir: opts.workingDir,
          pluginRoot: opts.pluginRoot,
          vars: opts.vars,
          warnings: opts.warnings,
        }))
      }
    }
    if (!enabled || handlers.length > 0) {
      target.delete(opts.defaultGroupId)
      target.set(opts.defaultGroupId, {
        id: opts.defaultGroupId,
        name: opts.defaultGroupName,
        scope: opts.scope,
        format: opts.format,
        sourcePath: opts.filePath,
        enabled,
        handlers,
      })
    }
    return
  }

  // Named hook groups container (Antigravity `hooks.json` & `.superagent/hooks.json`)
  for (const [rawName, groupVal] of Object.entries(rawContainer)) {
    if (!groupVal || typeof groupVal !== 'object' || Array.isArray(groupVal)) continue
    const groupObj = groupVal as Record<string, unknown>
    const id = normalizeSlug(rawName)
    const enabled = groupObj.enabled !== false && groupObj.disabled !== true
    const handlers: ResolvedHookHandler[] = []
    for (const event of VALID_HOOK_EVENTS) {
      if (event in groupObj) {
        handlers.push(...parseEventHandlers(event, groupObj[event], {
          filePath: opts.filePath,
          groupName: rawName,
          workingDir: opts.workingDir,
          pluginRoot: opts.pluginRoot,
          vars: opts.vars,
          warnings: opts.warnings,
        }))
      }
    }
    if (!enabled) {
      // Allow higher-precedence project file to disable an inherited global hook group cleanly
      target.delete(id)
      target.set(id, {
        id,
        name: rawName,
        scope: opts.scope,
        format: opts.format,
        sourcePath: opts.filePath,
        enabled: false,
        handlers: [],
      })
      continue
    }
    if (handlers.length > 0) {
      target.delete(id)
      target.set(id, {
        id,
        name: rawName,
        scope: opts.scope,
        format: opts.format,
        sourcePath: opts.filePath,
        enabled: true,
        handlers,
      })
    }
  }
}

function parseHooksJsonFile(
  target: Map<string, ResolvedHookGroup>,
  opts: {
    filePath: string
    scope: CustomizationScope
    format: HookSourceFormat
    homeDir: string
    workspaceDir?: string
    worktreeDir?: string
    pluginRoot?: string
    defaultGroupId?: string
    defaultGroupName?: string
    claudeSettingsWrapper?: boolean
    warnings?: string[]
  },
): void {
  const parsed = readJsonSafe(opts.filePath, opts.warnings)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return
  const doc = parsed as Record<string, unknown>

  const container = opts.claudeSettingsWrapper
    ? (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) ? (doc.hooks as Record<string, unknown>) : undefined)
    : (doc.hooks && typeof doc.hooks === 'object' && !Array.isArray(doc.hooks) && Object.keys(doc).every(k => k === 'hooks' || k === '$schema')
        ? (doc.hooks as Record<string, unknown>)
        : doc)
  if (!container) return

  const effectiveWorkspace = opts.worktreeDir || opts.workspaceDir
  const vars: Record<string, string | undefined> = {
    workspaceFolder: effectiveWorkspace,
    workspaceRoot: effectiveWorkspace,
    HOME: opts.homeDir,
    USERPROFILE: opts.homeDir,
    ...(opts.pluginRoot ? { PLUGIN_ROOT: opts.pluginRoot } : {}),
  }

  const defaultWorkingDir = opts.pluginRoot
    ?? (opts.scope === 'project' && effectiveWorkspace ? effectiveWorkspace : dirname(opts.filePath))

  parseHooksContainer(target, container, {
    filePath: opts.filePath,
    scope: opts.scope,
    format: opts.format,
    defaultGroupId: opts.defaultGroupId ?? `${opts.format}-hooks`,
    defaultGroupName: opts.defaultGroupName ?? `${opts.format} hooks`,
    workingDir: defaultWorkingDir,
    pluginRoot: opts.pluginRoot,
    vars,
    warnings: opts.warnings,
  })
}

export function loadHooks(params: {
  homeDir: string
  workspaceDir?: string
  worktreeDir?: string
  ecosystemCompat: boolean
  includeGlobalEcosystemHooks?: boolean
  disabledHooks?: readonly string[]
  allowGlobalHooks?: readonly string[]
  warnings?: string[]
}): ResolvedHookGroup[] {
  const {
    homeDir, workspaceDir, worktreeDir, ecosystemCompat,
    includeGlobalEcosystemHooks = false,
    disabledHooks = [], allowGlobalHooks, warnings,
  } = params
  const groups = new Map<string, ResolvedHookGroup>()

  // 1. Global layer (low -> high precedence)
  // @biz BIZ-20261206-01 [RULE-02]: 宿主全局 IDE Hooks (如 ask-question-guard / yongle-autonomous) 仅在显式开启或被 allowGlobalHooks 点名时继承，防后台 Worker 误触发交互脚本
  const shouldLoadGlobalEcosystem = ecosystemCompat && (includeGlobalEcosystemHooks || (allowGlobalHooks !== undefined && allowGlobalHooks.length > 0))
  if (shouldLoadGlobalEcosystem) {
    const pluginsRoot = join(homeDir, '.gemini', 'config', 'plugins')
    const pluginDirs = listDirEntriesSafe(pluginsRoot)
      .filter(e => e.isDirectory)
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const plugin of pluginDirs) {
      const pluginRoot = join(pluginsRoot, plugin.name)
      for (const relHook of [join('hooks', 'hooks.json'), 'hooks.json']) {
        parseHooksJsonFile(groups, {
          filePath: join(pluginRoot, relHook),
          scope: 'global',
          format: 'antigravity',
          homeDir,
          workspaceDir,
          worktreeDir,
          pluginRoot,
          defaultGroupId: `plugin-${normalizeSlug(plugin.name)}-hooks`,
          defaultGroupName: `${plugin.name} hooks`,
          warnings,
        })
      }
    }
    parseHooksJsonFile(groups, {
      filePath: join(homeDir, '.gemini', 'config', 'hooks.json'),
      scope: 'global',
      format: 'antigravity',
      homeDir,
      workspaceDir,
      worktreeDir,
      defaultGroupId: 'antigravity-global-hooks',
      defaultGroupName: 'Antigravity Global Hooks',
      warnings,
    })
    parseHooksJsonFile(groups, {
      filePath: join(homeDir, '.gemini', 'antigravity', 'hooks.json'),
      scope: 'global',
      format: 'antigravity',
      homeDir,
      workspaceDir,
      worktreeDir,
      defaultGroupId: 'antigravity-app-hooks',
      defaultGroupName: 'Antigravity Hooks',
      warnings,
    })
    parseHooksJsonFile(groups, {
      filePath: join(homeDir, '.claude', 'settings.json'),
      scope: 'global',
      format: 'claude',
      homeDir,
      workspaceDir,
      worktreeDir,
      defaultGroupId: 'claude-global-hooks',
      defaultGroupName: 'Claude Global Hooks',
      claudeSettingsWrapper: true,
      warnings,
    })
  }

  parseHooksJsonFile(groups, {
    filePath: join(homeDir, '.superagent', 'hooks.json'),
    scope: 'global',
    format: 'superagent',
    homeDir,
    workspaceDir,
    worktreeDir,
    defaultGroupId: 'superagent-global-hooks',
    defaultGroupName: 'SuperAgent Global Hooks',
    warnings,
  })

  // 2. Project layer (low -> high precedence; overrides global groups of same ID)
  for (const root of candidateProjectRoots(workspaceDir, worktreeDir)) {
    if (ecosystemCompat) {
      parseHooksJsonFile(groups, {
        filePath: join(root, '.agents', 'hooks.json'),
        scope: 'project',
        format: 'antigravity',
        homeDir,
        workspaceDir,
        worktreeDir,
        defaultGroupId: 'agents-project-hooks',
        defaultGroupName: '.agents Hooks',
        warnings,
      })
      parseHooksJsonFile(groups, {
        filePath: join(root, '.agent', 'hooks.json'),
        scope: 'project',
        format: 'antigravity',
        homeDir,
        workspaceDir,
        worktreeDir,
        defaultGroupId: 'agent-project-hooks',
        defaultGroupName: '.agent Hooks',
        warnings,
      })
      parseHooksJsonFile(groups, {
        filePath: join(root, '.claude', 'settings.json'),
        scope: 'project',
        format: 'claude',
        homeDir,
        workspaceDir,
        worktreeDir,
        defaultGroupId: 'claude-project-hooks',
        defaultGroupName: 'Claude Project Hooks',
        claudeSettingsWrapper: true,
        warnings,
      })
      parseHooksJsonFile(groups, {
        filePath: join(root, '.claude', 'settings.local.json'),
        scope: 'project',
        format: 'claude',
        homeDir,
        workspaceDir,
        worktreeDir,
        defaultGroupId: 'claude-local-hooks',
        defaultGroupName: 'Claude Local Hooks',
        claudeSettingsWrapper: true,
        warnings,
      })
    }

    parseHooksJsonFile(groups, {
      filePath: join(root, '.superagent', 'hooks.json'),
      scope: 'project',
      format: 'superagent',
      homeDir,
      workspaceDir,
      worktreeDir,
      defaultGroupId: 'superagent-project-hooks',
      defaultGroupName: 'SuperAgent Project Hooks',
      warnings,
    })
  }

  return [...groups.values()].filter(group =>
    group.enabled && isCustomizationItemAllowed({
      scope: group.scope,
      identifiers: [group.id, group.name],
      disabledPatterns: disabledHooks,
      allowGlobalPatterns: allowGlobalHooks,
    }),
  )
}
