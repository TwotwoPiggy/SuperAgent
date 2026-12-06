/** Cross-IDE idempotent installers for Antigravity, VS Code Copilot, Qoder, and DeepSeek Harness (DSH). */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { SUPERAGENT_MCP_TOOLS } from '@superagent/daemon'
import {
  ANTIGRAVITY_ROUTER_SKILL, ANTIGRAVITY_WATCHDOG_SKILL, ANTIGRAVITY_WORKER_SKILL,
  COPILOT_INSTRUCTIONS_BLOCK, COPILOT_PROMPT, COPILOT_ROUTER_AGENT, COPILOT_WORKER_AGENT,
  QODER_ROUTER_RULE, QODER_WORKER_RULE,
} from './templates.js'

export type TargetHarness = 'antigravity' | 'copilot' | 'qoder' | 'dsh'
export type InstallMcpRole = 'router' | 'worker' | 'all' | 'split'
export const VALID_INSTALL_MCP_ROLES: readonly InstallMcpRole[] = ['router', 'worker', 'all', 'split']

export interface InstallOptions {
  workspaceDir: string
  workspaceDirs?: string[]
  includeWorkspaceInGlobalMcp?: boolean
  mcpRole?: InstallMcpRole
  cliEntryPath: string
  stateDir?: string
  daemonUrl?: string
  homeDir?: string
  appDataDir?: string
  dshHomeDir?: string
  dshProfile?: string
  adapterDshPath?: string
  dryRun?: boolean
}

export interface InstallResult {
  harness: TargetHarness
  workspaceDir?: string
  writtenFiles: string[]
  notes: string[]
}

function writeTextIfNeeded(filePath: string, content: string, dryRun: boolean, written: string[]): void {
  if (!dryRun) {
    mkdirSync(dirname(filePath), { recursive: true })
    writeFileSync(filePath, content, 'utf8')
  }
  written.push(filePath)
}

function mergeJsonFile(filePath: string, updater: (prev: Record<string, unknown>) => Record<string, unknown>, dryRun: boolean, written: string[]): void {
  let prev: Record<string, unknown> = {}
  if (existsSync(filePath)) {
    try { prev = JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown> } catch { prev = {} }
  }
  const next = updater(prev)
  writeTextIfNeeded(filePath, JSON.stringify(next, null, 2) + '\n', dryRun, written)
}

function mcpArgs(opts: InstallOptions, includeWorkspace = true, role: 'all' | 'router' | 'worker' = 'all'): string[] {
  const args = [resolve(opts.cliEntryPath), 'mcp']
  if (opts.stateDir) args.push('--state-dir', opts.stateDir)
  if (opts.daemonUrl) args.push('--url', opts.daemonUrl)
  if (role !== 'all') args.push('--role', role)
  if (includeWorkspace && opts.workspaceDir) args.push('--workspace', resolve(opts.workspaceDir))
  return args
}

export function installAntigravity(opts: InstallOptions): InstallResult {
  const home = opts.homeDir || process.env.USERPROFILE || process.env.HOME || homedir()
  const geminiRoot = join(home, '.gemini')
  const written: string[] = []
  const dry = !!opts.dryRun

  writeTextIfNeeded(join(geminiRoot, 'antigravity', 'skills', 'superagent', 'SKILL.md'), ANTIGRAVITY_ROUTER_SKILL, dry, written)
  writeTextIfNeeded(join(geminiRoot, 'antigravity', 'skills', 'superagent-worker', 'SKILL.md'), ANTIGRAVITY_WORKER_SKILL, dry, written)
  writeTextIfNeeded(join(geminiRoot, 'antigravity', 'skills', 'superagent-watchdog', 'SKILL.md'), ANTIGRAVITY_WATCHDOG_SKILL, dry, written)

  const agRole: 'all' | 'router' | 'worker' = opts.mcpRole === 'router' || opts.mcpRole === 'worker' ? opts.mcpRole : 'all'
  const serverSpec = {
    command: process.execPath,
    args: mcpArgs(opts, !!opts.includeWorkspaceInGlobalMcp, agRole),
  }
  for (const cfg of [join(geminiRoot, 'config', 'mcp_config.json'), join(geminiRoot, 'antigravity', 'mcp_config.json')]) {
    mergeJsonFile(cfg, prev => {
      const mcpServers = (prev.mcpServers && typeof prev.mcpServers === 'object' ? { ...(prev.mcpServers as Record<string, unknown>) } : {})
      mcpServers.superagent = serverSpec
      return { ...prev, mcpServers }
    }, dry, written)
  }

  const schemaDir = join(geminiRoot, 'antigravity', 'mcp', 'superagent')
  for (const tool of SUPERAGENT_MCP_TOOLS) {
    writeTextIfNeeded(join(schemaDir, `${tool.name}.json`), JSON.stringify({
      name: tool.name,
      description: tool.description,
      parameters: tool.inputSchema,
    }, null, 2) + '\n', dry, written)
  }
  writeTextIfNeeded(join(schemaDir, 'instructions.md'), '# Universal Super Agent MCP Tools\n\nUse `superagent_workspaces` to list or register target project repos, `superagent_status`, `superagent_intake` (with `workspace`), `superagent_route`, `superagent_eval_*` for Router decisions, and `superagent_worker_*` for isolated Workers.\n', dry, written)

  return {
    harness: 'antigravity',
    writtenFiles: written,
    notes: ['Registered global multi-project Antigravity Skills (superagent, superagent-worker, superagent-watchdog), MCP configs (without single-repo lock), and lazy tool schemas.'],
  }
}

export function installCopilot(opts: InstallOptions): InstallResult {
  const ws = resolve(opts.workspaceDir)
  const written: string[] = []
  const dry = !!opts.dryRun

  const instrPath = join(ws, '.github', 'copilot-instructions.md')
  const startMarker = '<!-- superagent:start -->'
  const endMarker = '<!-- superagent:end -->'
  const block = `${startMarker}\n${COPILOT_INSTRUCTIONS_BLOCK.trim()}\n${endMarker}\n`
  let nextInstr = block
  if (existsSync(instrPath)) {
    const existing = readFileSync(instrPath, 'utf8')
    if (existing.includes(startMarker) && existing.includes(endMarker)) {
      const before = existing.split(startMarker)[0] ?? ''
      const after = existing.split(endMarker)[1] ?? ''
      nextInstr = `${before}${block.trimEnd()}${after}`
    } else {
      nextInstr = existing.trimEnd() + '\n\n' + block
    }
  }
  writeTextIfNeeded(instrPath, nextInstr, dry, written)

  writeTextIfNeeded(join(ws, '.github', 'agents', 'superagent-router.agent.md'), COPILOT_ROUTER_AGENT, dry, written)
  writeTextIfNeeded(join(ws, '.github', 'agents', 'superagent-worker.agent.md'), COPILOT_WORKER_AGENT, dry, written)
  writeTextIfNeeded(join(ws, '.github', 'prompts', 'superagent.prompt.md'), COPILOT_PROMPT, dry, written)
  writeTextIfNeeded(join(ws, '.vscode', 'prompts', 'superagent.prompt.md'), COPILOT_PROMPT, dry, written)

  const appData = opts.appDataDir || process.env.APPDATA
  if (appData) {
    writeTextIfNeeded(join(appData, 'Code', 'User', 'prompts', 'superagent.prompt.md'), COPILOT_PROMPT, dry, written)
  }

  const copilotMode: InstallMcpRole = opts.mcpRole ?? 'split'
  mergeJsonFile(join(ws, '.vscode', 'mcp.json'), prev => {
    const servers = (prev.servers && typeof prev.servers === 'object' ? { ...(prev.servers as Record<string, unknown>) } : {})
    if (copilotMode === 'split') {
      servers.superagent = { type: 'stdio', command: process.execPath, args: mcpArgs(opts, true, 'router') }
      servers['superagent-worker'] = { type: 'stdio', command: process.execPath, args: mcpArgs(opts, true, 'worker') }
    } else {
      servers.superagent = { type: 'stdio', command: process.execPath, args: mcpArgs(opts, true, copilotMode) }
      delete servers['superagent-worker']
    }
    return { ...prev, servers }
  }, dry, written)

  mergeJsonFile(join(ws, '.vscode', 'settings.json'), prev => ({
    ...prev,
    'chat.promptFiles': true,
  }), dry, written)

  return {
    harness: 'copilot',
    workspaceDir: ws,
    writtenFiles: written,
    notes: [`Injected Copilot instructions, role-scoped .github/agents/*.agent.md custom agents, /superagent prompts, and .vscode/mcp.json (mcpRole=${copilotMode}) in ${ws}.`],
  }
}

export function installQoder(opts: InstallOptions): InstallResult {
  const ws = resolve(opts.workspaceDir)
  const written: string[] = []
  const dry = !!opts.dryRun

  writeTextIfNeeded(join(ws, '.qoder', 'rules', 'superagent-router.md'), QODER_ROUTER_RULE, dry, written)
  writeTextIfNeeded(join(ws, '.qoder', 'rules', 'superagent-worker.md'), QODER_WORKER_RULE, dry, written)

  const qoderMode: InstallMcpRole = opts.mcpRole ?? 'router'
  const qoderRole: 'all' | 'router' | 'worker' = qoderMode === 'split' ? 'router' : qoderMode
  mergeJsonFile(join(ws, '.mcp.json'), prev => {
    const mcpServers = (prev.mcpServers && typeof prev.mcpServers === 'object' ? { ...(prev.mcpServers as Record<string, unknown>) } : {})
    mcpServers.superagent = { command: process.execPath, args: mcpArgs(opts, true, qoderRole) }
    return { ...prev, mcpServers }
  }, dry, written)

  return {
    harness: 'qoder',
    workspaceDir: ws,
    writtenFiles: written,
    notes: [`Injected Qoder Router/Worker rules under .qoder/rules/ and root .mcp.json (role=${qoderRole}) in ${ws}.`],
  }
}

export function installDsh(opts: InstallOptions): InstallResult {
  const home = opts.homeDir || process.env.USERPROFILE || process.env.HOME || homedir()
  const dshHome = opts.dshHomeDir || process.env.DSH_HOME || join(home, '.dsh')
  const profile = opts.dshProfile || 'superagent'
  const profileDir = join(dshHome, 'profiles', profile)
  const written: string[] = []
  const dry = !!opts.dryRun

  const adapterPkg = opts.adapterDshPath ? resolve(opts.adapterDshPath) : '@superagent/adapter-dsh'
  const patchDest = join(profileDir, 'cordis.patch.yml')
  const sourcePatch = opts.adapterDshPath ? join(resolve(opts.adapterDshPath), 'cordis.patch.yml') : ''

  if (sourcePatch && existsSync(sourcePatch)) {
    if (!dry) {
      mkdirSync(profileDir, { recursive: true })
      copyFileSync(sourcePatch, patchDest)
    }
    written.push(patchDest)
  } else {
    writeTextIfNeeded(patchDest, `# Generated by universal-superagent\n- insert:\n    - id: universal-superagent\n      name: "${adapterPkg}"\n      config:\n        mode: attached\n        daemonUrl: ${opts.daemonUrl || 'http://127.0.0.1:3088'}\n`, dry, written)
  }

  mergeJsonFile(join(profileDir, 'package.json'), prev => {
    const deps = (prev.dependencies && typeof prev.dependencies === 'object' ? { ...(prev.dependencies as Record<string, unknown>) } : {})
    if (opts.adapterDshPath) deps['@superagent/adapter-dsh'] = `link:${resolve(opts.adapterDshPath).replace(/\\/g, '/')}`
    const dsh = (prev.dsh && typeof prev.dsh === 'object' ? { ...(prev.dsh as Record<string, unknown>) } : {})
    const p = (dsh.profile && typeof dsh.profile === 'object' ? { ...(dsh.profile as Record<string, unknown>) } : {})
    const bundles = Array.isArray(p.bundles) ? [...p.bundles] : ['@deepseek-ai/dsh-base', '@deepseek-ai/dsh-web-app']
    if (!bundles.includes('@superagent/adapter-dsh')) bundles.push('@superagent/adapter-dsh')
    return {
      name: `dsh-profile-${profile}`,
      private: true,
      ...prev,
      dependencies: deps,
      dsh: { ...dsh, profile: { ...p, bundles } },
    }
  }, dry, written)

  return {
    harness: 'dsh',
    writtenFiles: written,
    notes: [`Prepared DSH profile '${profile}' at ${profileDir}. Launch via: dsh --profile ${profile}`],
  }
}

function deduplicateWorkspaceDirs(opts: InstallOptions): string[] {
  const candidates = [
    ...(opts.workspaceDirs ?? []),
    ...(opts.workspaceDir ? [opts.workspaceDir] : []),
  ]
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of candidates) {
    const resolved = resolve(raw)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      out.push(resolved)
    }
  }
  return out
}

export function installAllHarnesses(opts: InstallOptions, targets: TargetHarness[] = ['antigravity', 'copilot', 'qoder', 'dsh']): InstallResult[] {
  const results: InstallResult[] = []
  const workspaces = deduplicateWorkspaceDirs(opts)
  for (const t of targets) {
    if (t === 'antigravity') results.push(installAntigravity(opts))
    else if (t === 'copilot') {
      for (const ws of workspaces) results.push(installCopilot({ ...opts, workspaceDir: ws }))
    } else if (t === 'qoder') {
      for (const ws of workspaces) results.push(installQoder({ ...opts, workspaceDir: ws }))
    } else if (t === 'dsh') results.push(installDsh(opts))
  }
  return results
}
