import { execFileSync } from 'node:child_process'
import { createServer } from 'node:http'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  Prompts, Store, clearCustomizationsCache,
  type Ticket,
} from '@superagent/core'
import {
  AsyncJobManager, ByomBroker, ByomNodeClient, ExternalWriteGuardrail, FileTranscriptStore,
  OpenAICompatRunner, captureWorkspaceSnapshot, createByomExecutionBackend, executeApplyEdits,
  executeBatchSearch, executeQuickOutline, executeRunChecks, unwrapRedundantWindowsPowerShell,
  type WorkerRunTelemetry,
} from '@superagent/executor'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function makeTicket(id: string, wsDir: string, strength: 'explicit' | 'inferred' = 'explicit'): Ticket {
  return {
    id,
    title: 'Fast-Tools Integration Ticket',
    decisionId: `dec-${id}`,
    mandate: {
      strength,
      policyVersion: 'v1',
      basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'ide-chat', id: 'alice' },
      scope: 'Verify fast-tools integration, security gates, and telemetry',
    },
    channels: [],
    assignments: [{ id: `asg-${id}`, state: 'running', createdAt: new Date().toISOString(), startedAt: new Date().toISOString() }],
    inputs: [],
    undelivered: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    origin: { triggerId: `trg-${id}`, triggerIds: [`trg-${id}`] },
    execution: {
      name: `wt-${id}`,
      directory: wsDir,
      workspaceDir: wsDir,
      assignment: '',
    },
  }
}

describe('@superagent/executor Fast-Tools, Snapshot, Security & Telemetry', () => {
  it('1. captureWorkspaceSnapshot extracts git branch, commits, package.json scripts, layout <= 1536B with stable hash', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-snap-'))
    try {
      execFileSync('git', ['init', '-b', 'feature/fast-snap'], { cwd: root, windowsHide: true })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, windowsHide: true })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, windowsHide: true })

      writeFile(join(root, 'package.json'), JSON.stringify({
        name: 'snap-demo',
        packageManager: 'pnpm@9.0.0',
        scripts: { build: 'tsc', test: 'vitest run' },
      }))
      writeFile(join(root, 'src', 'index.ts'), 'export const x = 1\n')
      writeFile(join(root, 'node_modules', 'pkg', 'index.js'), 'ignored\n')

      execFileSync('git', ['add', '.'], { cwd: root, windowsHide: true })
      execFileSync('git', ['commit', '-m', 'chore: initial commit'], { cwd: root, windowsHide: true })
      writeFile(join(root, 'src', 'dirty.ts'), 'export const dirty = true\n')

      const snapDefault = await captureWorkspaceSnapshot(root)
      expect(snapDefault.byteLength).toBeLessThanOrEqual(1536)

      const snap1 = await captureWorkspaceSnapshot(root, { deadlineMs: 2500 })
      const snap2 = await captureWorkspaceSnapshot(root, { deadlineMs: 2500 })

      expect(snap1.byteLength).toBeLessThanOrEqual(1536)
      expect(Buffer.byteLength(snap1.text, 'utf8')).toBe(snap1.byteLength)
      expect(snap1.contentHash).toBe(snap2.contentHash)
      expect(snap1.text).toContain('feature/fast-snap')
      expect(snap1.text).toContain('chore: initial commit')
      expect(snap1.text).toContain('package.json')
      expect(snap1.text).toContain('build')
      expect(snap1.text).toContain('test')
      expect(snap1.text).toContain('src/')
      expect(snap1.text).not.toContain('node_modules')
    } finally {
      rmDirSafe(root)
    }
  })

  it('2. executeBatchSearch runs parallel text/regex/glob/fuzzy/git queries, blocks mutating git, and supports pure-Node fallback', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-bsearch-'))
    try {
      execFileSync('git', ['init'], { cwd: root, windowsHide: true })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: root, windowsHide: true })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: root, windowsHide: true })

      writeFile(join(root, 'src', 'auth-service.ts'), 'export function verifyAuthToken(tok: string) {\n  return tok.startsWith("sa_")\n}\n')
      writeFile(join(root, 'src', '路由模块.ts'), 'export const 中文标识 = "hello_unicode_hit"\n')
      writeFile(join(root, 'node_modules', 'ignored.ts'), 'verifyAuthToken\n')
      execFileSync('git', ['add', '.'], { cwd: root, windowsHide: true })
      execFileSync('git', ['commit', '-m', 'init search repo'], { cwd: root, windowsHide: true })

      const runQueries = [
        { type: 'text' as const, pattern: 'verifyAuthToken' },
        { type: 'regex' as const, pattern: 'hello_unicode_\\w+' },
        { type: 'glob' as const, pattern: '**/*.ts' },
        { type: 'fuzzy' as const, pattern: 'authtok' },
        { type: 'git' as const, pattern: 'status --short' },
      ]

      // Pure-Node fallback path explicitly tested
      const nodeRes = await executeBatchSearch(root, { queries: JSON.stringify(runQueries) }, { forceNodeFallback: true })
      expect(nodeRes.usedRipgrep).toBe(false)
      expect(nodeRes.queryCount).toBe(5)
      expect(nodeRes.matchCount).toBeGreaterThanOrEqual(4)
      expect(nodeRes.text).toContain('auth-service.ts')
      expect(nodeRes.text).toContain('路由模块.ts')
      expect(nodeRes.text).not.toContain('node_modules')

      // Auto mode (uses rg if available, otherwise Node)
      const autoRes = await executeBatchSearch(root, { queries: runQueries })
      expect(autoRes.queryCount).toBe(5)
      expect(autoRes.text).toContain('verifyAuthToken')

      // Forbidden mutating git subcommands and dangerous flags MUST throw
      await expect(executeBatchSearch(root, { queries: [{ type: 'git', pattern: 'commit -m x' }] })).rejects.toThrow(/not allowed/i)
      await expect(executeBatchSearch(root, { queries: [{ type: 'git', pattern: 'checkout main' }] })).rejects.toThrow(/not allowed/i)
      await expect(executeBatchSearch(root, { queries: [{ type: 'git', pattern: 'diff --output=evil.txt' }] })).rejects.toThrow(/not allowed/i)
    } finally {
      rmDirSafe(root)
    }
  })

  it('3. executeQuickOutline extracts classes, functions, headings and line ranges for .ts and .md files', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-outline-'))
    try {
      writeFile(join(root, 'src', 'worker.ts'), [
        'export class WorkerPool {',
        '  run(id: string) {',
        '    return id',
        '  }',
        '}',
        '',
        'export async function startWorker(): Promise<void> {',
        '  return',
        '}',
      ].join('\n'))
      writeFile(join(root, 'README.md'), [
        '# Architecture',
        'Overview text.',
        '## Execution Loop',
        'Details.',
      ].join('\n'))

      const res = await executeQuickOutline(root, { paths: ['src/worker.ts', 'README.md'] })
      expect(res.fileCount).toBe(2)
      expect(res.text).toContain('class WorkerPool [L1-5]')
      expect(res.text).toContain('method run [L2-4]')
      expect(res.text).toContain('function startWorker [L7-9]')
      expect(res.text).toContain('h1 Architecture [L1-4]')
      expect(res.text).toContain('h2 Execution Loop [L3-4]')
    } finally {
      rmDirSafe(root)
    }
  })

  it('4. executeApplyEdits enforces atomicity, bestEffort, +-50 drift recovery, BOM/CRLF preservation, .git & escape blocking, and verify', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-edits-'))
    const outsideFile = join(tmpdir(), `sa-outside-${Date.now()}.txt`)
    writeFile(outsideFile, 'outside\n')
    try {
      const aPath = join(root, 'a.ts')
      const bPath = join(root, 'b.ts')
      // Write a.ts with UTF-8 BOM + CRLF
      writeFileSync(aPath, '\uFEFFconst alpha = 1\r\nconst beta = 2\r\n', 'utf8')
      writeFileSync(bPath, Array.from({ length: 45 }, (_, i) => `// line ${i + 1}`).join('\n') + '\nconst targetLine = 100\n', 'utf8')

      // 4a. Atomic failure: 1 bad hunk prevents ALL writes
      const atomicFail = await executeApplyEdits(root, {
        edits: [
          { path: 'a.ts', hunks: [{ target: 'const alpha = 1', replacement: 'const alpha = 999' }] },
          { path: 'b.ts', hunks: [{ target: 'NON_EXISTENT_TARGET', replacement: 'x' }] },
        ],
      })
      expect(atomicFail.ok).toBe(false)
      expect(atomicFail.appliedFiles).toEqual([])
      expect(readFileSync(aPath, 'utf8')).toContain('const alpha = 1')

      // 4b. bestEffort: true applies valid files and reports failed ones
      const bestEffortRes = await executeApplyEdits(root, {
        bestEffort: true,
        edits: [
          { path: 'a.ts', hunks: [{ target: 'const alpha = 1', replacement: 'const alpha = 2' }] },
          { path: 'b.ts', hunks: [{ target: 'NON_EXISTENT_TARGET', replacement: 'x' }] },
        ],
      })
      expect(bestEffortRes.ok).toBe(false)
      expect(bestEffortRes.appliedFiles).toEqual(['a.ts'])
      expect(bestEffortRes.failedFiles).toHaveLength(1)
      const aRaw = readFileSync(aPath, 'utf8')
      expect(aRaw.startsWith('\uFEFF')).toBe(true)
      expect(aRaw).toContain('const alpha = 2\r\n')

      // 4c. +-50 line drift auto-recovery + inline verify callback
      let verifyCalledWith: { cmd: string; timeoutMs: number } | undefined
      const driftRes = await executeApplyEdits(root, {
        edits: [
          {
            path: 'b.ts',
            hunks: [{ target: 'const targetLine = 100', replacement: 'const targetLine = 200', startLine: 10, endLine: 15 }],
          },
        ],
        verify: 'pnpm test',
      }, {
        runVerify: async (cmd, timeoutMs) => {
          verifyCalledWith = { cmd, timeoutMs }
          return { exitCode: 0, output: 'verify passed' }
        },
      })
      expect(driftRes.ok).toBe(true)
      expect(driftRes.appliedFiles).toEqual(['b.ts'])
      expect(driftRes.summary).toContain('drifted')
      expect(readFileSync(bPath, 'utf8')).toContain('const targetLine = 200')
      expect(verifyCalledWith?.cmd).toBe('pnpm test')
      expect(driftRes.verify?.exitCode).toBe(0)

      // 4d. Path escape (`../`) & `.git/config` protection (including symlink if permitted)
      const escapeRes = await executeApplyEdits(root, {
        edits: [
          { path: '../escape.txt', create: 'hacked' },
          { path: '.git/config', create: '[core]\n  fsmonitor = evil\n', overwrite: true },
        ],
      })
      expect(escapeRes.ok).toBe(false)
      expect(escapeRes.failedFiles).toHaveLength(2)
      expect(escapeRes.failedFiles[0]!.error).toMatch(/escapes/i)
      expect(escapeRes.failedFiles[1]!.error).toMatch(/\.git/i)

      let symCreated = false
      try {
        symlinkSync(outsideFile, join(root, 'sym-out.txt'))
        symCreated = true
      } catch { /* Windows without Developer Mode may disallow symlinks */ }
      if (symCreated) {
        const symRes = await executeApplyEdits(root, {
          edits: [{ path: 'sym-out.txt', create: 'bad', overwrite: true }],
        })
        expect(symRes.ok).toBe(false)
        expect(symRes.failedFiles[0]!.error).toMatch(/escapes/i)
      }
    } finally {
      rmDirSafe(root)
      rmSync(outsideFile, { force: true })
    }
  })

  it('5. executeRunChecks folds PASS in compact mode, preserves FAIL details, and unwraps redundant PowerShell wrappers', async () => {
    expect(unwrapRedundantWindowsPowerShell('powershell.exe -NoProfile -Command "pnpm test"')).toBe('pnpm test')
    expect(unwrapRedundantWindowsPowerShell('powershell -Command "Get-ChildItem | ForEach-Object { $_.Name }"')).toContain('powershell')

    const res = await executeRunChecks(
      process.cwd(),
      {
        commands: [
          { name: 'typecheck', command: 'powershell.exe -NoProfile -Command "tsc --noEmit"' },
          { name: 'unit', command: 'vitest run' },
        ],
        outputMode: 'compact',
      },
      async (cmd) => {
        if (cmd.startsWith('tsc')) {
          return { exitCode: 0, stdout: 'noisy tsc output that compact mode folds' }
        }
        return { exitCode: 1, stderr: '\x1b[31mError: assertion failed at foo.spec.ts:12\x1b[0m' }
      },
    )

    expect(res.ok).toBe(false)
    expect(res.passed).toBe(1)
    expect(res.failed).toBe(1)
    expect(res.summary).toContain('PASS typecheck')
    expect(res.summary).not.toContain('noisy tsc output')
    expect(res.summary).toContain('assertion failed at foo.spec.ts:12')
    expect(res.summary).not.toContain('\x1b[31m')
  })

  it('6. OpenAICompatRunner enforces read-only apply_edits stripping, Guardrail blocking, deterministic MCP sort, and Usage telemetry', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-runner-ft-'))
    const wsDir = join(root, 'repo')
    const store = new Store(':memory:')
    const prompts = new Prompts(store)
    const jobs = new AsyncJobManager(join(root, 'logs'))
    const transcripts = new FileTranscriptStore(join(root, 'transcripts'))

    try {
      writeFile(join(wsDir, 'app.ts'), 'export const v = 1\n')
      const ticket = makeTicket('tk-ft-1', wsDir, 'explicit')
      store.tickets.save(ticket)
      store.triggers.save({
        id: 'trg-tk-ft-1',
        source: 'ide-chat',
        actor: { source: 'ide-chat', id: 'alice' },
        threads: [{ source: 'ide-chat', id: 'alice' }],
        text: 'Check workspace only',
        human: true,
        at: new Date().toISOString(),
        meta: {},
      } as never)

      const guardrail = new ExternalWriteGuardrail({
        store,
        engine: () => ({ report: () => ticket, reply: () => ({ id: 'r', channel: { source: 'ide-chat', id: 'alice' }, text: '', kind: 'reply' }) }),
        appendTranscript: (id, e) => transcripts.append(id, e),
      })

      const engineStub = {
        report: () => ticket,
        reply: () => ({ id: 'r', channel: { source: 'ide-chat', id: 'alice' }, text: '', kind: 'reply' }),
        markUnrelated: () => {},
        handback: () => false,
        followForContext: () => false,
        bindThread: () => {},
      }

      const runner = new OpenAICompatRunner(4)

      // 6a. Read-only stage strips `apply_edits` from tools and rejects forced calls
      let seenReadOnlyTools: string[] = []
      const roFetch: typeof fetch = async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}')) as { tools: Array<{ function: { name: string } }> }
        if (seenReadOnlyTools.length === 0) {
          seenReadOnlyTools = body.tools.map(t => t.function.name)
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: 'ro-1',
                  type: 'function',
                  function: { name: 'apply_edits', arguments: JSON.stringify({ edits: [{ path: 'app.ts', create: 'bad', overwrite: true }] }) },
                }],
              },
            }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Blocked as expected.',
              tool_calls: [{
                id: 'ro-2',
                type: 'function',
                function: { name: 'submit_gate_result', arguments: JSON.stringify({ decision: 'pass', reason: 'checked' }) },
              }],
            },
          }],
        }), { status: 200 })
      }

      await runner.run({
        ticket,
        assignment: ticket.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: engineStub as never,
        store,
        prompts,
        jobs,
        env: {},
        guardrail,
        stageSpec: { id: 'review', label: 'Review', readOnly: true } as never,
        initialPrompt: 'Review',
        signal: new AbortController().signal,
        llmFetch: roFetch,
        appendTranscript: e => transcripts.append(ticket.id, e),
      })

      expect(seenReadOnlyTools).not.toContain('apply_edits')
      expect(readFileSync(join(wsDir, 'app.ts'), 'utf8')).toBe('export const v = 1\n')

      // 6b. Guardrail blocks `apply_edits(verify)` and `run_checks` on `git push` + deterministic MCP sort + telemetry
      const mockHub = {
        getEagerToolDefinitions: async () => [
          { server: 'zeta', tool: { name: 'z_tool', description: 'Z', inputSchema: { type: 'object', properties: {} } } },
          { server: 'alpha', tool: { name: 'b_tool', description: 'B', inputSchema: { type: 'object', properties: {} } } },
          { server: 'alpha', tool: { name: 'a_tool', description: 'A', inputSchema: { type: 'object', properties: {} } } },
        ],
        close: async () => {},
      }

      let toolNamesOrder: string[] = []
      let stepCount = 0
      const observedToolResults: string[] = []
      const telFetch: typeof fetch = async (_url, init) => {
        stepCount++
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          tools: Array<{ function: { name: string } }>
          messages: Array<{ role: string; content: string | null }>
        }
        if (stepCount === 1) {
          toolNamesOrder = body.tools.map(t => t.function.name).filter(n => n.startsWith('mcp__'))
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, completion_tokens: 50 },
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: 'c1',
                  type: 'function',
                  function: {
                    name: 'run_checks',
                    arguments: JSON.stringify({
                      commands: [
                        { name: 'ok', command: 'echo safe' },
                        { name: 'push', command: 'git push origin main' },
                      ],
                    }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        for (const m of body.messages) {
          if (m.role === 'tool' && m.content) observedToolResults.push(m.content)
        }
        return new Response(JSON.stringify({
          usage: { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 900 }, completion_tokens: 40 },
          choices: [{
            message: {
              content: 'Finished.',
              tool_calls: [{
                id: 'c2',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'done' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // First run_checks with `git push` under `confirm` mode -> must immediately pause with awaiting_confirmation!
      let capturedTel: WorkerRunTelemetry | undefined
      const tk2 = makeTicket('tk-ft-2', wsDir, 'explicit')
      store.tickets.save(tk2)
      const resGuard = await runner.run({
        ticket: tk2,
        assignment: tk2.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: engineStub as never,
        store,
        prompts,
        jobs,
        env: {},
        guardrail,
        mcpHub: mockHub as never,
        initialPrompt: 'Run checks',
        signal: new AbortController().signal,
        llmFetch: telFetch,
        appendTranscript: e => transcripts.append(tk2.id, e),
        onRunTelemetry: t => { capturedTel = t },
      })

      expect(toolNamesOrder).toEqual(['mcp__alpha__a_tool', 'mcp__alpha__b_tool', 'mcp__zeta__z_tool'])
      expect(resGuard.reported).toBe(true)
      expect(observedToolResults.some(r => r.includes('"blocked":true') && r.includes('"status":"denied"'))).toBe(true)
      expect(capturedTel).toMatchObject({
        inputTokens: 2200,
        cacheReadTokens: 1700,
        outputTokens: 90,
        eqTokens: 1120,
        turns: 2,
        toolCalls: 2,
        logicalOps: 3,
      })

      // Also verify apply_edits(verify: 'git push') is blocked by Guardrail without modifying app.ts
      const tk3 = makeTicket('tk-ft-3', wsDir, 'explicit')
      store.tickets.save(tk3)
      let s3 = 0
      const observedToolResults3: string[] = []
      const verifyGuardFetch: typeof fetch = async (_url, init) => {
        s3++
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string | null }> }
        if (s3 === 1) {
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, completion_tokens: 20 },
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: 'ae1',
                  type: 'function',
                  function: {
                    name: 'apply_edits',
                    arguments: JSON.stringify({
                      edits: [{ path: 'app.ts', hunks: [{ target: 'v = 1', replacement: 'v = 2' }] }],
                      verify: 'git push origin main',
                    }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        for (const m of body.messages) {
          if (m.role === 'tool' && m.content) observedToolResults3.push(m.content)
        }
        return new Response(JSON.stringify({
          usage: { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 900 }, completion_tokens: 10 },
          choices: [{
            message: {
              content: 'Done',
              tool_calls: [{
                id: 'ae-gate',
                type: 'function',
                function: { name: 'submit_gate_result', arguments: JSON.stringify({ decision: 'pass', reason: 'done' }) },
              }],
            },
          }],
        }), { status: 200 })
      }
      const res3 = await runner.run({
        ticket: tk3,
        assignment: tk3.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: engineStub as never,
        store,
        prompts,
        jobs,
        env: {},
        guardrail,
        initialPrompt: 'Edit & verify',
        signal: new AbortController().signal,
        llmFetch: verifyGuardFetch,
        appendTranscript: e => transcripts.append(tk3.id, e),
      })
      expect(res3.reported).toBe(true)
      expect(observedToolResults3.some(r => r.includes('"blocked":true') && r.includes('"status":"denied"'))).toBe(true)
      expect(readFileSync(join(wsDir, 'app.ts'), 'utf8')).toBe('export const v = 1\n')

      // 6c. 2-turn run exercising BOTH DeepSeek `prompt_cache_hit_tokens` and OpenAI `prompt_tokens_details.cached_tokens`
      const tk4 = makeTicket('tk-ft-4', wsDir, 'explicit')
      store.tickets.save(tk4)
      let s4 = 0
      let tel4: WorkerRunTelemetry | undefined
      const bothUsageFetch: typeof fetch = async () => {
        s4++
        if (s4 === 1) {
          return new Response(JSON.stringify({
            usage: { prompt_tokens: 1000, prompt_cache_hit_tokens: 800, completion_tokens: 20 },
            choices: [{
              message: {
                content: null,
                tool_calls: [{
                  id: 'bs1',
                  type: 'function',
                  function: {
                    name: 'batch_search',
                    arguments: JSON.stringify({
                      queries: [
                        { type: 'text', pattern: 'export const' },
                        { type: 'glob', pattern: '*.ts' },
                      ],
                    }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          usage: { prompt_tokens: 1200, prompt_tokens_details: { cached_tokens: 900 }, completion_tokens: 10 },
          choices: [{
            message: {
              content: 'Done.',
              tool_calls: [{
                id: 'g4',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'verified' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      const res4 = await runner.run({
        ticket: tk4,
        assignment: tk4.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: engineStub as never,
        store,
        prompts,
        jobs,
        env: {},
        guardrail,
        initialPrompt: 'Search and finish',
        signal: new AbortController().signal,
        llmFetch: bothUsageFetch,
        appendTranscript: e => transcripts.append(tk4.id, e),
        onRunTelemetry: t => { tel4 = t },
      })
      expect(res4.reported).toBe(true)
      expect(tel4).toMatchObject({
        inputTokens: 2200,
        cacheReadTokens: 1700,
        outputTokens: 30,
        turns: 2,
        toolCalls: 2,
        logicalOps: 3, // batch_search(2) + submit_gate_result(1)
      })
      // Turn 1: (1000-800)*1 + 800*0.1 + 20*5 = 380; Turn 2: (1200-900)*1 + 900*0.1 + 10*5 = 440 -> 820
      expect(tel4?.eqTokens).toBe(820)

      const recent = transcripts.listRecent(10)
      expect(recent.some(r => r.ticketId === tk4.id)).toBe(true)
      const tk4Entries = await transcripts.inspect(tk4.id, 20)
      const assistantEntries = tk4Entries.filter(e => e.role === 'assistant')
      expect(assistantEntries).toHaveLength(2)
      expect(assistantEntries[0]?.meta).toMatchObject({
        usage: { inputTokens: 1000, cacheReadTokens: 800, outputTokens: 20 },
        eqTokens: 380,
      })
      expect(assistantEntries[1]?.meta).toMatchObject({
        usage: { inputTokens: 1200, cacheReadTokens: 900, outputTokens: 10 },
        eqTokens: 440,
      })
    } finally {
      jobs.killAll()
      store.close()
      rmDirSafe(root)
    }
  })

  it('7. ByomBroker + ByomNodeClient executes batchSearch/applyEdits/workspaceSnapshot in 1 RPC and degrades gracefully on legacy nodes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-byom-ft-'))
    const wsDir = join(root, 'ws')
    writeFile(join(wsDir, 'mod.ts'), 'export const value = "initial"\n')

    const broker = new ByomBroker()
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = []
      for await (const c of req) chunks.push(c as Buffer)
      const raw = Buffer.concat(chunks).toString('utf8')
      const body = raw ? JSON.parse(raw) as Record<string, unknown> : {}
      const url = req.url || ''

      if (url === '/api/byom/register') {
        const info = broker.registerNode({
          nodeId: String(body.nodeId),
          hostname: String(body.hostname),
          platform: String(body.platform),
          workspaces: (body.workspaces as string[]) ?? [],
        })
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify(info))
        return
      }
      if (url.startsWith('/api/byom/poll/')) {
        const nodeId = decodeURIComponent(url.slice('/api/byom/poll/'.length).split('?')[0]!)
        const tasks = broker.heartbeat(nodeId)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ tasks }))
        return
      }
      if (url === '/api/byom/result') {
        broker.submitResult(body as never)
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ ok: true }))
        return
      }
      res.writeHead(404)
      res.end()
    })

    let client: ByomNodeClient | undefined
    try {
      await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', () => resolveListen()))
      const addr = server.address() as { port: number }
      const baseUrl = `http://127.0.0.1:${addr.port}`

      client = new ByomNodeClient({
        serverUrl: baseUrl,
        nodeId: 'edge-ft-1',
        workspaces: [wsDir],
        logsDir: join(root, 'logs'),
        pollIntervalMs: 30,
        enableWsControl: false,
      })
      await client.start()

      const backend = createByomExecutionBackend(broker, 'edge-ft-1', wsDir, 'tk-byom-1')

      const snap = await backend.workspaceSnapshot!()
      expect(snap.text).toContain('mod.ts')
      expect(snap.byteLength).toBeLessThanOrEqual(1536)

      const search = await backend.batchSearch!({
        queries: [{ type: 'text', pattern: 'initial' }],
      })
      expect(search.text).toContain('mod.ts')

      const edited = await backend.applyEdits!({
        edits: [{ path: 'mod.ts', hunks: [{ target: '"initial"', replacement: '"updated-via-byom"' }] }],
      })
      expect(edited.ok).toBe(true)
      expect(edited.appliedFiles).toEqual(['mod.ts'])
      expect(readFileSync(join(wsDir, 'mod.ts'), 'utf8')).toContain('updated-via-byom')

      // Legacy edge node simulation returning `Unsupported BYOM operation`
      broker.registerNode({ nodeId: 'legacy-node', hostname: 'old', platform: 'linux', workspaces: [wsDir] })
      const legacyBackend = createByomExecutionBackend(broker, 'legacy-node', wsDir, 'tk-legacy')

      const legacyLoop = (async () => {
        for (let i = 0; i < 6; i++) {
          await new Promise(r => setTimeout(r, 15))
          const tasks = broker.heartbeat('legacy-node')
          for (const t of tasks) {
            if (t.op === 'workspace_snapshot') {
              broker.submitResult({ taskId: t.taskId, ok: false, error: 'Unsupported BYOM operation: workspace_snapshot' })
            } else if (t.op === 'list_files') {
              broker.submitResult({ taskId: t.taskId, ok: true, data: { entries: [{ name: 'mod.ts', type: 'file' }] } })
            }
          }
        }
      })()

      const legacySnap = await legacyBackend.workspaceSnapshot!()
      await legacyLoop
      expect(legacySnap.text).toContain('mod.ts')
      expect(legacySnap.contentHash).toMatch(/^[a-f0-9]{64}$/)
    } finally {
      client?.stop()
      await new Promise<void>(resolveClose => server.close(() => resolveClose()))
      rmDirSafe(root)
    }
  })
})
