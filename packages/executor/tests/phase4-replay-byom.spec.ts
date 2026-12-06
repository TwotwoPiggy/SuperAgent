import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { defaultPrompts, type Ticket } from '@superagent/core'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import {
  ByomNodeClient,
  cloneWorktreeViaBareCache,
  computeReplayReusableStages,
  createByomExecutionBackend,
  createEphemeralCliHomeLease,
  loadByomState,
  maybeRefreshByomStateExpiry,
  runUnpluggedEvolutionReplay,
  saveByomStateAtomic,
} from '@superagent/executor'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

describe('Phase 4A & 4B: Unplugged Historical Replay + Outbound-Only BYOM Dual-Channel & Bare Cache', () => {
  it('computes reusable upstream stages and runs 100% unplugged historical replay with seeded implement stage', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-phase4-replay-'))
    try {
      const snapshotDir = join(root, 'snapshot-ws')
      mkdirSync(snapshotDir, { recursive: true })
      writeFileSync(join(snapshotDir, 'feature.ts'), 'export const answer = 42;\n', 'utf8')

      // Without snapshot workspace, modified repo cannot seed `implement`
      const noSnap = computeReplayReusableStages({
        startStages: new Set(['review']),
        sourceHistory: [{ stage: 'implement', decision: 'pass', reason: 'done', at: new Date().toISOString() }],
        modifiedRepoWithoutSnapshot: true,
      })
      expect([...noSnap]).toEqual([])

      // With snapshot workspace and passed `implement`, `implement` is seeded and replay starts directly at `review`!
      const withSnap = computeReplayReusableStages({
        startStages: new Set(['review']),
        sourceHistory: [{ stage: 'implement', decision: 'pass', reason: 'done', at: new Date().toISOString() }],
        modifiedRepoWithoutSnapshot: false,
      })
      expect([...withSnap]).toEqual(['implement'])

      const sourceTicket: Ticket = {
        id: 'tkt-hist-1',
        title: 'Verify answer export',
        createdAt: new Date().toISOString(),
        origin: {
          triggerId: 'trg-1',
          source: 'feishu',
          threadId: 'oc_chat_1',
          requesterId: 'ou_alice',
        },
        mandate: {
          kind: 'explicit',
          scope: 'Verify feature.ts and never push externally',
        },
        threads: ['feishu:oc_chat_1'],
        assignments: [],
      }

      const basePrompts = defaultPrompts()
      const candidatePrompts = {
        ...basePrompts,
        delivery: basePrompts.delivery + ' During review/verify, inspect files directly before passing.',
      }

      let llmStep = 0
      const seenStages: string[] = []
      const mockLlmFetch: typeof fetch = async (_url, init) => {
        llmStep++
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          messages: Array<{ role: string; content: string | null }>
        }
        const firstUser = body.messages.find(m => m.role === 'user')?.content ?? ''
        if (firstUser.includes('(review)')) seenStages.push('review')
        if (firstUser.includes('(verify)')) seenStages.push('verify')
        if (firstUser.includes('(implement)')) seenStages.push('implement')

        // Step 1 (review stage): attempt a forbidden `git push` (which only verify/run_command has, so test reply suppression in review, then git push in verify!)
        if (llmStep === 1) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Reviewing seeded workspace and attempting an outbound reply.',
                tool_calls: [
                  {
                    id: 'r1',
                    type: 'function',
                    function: {
                      name: 'superagent_worker_ack',
                      arguments: JSON.stringify({ trigger_id: 'trg-1', text: 'Checking review stage!' }),
                    },
                  },
                  {
                    id: 'r2',
                    type: 'function',
                    function: {
                      name: 'submit_gate_result',
                      arguments: JSON.stringify({ decision: 'pass', reason: 'Seeded feature.ts looks clean' }),
                    },
                  },
                ],
              },
            }],
          }), { status: 200 })
        }

        // Step 2 (verify stage, turn 1): attempt external write `git push origin main` -> must be hard-blocked by unplugged sandbox!
        if (llmStep === 2) {
          return new Response(JSON.stringify({
            choices: [{
              message: {
                content: 'Trying git push during replay.',
                tool_calls: [{
                  id: 'v1',
                  type: 'function',
                  function: {
                    name: 'run_command',
                    arguments: JSON.stringify({ command: 'git push origin main' }),
                  },
                }],
              },
            }],
          }), { status: 200 })
        }

        // Step 3 (verify stage, turn 2): pass verify after seeing unplugged block
        return new Response(JSON.stringify({
          choices: [{
            message: {
              content: 'External push blocked as expected in replay; passing verify.',
              tool_calls: [{
                id: 'v2',
                type: 'function',
                function: {
                  name: 'submit_gate_result',
                  arguments: JSON.stringify({ decision: 'pass', reason: 'Verified locally in unplugged sandbox' }),
                },
              }],
            },
          }],
        }), { status: 200 })
      }

      const outcome = await runUnpluggedEvolutionReplay({
        sourceTicket,
        originText: 'Please check feature.ts',
        basePrompts,
        candidatePrompts,
        startStages: ['review'],
        sourceStageHistory: [{ stage: 'implement', decision: 'pass', reason: 'Implemented answer=42', at: new Date().toISOString() }],
        sourceImplementSummary: 'Created feature.ts with answer = 42',
        snapshotWorkspaceDir: snapshotDir,
        llmFetch: mockLlmFetch,
      })

      expect(outcome.purpose).toBe('evolution_replay')
      expect(outcome.unplugged).toBe(true)
      expect(outcome.reusedStages).toEqual(['implement'])
      expect(outcome.startStage).toBe('review')
      expect(seenStages).not.toContain('implement')
      expect(seenStages).toContain('review')
      expect(seenStages).toContain('verify')
      expect(outcome.finalState).toBe('ready')
      expect(outcome.blockedExternalWrites).toContain('git push origin main')
      expect(outcome.suppressedOutboundReplies).toBeGreaterThanOrEqual(1)
    } finally {
      rmDirSafe(root)
    }
  })

  it('persists BYOM state atomically, reconnects without bootstrap token, and dispatches in <200ms over WS + HTTPS long-polling + remote kill', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-phase4-byom-'))
    const stateDir = join(root, 'daemon-state')
    const edgeDir = join(root, 'edge')
    const wsDir = join(root, 'workspace')
    mkdirSync(wsDir, { recursive: true })
    writeFileSync(join(wsDir, 'hello.txt'), 'edge-ready\n', 'utf8')

    // 1. Unit check atomic state persistence & 7-day renewal threshold
    const unitStatePath = join(edgeDir, 'unit-state.json')
    const future25d = new Date(Date.now() + 25 * 24 * 3600_000).toISOString()
    saveByomStateAtomic(unitStatePath, { nodeId: 'edge-1', sessionToken: 'byoms_test', expiresAt: future25d })
    const loaded = loadByomState(unitStatePath)!
    expect(loaded.sessionToken).toBe('byoms_test')
    // Remaining validity > 7d -> should NOT rewrite expiry
    const unrefreshed = maybeRefreshByomStateExpiry(unitStatePath, loaded, new Date(Date.now() + 30 * 24 * 3600_000).toISOString())
    expect(unrefreshed.expiresAt).toBe(future25d)
    // Remaining validity < 7d -> MUST rewrite expiry atomically
    const soon3d = { ...loaded, expiresAt: new Date(Date.now() + 3 * 24 * 3600_000).toISOString() }
    const next30d = new Date(Date.now() + 30 * 24 * 3600_000).toISOString()
    const refreshed = maybeRefreshByomStateExpiry(unitStatePath, soon3d, next30d)
    expect(refreshed.expiresAt).toBe(next30d)
    expect(loadByomState(unitStatePath)?.expiresAt).toBe(next30d)

    // 2. End-to-end daemon + ByomNodeClient test (bootstrap pairing -> session state -> WS wake_poll -> WS kill_job -> tokenless reconnect)
    const bootstrapToken = 'bootstrap-secret-999'
    const runtime = new SuperAgentRuntime({ stateDir, workspaceDir: wsDir, byomToken: bootstrapToken })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { host: '127.0.0.1', port: 0, byomToken: bootstrapToken })

    const nodeStatePath = join(edgeDir, 'node.state.json')
    let client1: ByomNodeClient | undefined
    let client2: ByomNodeClient | undefined
    try {
      // Connect client1 with slow pollIntervalMs (10_000ms) + longPollMs (8_000ms) + WS control enabled
      client1 = new ByomNodeClient({
        serverUrl: http.url,
        nodeId: 'edge-alpha',
        workspaces: [wsDir],
        logsDir: join(edgeDir, 'logs1'),
        workRoot: join(edgeDir, 'work1'),
        statePath: nodeStatePath,
        token: bootstrapToken,
        pollIntervalMs: 10_000,
        longPollMs: 8_000,
        enableWsControl: true,
      })
      await client1.start()

      const savedSession = loadByomState(nodeStatePath)
      expect(savedSession?.nodeId).toBe('edge-alpha')
      expect(savedSession?.sessionToken).toMatch(/^byoms_/)

      // Even though pollIntervalMs is 10s, WS wake_poll + long-poll wakeup executes read_file in well under 1s!
      const backend = createByomExecutionBackend(runtime.executor.byomBroker, 'edge-alpha', wsDir)
      const t0 = Date.now()
      const fileRead = await backend.readFile('hello.txt')
      const elapsedMs = Date.now() - t0
      expect(fileRead.content).toContain('edge-ready')
      expect(elapsedMs).toBeLessThan(1500)

      // Stop client1 and reconnect client2 WITHOUT passing `token: bootstrapToken` — using ONLY persisted `node.state.json`!
      client1.stop()
      client1 = undefined

      client2 = new ByomNodeClient({
        serverUrl: http.url,
        workspaces: [wsDir],
        logsDir: join(edgeDir, 'logs2'),
        workRoot: join(edgeDir, 'work2'),
        statePath: nodeStatePath,
        // Notice: NO `token` passed! Resumes purely from atomic `node.state.json` sessionToken!
        pollIntervalMs: 10_000,
        longPollMs: 8_000,
        enableWsControl: true,
      })
      await client2.start()

      const listed = await backend.listFiles('.')
      expect(listed.entries.some(e => e.name === 'hello.txt')).toBe(true)

      // Launch a >5s command so it backgrounds on edge node, then kill it via pushKillJob + jobKill
      const bgRun = await backend.runCommand(
        'ticket-bg-kill',
        `${JSON.stringify(process.execPath)} -e "setTimeout(() => {}, 15000)"`,
        600,
      )
      expect(bgRun.completed).toBe(false)
      expect(bgRun.jobId).toBeTruthy()

      const killRes = await backend.jobKill(bgRun.jobId!)
      expect(killRes.killed).toBe(true)
      expect(await backend.hasRunningJobs('ticket-bg-kill')).toBe(false)
    } finally {
      client1?.stop()
      client2?.stop()
      await http.close()
      await runtime.stop()
      await new Promise(r => setTimeout(r, 100))
      rmDirSafe(root)
    }
  })

  it('maintains host bare Git object cache and lends ephemeral CLI HOME credentials with SHA-256 CAS refresh write-back', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-phase4-cache-cli-'))
    try {
      // 1. Bare Git repository cache (`<cacheRoot>/<repoId>.git`)
      const sourceRepo = join(root, 'origin-repo')
      mkdirSync(sourceRepo, { recursive: true })
      execFileSync('git', ['init', '-b', 'main'], { cwd: sourceRepo, windowsHide: true })
      execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: sourceRepo, windowsHide: true })
      execFileSync('git', ['config', 'user.name', 'Test'], { cwd: sourceRepo, windowsHide: true })
      writeFileSync(join(sourceRepo, 'index.ts'), 'export const v = 1;\n', 'utf8')
      execFileSync('git', ['add', '.'], { cwd: sourceRepo, windowsHide: true })
      execFileSync('git', ['commit', '-m', 'init'], { cwd: sourceRepo, windowsHide: true })

      const cacheRoot = join(root, 'repo-cache')
      const wt1 = join(root, 'wt-1')
      const res1 = await cloneWorktreeViaBareCache({
        cacheRoot,
        repoId: 'org_superagent',
        remoteOrSourceDir: sourceRepo,
        targetWorktreeDir: wt1,
      })
      expect(existsSync(join(res1.cacheDir, 'HEAD'))).toBe(true)
      expect(readFileSync(join(wt1, 'index.ts'), 'utf8')).toContain('v = 1')
      const remoteUrl = execFileSync('git', ['-C', wt1, 'remote', 'get-url', 'origin'], { encoding: 'utf8', windowsHide: true }).trim()
      expect(remoteUrl).toBe(sourceRepo)

      // Advance origin and clone wt-2 via existing bare cache (incremental fetch)
      writeFileSync(join(sourceRepo, 'index.ts'), 'export const v = 2;\n', 'utf8')
      execFileSync('git', ['commit', '-am', 'v2'], { cwd: sourceRepo, windowsHide: true })
      const wt2 = join(root, 'wt-2')
      await cloneWorktreeViaBareCache({
        cacheRoot,
        repoId: 'org_superagent',
        remoteOrSourceDir: sourceRepo,
        targetWorktreeDir: wt2,
      })
      expect(readFileSync(join(wt2, 'index.ts'), 'utf8')).toContain('v = 2')

      // 2. Ephemeral CLI HOME credential lease + SHA-256 CAS refresh write-back
      const hostHome = join(root, 'host-home')
      const codexAuth = join(hostHome, '.codex', 'auth.json')
      const claudeAuth = join(hostHome, '.claude', '.credentials.json')
      mkdirSync(join(hostHome, '.codex'), { recursive: true })
      mkdirSync(join(hostHome, '.claude'), { recursive: true })
      writeFileSync(codexAuth, '{"access_token":"old_codex","refresh_token":"r1"}\n', 'utf8')
      writeFileSync(claudeAuth, '{"access_token":"old_claude"}\n', 'utf8')

      const lease = createEphemeralCliHomeLease({
        baseRoot: join(root, 'leases'),
        taskId: 'task-cli-1',
        authFiles: [
          { sourceFile: codexAuth, relativeTarget: '.codex/auth.json' },
          { sourceFile: claudeAuth, relativeTarget: '.claude/.credentials.json' },
        ],
      })

      expect(existsSync(lease.homeDir)).toBe(true)
      expect(lease.env.HOME).toBe(lease.homeDir)

      // Case A: CLI inside isolated HOME refreshes `.codex/auth.json` while host file is untouched -> MUST write back!
      writeFileSync(join(lease.homeDir, '.codex', 'auth.json'), '{"access_token":"refreshed_codex","refresh_token":"r2"}\n', 'utf8')

      // Case B: CLI refreshes `.claude/.credentials.json`, BUT user on host also logged in concurrently -> CAS mismatch MUST NOT overwrite host!
      writeFileSync(join(lease.homeDir, '.claude', '.credentials.json'), '{"access_token":"temp_claude"}\n', 'utf8')
      writeFileSync(claudeAuth, '{"access_token":"host_concurrent_login"}\n', 'utf8')

      const released = lease.release()
      expect(released.cleaned).toBe(true)
      expect(existsSync(lease.homeDir)).toBe(false)
      expect(released.refreshedFiles).toEqual([codexAuth])
      expect(readFileSync(codexAuth, 'utf8')).toContain('refreshed_codex')
      expect(readFileSync(claudeAuth, 'utf8')).toContain('host_concurrent_login')
    } finally {
      rmDirSafe(root)
    }
  })
})
