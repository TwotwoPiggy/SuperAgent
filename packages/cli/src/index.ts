/** Unified CLI for Universal Super Agent: daemon, role-scoped MCP bridge, self-healing Watchdog, BYOM node, doctor, and 4-IDE installer. */
import { execFileSync, execSync, spawn } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveCustomizations } from '@superagent/core'
import {
  VALID_INSTALL_MCP_ROLES, detectEcosystemBridges, installAllHarnesses,
  type InstallMcpRole, type TargetHarness,
} from '@superagent/adapters-ide'
import {
  SuperAgentRuntime, createAutoRpcDispatcher, startDaemonHttpServer, startStdioMcpServer,
  type McpRoleFilter,
} from '@superagent/daemon'
import { ByomNodeClient } from '@superagent/executor'
import {
  DEFAULT_SEMANTIC_COOLDOWN_SECONDS, WatchdogController, runWatchdogAudit, type WatchdogHealLevel,
} from '@superagent/watchdog'

export function parseArgs(argv: string[]) {
  const flags: Record<string, string | boolean> = {}
  const multiFlags: Record<string, string[]> = {}
  const positionals: string[] = []
  const recordFlag = (k: string, val: string | boolean) => {
    flags[k] = val
    if (typeof val === 'string') {
      (multiFlags[k] ??= []).push(val)
    }
  }
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i]!
    if (!token.startsWith('--')) {
      positionals.push(token)
      continue
    }
    const eq = token.indexOf('=')
    if (eq > -1) {
      recordFlag(token.slice(2, eq), token.slice(eq + 1))
    } else {
      const k = token.slice(2)
      const next = argv[i + 1]
      if (next && !next.startsWith('--')) {
        recordFlag(k, next)
        i++
      } else {
        recordFlag(k, true)
      }
    }
  }
  return { command: positionals[0] || 'help', positionals: positionals.slice(1), flags, multiFlags }
}

function collectWorkspaceFlags(multiFlags: Record<string, string[]>): string[] {
  const raw = [
    ...(multiFlags.workspace ?? []),
    ...(multiFlags.workspaces ?? []).flatMap(item => item.split(',').map(s => s.trim()).filter(Boolean)),
  ]
  const out: string[] = []
  const seen = new Set<string>()
  for (const entry of raw) {
    const resolved = resolve(entry)
    const key = process.platform === 'win32' ? resolved.toLowerCase() : resolved
    if (!seen.has(key)) {
      seen.add(key)
      out.push(resolved)
    }
  }
  return out
}

function defaultStateDir(): string {
  return process.env.SUPERAGENT_STATE_DIR || join(homedir(), '.superagent', 'state')
}

function pidFilePath(stateDir: string): string {
  return join(stateDir, 'daemon.pid.json')
}

function cliBinPath(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', 'bin', 'superagent.js')
}

function adapterDshDir(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', 'adapter-dsh')
}

function probeBinary(cmd: string, args: string[] = ['--version']): { available: boolean; version?: string } {
  try {
    const out = execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 3000, windowsHide: true })
    return { available: true, version: out.trim().split(/\r?\n/)[0]?.slice(0, 120) }
  } catch {
    return { available: false }
  }
}

export async function runDoctor(options: { daemonUrl: string; stateDir: string; workspaceDirs: string[]; homeDir?: string }) {
  const home = options.homeDir || process.env.USERPROFILE || process.env.HOME || homedir()
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0)
  let sqliteAvailable = false
  try {
    await import('node:sqlite')
    sqliteAvailable = true
  } catch { sqliteAvailable = false }

  const binaries = {
    git: probeBinary('git', ['--version']),
    gh: probeBinary('gh', ['--version']),
    'lark-cli': probeBinary('lark-cli', ['--version']),
    dsh: probeBinary('dsh', ['--version']),
  }
  const llmConfigured = !!(process.env.SUPERAGENT_LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY)
  const daemonReport = await runWatchdogAudit({ serverUrl: options.daemonUrl })

  const installations = {
    antigravity: existsSync(join(home, '.gemini', 'antigravity', 'skills', 'superagent', 'SKILL.md')),
    dsh: existsSync(join(process.env.DSH_HOME || join(home, '.dsh'), 'profiles', 'superagent', 'cordis.patch.yml')),
    workspaces: options.workspaceDirs.map(ws => {
      const cust = resolveCustomizations({ workspaceDir: ws, homeDir: home })
      return {
        workspace: ws,
        copilot: existsSync(join(ws, '.vscode', 'mcp.json')),
        qoder: existsSync(join(ws, '.mcp.json')),
        bridges: detectEcosystemBridges(ws, undefined, home),
        customizations: {
          instructionRules: cust.instructionRules.length,
          effectivePolicyRules: cust.effectivePolicyRules.length,
          skills: cust.skills.length,
          mcpServers: cust.mcpServers.length,
          warnings: cust.warnings.length,
        },
      }
    }),
  }

  return {
    ok: nodeMajor >= 22 && sqliteAvailable && binaries.git.available,
    node: { version: process.versions.node, ok: nodeMajor >= 22 },
    sqlite: { available: sqliteAvailable },
    stateDir: options.stateDir,
    binaries,
    llm: {
      apiKeyConfigured: llmConfigured,
      baseUrl: process.env.SUPERAGENT_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1',
      model: process.env.SUPERAGENT_LLM_MODEL || 'deepseek-chat',
    },
    daemon: {
      url: options.daemonUrl,
      reachable: !daemonReport.findings.some(f => f.kind === 'unreachable'),
      healthy: daemonReport.healthy,
      exitCode: daemonReport.exitCode,
      findingsCount: daemonReport.findings.length,
    },
    installations,
  }
}

function spawnDetachedDaemon(params: {
  stateDir: string
  host: string
  port: number
  workspaces: string[]
  byomToken?: string
}): number | undefined {
  mkdirSync(params.stateDir, { recursive: true })
  const childArgs = [
    cliBinPath(), 'start', '--port', String(params.port), '--host', params.host, '--state-dir', params.stateDir,
    ...params.workspaces.flatMap(w => ['--workspace', w]),
    ...(params.byomToken ? ['--byom-token', params.byomToken] : []),
  ]
  const child = spawn(process.execPath, childArgs, {
    detached: true,
    windowsHide: true,
    stdio: 'ignore',
  })
  child.unref()
  writeFileSync(pidFilePath(params.stateDir), JSON.stringify({
    pid: child.pid,
    url: `http://${params.host}:${params.port}`,
    workspaces: params.workspaces,
    startedAt: new Date().toISOString(),
  }, null, 2))
  return child.pid
}

export async function runCli(argv: string[]): Promise<number> {
  const { command, positionals, flags, multiFlags } = parseArgs(argv)
  const stateDir = resolve(String(flags['state-dir'] || defaultStateDir()))
  const explicitWorkspaces = collectWorkspaceFlags(multiFlags)
  const workspaceDirs = explicitWorkspaces.length ? explicitWorkspaces : [process.cwd()]
  const workspaceDir = workspaceDirs[0]!
  const host = String(flags.host || '127.0.0.1')
  const port = Number(flags.port || 3088)
  const daemonUrl = String(flags.url || flags.server || `http://${host}:${port}`)
  const byomToken = typeof flags['byom-token'] === 'string' ? flags['byom-token'] : process.env.SUPERAGENT_BYOM_TOKEN

  if (command === 'help' || command === '--help' || command === '-h') {
    process.stdout.write([
      'universal-superagent CLI',
      '',
      'Commands:',
      '  start [--host 127.0.0.1] [--port 3088] [--state-dir <dir>] [--workspace <dir>]... [--workspaces <d1,d2>] [--byom-token <tok>] [--daemon]',
      '  stop [--state-dir <dir>]',
      '  status [--url http://127.0.0.1:3088]',
      '  panel [--url http://127.0.0.1:3088]',
      '  doctor [--url http://127.0.0.1:3088] [--state-dir <dir>] [--workspace <dir>]...',
      '  mcp [--url http://127.0.0.1:3088] [--state-dir <dir>] [--workspace <dir>] [--role all|router|worker]',
      '  watchdog [--url http://127.0.0.1:3088] [--once] [--interval 120] [--auto-heal off|safe|full] [--auto-restart] [--stalled-minutes 20] [--semantic-cooldown 900]',
      '  node --server http://127.0.0.1:3088 [--node-id <id>] [--token <tok>] [--work-root <dir>] [--workspace <dir>]...',
      '  install [antigravity|copilot|qoder|dsh|all] [--workspace <dir>]... [--workspaces <d1,d2>] [--mcp-role split|router|worker|all] [--dry-run]',
      '  bridges [--workspace <dir>]... [--workspaces <d1,d2>]',
      '  customizations [--workspace <dir>]... [--workspaces <d1,d2>]',
      '',
    ].join('\n'))
    return 0
  }

  if (command === 'start') {
    if (flags.daemon === true) {
      const pid = spawnDetachedDaemon({ stateDir, host, port, workspaces: explicitWorkspaces, byomToken })
      process.stdout.write(`Started superagent daemon pid=${pid} url=http://${host}:${port}\n`)
      return 0
    }

    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: explicitWorkspaces[0],
      workspaceDirs: explicitWorkspaces,
      serverUrl: `http://${host}:${port}`,
      byomToken,
    })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { host, port, byomToken })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(pidFilePath(stateDir), JSON.stringify({ pid: process.pid, url: http.url, startedAt: new Date().toISOString() }, null, 2))
    process.stdout.write(`Super Agent daemon listening at ${http.url} (stateDir=${stateDir})\n`)

    const shutdown = async () => {
      await http.close()
      await runtime.stop()
      try { rmSync(pidFilePath(stateDir), { force: true }) } catch { /* ignore */ }
      process.exit(0)
    }
    process.on('SIGINT', () => { void shutdown() })
    process.on('SIGTERM', () => { void shutdown() })
    await new Promise(() => { /* keep alive */ })
    return 0
  }

  if (command === 'stop') {
    const pf = pidFilePath(stateDir)
    if (!existsSync(pf)) {
      process.stderr.write(`No running daemon pid file at ${pf}\n`)
      return 1
    }
    const info = JSON.parse(readFileSync(pf, 'utf8')) as { pid?: number }
    if (info.pid) {
      try {
        if (process.platform === 'win32') execSync(`taskkill /pid ${info.pid} /T /F`, { stdio: 'ignore', windowsHide: true })
        else process.kill(info.pid, 'SIGTERM')
      } catch { /* already gone */ }
    }
    rmSync(pf, { force: true })
    process.stdout.write(`Stopped daemon (pid=${info.pid ?? 'unknown'})\n`)
    return 0
  }

  if (command === 'status') {
    const report = await runWatchdogAudit({ serverUrl: daemonUrl })
    process.stdout.write(JSON.stringify(report, null, 2) + '\n')
    return report.exitCode
  }

  if (command === 'panel') {
    const report = await runWatchdogAudit({ serverUrl: daemonUrl })
    const reachable = !report.findings.some(f => f.kind === 'unreachable')
    process.stdout.write(JSON.stringify({ url: `${daemonUrl.replace(/\/+$/, '')}/panel`, reachable, healthy: report.healthy }, null, 2) + '\n')
    return reachable ? 0 : 1
  }

  if (command === 'doctor') {
    const diag = await runDoctor({ daemonUrl, stateDir, workspaceDirs })
    process.stdout.write(JSON.stringify(diag, null, 2) + '\n')
    return diag.ok ? 0 : 1
  }

  if (command === 'mcp') {
    const rawRole = String(flags.role || 'all')
    const role: McpRoleFilter = rawRole === 'router' || rawRole === 'worker' ? rawRole : 'all'
    const bridge = await createAutoRpcDispatcher({ daemonUrl, stateDir, workspaceDir: explicitWorkspaces[0] })
    startStdioMcpServer(bridge.dispatch, bridge.close, { role, excludeOps: flags['no-ops'] === true })
    await new Promise(() => { /* wait until stdin closes */ })
    return 0
  }

  if (command === 'watchdog') {
    const rawHeal = String(flags['auto-heal'] || 'safe')
    const autoHeal: WatchdogHealLevel = rawHeal === 'off' || rawHeal === 'full' ? rawHeal : 'safe'
    const stalledMinutes = flags['stalled-minutes'] ? Number(flags['stalled-minutes']) : 20
    const rawCooldown = flags['semantic-cooldown']
    const semanticCooldownSeconds = rawCooldown !== undefined ? Number(rawCooldown) : DEFAULT_SEMANTIC_COOLDOWN_SECONDS
    if (!Number.isFinite(semanticCooldownSeconds) || semanticCooldownSeconds < 0) {
      process.stderr.write(`Invalid --semantic-cooldown value: ${String(rawCooldown)} (expected non-negative seconds)\n`)
      return 1
    }
    const cooldownFile = join(stateDir, 'watchdog-cooldown.json')
    const apiKeyEnv = typeof flags['llm-api-key-env'] === 'string' ? flags['llm-api-key-env'] : undefined
    const apiKey = (apiKeyEnv ? process.env[apiKeyEnv] : undefined) || process.env.SUPERAGENT_LLM_API_KEY || process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY
    const llmConfig = apiKey ? {
      baseUrl: String(flags['llm-base-url'] || process.env.SUPERAGENT_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1'),
      apiKey,
      model: String(flags['llm-model'] || process.env.SUPERAGENT_LLM_MODEL || 'deepseek-chat'),
    } : undefined
    const onRestartNeeded = flags['auto-restart'] === true
      ? async () => {
        spawnDetachedDaemon({ stateDir, host, port, workspaces: explicitWorkspaces, byomToken })
      }
      : undefined

    if (flags.once === true) {
      const report = await runWatchdogAudit({
        serverUrl: daemonUrl, autoHeal, stalledMinutes, llmConfig, onRestartNeeded,
        semanticCooldownSeconds, cooldownFile,
      })
      process.stdout.write(JSON.stringify(report, null, 2) + '\n')
      return report.exitCode
    }
    const ctrl = new WatchdogController({
      serverUrl: daemonUrl,
      intervalSeconds: Number(flags.interval || 120),
      autoHeal,
      stalledMinutes,
      llmConfig,
      semanticCooldownSeconds,
      cooldownFile,
      onRestartNeeded,
    })
    ctrl.start()
    process.stdout.write(`Watchdog polling ${daemonUrl} (heal=${autoHeal}, cooldown=${semanticCooldownSeconds}s, autoRestart=${flags['auto-restart'] === true})...\n`)
    await new Promise(() => { /* keep alive */ })
    return 0
  }

  if (command === 'node') {
    const nodeIdFlag = typeof flags['node-id'] === 'string' ? flags['node-id'] : undefined
    const statePath = typeof flags['state-file'] === 'string'
      ? resolve(flags['state-file'])
      : join(stateDir, `byom-node-${nodeIdFlag || 'default'}.state.json`)
    const cliAuthFiles = (multiFlags['cli-auth'] ?? [])
      .map(entry => {
        const idx = entry.lastIndexOf('=')
        if (idx <= 0) return null
        return { sourceFile: resolve(entry.slice(0, idx)), relativeTarget: entry.slice(idx + 1) }
      })
      .filter((x): x is { sourceFile: string; relativeTarget: string } => x !== null)

    const client = new ByomNodeClient({
      serverUrl: daemonUrl,
      nodeId: nodeIdFlag,
      workspaces: workspaceDirs,
      logsDir: join(stateDir, 'byom-logs'),
      workRoot: typeof flags['work-root'] === 'string' ? resolve(flags['work-root']) : undefined,
      statePath,
      token: typeof flags.token === 'string' ? flags.token : byomToken,
      pollIntervalMs: flags['poll-ms'] ? Number(flags['poll-ms']) : undefined,
      longPollMs: flags['long-poll-ms'] ? Number(flags['long-poll-ms']) : 15_000,
      enableWsControl: flags['no-ws'] !== true,
      ...(cliAuthFiles.length ? { cliAuthFiles } : {}),
    })
    await client.start()
    process.stdout.write(`BYOM edge node connected to ${daemonUrl} (workspaces=${workspaceDirs.join(',')})\n`)
    await new Promise(() => { /* keep alive */ })
    return 0
  }

  if (command === 'install') {
    const rawTarget = (positionals[0] || 'all').toLowerCase()
    const targets: TargetHarness[] = rawTarget === 'all'
      ? ['antigravity', 'copilot', 'qoder', 'dsh']
      : [rawTarget as TargetHarness]
    const rawMcpRole = flags['mcp-role'] ?? flags.role
    let mcpRole: InstallMcpRole | undefined
    if (rawMcpRole !== undefined) {
      const normalized = String(rawMcpRole).toLowerCase() as InstallMcpRole
      if (!VALID_INSTALL_MCP_ROLES.includes(normalized)) {
        process.stderr.write(`Invalid --mcp-role value: ${String(rawMcpRole)} (expected one of: ${VALID_INSTALL_MCP_ROLES.join(', ')})\n`)
        return 1
      }
      mcpRole = normalized
    }
    const results = installAllHarnesses({
      workspaceDir,
      workspaceDirs,
      ...(mcpRole ? { mcpRole } : {}),
      cliEntryPath: cliBinPath(),
      stateDir,
      daemonUrl,
      adapterDshPath: adapterDshDir(),
      dryRun: flags['dry-run'] === true,
    }, targets)
    process.stdout.write(JSON.stringify(results, null, 2) + '\n')
    return 0
  }

  if (command === 'bridges') {
    if (workspaceDirs.length === 1) {
      const status = detectEcosystemBridges(workspaceDirs[0]!)
      process.stdout.write(JSON.stringify(status, null, 2) + '\n')
      return 0
    }
    const multiStatus = workspaceDirs.map(ws => ({ workspace: ws, bridges: detectEcosystemBridges(ws) }))
    process.stdout.write(JSON.stringify({ workspaces: multiStatus }, null, 2) + '\n')
    return 0
  }

  if (command === 'customizations') {
    const formatResolved = (ws: string) => {
      const c = resolveCustomizations({ workspaceDir: ws })
      return {
        workspace: c.workspaceDir ?? ws,
        homeDir: c.homeDir,
        instructionRules: c.instructionRules.map(r => ({
          id: r.id,
          name: r.name,
          scope: r.scope,
          alwaysApply: r.alwaysApply,
          ...(r.globs ? { globs: r.globs } : {}),
          sourcePath: r.sourcePath,
          byteLength: r.byteLength,
        })),
        effectivePolicyRules: c.effectivePolicyRules,
        skills: c.skills.map(s => ({
          name: s.name,
          scope: s.scope,
          sourceKind: s.sourceKind,
          description: s.description,
          sourcePath: s.sourcePath,
        })),
        mcpServers: c.mcpServers.map(m => ({
          name: m.name,
          scope: m.scope,
          transport: m.transport,
          trust: m.trust ?? 'default',
          eager: !!m.eager,
          sourcePath: m.sourcePath,
          ...(m.cachedToolSummaries ? { cachedToolsCount: m.cachedToolSummaries.length } : {}),
        })),
        warnings: c.warnings,
      }
    }
    if (workspaceDirs.length === 1) {
      process.stdout.write(JSON.stringify(formatResolved(workspaceDirs[0]!), null, 2) + '\n')
      return 0
    }
    process.stdout.write(JSON.stringify({ workspaces: workspaceDirs.map(formatResolved) }, null, 2) + '\n')
    return 0
  }

  process.stderr.write(`Unknown command: ${command}\n`)
  return 1
}
