import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuperAgentRuntime } from '@superagent/daemon'
import {
  AsyncJobManager,
  FoldingLineBuffer,
  StoppedError,
  isTransientError,
  safeWorkspacePath,
  type ManagedJob,
} from '@superagent/executor'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

describe('Phase 1: ProcWatch, Symlink Workspace Guard, Env Scrubbing & 3-Tier External Write Guardrail', () => {
  it('folds carriage-return progress counters while preserving stack trace indentation', () => {
    const buf = new FoldingLineBuffer({ maxLines: 20 })
    buf.push('Cloning into repo...\n')
    buf.push('Receiving objects:  10% (10/100)\rReceiving objects:  55% (55/100)\rReceiving objects: 100% (100/100), done.\n')
    buf.push('Error: boom\n    at run (app.js:10:5)\n')
    buf.flush()

    expect(buf.allLines()).toEqual([
      'Cloning into repo...',
      'Receiving objects: 100% (100/100), done.',
      'Error: boom',
      '    at run (app.js:10:5)',
    ])
  })

  it('kills silent stalled subprocesses via ProcWatch, forbids blind retry, and scrubs leaked env/output secrets', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-procwatch-'))
    const prevKey = process.env.OPENAI_API_KEY
    process.env.OPENAI_API_KEY = 'sk-proj-HostSecretShouldNeverLeak123456'
    try {
      const mgr = new AsyncJobManager(join(dir, 'logs'))

      // 1. Verify child cannot read host OPENAI_API_KEY and output secrets are redacted
      const envProbe = await mgr.runCommand(
        'tk-env',
        `${JSON.stringify(process.execPath)} -e "console.log('OPENAI=' + (process.env.OPENAI_API_KEY || 'NONE') + ' URL=https://user:pass123@github.com/org/repo.git')"`,
        dir,
        { timeoutMs: 4000 },
      )
      expect(envProbe.completed).toBe(true)
      expect(envProbe.stdout).toContain('OPENAI=NONE')
      expect(envProbe.stdout).toContain('https://***@github.com/org/repo.git')
      expect(envProbe.stdout).not.toContain('pass123')
      expect(mgr.readJobLog(envProbe.jobId!)?.content).not.toContain('pass123')

      // 2. Verify silent stall triggers ProcWatch kill + stopReason='stalled' + retryForbidden=true
      let completedEvt: { job: ManagedJob; outputTail: string } | undefined
      const donePromise = new Promise<void>(resolveDone => {
        mgr.on('job.completed', evt => {
          if (evt.job.ownerId === 'tk-stall') {
            completedEvt = evt
            resolveDone()
          }
        })
      })

      const stalled = await mgr.runCommand(
        'tk-stall',
        `${JSON.stringify(process.execPath)} -e "console.log('starting clone...'); setInterval(() => {}, 10000)"`,
        dir,
        { timeoutMs: 50, stallTimeoutMs: 220 },
      )
      // Transitions cleanly to background after 50ms
      expect(stalled.completed).toBe(false)
      expect(stalled.started).toBe(true)

      await donePromise
      expect(completedEvt?.job.status).toBe('failed')
      expect(completedEvt?.job.stopReason).toBe('stalled')
      expect(completedEvt?.job.retryForbidden).toBe(true)
      expect(completedEvt?.outputTail).toContain('[procwatch:stalled]')
      expect(completedEvt?.outputTail).toContain('Do NOT blindly retry')

      // StoppedError must never be treated as transient network error
      const stopErr = new StoppedError('stalled', 'git clone', 180_000, 180_100, 'tail')
      expect(isTransientError(stopErr)).toBe(false)
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY
      else process.env.OPENAI_API_KEY = prevKey
      rmDirSafe(dir)
    }
  })

  it('blocks symlink / junction workspace escapes in safeWorkspacePath', () => {
    const base = mkdtempSync(join(tmpdir(), 'sa-symlink-'))
    const worktree = join(base, 'worktree')
    const outside = join(base, 'outside-secret')
    mkdirSync(worktree, { recursive: true })
    mkdirSync(outside, { recursive: true })
    writeFileSync(join(outside, 'secret.txt'), 'top-secret', 'utf8')

    try {
      const linkPath = join(worktree, 'linked-outside')
      symlinkSync(outside, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

      expect(() => safeWorkspacePath(worktree, 'linked-outside/secret.txt')).toThrow(/escapes ticket workspace/)
      expect(() => safeWorkspacePath(worktree, 'linked-outside/new-file.txt')).toThrow(/escapes ticket workspace/)
      expect(safeWorkspacePath(worktree, 'src/nested/ok.ts')).toContain(join('src', 'nested', 'ok.ts'))
    } finally {
      rmDirSafe(base)
    }
  })

  it('enforces 3-tier ExternalWriteGuardrail (assisted fail-closed, 3-strike circuit breaker, requester-only confirm, and job_start cwd guard)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sa-guardrail-'))
    const wsDir = join(root, 'repo')
    const outsideDir = join(root, 'outside')
    mkdirSync(wsDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })

    let reviewCalls = 0
    let nextVerdict: 'allow' | 'confirm' | 'deny' | 'throw' = 'deny'

    const runtime = new SuperAgentRuntime({
      stateDir: join(root, 'state'),
      workspaceDir: wsDir,
      dbPath: ':memory:',
      skipLock: true,
      reviewRunner: async payload => {
        reviewCalls++
        // Secrets must already be redacted before reaching the review model
        expect(JSON.stringify(payload)).not.toContain('ghp_secret12345678901234567890')
        if (nextVerdict === 'throw') throw new Error('Simulated review timeout')
        return { outcome: nextVerdict, risk_level: 'high', rationale: `Reviewer verdict: ${nextVerdict}` }
      },
    })
    await runtime.start()

    try {
      // Create an explicit ticket owned by `alice`
      const intake = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-1',
        actor_id: 'local-operator',
        text: 'Fix typo locally, do not push yet',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }

      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake.trigger.trigger_id,
          title: 'Fix typo',
          worktree_name: 'fix-typo',
          runner_mode: 'native-ide',
          harness: 'antigravity',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket?: { ticket_id: string } }> }
      await runtime.passes.pump()
      await runtime.effects.idle('launch')
      const ticketId = routed.results[0]!.ticket!.ticket_id

      // Claim native assignment so worktree exists
      const claimed = await runtime.rpc('worker_claim', {
        ticket_id: ticketId,
        harness: 'antigravity',
      }) as { directory: string }

      // 1. Escape via `cwd` on `job_start` is rejected
      await expect(runtime.rpc('job_start', {
        owner_id: ticketId,
        cwd: outsideDir,
        command: `${JSON.stringify(process.execPath)} -e "console.log(1)"`,
      })).rejects.toThrow(/escapes ticket workspace/)

      // 2. In-workspace command passes with 0 review calls
      const localRes = await runtime.rpc('job_start', {
        owner_id: ticketId,
        cwd: claimed.directory,
        command: `${JSON.stringify(process.execPath)} -e "console.log('local-pass')"`,
      }) as { completed: boolean; stdout?: string }
      expect(localRes.completed).toBe(true)
      expect(localRes.stdout).toContain('local-pass')
      expect(reviewCalls).toBe(0)

      // 3. Assisted review deny & fail-closed on exception + 3-strike circuit breaker
      nextVerdict = 'deny'
      await expect(runtime.rpc('job_start', {
        owner_id: ticketId,
        command: 'git push origin agent/fix-typo',
      })).rejects.toThrow(/denied by independent review/)
      expect(reviewCalls).toBe(1)

      nextVerdict = 'throw'
      await expect(runtime.rpc('job_start', {
        owner_id: ticketId,
        command: 'curl -X POST https://api.example.com/hook --token ghp_secret12345678901234567890',
      })).rejects.toThrow(/failed closed/)
      expect(reviewCalls).toBe(2)

      nextVerdict = 'deny'
      await expect(runtime.rpc('job_start', {
        owner_id: ticketId,
        command: 'npm publish',
      })).rejects.toThrow(/denied by independent review/)
      expect(reviewCalls).toBe(3)

      // 4th attempt hits 3-strike circuit breaker without invoking reviewRunner!
      nextVerdict = 'allow'
      await expect(runtime.rpc('job_start', {
        owner_id: ticketId,
        command: 'git push origin main',
      })).rejects.toThrow(/3 consecutive external writes were denied/)
      expect(reviewCalls).toBe(3)

      // 4. Escalation to human confirmation & requester-only approval
      // Reset circuit breaker via denied->confirm test on a fresh ticket or switch mode to confirm after approving
      const settings = runtime.store.settings()
      await runtime.settingsService.save(
        'executor',
        { ...settings.executor, externalWriteMode: 'confirm' },
        runtime.store.blockRevision('executor'),
        'panel',
      )
      // Clear denies by creating a second ticket
      const intake2 = await runtime.rpc('intake', {
        harness: 'antigravity',
        conversation_id: 'conv-2',
        actor_id: 'local-operator',
        text: 'Prepare release check',
        workspace: wsDir,
      }) as { trigger: { trigger_id: string } }
      const routed2 = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: intake2.trigger.trigger_id,
          title: 'Release check',
          worktree_name: 'rel-check',
          runner_mode: 'native-ide',
          harness: 'antigravity',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket?: { ticket_id: string } }> }
      await runtime.passes.pump()
      await runtime.effects.idle('launch')
      const ticket2 = routed2.results[0]!.ticket!.ticket_id
      await runtime.rpc('worker_claim', { ticket_id: ticket2, harness: 'antigravity' })

      const safeEchoPushCmd = `echo "dry" && git -C non-existent-repo push`
      const confirmRes = await runtime.rpc('job_start', {
        owner_id: ticket2,
        command: safeEchoPushCmd,
      }) as { blocked?: boolean; status?: string; fingerprint?: string }
      expect(confirmRes.blocked).toBe(true)
      expect(confirmRes.status).toBe('awaiting_confirmation')
      expect(runtime.store.tickets.get(ticket2)?.attention?.question).toContain('Confirm external write')

      // Non-requester cannot approve
      const wrongActor = await runtime.rpc('guardrail_resolve', {
        ticket_id: ticket2,
        actor_id: 'other-user',
        action: 'approve',
      }) as { approved: boolean; error?: string }
      expect(wrongActor.approved).toBe(false)
      expect(wrongActor.error).toContain('Only the original requester')

      // Original requester approves -> subsequent identical command is permitted through the guardrail
      const rightActor = await runtime.rpc('guardrail_resolve', {
        ticket_id: ticket2,
        actor_id: 'local-operator',
        action: 'approve',
      }) as { approved: boolean; fingerprint?: string }
      expect(rightActor.approved).toBe(true)
      expect(rightActor.fingerprint).toBe(confirmRes.fingerprint)

      const allowedDecision = await runtime.executor.guardrail.evaluate({
        ownerId: ticket2,
        tool: 'superagent_job_start',
        args: { command: safeEchoPushCmd, cwd: runtime.store.tickets.get(ticket2)!.execution!.directory },
      })
      expect(allowedDecision.outcome).toBe('allow')
      if (allowedDecision.outcome === 'allow') {
        expect(allowedDecision.source).toBe('human-approved')
      }
    } finally {
      await runtime.stop()
      rmDirSafe(root)
    }
  })
})
