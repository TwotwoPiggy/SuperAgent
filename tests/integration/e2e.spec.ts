import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { installAllHarnesses } from '@superagent/adapters-ide'
import {
  SuperAgentRuntime, createAutoRpcDispatcher, createMcpMessageHandler, startDaemonHttpServer,
} from '@superagent/daemon'
import { runWatchdogAudit } from '@superagent/watchdog'

describe('End-to-End Cross-Harness Super Agent Integration', () => {
  it('runs shared Daemon + Panel HTTP + multi-IDE MCP stdio handlers + Native Subagent + Watchdog', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-e2e-'))
    const stateDir = join(dir, 'state')
    const wsDir = join(dir, 'workspace')
    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      // 1. Panel HTML & CSRF guard check
      const htmlRes = await fetch(`${http.url}/`)
      expect(htmlRes.status).toBe(200)
      expect(await htmlRes.text()).toContain('Universal Super Agent')

      const forbidden = await fetch(`${http.url}/api/state`)
      expect(forbidden.status).toBe(403)

      // 2. Connect TWO independent IDE MCP clients (simulating Antigravity + VS Code Copilot simultaneously)
      const bridgeAg = await createAutoRpcDispatcher({ daemonUrl: http.url, stateDir, workspaceDir: wsDir })
      const bridgeCopilot = await createAutoRpcDispatcher({ daemonUrl: http.url, stateDir, workspaceDir: wsDir })
      const agMcp = createMcpMessageHandler(bridgeAg.dispatch)
      const copilotMcp = createMcpMessageHandler(bridgeCopilot.dispatch)

      const toolsRes = await agMcp({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) as { result: { tools: Array<{ name: string }> } }
      expect(toolsRes.result.tools.some(t => t.name === 'superagent_route')).toBe(true)
      expect(toolsRes.result.tools.some(t => t.name === 'superagent_worker_claim')).toBe(true)

      // 3. Antigravity Router ingests an explicit request and routes to native-ide Worker
      const intakeRes = await agMcp({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'superagent_intake',
          arguments: { harness: 'antigravity', conversation_id: 'conv-ag-1', text: 'Refactor login validator' },
        },
      }) as { result: { structuredContent: { trigger: { trigger_id: string } } } }
      const triggerId = intakeRes.result.structuredContent.trigger.trigger_id

      const routeRes = await agMcp({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'superagent_route',
          arguments: {
            decisions: [{
              kind: 'accept',
              trigger_id: triggerId,
              title: 'Refactor login validator',
              worktree_name: 'login-validator',
              acknowledgement: 'On it: refactoring the login validator.',
              runner_mode: 'native-ide',
              harness: 'antigravity',
            }],
          },
        },
      }) as { result: { structuredContent: { results: Array<{ ticket: { ticket_id: string } }> } } }
      const ticketId = routeRes.result.structuredContent.results[0]!.ticket.ticket_id

      // Flush launch effect so nativeBridge registers pending claim
      await runtime.effects.idle()

      // 4. Native Subagent claims, reads Chain-of-Recall resource, and reports ready
      const claimRes = await agMcp({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'superagent_worker_claim',
          arguments: { ticket_id: ticketId, harness: 'antigravity', external_id: 'subagent-01' },
        },
      }) as { result: { structuredContent: { claimed: boolean; directory: string } } }
      expect(claimRes.result.structuredContent.claimed).toBe(true)
      expect(existsSync(claimRes.result.structuredContent.directory)).toBe(true)

      const reportRes = await agMcp({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: {
          name: 'superagent_worker_report',
          arguments: { ticket_id: ticketId, state: 'ready', summary: 'Refactored login validator and verified all unit tests.' },
        },
      }) as { result: { structuredContent: { reported: boolean; ticket: { state: string } } } }
      expect(reportRes.result.structuredContent.reported).toBe(true)
      expect(reportRes.result.structuredContent.ticket.state).toBe('completed')

      // 5. VS Code Copilot concurrently observes the exact same completed Ticket via shared Daemon!
      const copilotRead = await copilotMcp({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'superagent_read', arguments: { resource: `ticket/${ticketId}` } },
      }) as { result: { structuredContent: { state: string; title: string } } }
      expect(copilotRead.result.structuredContent.state).toBe('completed')
      expect(copilotRead.result.structuredContent.title).toBe('Refactor login validator')

      // 6. Speculative proactive execution silently dropped without IM noise
      const specTrigger = {
        id: 'spec-git-1',
        source: 'local-git',
        threads: [{ source: 'local-git', id: 'fs:repo' }],
        actor: { source: 'local-git', id: '' },
        human: false,
        at: new Date().toISOString(),
        text: 'Local file change observed in src/auth.ts',
        meta: { workspace: wsDir, files: ['src/auth.ts'] },
      }
      runtime.passes.receive(specTrigger)
      await runtime.passes.pump()
      await runtime.effects.idle()
      const evalList = await agMcp({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'superagent_eval_list', arguments: {} } }) as {
        result: { structuredContent: { candidates: Array<{ triggerId: string }> } }
      }
      expect(evalList.result.structuredContent.candidates.some(c => c.triggerId === 'spec-git-1')).toBe(true)

      // Enable auto mode so proactive accept creates speculative ticket
      const settingsView = runtime.settingsService.view()
      await runtime.settingsService.save('eval', { ...settingsView.settings.eval, mode: 'auto' }, settingsView.revisions.eval!)
      // Requeue under new policy version
      await runtime.passes.pump()
      await runtime.effects.idle()
      const decideRes = await agMcp({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: {
          name: 'superagent_eval_decide',
          arguments: {
            trigger_id: 'spec-git-1',
            assessment: {
              decision: 'accept',
              rule_assessments: [
                { rule_id: 'copy', matched: false, reason: 'not copy' },
                { rule_id: 'visual', matched: false, reason: 'not visual' },
                { rule_id: 'local-regression', matched: true, reason: 'Matches local regression investigation' },
              ],
              direction: {
                implementation_requested: true,
                target_basis: 'existing-standard',
                requires_design_decision: false,
                evidence: 'Local test regression rule matched',
              },
              title: 'Check auth change',
              worktree_name: 'check-auth',
              scope: 'Verify auth change causes no regression',
              intent_evidence: 'Local file update in src/auth.ts',
              reason: 'Speculative regression check',
            },
          },
        },
      }) as { result: { structuredContent: { kind: string; ticket_id: string } } }
      expect(decideRes.result.structuredContent.kind).toBe('accept')
      const specTicketId = decideRes.result.structuredContent.ticket_id
      await runtime.effects.idle()

      const dropRes = await agMcp({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'superagent_worker_report',
          arguments: { ticket_id: specTicketId, state: 'dropped', summary: 'No regression found; dropping silently.' },
        },
      }) as { result: { structuredContent: { ticket: { state: string } } } }
      expect(dropRes.result.structuredContent.ticket.state).toBe('dropped')

      // 7. Watchdog liveness & anomaly probe
      const wd = await runWatchdogAudit({ serverUrl: http.url })
      expect(wd.exitCode).toBe(0)
      expect(wd.healthy).toBe(true)

      await bridgeAg.close()
      await bridgeCopilot.close()
    } finally {
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })

  it('installs adapters cleanly and idempotently across Antigravity, Copilot, Qoder, and DSH', () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-install-'))
    const home = join(dir, 'home')
    const appData = join(dir, 'appdata')
    const dshHome = join(dir, 'dsh')
    const ws = join(dir, 'repo')

    try {
      const opts = {
        workspaceDir: ws,
        cliEntryPath: join(process.cwd(), 'packages/cli/bin/superagent.js'),
        homeDir: home,
        appDataDir: appData,
        dshHomeDir: dshHome,
      }
      const first = installAllHarnesses(opts)
      expect(first.map(r => r.harness)).toEqual(['antigravity', 'copilot', 'qoder', 'dsh'])

      // Antigravity artifacts
      expect(existsSync(join(home, '.gemini', 'antigravity', 'skills', 'superagent', 'SKILL.md'))).toBe(true)
      expect(existsSync(join(home, '.gemini', 'config', 'mcp_config.json'))).toBe(true)
      expect(existsSync(join(home, '.gemini', 'antigravity', 'mcp', 'superagent', 'superagent_route.json'))).toBe(true)

      // Copilot artifacts
      expect(existsSync(join(ws, '.github', 'agents', 'superagent-router.agent.md'))).toBe(true)
      expect(existsSync(join(ws, '.github', 'agents', 'superagent-worker.agent.md'))).toBe(true)
      const vsMcp = JSON.parse(readFileSync(join(ws, '.vscode', 'mcp.json'), 'utf8')) as { servers: Record<string, unknown> }
      expect(vsMcp.servers.superagent).toBeTruthy()

      // Qoder artifacts
      expect(existsSync(join(ws, '.qoder', 'rules', 'superagent-router.md'))).toBe(true)
      const qoderMcp = JSON.parse(readFileSync(join(ws, '.mcp.json'), 'utf8')) as { mcpServers: Record<string, unknown> }
      expect(qoderMcp.mcpServers.superagent).toBeTruthy()

      // DSH artifacts
      expect(existsSync(join(dshHome, 'profiles', 'superagent', 'cordis.patch.yml'))).toBe(true)

      // Idempotent second run does not duplicate instructions
      installAllHarnesses(opts)
      const instr = readFileSync(join(ws, '.github', 'copilot-instructions.md'), 'utf8')
      expect(instr.match(/<!-- superagent:start -->/g)?.length).toBe(1)
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
})
