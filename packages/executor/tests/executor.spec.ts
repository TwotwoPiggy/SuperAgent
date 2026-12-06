import { describe, expect, it } from 'vitest'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Prompts, SetupError, Store } from '@superagent/core'
import {
  AsyncJobManager, ByomBroker, FileTranscriptStore, LiveWorkerSession, NativeIdeBridge,
  OpenAICompatRunner, agentVariables, writeWorkerEnvironment,
} from '@superagent/executor'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

describe('@superagent/executor cross-platform runtime', () => {
  it('generates OS-appropriate worker-bin shims and refuses foreign files', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sa-exec-'))
    try {
      const binDir = await writeWorkerEnvironment({ stateDir, blockedCommands: ['curl'] })
      if (process.platform === 'win32') {
        expect(existsSync(join(binDir, 'gh.cmd'))).toBe(true)
        expect(existsSync(join(binDir, 'curl.cmd'))).toBe(true)
      } else {
        expect(existsSync(join(binDir, 'gh'))).toBe(true)
        expect(existsSync(join(binDir, 'curl'))).toBe(true)
      }
      const vars = agentVariables(stateDir)
      expect(vars.GIT_TERMINAL_PROMPT).toBe('0')
      expect(vars.GH_TOKEN).toBeUndefined()

      // Foreign file guard
      writeFileSync(join(binDir, 'foreign.txt'), 'untrusted', 'utf8')
      await expect(writeWorkerEnvironment({ stateDir })).rejects.toThrow(SetupError)
    } finally {
      rmDirSafe(stateDir)
    }
  })

  it('transitions slow commands to background jobs and notifies upon completion', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-jobs-'))
    try {
      const mgr = new AsyncJobManager(join(dir, 'logs'))
      const fast = await mgr.runCommand('tk-1', `${JSON.stringify(process.execPath)} -e "console.log('fast-ok')"`, dir, { timeoutMs: 4000 })
      expect(fast.completed).toBe(true)
      expect(fast.stdout).toContain('fast-ok')

      const completedEvents: string[] = []
      const donePromise = new Promise<void>(resolveDone => {
        mgr.on('job.completed', evt => {
          completedEvents.push(evt.job.id)
          if (evt.job.id === slow.jobId) resolveDone()
        })
      })

      const slow = await mgr.runCommand(
        'tk-1',
        `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('bg-done'), 250)"`,
        dir,
        { timeoutMs: 50 },
      )
      expect(slow.completed).toBe(false)
      expect(slow.started).toBe(true)
      expect(slow.jobId).toBeTruthy()

      await donePromise
      expect(completedEvents).toContain(slow.jobId)
      expect(mgr.get(slow.jobId!)?.status).toBe('completed')
      expect(mgr.get(slow.jobId!)?.logTail).toContain('bg-done')
    } finally {
      rmDirSafe(dir)
    }
  })

  it('supports NativeIdeBridge claim/consume, BYOM broker dispatch, and persistent FileTranscriptStore replay', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-tr-'))
    try {
      const bridge = new NativeIdeBridge()
      bridge.registerPending({
        id: 'tk-9',
        title: 'Native test',
        decisionId: 'd-1',
        mandate: { strength: 'explicit', policyVersion: 'v1', basis: { via: 'addressed', addressed: 'direct' }, actor: { source: 'ide-chat', id: 'op' }, scope: 'test' },
        channels: [],
        assignments: [{ id: 'a-1', state: 'pending', createdAt: '2026-11-19T00:00:00Z' }],
        inputs: [{ id: 'in-1', kind: 'text', text: 'hello worker', at: '2026-11-19T00:00:01Z' }],
        undelivered: ['in-1'],
        createdAt: '2026-11-19T00:00:00Z',
        updatedAt: '2026-11-19T00:00:00Z',
        origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
      }, 'a-1', 'D:\\work\\tk-9', 'copilot')

      const claimed = bridge.claim('tk-9', 'a-1', 'copilot', 'sub-42')
      expect(claimed.runner).toEqual({ mode: 'native-ide', harness: 'copilot', externalId: 'sub-42' })
      expect(bridge.consumeInputs('tk-9')).toHaveLength(1)
      expect(bridge.consumeInputs('tk-9')).toHaveLength(0)

      const broker = new ByomBroker()
      broker.registerNode({ nodeId: 'win-box', hostname: 'dev-pc', platform: 'win32', workspaces: ['D:\\repo'] })
      expect(broker.selectNode(undefined, 'D:\\repo')?.nodeId).toBe('win-box')
      const taskPromise = broker.dispatch('win-box', 'git status', 'D:\\repo')
      const tasks = broker.heartbeat('win-box')
      expect(tasks).toHaveLength(1)
      broker.submitResult({ taskId: tasks[0]!.taskId, ok: true, stdout: 'clean', exitCode: 0 })
      await expect(taskPromise).resolves.toMatchObject({ ok: true, stdout: 'clean' })

      // FileTranscriptStore persists across restart
      const tsDir = join(dir, 'transcripts')
      const ts1 = new FileTranscriptStore(tsDir)
      ts1.append('tk-persist', { step: 1, event: 'started' })
      ts1.append('tk-persist', { step: 2, event: 'finished' })

      const ts2 = new FileTranscriptStore(tsDir)
      const replayed = await ts2.inspect('tk-persist', 10)
      expect(replayed).toHaveLength(2)
      expect(replayed[0]).toMatchObject({ step: 1, event: 'started' })
      expect(replayed[1]).toMatchObject({ step: 2, event: 'finished' })
    } finally {
      rmDirSafe(dir)
    }
  })

  it('runs OpenAICompatRunner full-duplex async ReAct loop with background job wakeup, live input injection, and edit_file', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-react-'))
    const wsDir = join(dir, 'work')
    const store = new Store(':memory:')
    const prompts = new Prompts(store)
    const jobs = new AsyncJobManager(join(dir, 'logs'))
    const session = new LiveWorkerSession()
    const readIds: string[] = []
    const transcript: Record<string, unknown>[] = []
    let finalReport: { state: string; summary: string } | undefined

    try {
      writeFileSync(join(dir, 'seed.txt'), 'placeholder', 'utf8')
      const targetFile = join(wsDir, 'app.ts')
      const { mkdirSync } = await import('node:fs')
      mkdirSync(wsDir, { recursive: true })
      writeFileSync(targetFile, 'export const version = "v1"\n', 'utf8')

      const ticket = {
        id: 'tk-react-1',
        title: 'Bump version and run check',
        decisionId: 'dec-1',
        mandate: { strength: 'explicit' as const, policyVersion: 'v1', basis: { via: 'addressed' as const, addressed: 'direct' as const }, actor: { source: 'ide-chat', id: 'op' }, scope: 'bump' },
        channels: [],
        assignments: [{ id: 'as-1', state: 'running' as const, createdAt: new Date().toISOString() }],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        origin: { triggerId: 'tr-1', triggerIds: ['tr-1'] },
      }
      store.tickets.save(ticket)

      jobs.on('job.completed', ({ job, outputTail }) => {
        if (job.ownerId === ticket.id) {
          session.push({
            kind: 'job-completed',
            jobId: job.id,
            command: job.command,
            status: job.status,
            exitCode: job.exitCode,
            outputTail,
          })
        }
      })

      let turn = 0
      const receivedUserContents: string[] = []
      const mockFetch: typeof fetch = async (_url, init) => {
        turn++
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string | null }> }
        for (const m of body.messages) {
          if (m.role === 'user' && m.content) receivedUserContents.push(m.content)
        }

        if (turn === 1) {
          // Turn 1: Start a background command exceeding 100ms timeout
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Starting async verification job.',
                tool_calls: [{
                  id: 'call-1',
                  type: 'function',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({
                      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('async-verified-ok'), 220)"`,
                      timeoutMs: 100,
                    }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }

        if (turn === 2) {
          // Turn 2: Yield turn while background job is still running; also inject a live human follow-up
          setTimeout(() => {
            session.push({
              kind: 'ticket-input',
              inputId: 'in-live-42',
              summary: 'Human follow-up: please bump version to v2-final',
              raw: { id: 'in-live-42', kind: 'note', text: 'please bump version to v2-final', at: new Date().toISOString() },
            })
          }, 80)
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Waiting for async verification and any live follow-ups.' } }],
          }), { status: 200 })
        }

        if (turn === 3) {
          // Turn 3: Woken up by live follow-up or job completion -> use edit_file
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Applying edit_file now.',
                tool_calls: [{
                  id: 'call-2',
                  type: 'function',
                  function: {
                    name: 'edit_file',
                    arguments: JSON.stringify({ path: 'app.ts', target: '"v1"', replacement: '"v2-final"' }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }

        // Turn 4+: Report ready
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'All done.',
              tool_calls: [{
                id: 'call-3',
                type: 'function',
                function: {
                  name: 'superagent_worker_report',
                  arguments: JSON.stringify({ state: 'ready', summary: 'Updated app.ts to v2-final after async job verified.' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      const runner = new OpenAICompatRunner(10)
      const res = await runner.run({
        ticket,
        assignment: ticket.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: {
          report: (_id, rep) => {
            finalReport = { state: rep.state, summary: rep.summary }
            const updated = { ...ticket, ended: { at: new Date().toISOString(), by: 'executor' as const, outcome: 'completed' as const } }
            store.tickets.save(updated)
            return updated
          },
          reply: () => ({ id: 'r-1', status: 'pending' as const }),
          markUnrelated: () => {},
          handback: () => true,
          followForContext: () => true,
          bindThread: () => ticket,
        },
        store,
        prompts,
        jobs,
        env: {},
        initialPrompt: 'Bump version and verify',
        signal: new AbortController().signal,
        backgroundWaitMs: 5000,
        llmFetch: mockFetch,
        appendTranscript: entry => transcript.push(entry),
        drainEvents: () => session.drain(),
        waitForEvents: (ms, sig) => session.waitForEvents(ms, sig),
        markInputsRead: ids => readIds.push(...ids),
      })

      expect(res.reported).toBe(true)
      expect(finalReport?.state).toBe('ready')
      expect(readFileSync(targetFile, 'utf8')).toContain('"v2-final"')
      expect(readIds).toContain('in-live-42')
      expect(receivedUserContents.some(c => c.includes('please bump version to v2-final'))).toBe(true)
      expect(transcript.some(e => e.event === 'worker.awaiting_background_jobs')).toBe(true)
    } finally {
      session.close()
      jobs.killAll()
      store.close()
      // Give any background child process a moment to flush close on Windows
      await new Promise(r => setTimeout(r, 150))
      rmDirSafe(dir)
    }
  })

  it('truncates oversized synchronous command output with head+tail and Chain-of-Recall job/<id> spill pagination', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-spill-'))
    try {
      const mgr = new AsyncJobManager(join(dir, 'logs'))
      const res = await mgr.runCommand(
        'tk-spill',
        `${JSON.stringify(process.execPath)} -e "process.stdout.write('HEAD_OUT:' + 'A'.repeat(6500) + ':TAIL_OUT_END'); process.stderr.write('HEAD_ERR:' + 'E'.repeat(5500) + ':FATAL_TAIL_ERR'); process.exit(1)"`,
        dir,
        { timeoutMs: 4000 },
      )
      expect(res.completed).toBe(true)
      expect(res.exitCode).toBe(1)
      expect(res.stdoutTruncated).toBe(true)
      expect(res.stderrTruncated).toBe(true)
      expect(res.stdoutTotalChars).toBeGreaterThan(6500)
      expect(res.stderrTotalChars).toBeGreaterThan(5500)
      expect(res.read).toBe(`job/${res.jobId}`)
      expect(res.stdout).toContain('HEAD_OUT:')
      expect(res.stdout).toContain(':TAIL_OUT_END')
      expect(res.stdout).toContain(`superagent_read("job/${res.jobId}")`)
      expect(res.stderr).toContain('HEAD_ERR:')
      expect(res.stderr).toContain(':FATAL_TAIL_ERR')
      expect(res.stdout!.length).toBeLessThan(4400)
      expect(res.stderr!.length).toBeLessThan(4400)

      // Paginated recall reconstructs full spilled log without re-running the command
      const chunks: string[] = []
      let offset: number | null = 0
      while (offset !== null) {
        const page = mgr.readLogPage(res.jobId!, offset, 3500)
        expect(page).toBeTruthy()
        chunks.push(page!.text)
        offset = page!.next_offset
      }
      const reconstructed = chunks.join('')
      expect(reconstructed).toContain('HEAD_OUT:')
      expect(reconstructed).toContain(':TAIL_OUT_END')
      expect(reconstructed).toContain(':FATAL_TAIL_ERR')
      expect(reconstructed.length).toBeGreaterThan(12_000)
    } finally {
      rmDirSafe(dir)
    }
  })

  it('awaits long background jobs in OpenAICompatRunner with zero idle LLM wakeup calls across multiple poll slices', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-noidle-'))
    const wsDir = join(dir, 'work')
    const store = new Store(':memory:')
    const prompts = new Prompts(store)
    const jobs = new AsyncJobManager(join(dir, 'logs'))
    const session = new LiveWorkerSession()

    try {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(wsDir, { recursive: true })
      const ticket = {
        id: 'tk-noidle-1',
        title: 'Run long async build',
        decisionId: 'dec-ni',
        mandate: { strength: 'explicit' as const, policyVersion: 'v1', basis: { via: 'addressed' as const, addressed: 'direct' as const }, actor: { source: 'ide-chat', id: 'op' }, scope: 'build' },
        channels: [],
        assignments: [{ id: 'as-ni', state: 'running' as const, createdAt: new Date().toISOString() }],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
        origin: { triggerId: 'tr-ni', triggerIds: ['tr-ni'] },
      }
      store.tickets.save(ticket)

      jobs.on('job.completed', ({ job, outputTail }) => {
        if (job.ownerId === ticket.id) {
          session.push({
            kind: 'job-completed',
            jobId: job.id,
            command: job.command,
            status: job.status,
            exitCode: job.exitCode,
            outputTail,
          })
        }
      })

      let llmCalls = 0
      const allPromptContents: string[] = []
      const mockFetch: typeof fetch = async (_url, init) => {
        llmCalls++
        const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string | null }> }
        for (const m of body.messages) if (m.content) allPromptContents.push(m.content)

        if (llmCalls === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Launching slow build.',
                tool_calls: [{
                  id: 'c1',
                  type: 'function',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({
                      command: `${JSON.stringify(process.execPath)} -e "setTimeout(() => console.log('long-build-finished'), 240)"`,
                      timeoutMs: 100,
                    }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }
        if (llmCalls === 2) {
          return new Response(JSON.stringify({
            choices: [{ message: { content: 'Yielding while build runs in background.' } }],
          }), { status: 200 })
        }
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'Build succeeded, reporting ready.',
              tool_calls: [{
                id: 'c2',
                type: 'function',
                function: {
                  name: 'superagent_worker_report',
                  arguments: JSON.stringify({ state: 'ready', summary: 'Long build finished cleanly.' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      // Tiny 35ms poll slice so the ~240ms background job spans 4+ deterministic wait slices
      const runner = new OpenAICompatRunner(10, 35)
      const res = await runner.run({
        ticket,
        assignment: ticket.assignments[0]!,
        directory: wsDir,
        settings: store.settings(),
        engine: {
          report: () => {
            const updated = { ...ticket, ended: { at: new Date().toISOString(), by: 'executor' as const, outcome: 'completed' as const } }
            store.tickets.save(updated)
            return updated
          },
          reply: () => ({ id: 'r-ni', status: 'pending' as const }),
          markUnrelated: () => {},
          handback: () => true,
          followForContext: () => true,
          bindThread: () => ticket,
        },
        store,
        prompts,
        jobs,
        env: {},
        initialPrompt: 'Run long async build',
        signal: new AbortController().signal,
        backgroundWaitMs: 5000,
        llmFetch: mockFetch,
        appendTranscript: () => {},
        drainEvents: () => session.drain(),
        waitForEvents: (ms, sig) => session.waitForEvents(ms, sig),
      })

      expect(res.reported).toBe(true)
      // Exactly 3 LLM calls: (1) run_command, (2) yield, (3) woken by real job-completed -> report ready!
      expect(llmCalls).toBe(3)
      expect(allPromptContents.some(c => c.includes('Background job(s) are still running'))).toBe(false)
      expect(allPromptContents.some(c => c.includes('long-build-finished') && c.includes('superagent_read("job/'))).toBe(true)
    } finally {
      session.close()
      jobs.killAll()
      store.close()
      await new Promise(r => setTimeout(r, 150))
      rmDirSafe(dir)
    }
  })
})
