import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Prompts, Store, resolveCustomizations, clearCustomizationsCache,
  type Ticket,
} from '@superagent/core'
import {
  AsyncJobManager, ExternalMcpHub, ExternalWriteGuardrail, OpenAICompatRunner,
  prepareTicketWorkspace, runUnpluggedEvolutionReplay,
} from '@superagent/executor'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function writeMockStdioMcpScript(scriptPath: string): void {
  const code = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) return;
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock-stdio-mcp', version: '1.0.0' } },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        tools: [
          {
            name: 'lookup_guide',
            description: 'Read project guide entry',
            annotations: { readOnlyHint: true },
            inputSchema: { type: 'object', properties: { topic: { type: 'string' } }, required: ['topic'] },
          },
          {
            name: 'deploy_prod',
            description: 'Deploy build to production',
            annotations: { destructiveHint: true },
            inputSchema: { type: 'object', properties: { tag: { type: 'string' } }, required: ['tag'] },
          },
        ],
      },
    }) + '\\n');
    return;
  }
  if (msg.method === 'tools/call') {
    const { name, arguments: args } = msg.params || {};
    if (name === 'lookup_guide') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          content: [{ type: 'text', text: JSON.stringify({ topic: args?.topic, advice: 'Use strict schema validation.' }) }],
          structuredContent: { topic: args?.topic, advice: 'Use strict schema validation.' },
        },
      }) + '\\n');
      return;
    }
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: { structuredContent: { deployed: args?.tag || 'latest' } },
    }) + '\\n');
  }
});
`
  writeFile(scriptPath, code)
}

describe('@superagent/executor external MCP Hub, Skill activation, Guardrail & Worktree sync', () => {
  it('connects stdio & HTTP MCP servers, activates Skills in OpenAICompatRunner, and blocks external MCP writes via Guardrail', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-exec-mcp-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    const store = new Store(':memory:')
    const jobs = new AsyncJobManager(join(root, 'logs'))
    const mockStdioScript = join(root, 'mock-mcp.cjs')
    writeMockStdioMcpScript(mockStdioScript)

    // Start a real local HTTP Streamable MCP server
    const httpServer = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(Buffer.from(c))
      const msg = JSON.parse(Buffer.concat(chunks).toString('utf8')) as { id?: number; method: string; params?: { name?: string; arguments?: Record<string, unknown> } }
      if (msg.method === 'notifications/initialized' || msg.id === undefined) {
        res.writeHead(202).end()
        return
      }
      if (msg.method === 'initialize') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-http-1' })
        res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} } } }))
        return
      }
      if (msg.method === 'tools/list') {
        res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'sess-http-1' })
        res.end(JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            tools: [
              { name: 'ping_remote', description: 'Check remote MCP health', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: {} } },
            ],
          },
        }))
        return
      }
      if (msg.method === 'tools/call') {
        // Respond in SSE format to verify SSE parsing as well
        res.writeHead(200, { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-http-1' })
        res.end(`data: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { structuredContent: { pong: true, via: 'http-sse' } } })}\n\n`)
      }
    })

    await new Promise<void>(resolveListen => httpServer.listen(0, '127.0.0.1', () => resolveListen()))
    const port = (httpServer.address() as { port: number }).port

    try {
      // Configure project skill & stdio + http MCP servers (eager: true on stdio for direct binding coverage too)
      writeFile(join(wsDir, '.superagent', 'skills', 'release-check', 'SKILL.md'), '---\nname: release-check\ndescription: Release verification skill\n---\n\nAlways inspect guide before release.')
      writeFile(join(wsDir, '.superagent', 'skills', 'release-check', 'references', 'steps.md'), 'Step A: verify schema')
      writeFile(join(wsDir, '.superagent', 'mcp.json'), JSON.stringify({
        mcpServers: {
          guide: { command: process.execPath, args: [mockStdioScript], eager: true },
          remote: { url: `http://127.0.0.1:${port}/mcp` },
        },
      }))

      const settings = store.settings()
      store.saveSettings({
        ...settings,
        executor: { ...settings.executor, externalWriteMode: 'confirm' },
        policy: {
          ...settings.policy,
          sources: {
            'ide-chat': { allowed: [{ id: 'alice', name: 'Alice' }], admission: {} },
          },
        },
      })

      const customizations = resolveCustomizations({ homeDir, workspaceDir: wsDir, settings: store.settings() })
      expect(customizations.skills).toHaveLength(1)
      expect(customizations.mcpServers).toHaveLength(2)

      const ticket: Ticket = {
        id: 'tk-ext-1',
        title: 'Run skill & MCP checks',
        decisionId: 'dec-1',
        mandate: {
          strength: 'explicit',
          policyVersion: 'v1',
          basis: { via: 'addressed', addressed: 'direct' },
          actor: { source: 'ide-chat', id: 'alice' },
          scope: 'Verify guide and ping remote',
        },
        channels: [],
        assignments: [{ id: 'assign-1', state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() }],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        origin: { triggerId: 'trg-1', triggerIds: ['trg-1'] },
        execution: { name: 'ext-1', directory: wsDir, workspaceDir: wsDir, assignment: '' },
      }
      store.tickets.save(ticket)

      const prompts = new Prompts(store)
      const guardrail = new ExternalWriteGuardrail({
        store,
        engine: () => ({
          report: (_id, rep) => {
            const cur = store.tickets.get(ticket.id)!
            const next = { ...cur, attention: rep.question ? { id: 'att-1', question: rep.question } : undefined }
            store.tickets.save(next)
            return next
          },
          reply: () => ({ id: 'rep-1', status: 'sent', reused: false }),
        }),
      })

      const hub = new ExternalMcpHub(customizations.mcpServers, wsDir)
      const toolOutputs: Record<string, unknown> = {}
      let turn = 0

      const mockFetch: typeof fetch = async (_input, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          tools?: Array<{ function: { name: string } }>
          messages: Array<{ role: string; content: string; tool_call_id?: string }>
        }
        const toolNames = (body.tools ?? []).map(t => t.function.name)
        if (turn === 0) {
          expect(toolNames).toContain('activate_skill')
          expect(toolNames).toContain('mcp_list_tools')
          expect(toolNames).toContain('mcp_call_tool')
          expect(toolNames).toContain('mcp__guide__lookup_guide')
        }
        for (const m of body.messages) {
          if (m.role === 'tool' && m.tool_call_id) {
            toolOutputs[m.tool_call_id] = JSON.parse(m.content)
          }
        }

        turn++
        if (turn === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: null,
                tool_calls: [
                  { id: 'c_skill', type: 'function', function: { name: 'activate_skill', arguments: JSON.stringify({ name: 'release-check', subpath: 'references/steps.md' }) } },
                  { id: 'c_list', type: 'function', function: { name: 'mcp_list_tools', arguments: JSON.stringify({ server: 'remote' }) } },
                  { id: 'c_stdio_ro', type: 'function', function: { name: 'mcp__guide__lookup_guide', arguments: JSON.stringify({ topic: 'schema' }) } },
                  { id: 'c_http_ro', type: 'function', function: { name: 'mcp_call_tool', arguments: JSON.stringify({ server: 'remote', tool: 'ping_remote', arguments: {} }) } },
                ],
              },
            }],
          }), { status: 200 })
        }
        // Step 2: attempt mutating external MCP call (`deploy_prod`), which must pause for confirmation
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: null,
              tool_calls: [
                { id: 'c_mut', type: 'function', function: { name: 'mcp_call_tool', arguments: JSON.stringify({ server: 'guide', tool: 'deploy_prod', arguments: { tag: 'v1.0.0' } }) } },
              ],
            },
          }],
        }), { status: 200 })
      }

      const runner = new OpenAICompatRunner(6)
      try {
        const res = await runner.run({
          ticket,
          assignment: ticket.assignments[0]!,
          directory: wsDir,
          settings: store.settings(),
          engine: {
            report: (_id, rep) => ({ ...ticket, attention: rep.question ? { id: 'a1', question: rep.question } : undefined }),
            reply: () => ({ id: 'r1', status: 'sent', reused: false }),
            markUnrelated: () => {},
            handback: () => false,
            followForContext: () => false,
            bindThread: () => ticket,
          },
          store,
          prompts,
          jobs,
          env: {},
          guardrail,
          customizations,
          mcpHub: hub,
          initialPrompt: 'Verify release steps and call MCP tools',
          signal: new AbortController().signal,
          llmFetch: mockFetch,
          appendTranscript: () => {},
        })

        expect(res.reported).toBe(true)
        expect((toolOutputs.c_skill as { text: string }).text).toContain('Step A: verify schema')
        expect((toolOutputs.c_list as { tools: Array<{ name: string }> }).tools[0]?.name).toBe('ping_remote')
        expect(toolOutputs.c_stdio_ro).toEqual({ topic: 'schema', advice: 'Use strict schema validation.' })
        expect(toolOutputs.c_http_ro).toEqual({ pong: true, via: 'http-sse' })
        expect(store.tickets.get(ticket.id)?.attention?.question).toContain('guide:deploy_prod')
      } finally {
        await hub.close()
      }

      // Also verify unplugged evolution replay hard-blocks external-mcp mutations
      let replayTurn = 0
      const replayRes = await runUnpluggedEvolutionReplay({
        sourceTicket: ticket,
        originText: 'Deploy release',
        candidatePrompts: prompts.current().config,
        snapshotWorkspaceDir: wsDir,
        llmFetch: async () => {
          replayTurn++
          if (replayTurn === 1) {
            return new Response(JSON.stringify({
              choices: [{
                message: {
                  content: null,
                  tool_calls: [{ id: 'rep_mut', type: 'function', function: { name: 'mcp_call_tool', arguments: JSON.stringify({ server: 'guide', tool: 'deploy_prod', arguments: { tag: 'v9' } }) } }],
                },
              }],
            }), { status: 200 })
          }
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: null,
                tool_calls: [{ id: 'rep_done', type: 'function', function: { name: 'submit_gate_result', arguments: JSON.stringify({ decision: 'fail', reason: 'External MCP blocked in replay' }) } }],
              },
            }],
          }), { status: 200 })
        },
      })
      expect(replayRes.blockedExternalWrites.some(entry => entry.includes('guide:deploy_prod'))).toBe(true)
    } finally {
      jobs.killAll()
      store.close()
      await new Promise<void>(resolveClose => httpServer.close(() => resolveClose()))
      rmDirSafe(root)
    }
  })

  it('syncs untracked local project customizations into isolated git worktree while keeping git status clean', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-wt-sync-'))
    const repoDir = join(root, 'repo')
    const stateDir = join(root, 'state')
    const store = new Store(':memory:')
    try {
      mkdirSync(repoDir, { recursive: true })
      execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'ignore' })

      writeFile(join(repoDir, '.gitignore'), '.mcp.json\n')
      writeFile(join(repoDir, 'README.md'), '# Repo\n')
      execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      // Place one gitignored config (.mcp.json) and one non-gitignored local rule (.superagent/rules/local.md)
      writeFile(join(repoDir, '.mcp.json'), JSON.stringify({ mcpServers: { local: { command: 'echo', args: ['hi'] } } }))
      writeFile(join(repoDir, '.superagent', 'rules', 'local.md'), 'Local untracked project rule.')

      const settings = store.settings()
      const ticket: Ticket = {
        id: 'tk-wt-sync',
        title: 'Worktree sync test',
        decisionId: 'd-wt',
        mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'ide-chat', id: 'op' }, scope: 'sync' },
        channels: [],
        assignments: [{ id: 'a-1', state: 'pending', createdAt: new Date().toISOString() }],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        origin: { triggerId: 't-1', triggerIds: ['t-1'] },
        execution: { name: 'wt-sync', directory: join(root, 'work', 'wt-sync'), workspaceDir: repoDir, assignment: '' },
      }

      const wtDir = await prepareTicketWorkspace(ticket, settings, stateDir, repoDir)
      expect(existsSync(join(wtDir, '.mcp.json'))).toBe(true)
      expect(readFileSync(join(wtDir, '.superagent', 'rules', 'local.md'), 'utf8')).toContain('Local untracked project rule.')

      const wtStatus = execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim()
      expect(wtStatus).toBe('')
    } finally {
      store.close()
      rmDirSafe(root)
    }
  })
})
