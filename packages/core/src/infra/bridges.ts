/** Optional ecosystem bridge detector for zhifangsi, yongle-dadian, and sansheng-liubu. */
import { execFileSync } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join, relative, resolve } from 'node:path'
import type { GateFinding } from '../domain/gates.js'
import type { Settings } from '../policy/policy.js'

export interface BridgeDetection {
  enabled: boolean
  detected: boolean
  pluginDir?: string
  mcpConfigPath?: string
  cliPath?: string
}

export interface EcosystemBridgeStatus {
  zhifangsi: {
    enabled: boolean
    detected: boolean
    codebaseMapPath?: string
    wikiDir?: string
    storageMode?: 'local' | 'centralized' | 'custom'
  }
  yongle: {
    enabled: boolean
    detected: boolean
    mode?: 'mcp' | 'core' | 'skill'
    coreDir?: string
    mcpServerPath?: string
    levels?: string[]
  }
  sansheng: { enabled: boolean; detected: boolean; taskBoardPath?: string }
  agyFast: BridgeDetection
}

function detectYongleMcpConfig(workspaceDir: string, home: string): { configured: boolean; mcpServerPath?: string } {
  const candidates = [
    join(workspaceDir, '.superagent', 'mcp.json'),
    join(workspaceDir, '.vscode', 'mcp.json'),
    join(workspaceDir, '.mcp.json'),
    join(home, '.superagent', 'mcp.json'),
    join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    join(home, '.gemini', 'config', 'mcp_config.json'),
    join(home, '.cursor', 'mcp.json'),
    join(home, '.claude.json'),
  ]
  for (const filePath of candidates) {
    const doc = readJsonSilent(filePath)
    if (!doc) continue
    const entries = (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers))
      ? (doc.mcpServers as Record<string, unknown>)
      : (doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers))
        ? (doc.servers as Record<string, unknown>)
        : undefined
    if (!entries) continue
    for (const [name, val] of Object.entries(entries)) {
      if (!/^yongle(?:[-_]?dadian)?$/i.test(name)) continue
      if (!val || typeof val !== 'object') continue
      const rec = val as Record<string, unknown>
      if (rec.disabled === true || rec.enabled === false) continue
      const args = Array.isArray(rec.args) ? rec.args.map(String) : []
      const scriptArg = args.find(a => /yongle-mcp-server\.js$/i.test(a))
      return { configured: true, ...(scriptArg && existsSync(scriptArg) ? { mcpServerPath: scriptArg } : {}) }
    }
  }
  return { configured: false }
}

function detectYongleInstallDir(home: string): { coreDir?: string; mcpServerPath?: string } {
  const roots = [
    process.env.YONGLE_INSTALL_DIR,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length > 0)

  const manifestCandidates = [
    join(home, '.gemini', 'antigravity', 'yongle', 'install-manifest.json'),
    join(home, '.copilot', 'yongle', 'install-manifest.json'),
    join(home, '.claude', 'yongle', 'install-manifest.json'),
  ]
  for (const mPath of manifestCandidates) {
    const manifest = readJsonSilent(mPath)
    if (manifest && typeof manifest.source === 'string' && manifest.source.trim()) {
      roots.push(manifest.source.trim())
    }
  }

  for (const root of roots) {
    const coreIdx = join(root, 'scripts', 'core', 'index.js')
    const mcpPath = join(root, 'scripts', 'yongle-mcp-server.js')
    if (existsSync(coreIdx)) {
      return {
        coreDir: join(root, 'scripts', 'core'),
        ...(existsSync(mcpPath) ? { mcpServerPath: mcpPath } : {}),
      }
    }
  }
  return {}
}

function normalizePathKey(p: string): string {
  const norm = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function readJsonSilent(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function probeZhifangsiStorage(
  workspaceDir: string,
  home: string,
): { detected: boolean; wikiDir?: string; storageMode?: 'local' | 'centralized' | 'custom' } {
  const wsKey = normalizePathKey(workspaceDir)
  const localConfig = readJsonSilent(join(workspaceDir, '.zhifangsi.json'))
  if (localConfig) {
    const wikiDir = typeof localConfig.wikiDir === 'string' && localConfig.wikiDir.trim()
      ? resolve(workspaceDir, localConfig.wikiDir.trim())
      : undefined
    const mode = localConfig.storageMode === 'centralized'
      ? 'centralized'
      : localConfig.storageMode === 'local'
        ? 'local'
        : wikiDir
          ? 'custom'
          : undefined
    return { detected: true, ...(wikiDir ? { wikiDir } : {}), ...(mode ? { storageMode: mode } : {}) }
  }

  const localInvariants = join(workspaceDir, 'wiki', 'invariants')
  if (existsSync(localInvariants)) {
    return { detected: true, wikiDir: join(workspaceDir, 'wiki'), storageMode: 'local' }
  }

  const zfsHome = join(home, '.zhifangsi')
  const globalCfg = readJsonSilent(join(zfsHome, 'config.json'))
  const vaultDir = typeof globalCfg?.vaultDir === 'string' && globalCfg.vaultDir.trim()
    ? resolve(globalCfg.vaultDir.trim())
    : join(zfsHome, 'vault')

  if (globalCfg?.repoOverrides && typeof globalCfg.repoOverrides === 'object') {
    for (const [repoKey, targetWiki] of Object.entries(globalCfg.repoOverrides as Record<string, unknown>)) {
      if (typeof targetWiki === 'string' && targetWiki.trim() && normalizePathKey(repoKey) === wsKey) {
        return { detected: true, wikiDir: resolve(targetWiki.trim()), storageMode: 'custom' }
      }
    }
  }

  const registry = readJsonSilent(join(vaultDir, 'registry.json'))
  if (registry && Array.isArray(registry.repos)) {
    for (const rawEntry of registry.repos) {
      if (!rawEntry || typeof rawEntry !== 'object') continue
      const entry = rawEntry as Record<string, unknown>
      if (typeof entry.repoPath === 'string' && normalizePathKey(entry.repoPath) === wsKey) {
        const wikiDir = typeof entry.wikiDir === 'string' ? entry.wikiDir : undefined
        const mode = entry.storageMode === 'centralized' || entry.storageMode === 'local' || entry.storageMode === 'custom'
          ? entry.storageMode
          : undefined
        return { detected: true, ...(wikiDir ? { wikiDir } : {}), ...(mode ? { storageMode: mode } : {}) }
      }
    }
  }

  return { detected: false }
}

function detectAgyFastBridge(
  workspaceDir: string,
  home: string,
  enabled: boolean,
): BridgeDetection {
  const pluginCandidates = [
    join(home, '.gemini', 'config', 'plugins', 'agy-fast'),
    join(workspaceDir, '.agents', 'plugins', 'agy-fast'),
  ]
  const pluginDir = pluginCandidates.find(p => existsSync(p))

  const mcpCandidates = [
    join(home, '.gemini', 'antigravity', 'mcp_config.json'),
    join(home, '.gemini', 'config', 'mcp_config.json'),
    join(workspaceDir, '.vscode', 'mcp.json'),
    join(workspaceDir, '.mcp.json'),
    join(workspaceDir, '.superagent', 'mcp.json'),
  ]
  let mcpConfigPath: string | undefined
  for (const filePath of mcpCandidates) {
    const doc = readJsonSilent(filePath)
    if (!doc) continue
    const entries = (doc.mcpServers && typeof doc.mcpServers === 'object' && !Array.isArray(doc.mcpServers))
      ? (doc.mcpServers as Record<string, unknown>)
      : (doc.servers && typeof doc.servers === 'object' && !Array.isArray(doc.servers))
        ? (doc.servers as Record<string, unknown>)
        : undefined
    if (!entries) continue
    const matched = Object.entries(entries).some(([name, val]) => {
      if (!/^agy[-_]?fast(?:[-_]?fast)?$/i.test(name)) return false
      if (!val || typeof val !== 'object') return false
      const rec = val as Record<string, unknown>
      return rec.disabled !== true && rec.enabled !== false
    })
    if (matched) {
      mcpConfigPath = filePath
      break
    }
  }

  let cliPath: string | undefined
  const pathEnv = process.env.PATH ?? ''
  if (pathEnv) {
    const binNames = process.platform === 'win32'
      ? ['agy-fast-mcp', 'agy-fast-mcp.cmd', 'agy-fast-mcp.exe', 'agy-fast-mcp.mjs']
      : ['agy-fast-mcp']
    for (const dir of pathEnv.split(delimiter).map(s => s.trim()).filter(Boolean)) {
      const hit = binNames.map(bin => join(dir, bin)).find(candidate => existsSync(candidate))
      if (hit) {
        cliPath = hit
        break
      }
    }
  }

  const detected = Boolean(pluginDir || mcpConfigPath || cliPath)
  return {
    enabled,
    detected,
    ...(pluginDir ? { pluginDir } : {}),
    ...(mcpConfigPath ? { mcpConfigPath } : {}),
    ...(cliPath ? { cliPath } : {}),
  }
}

export function detectEcosystemBridges(
  workspaceDir: string,
  settings?: { bridges?: Partial<Settings['bridges']> },
  home = process.env.USERPROFILE || process.env.HOME || homedir(),
): EcosystemBridgeStatus {
  const cfg = { zhifangsi: true, yongle: true, sansheng: true, agyFast: true, ...settings?.bridges }
  const skillsRoot = join(home, '.gemini', 'antigravity', 'skills')
  const pluginsRoot = join(home, '.gemini', 'config', 'plugins')

  const mapPath = join(workspaceDir, 'CODEBASE_MAP.md')
  const storageProbe = probeZhifangsiStorage(workspaceDir, home)
  const zfsMarkers = [
    mapPath,
    join(skillsRoot, 'zhifangsi', 'SKILL.md'),
    join(home, '.superagent', 'skills', 'zhifangsi', 'SKILL.md'),
    join(home, '.superagent', 'mcp-schemas', 'zhifangsi'),
    join(home, '.copilot', 'skills', 'zhifangsi', 'SKILL.md'),
    join(home, '.dsh', 'skills', 'zhifangsi', 'SKILL.md'),
    join(home, '.zhifangsi', 'install-manifest.json'),
  ]
  const zfsDetected = storageProbe.detected || zfsMarkers.some(p => existsSync(p))

  // @biz BIZ-20261205-01 [RULE-01]: 全路径探测永乐大典(环境变量/三级库/MCP/多宿主Skills)，解绑单一 Antigravity 目录依赖
  const projectYongleDir = join(workspaceDir, '.planning', 'yongle')
  const userYongleDir = process.env.YONGLE_HOME?.trim() || join(home, '.yongle_knowledge')
  const globalYongleDir = process.env.YONGLE_GLOBAL_HOME?.trim() || ''

  const hasProjectLevel = existsSync(join(projectYongleDir, 'yongle.db'))
    || existsSync(join(projectYongleDir, 'memory'))
    || existsSync(join(projectYongleDir, 'drafts'))
  const hasUserLevel = existsSync(join(userYongleDir, 'config.json'))
    || existsSync(join(userYongleDir, 'yongle.db'))
    || existsSync(join(userYongleDir, 'memory'))
    || existsSync(join(userYongleDir, 'drafts'))
  const hasGlobalLevel = Boolean(globalYongleDir) && (
    existsSync(join(globalYongleDir, 'yongle.db'))
    || existsSync(join(globalYongleDir, 'memory'))
  )

  const levels: string[] = []
  if (hasProjectLevel) levels.push('project')
  if (hasUserLevel) levels.push('user')
  if (hasGlobalLevel) levels.push('global')

  const mcpProbe = detectYongleMcpConfig(workspaceDir, home)
  const installProbe = detectYongleInstallDir(home)
  const mcpServerPath = mcpProbe.mcpServerPath ?? installProbe.mcpServerPath

  const skillCandidates = [
    join(skillsRoot, 'yongle-search', 'SKILL.md'),
    join(pluginsRoot, 'yongle-plugin', 'skills', 'yongle-search', 'SKILL.md'),
    join(home, '.claude', 'skills', 'yongle-search', 'SKILL.md'),
    join(home, '.copilot', 'skills', 'yongle-search', 'SKILL.md'),
    join(home, '.agents', 'skills', 'yongle-search', 'SKILL.md'),
    join(workspaceDir, '.github', 'skills', 'yongle-search', 'SKILL.md'),
  ]
  const hasSkill = skillCandidates.some(p => existsSync(p))

  const yongleDetected = mcpProbe.configured
    || Boolean(installProbe.coreDir)
    || levels.length > 0
    || hasSkill

  const yongleMode: 'mcp' | 'core' | 'skill' | undefined = mcpProbe.configured || mcpServerPath
    ? 'mcp'
    : (installProbe.coreDir || levels.length > 0)
      ? 'core'
      : hasSkill
        ? 'skill'
        : undefined

  const sanshengTask = join(workspaceDir, '.sansheng', 'TASK.md')
  const sanshengContext = join(workspaceDir, '.sansheng', 'context')
  const sanshengSkillCandidates = [
    join(skillsRoot, 'sansheng-liubu', 'SKILL.md'),
    join(home, '.copilot', 'skills', 'sansheng-liubu', 'SKILL.md'),
    join(home, '.claude', 'skills', 'sansheng-liubu', 'SKILL.md'),
    join(home, '.agents', 'skills', 'sansheng-liubu', 'SKILL.md'),
    join(workspaceDir, '.github', 'skills', 'sansheng-liubu', 'SKILL.md'),
  ]
  const sanshengDetected = existsSync(sanshengTask) || existsSync(sanshengContext) || sanshengSkillCandidates.some(p => existsSync(p))

  return {
    zhifangsi: {
      enabled: cfg.zhifangsi,
      detected: zfsDetected,
      ...(existsSync(mapPath) ? { codebaseMapPath: mapPath } : {}),
      ...(storageProbe.wikiDir ? { wikiDir: storageProbe.wikiDir } : {}),
      ...(storageProbe.storageMode ? { storageMode: storageProbe.storageMode } : {}),
    },
    yongle: {
      enabled: cfg.yongle,
      detected: yongleDetected,
      ...(yongleMode ? { mode: yongleMode } : {}),
      ...(installProbe.coreDir ? { coreDir: installProbe.coreDir } : {}),
      ...(mcpServerPath ? { mcpServerPath } : {}),
      ...(levels.length ? { levels } : {}),
    },
    sansheng: { enabled: cfg.sansheng, detected: sanshengDetected, ...(existsSync(sanshengTask) ? { taskBoardPath: sanshengTask } : {}) },
    agyFast: detectAgyFastBridge(workspaceDir, home, cfg.agyFast),
  }
}

export function buildWorkerBridgeGuidance(
  status: EcosystemBridgeStatus,
  enabled?: Partial<Settings['bridges']>,
): string {
  const hints: string[] = []
  if ((enabled?.zhifangsi ?? true) && status.zhifangsi.enabled && status.zhifangsi.detected) {
    const target = status.zhifangsi.codebaseMapPath ?? status.zhifangsi.wikiDir ?? 'CODEBASE_MAP.md'
    hints.push(`- [zhifangsi] Before cross-module edits, inspect ${target} via \`superagent_read("zfs/index")\` / \`superagent_read("zfs/skeleton/<path>")\` (or \`zhifangsi_map\` / \`zhifangsi_check_invariants\` MCP tools) to preserve architecture boundaries.`)
  }
  if ((enabled?.yongle ?? true) && status.yongle.enabled && status.yongle.detected) {
    hints.push('- [yongle-dadian] Recall prior pitfalls via `superagent_read("yongle/search:<query>")` / `superagent_read("yongle/<level>/<id>")` (or `yongle_search` / `yongle_recall` MCP tools) before complex debugging; never mutate the formal knowledge base on speculative runs.')
  }
  if ((enabled?.sansheng ?? true) && status.sansheng.enabled && status.sansheng.detected) {
    const board = status.sansheng.taskBoardPath ?? '`.sansheng/TASK.md`'
    hints.push(`- [sansheng-liubu] Inspect ${board} via \`superagent_read("sansheng/board")\` / \`superagent_read("sansheng/<id>")\`, preserve existing \`@biz\`/\`@why\` anchors, and report outer Ticket progress via \`superagent_worker_report\`.`)
  }
  if ((enabled?.agyFast ?? true) && status.agyFast?.enabled && status.agyFast?.detected) {
    hints.push('- [agy-fast] Batch >=2 searches or readonly git queries via `batch_search`, inspect large/multi-file targets with `quick_outline` first, apply multi-hunk/multi-file edits with `apply_edits` (inline `verify`), and run >=2 checks via `run_checks`; delegate >150k-token sessions or bulk image audits to a subagent returning text-only findings.')
  }
  return hints.join('\n')
}

export interface ZhifangsiRepoCard {
  slug: string
  name: string
  repoPath: string
  wikiDir: string
  storageMode: 'local' | 'centralized' | 'custom'
  summary?: string
  techStack?: string
  modules?: string[]
  workflows?: string[]
  keywords?: string[]
}

export function loadZhifangsiRepoCards(
  home = process.env.USERPROFILE || process.env.HOME || homedir(),
): ZhifangsiRepoCard[] {
  const zfsHome = join(home, '.zhifangsi')
  const globalCfg = readJsonSilent(join(zfsHome, 'config.json'))
  const vaultDir = typeof globalCfg?.vaultDir === 'string' && globalCfg.vaultDir.trim()
    ? resolve(globalCfg.vaultDir.trim())
    : join(zfsHome, 'vault')
  const registry = readJsonSilent(join(vaultDir, 'registry.json'))
  if (!registry || !Array.isArray(registry.repos)) return []

  const cards: ZhifangsiRepoCard[] = []
  for (const raw of registry.repos) {
    if (!raw || typeof raw !== 'object') continue
    const rec = raw as Record<string, unknown>
    if (typeof rec.repoPath !== 'string' || typeof rec.slug !== 'string') continue
    const mode = rec.storageMode === 'centralized' || rec.storageMode === 'custom' ? rec.storageMode : 'local'
    cards.push({
      slug: rec.slug,
      name: typeof rec.name === 'string' ? rec.name : rec.slug,
      repoPath: rec.repoPath,
      wikiDir: typeof rec.wikiDir === 'string' ? rec.wikiDir : join(rec.repoPath, 'wiki'),
      storageMode: mode,
      ...(typeof rec.summary === 'string' && rec.summary.trim() ? { summary: rec.summary.trim().slice(0, 200) } : {}),
      ...(typeof rec.techStack === 'string' && rec.techStack.trim() ? { techStack: rec.techStack.trim().slice(0, 120) } : {}),
      ...(Array.isArray(rec.modules) ? { modules: rec.modules.map(String).slice(0, 12) } : {}),
      ...(Array.isArray(rec.workflows) ? { workflows: rec.workflows.map(String).slice(0, 8) } : {}),
      ...(Array.isArray(rec.keywords) ? { keywords: rec.keywords.map(String).slice(0, 12) } : {}),
    })
  }
  return cards
}

export function enrichWorkspacesWithZhifangsi<T extends { path: string }>(
  workspaces: readonly T[],
  settings?: { bridges?: Partial<Settings['bridges']> },
  home = process.env.USERPROFILE || process.env.HOME || homedir(),
): Array<T & { zhifangsi?: Omit<ZhifangsiRepoCard, 'repoPath' | 'name'> }> {
  if (!workspaces.length || settings?.bridges?.zhifangsi === false) {
    return workspaces.map(w => ({ ...w }))
  }
  const cards = loadZhifangsiRepoCards(home)
  if (!cards.length) {
    return workspaces.map(w => ({ ...w }))
  }
  const byRepo = new Map<string, ZhifangsiRepoCard>()
  for (const c of cards) {
    byRepo.set(normalizePathKey(c.repoPath), c)
  }
  return workspaces.map(w => {
    const matched = byRepo.get(normalizePathKey(w.path))
    if (!matched) return { ...w }
    const { repoPath: _rp, name: _n, ...compact } = matched
    return { ...w, zhifangsi: compact }
  })
}

export interface SanshengResourceSnapshot {
  readonly id: string
  readonly kind: 'BOARD' | 'BIZ' | 'TASK' | 'REQ' | 'UAT' | 'ALIGN'
  readonly sourcePath: string
  readonly content: string
  readonly related: readonly string[]
}

function extractSanshengRelatedPointers(text: string, excludeId: string): string[] {
  const out = new Set<string>()
  const cleanExclude = excludeId.toUpperCase()
  const localPatterns = [
    /\bBIZ-\d{8}-\d+\b/gi,
    /\bTASK-\d+(?:[-_][A-Z0-9]+)*/gi,
    /\bREQ-\d+\b/gi,
    /\bUAT-\d+\b/gi,
    /\bALIGN-[A-Z0-9_-]+\b/gi,
  ]
  for (const re of localPatterns) {
    for (const m of text.match(re) ?? []) {
      const id = m.toUpperCase()
      if (id !== cleanExclude) out.add(`sansheng/${id}`)
    }
  }
  const saPattern = /\b(?:thread|ticket|trigger|decision|job)\/[A-Za-z0-9_.:/-]+\b/g
  for (const m of text.match(saPattern) ?? []) {
    const clean = m.replace(/[),.;:`'"\]}]+$/, '')
    if (clean) out.add(clean)
  }
  return [...out].slice(0, 16)
}

function safeReadUtf8(filePath: string): string | undefined {
  try {
    return existsSync(filePath) ? readFileSync(filePath, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/**
 * Reads a `.sansheng/` object (`board`, `BIZ-*`, `TASK-*`, `REQ-*`, `UAT-*`, `ALIGN-*`)
 * for `superagent_read("sansheng/<id>")` without requiring any external npm dependency.
 */
export function readSanshengResource(workspaceDir: string, rawId: string): SanshengResourceSnapshot | undefined {
  const clean = rawId.trim().replace(/^\/+/, '')
  if (!clean || clean.includes('..') || clean.includes('\\') || clean.includes('/')) {
    throw new Error(`Invalid sansheng resource id: ${rawId}`)
  }

  const sanshengDir = resolve(workspaceDir, '.sansheng')
  if (!existsSync(sanshengDir)) return undefined

  const upper = clean.toUpperCase()
  if (clean.toLowerCase() === 'board') {
    const boardPath = join(sanshengDir, 'TASK.md')
    const content = safeReadUtf8(boardPath)
    if (content === undefined) return undefined
    return {
      id: 'board',
      kind: 'BOARD',
      sourcePath: relative(workspaceDir, boardPath).replace(/\\/g, '/'),
      content,
      related: extractSanshengRelatedPointers(content, 'BOARD'),
    }
  }

  if (upper.startsWith('BIZ-')) {
    const contextDir = join(sanshengDir, 'context')
    if (!existsSync(contextDir)) return undefined
    const files = readdirSync(contextDir).filter(f => f.endsWith('.md') && f.toUpperCase().startsWith(upper)).sort()
    const target = files[0] ? join(contextDir, files[0]) : undefined
    const content = target ? safeReadUtf8(target) : undefined
    if (!target || content === undefined) return undefined
    return {
      id: upper,
      kind: 'BIZ',
      sourcePath: relative(workspaceDir, target).replace(/\\/g, '/'),
      content,
      related: extractSanshengRelatedPointers(content, upper),
    }
  }

  if (upper.startsWith('TASK-')) {
    const tasksDir = join(sanshengDir, 'tasks')
    if (!existsSync(tasksDir)) return undefined
    const files = readdirSync(tasksDir).filter(f => f.endsWith('.md')).sort()
    const match = files.find(f => {
      const base = f.replace(/\.md$/i, '').toUpperCase()
      return base === upper || base.startsWith(`${upper}-`) || base.startsWith(`${upper}_`)
    })
    const target = match ? join(tasksDir, match) : undefined
    const content = target ? safeReadUtf8(target) : undefined
    if (!target || content === undefined) return undefined
    return {
      id: upper,
      kind: 'TASK',
      sourcePath: relative(workspaceDir, target).replace(/\\/g, '/'),
      content,
      related: extractSanshengRelatedPointers(content, upper),
    }
  }

  if (upper.startsWith('ALIGN-')) {
    const alignPath = join(sanshengDir, 'align', `${upper}.md`)
    const content = safeReadUtf8(alignPath)
    if (content === undefined) return undefined
    return {
      id: upper,
      kind: 'ALIGN',
      sourcePath: relative(workspaceDir, alignPath).replace(/\\/g, '/'),
      content,
      related: extractSanshengRelatedPointers(content, upper),
    }
  }

  if (upper.startsWith('REQ-') || upper.startsWith('UAT-')) {
    const snippets: string[] = []
    const scanFiles: string[] = []
    const boardPath = join(sanshengDir, 'TASK.md')
    if (existsSync(boardPath)) scanFiles.push(boardPath)
    for (const sub of ['tasks', 'context']) {
      const dir = join(sanshengDir, sub)
      if (!existsSync(dir)) continue
      for (const f of readdirSync(dir).filter(x => x.endsWith('.md')).sort()) {
        scanFiles.push(join(dir, f))
      }
    }
    const tokenRe = new RegExp(`\\b${upper.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
    for (const file of scanFiles) {
      const text = safeReadUtf8(file)
      if (!text || !tokenRe.test(text)) continue
      const lines = text.replace(/\r\n/g, '\n').split('\n')
      const matched: string[] = []
      for (let i = 0; i < lines.length; i++) {
        if (tokenRe.test(lines[i]!)) {
          const slice = lines.slice(Math.max(0, i - 1), Math.min(lines.length, i + 4)).join('\n')
          matched.push(slice)
        }
      }
      if (matched.length > 0) {
        const rel = relative(workspaceDir, file).replace(/\\/g, '/')
        snippets.push(`### ${rel}\n${matched.join('\n---\n')}`)
      }
    }
    if (snippets.length === 0) return undefined
    const combined = snippets.join('\n\n')
    return {
      id: upper,
      kind: upper.startsWith('REQ-') ? 'REQ' : 'UAT',
      sourcePath: '.sansheng/',
      content: combined,
      related: extractSanshengRelatedPointers(combined, upper),
    }
  }

  return undefined
}

interface BizContextIndexLite {
  byBiz?: Record<string, { id?: string; title?: string; status?: string; rules?: string[]; supersedes?: string[] }>
  anchors?: Array<{ bizId?: string; file?: string; line?: number; reason?: string }>
}

/**
 * Builds a compact <=300-token (~900 chars) active `@biz` guardrail brief for StageCoordinator `implement`.
 * Returns an empty string (0 token overhead) when `.sansheng/context` is absent or has no active rules.
 */
export function buildSanshengBizBriefForWorkspace(
  workspaceDir: string,
  targetFiles?: readonly string[],
  maxChars = 900,
): string {
  const indexPath = join(workspaceDir, '.sansheng', 'context', 'index.json')
  const raw = safeReadUtf8(indexPath)
  if (!raw) return ''

  let parsed: BizContextIndexLite
  try {
    parsed = JSON.parse(raw) as BizContextIndexLite
  } catch {
    return ''
  }

  const byBiz = parsed.byBiz ?? {}
  const anchors = Array.isArray(parsed.anchors) ? parsed.anchors : []
  const normalizedTargets = (targetFiles ?? []).map(f => f.replace(/\\/g, '/').toLowerCase()).filter(Boolean)

  const lines: string[] = []
  const seenBiz = new Set<string>()

  if (normalizedTargets.length > 0 && anchors.length > 0) {
    for (const a of anchors) {
      const fileNorm = String(a.file ?? '').replace(/\\/g, '/').toLowerCase()
      if (!fileNorm || !normalizedTargets.some(t => fileNorm.endsWith(t) || t.endsWith(fileNorm))) continue
      const bizId = String(a.bizId ?? '').toUpperCase()
      const meta = byBiz[bizId]
      if (meta?.status === 'superseded') continue
      seenBiz.add(bizId)
      lines.push(`- [${bizId}] ${a.file}${a.line ? `:L${a.line}` : ''}: ${a.reason || meta?.title || 'Active @biz guardrail'}`)
    }
  }

  for (const [id, meta] of Object.entries(byBiz)) {
    if (meta?.status === 'superseded') continue
    const upper = id.toUpperCase()
    if (seenBiz.has(upper)) continue
    seenBiz.add(upper)
    const rules = Array.isArray(meta?.rules) && meta.rules.length > 0 ? ` [${meta.rules.join(', ')}]` : ''
    lines.push(`- [${upper}]${rules} ${meta?.title ?? upper}`)
    if (lines.length >= 6) break
  }

  if (lines.length === 0) return ''

  const header = '[Sansheng-Liubu Active @biz Guardrails — Do NOT delete or alter existing @biz/@why anchors without a superseding BIZ archive]\n'
  let out = header
  for (const line of lines) {
    if (out.length + line.length + 1 > maxChars) break
    out += `${line}\n`
  }
  return out.trim()
}

export interface SanshengAnchorDiffAudit {
  readonly skipped: boolean
  readonly passed: boolean
  readonly findings: GateFinding[]
  readonly blockingReason?: string
}

function collectSupersededBizIds(dirs: readonly string[]): Set<string> {
  const superseded = new Set<string>()
  for (const dir of dirs) {
    const contextDir = join(dir, '.sansheng', 'context')
    if (!existsSync(contextDir)) continue
    const indexRaw = safeReadUtf8(join(contextDir, 'index.json'))
    if (indexRaw) {
      try {
        const parsed = JSON.parse(indexRaw) as BizContextIndexLite
        for (const [id, meta] of Object.entries(parsed.byBiz ?? {})) {
          if (meta?.status === 'superseded') superseded.add(id.toUpperCase())
          for (const oldId of meta?.supersedes ?? []) {
            if (oldId) superseded.add(String(oldId).trim().toUpperCase())
          }
        }
      } catch { /* ignore malformed index */ }
    }
    try {
      for (const file of readdirSync(contextDir).filter(f => f.endsWith('.md'))) {
        const text = safeReadUtf8(join(contextDir, file)) ?? ''
        const idMatch = text.match(/^id:\s*(BIZ-\d{8}-\d+)/im)
        const statusMatch = text.match(/^status:\s*superseded\b/im)
        if (idMatch && statusMatch) superseded.add(idMatch[1]!.toUpperCase())
        const supMatch = text.match(/^supersedes:\s*(.+)$/im)
        if (supMatch) {
          for (const m of supMatch[1]!.match(/BIZ-\d{8}-\d+/gi) ?? []) {
            superseded.add(m.toUpperCase())
          }
        }
      }
    } catch { /* ignore */ }
  }
  return superseded
}

/**
 * 0-Token deterministic Menxia pre-gate for `StageCoordinator`:
 * inspects `git diff HEAD` in the worktree and flags unauthorized removals of active `@biz` or `@why` anchors.
 */
export function auditWorktreeBizAnchorDiff(
  worktreeDir: string,
  options: { workspaceDir?: string; diffText?: string } = {},
): SanshengAnchorDiffAudit {
  const dirs = [worktreeDir, ...(options.workspaceDir && options.workspaceDir !== worktreeDir ? [options.workspaceDir] : [])]
  const hasSansheng = dirs.some(d => existsSync(join(d, '.sansheng')))

  let diffText = options.diffText ?? ''
  if (!diffText) {
    if (!hasSansheng && !existsSync(join(worktreeDir, '.git'))) {
      return { skipped: true, passed: true, findings: [] }
    }
    try {
      diffText = execFileSync('git', ['diff', 'HEAD'], {
        cwd: worktreeDir,
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
      })
    } catch {
      return { skipped: true, passed: true, findings: [] }
    }
  }

  if (!diffText.trim() || (!hasSansheng && !/@(?:biz\s+BIZ-|why\s*[:：-])/i.test(diffText))) {
    return { skipped: !hasSansheng, passed: true, findings: [] }
  }

  const supersededIds = collectSupersededBizIds(dirs)
  const perFile = new Map<string, {
    removedBiz: Array<{ bizId: string; reason: string; lineText: string }>
    addedBizIds: Set<string>
    removedWhy: Array<{ normKey: string; reason: string; lineText: string }>
    addedWhyKeys: Set<string>
  }>()

  const ensure = (filePath: string) => {
    let entry = perFile.get(filePath)
    if (!entry) {
      entry = { removedBiz: [], addedBizIds: new Set(), removedWhy: [], addedWhyKeys: new Set() }
      perFile.set(filePath, entry)
    }
    return entry
  }

  let currentFile = ''
  for (const line of diffText.replace(/\r\n/g, '\n').split('\n')) {
    if (line.startsWith('diff --git ')) {
      const m = line.match(/^diff --git a\/(.+?) b\/(.+)$/)
      currentFile = m ? m[2]!.replace(/^"(.*)"$/, '$1') : ''
      continue
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice(6).trim().replace(/^"(.*)"$/, '$1')
      continue
    }
    if (!currentFile || line.startsWith('--- ') || line.startsWith('+++ ')) continue
    const isRemoved = line.startsWith('-')
    const isAdded = line.startsWith('+ ') || line.startsWith('+')
    if (!isRemoved && !isAdded) continue

    const body = line.slice(1)
    const bizMatch = body.match(/@biz\s+(BIZ-\d{8}-\d+)(?:\s+\[?(?:RULE-\d+)\]?)?\s*[:：-]?\s*(.*)/i)
    if (bizMatch) {
      const bizId = bizMatch[1]!.toUpperCase()
      const entry = ensure(currentFile)
      if (isAdded) entry.addedBizIds.add(bizId)
      else entry.removedBiz.push({ bizId, reason: (bizMatch[2] ?? '').trim(), lineText: body.trim() })
      continue
    }
    const whyMatch = body.match(/@why\s*[:：-]\s*(.+)/i)
    if (whyMatch) {
      const reason = whyMatch[1]!.trim()
      const normKey = reason.replace(/\s+/g, ' ').toLowerCase()
      const entry = ensure(currentFile)
      if (isAdded) entry.addedWhyKeys.add(normKey)
      else entry.removedWhy.push({ normKey, reason, lineText: body.trim() })
    }
  }

  const findings: GateFinding[] = []
  for (const [file, entry] of perFile.entries()) {
    for (const item of entry.removedBiz) {
      if (entry.addedBizIds.has(item.bizId) || supersededIds.has(item.bizId)) continue
      findings.push({
        title: `Unauthorized removal of active @biz anchor ${item.bizId}`,
        severity: 'high',
        file,
        evidence: item.lineText,
      })
    }
    for (const item of entry.removedWhy) {
      if (entry.addedWhyKeys.has(item.normKey)) continue
      findings.push({
        title: `Unauthorized removal of @why anchor (${item.reason.slice(0, 80)})`,
        severity: 'high',
        file,
        evidence: item.lineText,
      })
    }
  }

  return {
    skipped: false,
    passed: findings.length === 0,
    findings,
    ...(findings.length > 0
      ? { blockingReason: `Menxia 0-Token pre-gate blocked ${findings.length} unauthorized @biz/@why anchor deletion(s). Restore the anchor or create a superseding BIZ archive.` }
      : {}),
  }
}
