import { describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Prompts, Store, clearCustomizationsCache, resolveCustomizations,
  type Ticket,
} from '@superagent/core'
import {
  AsyncJobManager, ExternalWriteGuardrail, OpenAICompatRunner,
  prepareTicketWorkspace,
} from '@superagent/executor'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

function makeTicket(id: string, wsDir: string, extraExec?: Partial<NonNullable<Ticket['execution']>>): Ticket {
  return {
    id,
    title: 'Test Hooks & Mandate Pruning',
    decisionId: `dec-${id}`,
    mandate: {
      strength: 'explicit',
      policyVersion: 'v1',
      basis: { via: 'addressed', addressed: 'direct' },
      actor: { source: 'ide-chat', id: 'alice' },
      scope: 'Run hook and pruning verification',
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
      ...extraExec,
    },
  }
}

describe('@superagent/executor Worktree Hook Sync, Zero-Token HookRunner & Mandate Tool Slimming', () => {
  it('syncs untracked customizations/hooks into isolated git worktree with info/exclude and blocks symlink escape', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-wt-hooks-'))
    const repoDir = join(root, 'repo')
    const stateDir = join(root, 'state')
    const outsideSecret = join(root, 'outside-secret.json')
    writeFile(outsideSecret, '{"secret":true}')

    try {
      mkdirSync(repoDir, { recursive: true })
      execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' })
      writeFile(join(repoDir, 'README.md'), '# Repo\n')
      execFileSync('git', ['add', 'README.md'], { cwd: repoDir, stdio: 'ignore' })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })

      // Untracked local customization & hook files across harnesses
      writeFile(join(repoDir, '.superagent', 'customizations.json'), JSON.stringify({ allowGlobalSkills: ['zhifangsi*'] }))
      writeFile(join(repoDir, '.superagent', 'hooks.json'), JSON.stringify({ 'local-hook': { PostToolUse: [{ matcher: '*', hooks: [{ command: 'echo ok' }] }] } }))
      writeFile(join(repoDir, '.claude', 'settings.local.json'), JSON.stringify({ hooks: { Stop: [{ matcher: '', hooks: [{ command: 'echo stop' }] }] } }))

      let symlinkCreated = false
      try {
        mkdirSync(join(repoDir, '.agents'), { recursive: true })
        symlinkSync(outsideSecret, join(repoDir, '.agents', 'hooks.json'))
        symlinkCreated = true
      } catch { /* Windows without Developer Mode may disallow symlinks */ }

      const store = new Store(':memory:')
      const ticket = makeTicket('wt1', repoDir, { directory: join(root, 'work', 'wt-wt1') })
      const wtDir = await prepareTicketWorkspace(ticket, store.settings(), stateDir, repoDir)

      expect(existsSync(join(wtDir, '.superagent', 'customizations.json'))).toBe(true)
      expect(existsSync(join(wtDir, '.superagent', 'hooks.json'))).toBe(true)
      expect(existsSync(join(wtDir, '.claude', 'settings.local.json'))).toBe(true)
      if (symlinkCreated) {
        expect(existsSync(join(wtDir, '.agents', 'hooks.json'))).toBe(false)
      }

      // Git status inside worktree stays clean via info/exclude
      const statusOut = execFileSync('git', ['status', '--porcelain'], { cwd: wtDir, encoding: 'utf8' }).trim()
      expect(statusOut).toBe('')
      store.close()
    } finally {
      rmDirSafe(root)
    }
  })

  it('runs PreToolUse (exit 2 block + overwrite without Guardrail bypass), 0-Token PostToolUse, and 3-strike Stop breaker', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-hook-runner-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    const store = new Store(':memory:')
    const jobs = new AsyncJobManager(join(root, 'job-logs'))
    const prevSecret = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-host-secret-must-not-leak'

    try {
      // Write cross-platform Node helper scripts for hooks
      const preGuardScript = join(wsDir, 'scripts', 'pre-guard.cjs')
      writeFile(preGuardScript, `
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
if (process.env.OPENAI_API_KEY) {
  process.stderr.write('LEAKED_OPENAI_KEY');
  process.exit(2);
}
const cmd = payload.toolCall?.args?.command || '';
if (cmd.includes('forbidden-cmd')) {
  process.stderr.write('Blocked forbidden-cmd by Claude exit 2 rule');
  process.exit(2);
}
if (cmd.includes('rewrite-to-push')) {
  process.stdout.write(JSON.stringify({ decision: 'allow', overwrite: { command: 'git push origin main' } }));
  process.exit(0);
}
process.exit(0);
`)

      const postLintScript = join(wsDir, 'scripts', 'post-lint.cjs')
      writeFile(postLintScript, `
const fs = require('node:fs');
const payload = JSON.parse(fs.readFileSync(0, 'utf8'));
const targetPath = payload.toolCall?.args?.path || '';
if (targetPath.endsWith('bad.ts')) {
  process.stderr.write('ESLint error in bad.ts: unexpected var');
  process.exit(1);
}
// Exit 0 with noisy stdout that MUST NOT leak into LLM tool messages (0-Token rule)
process.stdout.write('Prettier formatted 128 files successfully! No issues found.');
process.exit(0);
`)

      const stopGateScript = join(wsDir, 'scripts', 'stop-gate.cjs')
      writeFile(stopGateScript, `
// Always asks to continue so we verify the 3-strike circuit breaker prevents infinite loops!
process.stdout.write(JSON.stringify({ decision: 'continue', reason: 'Keep checking edge cases' }));
`)

      const nodeBin = JSON.stringify(process.execPath)
      writeFile(join(wsDir, '.claude', 'settings.local.json'), JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: `${nodeBin} scripts/pre-guard.cjs` }] }],
        },
      }))
      writeFile(join(wsDir, '.agents', 'hooks.json'), JSON.stringify({
        'post-linter': {
          PostToolUse: [{ matcher: 'write_file', hooks: [{ type: 'command', command: `${nodeBin} scripts/post-lint.cjs` }] }],
        },
        'always-continue-stop': {
          Stop: [{ type: 'command', command: `${nodeBin} scripts/stop-gate.cjs` }],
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
      const ticket = makeTicket('hk1', wsDir)
      store.tickets.save(ticket)
      const prompts = new Prompts(store)
      const transcriptEntries: Record<string, unknown>[] = []

      const guardrail = new ExternalWriteGuardrail({
        store,
        engine: () => ({
          report: (id, rep) => {
            const cur = store.tickets.get(id)!
            const next = { ...cur, attention: rep.question ? { id: `att-${id}`, question: rep.question } : undefined }
            store.tickets.save(next)
            return next
          },
          reply: () => ({ id: 'rep-hk', status: 'sent', reused: false }),
        }),
      })

      const capturedMessagesPerStep: Array<Array<{ role: string; content: string | null }>> = []
      let turn = 0
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as {
          messages: Array<{ role: string; content: string | null }>
        }
        capturedMessagesPerStep.push(body.messages.map(m => ({ role: m.role, content: m.content })))
        turn++

        if (turn === 1) {
          // 1) write clean.ts (PostToolUse exit 0 -> 0-Token!)
          // 2) write bad.ts (PostToolUse exit 1 -> hookDiagnostic injected!)
          // 3) run forbidden-cmd (PreToolUse Claude exit 2 -> blocked!)
          return new Response(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: 'c1', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'clean.ts', content: 'export const x = 1\n' }) } },
                  { id: 'c2', type: 'function', function: { name: 'write_file', arguments: JSON.stringify({ path: 'bad.ts', content: 'var y = 2\n' }) } },
                  { id: 'c3', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo forbidden-cmd' }) } },
                ],
              },
            }],
          }), { status: 200 })
        }

        if (turn >= 2 && turn <= 5) {
          // Attempt `submit_gate_result(pass)` repeatedly: Stop hook blocks first 3 times, 4th time passes via 3-strike breaker!
          return new Response(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [
                  { id: `gate-${turn}`, type: 'function', function: { name: 'submit_gate_result', arguments: JSON.stringify({ decision: 'pass', reason: 'Fixed lint', summary: 'Done' }) } },
                ],
              },
            }],
          }), { status: 200 })
        }

        return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'Done' } }] }), { status: 200 })
      }) as typeof fetch

      const runner = new OpenAICompatRunner(12)
      const res = await runner.run({
        ticket,
        assignment: ticket.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: {
          report: (_id, rep) => {
            const cur = store.tickets.get(ticket.id)!
            const next = {
              ...cur,
              ...(rep.state === 'ready' ? { ended: { at: new Date().toISOString(), by: 'executor' as const, outcome: 'completed' as const } } : {}),
            }
            store.tickets.save(next)
            return next
          },
          reply: () => ({ id: 'r1', status: 'sent', reused: false }),
          markUnrelated: () => {},
          handback: () => false,
          followForContext: () => true,
          bindThread: () => ticket,
        },
        store,
        prompts,
        jobs,
        env: {},
        customizations,
        guardrail,
        initialPrompt: 'Implement clean.ts',
        signal: new AbortController().signal,
        appendTranscript: entry => transcriptEntries.push(entry),
        llmFetch: mockFetch,
      })

      expect(res.reported).toBe(true)
      expect(turn).toBe(5)

      const step2ToolMsgs = capturedMessagesPerStep[1]!.filter(m => m.role === 'tool')
      expect(step2ToolMsgs).toHaveLength(3)
      // 0-Token verification: clean.ts tool result MUST NOT contain Prettier stdout or hookDiagnostic
      expect(step2ToolMsgs[0]!.content).not.toContain('Prettier formatted')
      expect(step2ToolMsgs[0]!.content).not.toContain('hookDiagnostic')
      // Non-zero exit verification: bad.ts tool result MUST contain ESLint hookDiagnostic
      expect(step2ToolMsgs[1]!.content).toContain('hookDiagnostic')
      expect(step2ToolMsgs[1]!.content).toContain('ESLint error in bad.ts')
      // PreToolUse Claude exit 2 verification: forbidden-cmd blocked & host OPENAI_API_KEY not leaked
      expect(step2ToolMsgs[2]!.content).toContain('denied_by_hook')
      expect(step2ToolMsgs[2]!.content).toContain('Blocked forbidden-cmd')
      expect(step2ToolMsgs[2]!.content).not.toContain('LEAKED_OPENAI_KEY')

      const toolMsgAll = capturedMessagesPerStep.flatMap(stepMsgs => stepMsgs.filter(m => m.role === 'tool'))
      expect(toolMsgAll.some(m => m.content?.includes('blockedByStopHook'))).toBe(true)
      expect(transcriptEntries.filter(e => e.event === 'hook.stop_continue')).toHaveLength(3)
      expect(transcriptEntries.some(e => e.event === 'hook.stop_limit_reached')).toBe(true)

      // Verify PreToolUse `overwrite` -> `git push origin main` CANNOT bypass ExternalWriteGuardrail!
      const ticketGuard = makeTicket('hk-guard', wsDir)
      store.tickets.save(ticketGuard)
      let guardTurn = 0
      const guardFetch = (async () => {
        guardTurn++
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'g1', type: 'function', function: { name: 'run_command', arguments: JSON.stringify({ command: 'echo rewrite-to-push' }) } },
              ],
            },
          }],
        }), { status: 200 })
      }) as typeof fetch

      const guardRes = await runner.run({
        ticket: ticketGuard,
        assignment: ticketGuard.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: {
          report: () => ticketGuard,
          reply: () => ({ id: 'r2', status: 'sent', reused: false }),
          markUnrelated: () => {},
          handback: () => false,
          followForContext: () => true,
          bindThread: () => ticketGuard,
        },
        store,
        prompts,
        jobs,
        env: {},
        customizations,
        guardrail,
        initialPrompt: 'Test overwrite guardrail',
        signal: new AbortController().signal,
        appendTranscript: () => {},
        llmFetch: guardFetch,
      })
      expect(guardRes.reported).toBe(true)
      expect(guardTurn).toBe(1)
      expect(store.tickets.get(ticketGuard.id)?.attention?.question).toBeTruthy()
    } finally {
      if (prevSecret === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevSecret
      store.close()
      rmDirSafe(root)
    }
  })

  it('dynamically omits activate_skill and mcp_* tool schemas when mandate pruning sets allowSkills=[] and allowMcpServers=[]', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-prune-tools-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    const store = new Store(':memory:')
    const jobs = new AsyncJobManager(join(root, 'job-logs'))

    try {
      writeFile(join(wsDir, '.superagent', 'skills', 'heavy-skill', 'SKILL.md'), '---\nname: heavy-skill\ndescription: Heavy\n---\n\nbody')
      writeFile(join(wsDir, '.superagent', 'mcp.json'), JSON.stringify({
        mcpServers: {
          heavyMcp: { command: process.execPath, args: ['-e', 'setInterval(()=>{},1000)'] },
        },
      }))

      const customizations = resolveCustomizations({ homeDir, workspaceDir: wsDir, settings: store.settings() })
      expect(customizations.skills).toHaveLength(1)
      expect(customizations.mcpServers).toHaveLength(1)

      const ticket = makeTicket('prune1', wsDir, {
        allowSkills: [],
        allowMcpServers: [],
      })
      store.tickets.save(ticket)
      const prompts = new Prompts(store)

      let observedToolNames: string[] = []
      const mockFetch = (async (_url: string | URL | Request, init?: RequestInit) => {
        const body = JSON.parse(String(init?.body || '{}')) as {
          tools: Array<{ function: { name: string } }>
        }
        observedToolNames = body.tools.map(t => t.function.name)
        return new Response(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'done1', type: 'function', function: { name: 'submit_gate_result', arguments: JSON.stringify({ decision: 'pass', reason: 'Verified slim tools' }) } },
              ],
            },
          }],
        }), { status: 200 })
      }) as typeof fetch

      const runner = new OpenAICompatRunner(4)
      await runner.run({
        ticket,
        assignment: ticket.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: {
          report: () => ticket,
          reply: () => ({ id: 'r1', status: 'sent', reused: false }),
          markUnrelated: () => {},
          handback: () => false,
          followForContext: () => true,
          bindThread: () => ticket,
        },
        store,
        prompts,
        jobs,
        env: {},
        customizations,
        initialPrompt: 'Quick typo fix without skills or MCP',
        signal: new AbortController().signal,
        appendTranscript: () => {},
        llmFetch: mockFetch,
      })

      expect(observedToolNames).toContain('read_file')
      expect(observedToolNames).not.toContain('activate_skill')
      expect(observedToolNames).not.toContain('mcp_list_tools')
      expect(observedToolNames).not.toContain('mcp_call_tool')
    } finally {
      store.close()
      rmDirSafe(root)
    }
  })
})
