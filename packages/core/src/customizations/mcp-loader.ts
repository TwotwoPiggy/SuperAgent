/** Dual-layer (global + project) external MCP configuration loader with self-recursion guard and static schema pre-reading. */
import { basename, join } from 'node:path'
import {
  candidateProjectRoots, expandPlaceholders, isCustomizationItemAllowed, listDirEntriesSafe,
  readJsonSafe,
} from './shared.js'
import type { CustomizationScope, ResolvedMcpServer, ResolvedMcpToolSummary } from './types.js'

const SELF_SERVER_NAMES = new Set(['superagent', 'superagent-worker'])

function isSelfSuperagentMcp(name: string, command: string | undefined, args: readonly string[]): boolean {
  if (SELF_SERVER_NAMES.has(name.toLowerCase())) return true
  if (!command) return false
  const cmdBase = basename(command).toLowerCase()
  const mentionsCli = args.some(a => /superagent(?:\.js|\.ts)?$/i.test(a))
  const hasMcpSubcommand = args.includes('mcp')
  if (mentionsCli && hasMcpSubcommand) return true
  if ((cmdBase === 'superagent' || cmdBase === 'superagent.cmd' || cmdBase === 'superagent.exe') && hasMcpSubcommand) return true
  return false
}

function readStaticSchemaSummaries(
  serverName: string,
  homeDir: string,
  workspaceDir?: string,
  worktreeDir?: string,
): ResolvedMcpToolSummary[] | undefined {
  const dirs = [
    join(homeDir, '.gemini', 'antigravity', 'mcp', serverName),
    join(homeDir, '.superagent', 'mcp-schemas', serverName),
    ...candidateProjectRoots(workspaceDir, worktreeDir).map(root => join(root, '.superagent', 'mcp-schemas', serverName)),
  ]
  const summaries = new Map<string, ResolvedMcpToolSummary>()
  for (const dir of dirs) {
    const entries = listDirEntriesSafe(dir)
      .filter(e => e.isFile && e.name.toLowerCase().endsWith('.json'))
      .sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      const parsed = readJsonSafe(join(dir, entry.name))
      if (!parsed || typeof parsed !== 'object') continue
      const rec = parsed as Record<string, unknown>
      const toolName = typeof rec.name === 'string' && rec.name.trim() ? rec.name.trim() : undefined
      if (!toolName) continue
      const desc = typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim().slice(0, 160)
        : undefined
      summaries.set(toolName, { name: toolName, ...(desc ? { description: desc } : {}) })
      if (summaries.size >= 60) break
    }
  }
  return summaries.size ? [...summaries.values()] : undefined
}

function expandStringMap(
  raw: unknown,
  vars: Readonly<Record<string, string | undefined>>,
): Record<string, string> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') {
      out[k] = expandPlaceholders(String(v), vars)
    }
  }
  return Object.keys(out).length ? out : undefined
}

function parseMcpConfigFile(
  target: Map<string, ResolvedMcpServer>,
  opts: {
    filePath: string
    scope: CustomizationScope
    homeDir: string
    workspaceDir?: string
    worktreeDir?: string
    warnings?: string[]
  },
): void {
  const parsed = readJsonSafe(opts.filePath, opts.warnings)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return

  const doc = parsed as Record<string, unknown>
  const entries = (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers))
    ? (doc.mcpServers as Record<string, unknown>)
    : (doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers))
      ? (doc.servers as Record<string, unknown>)
      : undefined
  if (!entries) return

  const effectiveWorkspace = opts.worktreeDir || opts.workspaceDir
  const vars: Record<string, string | undefined> = {
    workspaceFolder: effectiveWorkspace,
    workspaceRoot: effectiveWorkspace,
    HOME: opts.homeDir,
    USERPROFILE: opts.homeDir,
  }

  for (const [name, rawVal] of Object.entries(entries)) {
    if (!rawVal || typeof rawVal !== 'object' || Array.isArray(rawVal)) continue
    const raw = rawVal as Record<string, unknown>

    const rawUrl = typeof raw.url === 'string' ? raw.url : typeof raw.serverUrl === 'string' ? raw.serverUrl : undefined
    const rawCommand = typeof raw.command === 'string' ? raw.command : undefined
    const rawArgs = Array.isArray(raw.args) ? raw.args.map(a => expandPlaceholders(String(a), vars)) : []
    const command = rawCommand ? expandPlaceholders(rawCommand, vars) : undefined

    if (isSelfSuperagentMcp(name, command, rawArgs)) {
      continue
    }

    const disabled = raw.disabled === true || raw.enabled === false
    const trust: 'default' | 'readonly' = raw.trust === 'readonly' ? 'readonly' : 'default'
    const eager = raw.eager === true

    if (disabled && !rawUrl && !command) {
      // Allow high-precedence project file to disable an inherited global server cleanly with { "disabled": true }
      const existing = target.get(name)
      if (existing) {
        target.set(name, { ...existing, scope: opts.scope, sourcePath: opts.filePath, disabled: true })
      }
      continue
    }

    const cachedToolSummaries = readStaticSchemaSummaries(name, opts.homeDir, opts.workspaceDir, opts.worktreeDir)

    if (rawUrl) {
      const url = expandPlaceholders(rawUrl, vars)
      const headers = expandStringMap(raw.headers, vars)
      target.delete(name)
      target.set(name, {
        name,
        scope: opts.scope,
        sourcePath: opts.filePath,
        transport: 'http',
        url,
        ...(headers ? { headers } : {}),
        ...(eager ? { eager } : {}),
        trust,
        ...(disabled ? { disabled } : {}),
        ...(cachedToolSummaries ? { cachedToolSummaries } : {}),
      })
      continue
    }

    if (command) {
      const env = expandStringMap(raw.env, vars)
      const cwd = typeof raw.cwd === 'string' && raw.cwd.trim()
        ? expandPlaceholders(raw.cwd.trim(), vars)
        : effectiveWorkspace
      target.delete(name)
      target.set(name, {
        name,
        scope: opts.scope,
        sourcePath: opts.filePath,
        transport: 'stdio',
        command,
        args: rawArgs,
        ...(env ? { env } : {}),
        ...(cwd ? { cwd } : {}),
        ...(eager ? { eager } : {}),
        trust,
        ...(disabled ? { disabled } : {}),
        ...(cachedToolSummaries ? { cachedToolSummaries } : {}),
      })
    }
  }
}

export function loadExternalMcpServers(params: {
  homeDir: string
  workspaceDir?: string
  worktreeDir?: string
  ecosystemCompat: boolean
  disabledMcpServers?: readonly string[]
  allowGlobalMcpServers?: readonly string[]
  warnings?: string[]
}): ResolvedMcpServer[] {
  const { homeDir, workspaceDir, worktreeDir, ecosystemCompat, disabledMcpServers = [], allowGlobalMcpServers, warnings } = params
  const servers = new Map<string, ResolvedMcpServer>()

  // 1. Global layer (low -> high precedence)
  const globalFiles = [
    ...(ecosystemCompat
      ? [
          join(homeDir, '.gemini', 'config', 'mcp_config.json'),
          join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
          join(homeDir, '.cursor', 'mcp.json'),
          join(homeDir, '.claude.json'),
        ]
      : []),
    join(homeDir, '.superagent', 'mcp.json'),
  ]
  for (const filePath of globalFiles) {
    parseMcpConfigFile(servers, { filePath, scope: 'global', homeDir, workspaceDir, worktreeDir, warnings })
  }

  // 2. Project layer (low -> high precedence; overrides global servers of same name)
  for (const root of candidateProjectRoots(workspaceDir, worktreeDir)) {
    const projectFiles = [
      ...(ecosystemCompat
        ? [
            join(root, '.vscode', 'mcp.json'),
            join(root, '.mcp.json'),
          ]
        : []),
      join(root, '.superagent', 'mcp.json'),
    ]
    for (const filePath of projectFiles) {
      parseMcpConfigFile(servers, { filePath, scope: 'project', homeDir, workspaceDir, worktreeDir, warnings })
    }
  }

  return [...servers.values()].filter(s =>
    !s.disabled && isCustomizationItemAllowed({
      scope: s.scope,
      identifiers: [s.name],
      disabledPatterns: disabledMcpServers,
      allowGlobalPatterns: allowGlobalMcpServers,
    }),
  )
}
