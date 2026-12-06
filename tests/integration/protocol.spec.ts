import { describe, expect, it } from 'vitest'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { buildWorkerBridgeGuidance, detectEcosystemBridges } from '@superagent/core'
import { installAllHarnesses } from '@superagent/adapters-ide'
import { parseArgs, runCli } from '@superagent/cli'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import { ByomNodeClient } from '@superagent/executor'

function spawnMcpClient(cliBin: string, daemonUrl: string, stateDir: string) {
  const proc = spawn(process.execPath, [cliBin, 'mcp', '--url', daemonUrl, '--state-dir', stateDir], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const rl = createInterface({ input: proc.stdout! })
  const pending = new Map<number, (msg: Record<string, unknown>) => void>()
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    const parsed = JSON.parse(trimmed) as Record<string, unknown>
    const id = Number(parsed.id)
    const resolveReq = pending.get(id)
    if (resolveReq) {
      pending.delete(id)
      resolveReq(parsed)
    }
  })
  let seq = 1
  return {
    call(method: string, params: Record<string, unknown> = {}) {
      const id = seq++
      return new Promise<Record<string, unknown>>((resolveReq, reject) => {
        const timer = setTimeout(() => {
          pending.delete(id)
          reject(new Error(`MCP call timeout: ${method}`))
        }, 10_000)
        pending.set(id, msg => {
          clearTimeout(timer)
          resolveReq(msg)
        })
        proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      })
    },
    async close() {
      rl.close()
      proc.stdin!.end()
      await new Promise<void>(r => {
        proc.once('close', () => r())
        setTimeout(() => { try { proc.kill() } catch { /* ignore */ } r() }, 1000)
      })
    },
  }
}

describe('Protocol, Concurrency, BYOM, HTTP Panel & Headless Assessor Integration', () => {
  it('connects two real concurrent `superagent mcp` stdio processes to shared Daemon', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-proto-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })
    const binPath = resolve(process.cwd(), 'packages/cli/bin/superagent.js')

    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    const mcp1 = spawnMcpClient(binPath, http.url, stateDir)
    const mcp2 = spawnMcpClient(binPath, http.url, stateDir)

    try {
      const [init1, init2] = await Promise.all([
        mcp1.call('initialize', { protocolVersion: '2024-11-05' }),
        mcp2.call('initialize', { protocolVersion: '2024-11-05' }),
      ])
      expect((init1.result as { serverInfo: { name: string } }).serverInfo.name).toBe('universal-superagent')
      expect((init2.result as { serverInfo: { name: string } }).serverInfo.name).toBe('universal-superagent')

      // Client 1 (e.g. Qoder) intakes & creates ticket
      const intake = await mcp1.call('tools/call', {
        name: 'superagent_intake',
        arguments: { harness: 'qoder', conversation_id: 'q-1', text: 'Add dark theme toggle' },
      }) as { result: { structuredContent: { trigger: { trigger_id: string } } } }
      const triggerId = intake.result.structuredContent.trigger.trigger_id

      const route = await mcp1.call('tools/call', {
        name: 'superagent_route',
        arguments: {
          decisions: [{
            kind: 'accept',
            trigger_id: triggerId,
            title: 'Dark theme toggle',
            worktree_name: 'dark-theme',
            runner_mode: 'native-ide',
            harness: 'qoder',
          }],
        },
      }) as { result: { structuredContent: { results: Array<{ ticket: { ticket_id: string } }> } } }
      const ticketId = route.result.structuredContent.results[0]!.ticket.ticket_id

      // Client 2 (e.g. VS Code Copilot) immediately sees the exact same ticket via shared Daemon!
      const readRes = await mcp2.call('tools/call', {
        name: 'superagent_read',
        arguments: { resource: `ticket/${ticketId}` },
      }) as { result: { structuredContent: { title: string } } }
      expect(readRes.result.structuredContent.title).toBe('Dark theme toggle')
    } finally {
      await mcp1.close()
      await mcp2.close()
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  }, 15_000)

  it('executes BYOM remote node tasks & enforces HTTP API optimistic concurrency', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-byom-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'ws')
    mkdirSync(wsDir, { recursive: true })
    writeFileSync(join(wsDir, 'CODEBASE_MAP.md'), '# Map', 'utf8')
    mkdirSync(join(wsDir, '.sansheng'), { recursive: true })
    writeFileSync(join(wsDir, '.sansheng', 'TASK.md'), '# Tasks', 'utf8')

    // Ecosystem bridge test
    const bridges = detectEcosystemBridges(wsDir, undefined, dir)
    expect(bridges.zhifangsi.detected).toBe(true)
    expect(bridges.sansheng.detected).toBe(true)
    expect(buildWorkerBridgeGuidance(bridges)).toContain('zhifangsi')

    let autoCalled = false
    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: wsDir,
      skipLock: true,
      autoAssessGraceMs: 10,
      autoAssessRunner: async () => {
        autoCalled = true
        return {
          decision: 'ignore',
          rule_assessments: [
            { rule_id: 'copy', matched: false, reason: 'no' },
            { rule_id: 'visual', matched: false, reason: 'no' },
            { rule_id: 'local-regression', matched: false, reason: 'no' },
          ],
          direction: { implementation_requested: false, target_basis: 'undetermined', requires_design_decision: true, evidence: 'No code action' },
          title: 'Ignored',
          scope: 'None',
          reason: 'No matched rule in headless auto assessor',
        }
      },
    })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })
    const byomClient = new ByomNodeClient({
      serverUrl: http.url,
      nodeId: 'test-win-node',
      workspaces: [wsDir],
      logsDir: join(dir, 'byom-logs'),
      pollIntervalMs: 100,
    })

    try {
      // 1. BYOM HTTP round-trip
      await byomClient.start()
      const nodes = runtime.executor.byomBroker.listNodes()
      expect(nodes.some(n => n.nodeId === 'test-win-node' && n.status === 'online')).toBe(true)
      const cmdResult = await runtime.executor.byomBroker.dispatch(
        'test-win-node',
        `${JSON.stringify(process.execPath)} -e "console.log('byom-ok')"`,
        wsDir,
      )
      expect(cmdResult.ok).toBe(true)
      expect(cmdResult.stdout).toContain('byom-ok')

      // 2. HTTP Optimistic Concurrency (409 Conflict) on Settings & Prompts
      const hdrs = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }
      const setRes = await fetch(`${http.url}/api/settings`, { headers: hdrs })
      const setJson = await setRes.json() as { settings: { eval: Record<string, unknown> }; revisions: { eval: number } }
      const stalePut = await fetch(`${http.url}/api/settings/eval`, {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({ revision: 9999, value: setJson.settings.eval }),
      })
      expect(stalePut.status).toBe(409)

      const promptPutConflict = await fetch(`${http.url}/api/prompts`, {
        method: 'PUT',
        headers: hdrs,
        body: JSON.stringify({ baseRevision: 9999, config: runtime.prompts.current().config }),
      })
      expect(promptPutConflict.status).toBe(409)

      // 3. Unattended Headless Assessor execution
      runtime.passes.receive({
        id: 'proactive-headless-1',
        source: 'local-git',
        threads: [{ source: 'local-git', id: 'fs:ws' }],
        actor: { source: 'local-git', id: '' },
        human: false,
        at: new Date().toISOString(),
        text: 'Minor comment edit in README',
        meta: { workspace: wsDir, files: ['README.md'] },
      })
      await runtime.passes.pump()
      await runtime.effects.idle()
      await new Promise(r => setTimeout(r, 80))
      expect(autoCalled).toBe(true)
    } finally {
      byomClient.stop()
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('routes multi-project workspaces in one Daemon with per-Ticket bridges, eval_read isolation & REST management', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-multiws-'))
    const stateDir = join(dir, 'state')
    const projA = join(dir, 'project-alpha')
    const projB = join(dir, 'project-beta')
    mkdirSync(projA, { recursive: true })
    mkdirSync(projB, { recursive: true })

    writeFileSync(join(projA, 'CODEBASE_MAP.md'), '# Alpha Map', 'utf8')
    writeFileSync(join(projA, 'alpha.txt'), 'alpha-secret', 'utf8')
    mkdirSync(join(projB, '.sansheng'), { recursive: true })
    writeFileSync(join(projB, '.sansheng', 'TASK.md'), '# Beta Tasks', 'utf8')
    writeFileSync(join(projB, 'beta.txt'), 'beta-secret', 'utf8')

    for (const repo of [projA, projB]) {
      execFileSync('git', ['init'], { cwd: repo, stdio: 'ignore', windowsHide: true })
      execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'ignore', windowsHide: true })
      execFileSync('git', ['-c', 'user.name=test', '-c', 'user.email=test@example.com', 'commit', '-m', 'init'], {
        cwd: repo, stdio: 'ignore', windowsHide: true,
      })
    }

    const runtime = new SuperAgentRuntime({ stateDir, workspaceDirs: [projA], skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })
    const hdrs = { 'content-type': 'application/json', 'x-orchestrator-request': '1' }

    try {
      // Dynamic registration via RPC `workspaces` + REST inspection
      const regB = await runtime.rpc('workspaces', {
        action: 'add',
        id: 'beta',
        path: projB,
        repository: 'acme/beta',
      }) as { workspace: { id: string; path: string }; workspaces: Array<{ id: string; path: string; default?: boolean }> }
      expect(regB.workspace.id).toBe('beta')
      expect(regB.workspaces).toHaveLength(2)
      expect(regB.workspaces.find(w => w.id === 'project-alpha')?.default).toBe(true)

      const listRes = await fetch(`${http.url}/api/workspaces`, { headers: hdrs })
      const listJson = await listRes.json() as { workspaces: Array<{ id: string; path: string }> }
      expect(listJson.workspaces.map(w => w.id)).toEqual(['project-alpha', 'beta'])

      // Intake & route Project Alpha (by explicit path)
      const inA = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-a',
        text: 'Inspect alpha module',
        workspace: projA,
      }) as { trigger: { trigger_id: string } }
      const routeA = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: inA.trigger.trigger_id,
          title: 'Alpha task',
          runner_mode: 'native-ide',
          harness: 'antigravity',
          workspace: projA,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string; workspace_dir: string } }> }
      const ticketA = routeA.results[0]!.ticket
      expect(ticketA.workspace_dir).toBe(resolve(projA))

      // Proactive local-git trigger on Project Beta uses eval_read relative to projB!
      runtime.passes.receive({
        id: 'proactive-beta-1',
        source: 'local-git',
        threads: [{ source: 'local-git', id: 'fs:beta' }],
        actor: { source: 'local-git', id: '' },
        human: false,
        at: new Date().toISOString(),
        text: 'Local file change in beta',
        meta: { workspace: projB, files: ['beta.txt'] },
      })
      await runtime.passes.pump()
      await runtime.effects.idle()
      const evalReadB = await runtime.rpc('eval_read', {
        trigger_id: 'proactive-beta-1',
        resource: 'file',
        path: 'beta.txt',
      }) as { text: string }
      expect(evalReadB.text).toContain('beta-secret')

      // Intake & route Project Beta (by registered alias `beta`)
      const inB = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-b',
        text: 'Inspect beta task',
        workspace: 'beta',
      }) as { trigger: { trigger_id: string } }

      const routeB = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: inB.trigger.trigger_id,
          title: 'Beta task',
          runner_mode: 'native-ide',
          harness: 'antigravity',
          workspace: 'beta',
        }],
      }) as { results: Array<{ ticket: { ticket_id: string; workspace_dir: string } }> }
      const ticketB = routeB.results[0]!.ticket
      expect(ticketB.workspace_dir).toBe(resolve(projB))

      await runtime.passes.pump()
      await runtime.effects.idle()

      const claimA = await runtime.rpc('worker_claim', { ticket_id: ticketA.ticket_id, harness: 'antigravity' }) as {
        directory: string
        ticket: { workspace_dir: string }
      }
      const claimB = await runtime.rpc('worker_claim', { ticket_id: ticketB.ticket_id, harness: 'antigravity' }) as {
        directory: string
        ticket: { workspace_dir: string }
      }
      expect(claimA.ticket.workspace_dir).toBe(resolve(projA))
      expect(claimB.ticket.workspace_dir).toBe(resolve(projB))
      expect(existsSync(join(claimA.directory, 'alpha.txt'))).toBe(true)
      expect(existsSync(join(claimA.directory, 'beta.txt'))).toBe(false)
      expect(existsSync(join(claimB.directory, 'beta.txt'))).toBe(true)
      expect(existsSync(join(claimB.directory, 'alpha.txt'))).toBe(false)
      // Per-workspace ecosystem bridges appear with each project's specific local bridge artifact paths
      const assignA = await runtime.rpc('read', { resource: `ticket/${ticketA.ticket_id}/assignment` }) as { text: string }
      const assignB = await runtime.rpc('read', { resource: `ticket/${ticketB.ticket_id}/assignment` }) as { text: string }
      expect(assignA.text).toContain(join(resolve(projA), 'CODEBASE_MAP.md'))
      expect(assignA.text).not.toContain(resolve(projB))
      expect(assignB.text).toContain(join(resolve(projB), '.sansheng', 'TASK.md'))
      expect(assignB.text).not.toContain(resolve(projA))

      // Switch default workspace and remove via HTTP `/api/workspaces`
      const defRes = await fetch(`${http.url}/api/workspaces`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ action: 'default', id: 'beta' }),
      })
      expect(defRes.status).toBe(200)
      const defJson = await defRes.json() as { workspaces: Array<{ id: string; default?: boolean }> }
      expect(defJson.workspaces.find(w => w.id === 'beta')?.default).toBe(true)

      const rmRes = await fetch(`${http.url}/api/workspaces`, {
        method: 'POST',
        headers: hdrs,
        body: JSON.stringify({ action: 'remove', id: 'beta' }),
      })
      const rmJson = await rmRes.json() as { removed: boolean; workspaces: Array<{ id: string; default?: boolean }> }
      expect(rmJson.removed).toBe(true)
      expect(rmJson.workspaces).toHaveLength(1)
      expect(rmJson.workspaces[0]!.id).toBe('project-alpha')
      expect(rmJson.workspaces[0]!.default).toBe(true)
    } finally {
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('installs global multi-project Antigravity MCP without --workspace while scoping Copilot/Qoder per project & parsing multi-flags', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-install-'))
    const homeDir = join(dir, 'home')
    const appDataDir = join(dir, 'appdata')
    const dshHomeDir = join(dir, 'dsh')
    const repoA = join(dir, 'repoA')
    const repoB = join(dir, 'repoB')
    mkdirSync(homeDir, { recursive: true })
    mkdirSync(appDataDir, { recursive: true })
    mkdirSync(dshHomeDir, { recursive: true })
    mkdirSync(repoA, { recursive: true })
    mkdirSync(repoB, { recursive: true })

    try {
      const parsed = parseArgs(['install', 'all', '--workspace', repoA, '--workspace', repoB, '--workspaces', `${repoB},${repoA}`])
      expect(parsed.multiFlags.workspace).toEqual([repoA, repoB])

      const results = installAllHarnesses({
        workspaceDir: repoA,
        workspaceDirs: [repoA, repoB],
        cliEntryPath: resolve(process.cwd(), 'packages/cli/bin/superagent.js'),
        stateDir: join(dir, 'state'),
        homeDir,
        appDataDir,
        dshHomeDir,
      }, ['antigravity', 'copilot', 'qoder', 'dsh'])

      // 1 antigravity + 2 copilot + 2 qoder + 1 dsh = 6 install results
      expect(results).toHaveLength(6)
      const agMcpPath = join(homeDir, '.gemini', 'antigravity', 'mcp_config.json')
      const agCfg = JSON.parse(readFileSync(agMcpPath, 'utf8')) as { mcpServers: { superagent: { args: string[] } } }
      expect(agCfg.mcpServers.superagent.args).not.toContain('--workspace')

      for (const repo of [repoA, repoB]) {
        const copilotMcp = JSON.parse(readFileSync(join(repo, '.vscode', 'mcp.json'), 'utf8')) as {
          servers: { superagent: { args: string[] }; 'superagent-worker'?: { args: string[] } }
        }
        expect(copilotMcp.servers.superagent.args).toContain('--workspace')
        expect(copilotMcp.servers.superagent.args).toContain(resolve(repo))
        // Default Copilot split mode: Router on `superagent`, Worker on `superagent-worker`
        expect(copilotMcp.servers.superagent.args).toContain('--role')
        expect(copilotMcp.servers.superagent.args).toContain('router')
        expect(copilotMcp.servers['superagent-worker']?.args).toContain('worker')

        const workerAgentMd = readFileSync(join(repo, '.github', 'agents', 'superagent-worker.agent.md'), 'utf8')
        expect(workerAgentMd).toContain("tools: ['edit'")
        expect(workerAgentMd).toContain('superagent_worker_claim')
        expect(workerAgentMd).not.toContain('superagent_route')

        const qoderMcp = JSON.parse(readFileSync(join(repo, '.mcp.json'), 'utf8')) as {
          mcpServers: { superagent: { args: string[] } }
        }
        expect(qoderMcp.mcpServers.superagent.args).toContain('--workspace')
        expect(qoderMcp.mcpServers.superagent.args).toContain(resolve(repo))
        // Default Qoder mode prunes Worker schemas to save context tokens
        expect(qoderMcp.mcpServers.superagent.args).toContain('--role')
        expect(qoderMcp.mcpServers.superagent.args).toContain('router')
        expect(existsSync(join(repo, '.qoder', 'rules', 'superagent-router.md'))).toBe(true)
      }

      // Re-installing with explicit mcpRole: 'all' cleanly removes split worker entry and drops --role
      installAllHarnesses({
        workspaceDir: repoA,
        mcpRole: 'all',
        cliEntryPath: resolve(process.cwd(), 'packages/cli/bin/superagent.js'),
        stateDir: join(dir, 'state'),
        homeDir,
        appDataDir,
        dshHomeDir,
      }, ['copilot', 'qoder'])
      const copilotAll = JSON.parse(readFileSync(join(repoA, '.vscode', 'mcp.json'), 'utf8')) as {
        servers: { superagent: { args: string[] }; 'superagent-worker'?: unknown }
      }
      expect(copilotAll.servers.superagent.args).not.toContain('--role')
      expect(copilotAll.servers['superagent-worker']).toBeUndefined()
      const qoderAll = JSON.parse(readFileSync(join(repoA, '.mcp.json'), 'utf8')) as {
        mcpServers: { superagent: { args: string[] } }
      }
      expect(qoderAll.mcpServers.superagent.args).not.toContain('--role')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('rejects invalid CLI --mcp-role and --semantic-cooldown flags with exit code 1', async () => {
    expect(await runCli(['install', 'qoder', '--mcp-role', 'invalid-role', '--dry-run'])).toBe(1)
    expect(await runCli(['watchdog', '--once', '--semantic-cooldown', '-5'])).toBe(1)
  })
})
