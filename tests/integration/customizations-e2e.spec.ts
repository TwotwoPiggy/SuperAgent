import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { clearCustomizationsCache, type Trigger } from '@superagent/core'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import { runCli, runDoctor } from '@superagent/cli'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

describe('End-to-End Global & Project Customizations (Assessor, Daemon HTTP API, Panel & CLI)', () => {
  it('applies project .superagent/policy.json in MasterAssessor, exposes HTTP/Panel APIs, and runs CLI customizations & doctor', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-e2e-cust-'))
    const stateDir = join(root, 'state')
    const wsDir = join(root, 'project-alpha')

    writeFile(join(wsDir, 'AGENTS.md'), 'Project Alpha strict guidelines.')
    writeFile(join(wsDir, '.superagent', 'skills', 'alpha-check', 'SKILL.md'), '---\nname: alpha-check\ndescription: Alpha checks\n---\n\nRun alpha checks.')
      writeFile(join(wsDir, '.mcp.json'), JSON.stringify({
        mcpServers: {
          alphaTool: { command: 'node', args: ['-e', 'console.log("ok")'] },
          extraTool: { command: 'node', args: ['-e', 'console.log("extra")'] },
        },
      }))
      writeFile(join(wsDir, '.agents', 'hooks.json'), JSON.stringify({
        'alpha-lint-hook': {
          PostToolUse: [{ matcher: 'write_file', hooks: [{ type: 'command', command: 'echo ok' }] }],
        },
      }))
    writeFile(join(wsDir, '.superagent', 'policy.json'), JSON.stringify({
      rules: [
        {
          id: 'alpha-perf',
          name: 'Alpha Performance Guard',
          enabled: true,
          instruction: 'Investigate performance regressions reported on Alpha.',
        },
      ],
    }))

    const runtime = new SuperAgentRuntime({
      stateDir,
      workspaceDir: wsDir,
      dbPath: ':memory:',
      skipLock: true,
    })
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      const s = runtime.store.settings()
      runtime.store.saveSettings({
        ...s,
        eval: { ...s.eval, mode: 'auto', autoAssessHeadless: false },
        policy: {
          ...s.policy,
          sources: {
            ...s.policy.sources,
            'local-git': {
              allowed: [{ id: 'dev', name: 'Dev' }],
              admission: { workspace: { unlistedUnaddressed: 'inferred' } },
            },
          },
        },
      })
      await runtime.start()

      // 1. MasterAssessor evaluates candidate against project-specific `.superagent/policy.json` rule (`alpha-perf`)
      const trig: Trigger = {
        id: 'trg-alpha-1',
        source: 'local-git',
        threads: [{ source: 'local-git', id: 'workspace' }],
        actor: { source: 'local-git', id: '' },
        human: false,
        at: new Date().toISOString(),
        text: 'Benchmark latency increased on Alpha endpoint',
        meta: { workspace: wsDir },
      }
      runtime.passes.receive(trig)
      await runtime.passes.pump()
      await runtime.effects.idle('assessment')

      const card = runtime.assessor.listPending().find(p => p.triggerId === 'trg-alpha-1')
      expect(card).toBeDefined()
      expect((card?.card.effective_policy_rules as Array<{ id: string }>).some(r => r.id === 'alpha-perf')).toBe(true)

      const enabledRules = runtime.inspectCustomizations(wsDir).effectivePolicyRules.filter(r => r.enabled)
      const decided = runtime.assessor.decide('trg-alpha-1', {
        decision: 'accept',
        rule_assessments: enabledRules.map(r => ({
          rule_id: r.id,
          matched: r.id === 'alpha-perf',
          reason: r.id === 'alpha-perf' ? 'Matches Alpha performance regression' : 'Not applicable',
        })),
        direction: {
          implementation_requested: true,
          target_basis: 'existing-standard',
          requires_design_decision: false,
          evidence: 'Latency regression clearly exceeds baseline',
        },
        title: 'Fix Alpha latency regression',
        worktree_name: 'fix-alpha-perf',
        scope: 'Restore endpoint latency',
        intent_evidence: 'Latency benchmark regression report',
        reason: 'Matched project rule alpha-perf',
      })
      expect(decided.kind).toBe('accept')
      expect(decided.ticket_id).toBeTruthy()

      // 2. HTTP GET /api/customizations + PUT /api/settings/customizations + Panel HTML check
      const headers = { 'x-orchestrator-request': '1', 'content-type': 'application/json' }
      const custRes = await fetch(`${http.url}/api/customizations?workspace=${encodeURIComponent(wsDir)}`, { headers })
      expect(custRes.status).toBe(200)
      const custJson = await custRes.json() as {
        instructionRules: Array<{ id: string }>
        skills: Array<{ name: string }>
        mcpServers: Array<{ name: string }>
        hooks: Array<{ id: string }>
      }
      expect(custJson.instructionRules.some(r => r.id === 'project-agents')).toBe(true)
      expect(custJson.skills.some(sk => sk.name === 'alpha-check')).toBe(true)
      expect(custJson.mcpServers.some(m => m.name === 'alphaTool')).toBe(true)
      expect(custJson.hooks.some(h => h.id === 'alpha-lint-hook')).toBe(true)

      // Verify superagent_route mandate-scoped pruning (focus_paths + allow_skills + allow_mcp)
      const s2 = runtime.store.settings()
      runtime.store.saveSettings({
        ...s2,
        sources: {
          ...s2.sources,
          'ide-chat': { enabled: true, config: {} },
        },
        executor: { ...s2.executor, mode: 'native' },
        policy: {
          ...s2.policy,
          sources: {
            ...s2.policy.sources,
            'ide-chat': { allowed: [{ id: 'alice', name: 'Alice' }], admission: {} },
          },
        },
      })
      const intakeRes = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-prune-1',
        actor_id: 'alice',
        text: 'Fix packages/ui/Button.tsx styling',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routeRes = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intakeRes.trigger.trigger_id,
          title: 'Fix Button styling',
          runner_mode: 'native-ide',
          harness: 'antigravity',
          workspace: wsDir,
          focus_paths: ['packages/ui/Button.tsx'],
          allow_skills: [],
          allow_mcp: ['alphaTool'],
        }],
      }) as { results: Array<{ ticket?: { ticket_id: string } }> }
      const routedTicketId = routeRes.results[0]?.ticket?.ticket_id
      expect(routedTicketId).toBeTruthy()
      const ticketScopedCust = runtime.inspectCustomizations(undefined, routedTicketId)
      expect(ticketScopedCust.skills).toEqual([])
      expect(ticketScopedCust.mcpServers.map(m => m.name)).toEqual(['alphaTool'])

      const settingsRes = await fetch(`${http.url}/api/settings`, { headers })
      const settingsData = await settingsRes.json() as { revisions: Record<string, number> }
      const putRes = await fetch(`${http.url}/api/settings/customizations`, {
        method: 'PUT',
        headers,
        body: JSON.stringify({
          revision: settingsData.revisions.customizations ?? 0,
          value: {
            ecosystemCompat: true,
            enableExternalMcp: false,
            disabledRules: [],
            disabledSkills: ['alpha-check'],
            disabledMcpServers: [],
          },
        }),
      })
      expect(putRes.status).toBe(200)

      const afterPut = await (await fetch(`${http.url}/api/customizations?workspace=${encodeURIComponent(wsDir)}`, { headers })).json() as {
        skills: Array<{ name: string }>
        mcpServers: Array<{ name: string }>
      }
      expect(afterPut.skills.some(sk => sk.name === 'alpha-check')).toBe(false)
      expect(afterPut.mcpServers).toEqual([])

      const panelHtml = await (await fetch(`${http.url}/panel`)).text()
      expect(panelHtml).toContain('Resolved Customizations Inspector')
      expect(panelHtml).toContain('save-customizations')

      // 3. CLI doctor & customizations subcommands
      const diag = await runDoctor({ daemonUrl: http.url, stateDir, workspaceDirs: [wsDir] })
      expect(diag.installations.workspaces[0]?.customizations?.skills).toBeGreaterThanOrEqual(1)
      expect(diag.installations.workspaces[0]?.customizations?.mcpServers).toBeGreaterThanOrEqual(1)

      let cliOut = ''
      const origWrite = process.stdout.write.bind(process.stdout)
      process.stdout.write = ((chunk: string | Uint8Array) => {
        cliOut += String(chunk)
        return true
      }) as typeof process.stdout.write
      try {
        const code = await runCli(['customizations', '--workspace', wsDir])
        expect(code).toBe(0)
      } finally {
        process.stdout.write = origWrite
      }
      const cliParsed = JSON.parse(cliOut) as { skills: Array<{ name: string }>; mcpServers: Array<{ name: string }>; hooks: Array<{ id: string }> }
      expect(cliParsed.skills.some(sk => sk.name === 'alpha-check')).toBe(true)
      expect(cliParsed.mcpServers.some(m => m.name === 'alphaTool')).toBe(true)
      expect(cliParsed.hooks.some(h => h.id === 'alpha-lint-hook')).toBe(true)
    } finally {
      await http.close()
      await runtime.stop()
      rmDirSafe(root)
    }
  })
})
