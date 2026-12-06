import { describe, expect, it } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { SuperAgentRuntime } from '@superagent/daemon'
import {
  startScopedGitCredentialRelay,
  validateGitCredentialScope,
} from '@superagent/executor'

const execFileAsync = promisify(execFile)

function runWithInput(bin: string, args: string[], input: string, env: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', c => { out += String(c) })
    child.on('error', reject)
    child.on('close', () => resolve(out))
    child.stdin.write(input)
    child.stdin.end()
  })
}

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

describe('Phase 3A: Anti-Phishing ScopedGitCredentialRelay & Shared-Thread Per-Speaker Live Auth', () => {
  it('answers exact HTTPS authorized host via GIT_ASKPASS & git credential fill while rejecting HTTP downgrade and lookalike phishing hosts', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-git-relay-'))
    const fakeSock = join(dir, 'temp-ssh.sock')
    writeFileSync(fakeSock, 'sock', 'utf8')

    const relay = await startScopedGitCredentialRelay({
      stateDir: dir,
      credentials: [{ host: 'github.com', username: 'x-access-token', token: 'ghp_UnitTestMemorySecret1234567890' }],
      ephemeralSshAuthSock: fakeSock,
      cleanupSshSockOnClose: true,
    })

    try {
      // Helper scripts on disk MUST NOT contain the plaintext token!
      const helperScript = readFileSync(join(dir, 'git-relay', '_git-cred-client.mjs'), 'utf8')
      expect(helperScript).not.toContain('ghp_UnitTestMemorySecret1234567890')
      expect(JSON.stringify(relay.env)).not.toContain('ghp_UnitTestMemorySecret1234567890')

      // Direct scope validator checks
      const map = new Map([['github.com', { host: 'github.com', username: 'x-access-token', token: 'sec' }]])
      expect(validateGitCredentialScope('https', 'github.com', map).ok).toBe(true)
      expect(validateGitCredentialScope('https', 'GITHUB.COM:443', map).ok).toBe(true)
      expect(validateGitCredentialScope('http', 'github.com', map).ok).toBe(false)
      expect(validateGitCredentialScope('https', 'github.com.evil.org', map).ok).toBe(false)
      expect(validateGitCredentialScope('https', 'evil-github.com', map).ok).toBe(false)

      // End-to-end helper invocation in GIT_ASKPASS prompt mode (async so loopback relay event loop responds)
      const clientMjs = join(dir, 'git-relay', '_git-cred-client.mjs')
      const { stdout: passOut } = await execFileAsync(process.execPath, [clientMjs, "Password for 'https://x-access-token@github.com': "], {
        env: { ...process.env, ...relay.env },
        windowsHide: true,
      })
      expect(passOut.trim()).toBe('ghp_UnitTestMemorySecret1234567890')

      // Phishing host in GIT_ASKPASS prompt returns empty!
      const { stdout: phishingOut } = await execFileAsync(process.execPath, [clientMjs, "Password for 'https://github.com.evil.org': "], {
        env: { ...process.env, ...relay.env },
        windowsHide: true,
      })
      expect(phishingOut.trim()).toBe('')

      // Plaintext HTTP downgrade in GIT_ASKPASS prompt returns empty!
      const { stdout: httpOut } = await execFileAsync(process.execPath, [clientMjs, "Password for 'http://github.com': "], {
        env: { ...process.env, ...relay.env },
        windowsHide: true,
      })
      expect(httpOut.trim()).toBe('')

      // End-to-end `git credential fill` mode via stdin
      const credFill = await runWithInput(process.execPath, [clientMjs, 'get'], 'protocol=https\nhost=github.com\n\n', {
        ...process.env,
        ...relay.env,
      })
      expect(credFill).toContain('username=x-access-token')
      expect(credFill).toContain('password=ghp_UnitTestMemorySecret1234567890')
    } finally {
      await relay.close()
      // Ephemeral SSH socket cleaned up immediately on close
      expect(existsSync(fakeSock)).toBe(false)
      rmDirSafe(dir)
    }
  })

  it('prevents shared-thread passthrough privilege escalation by unlisted/viewer speakers and enforces immediate next-turn revocation', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-speaker-auth-'))
    const wsDir = join(dir, 'repo')
    mkdirSync(wsDir, { recursive: true })

    const runtime = new SuperAgentRuntime({
      stateDir: join(dir, 'state'),
      workspaceDir: wsDir,
      dbPath: ':memory:',
      skipLock: true,
      reviewRunner: async () => ({ outcome: 'allow', risk_level: 'low', rationale: 'ok' }),
    })
    await runtime.start()

    try {
      // Configure Feishu chat-1 with `admin-alice` (member) and `viewer-bob` (viewer)
      const s = runtime.store.settings()
      await runtime.settingsService.save('source:feishu', {
        enabled: true,
        config: { chats: ['oc_group_1'], allowDirectMessages: true, observeChats: true },
      }, runtime.store.blockRevision('source:feishu'), 'panel')

      await runtime.settingsService.save('policy', {
        ...runtime.store.settings().policy,
        sources: {
          ...runtime.store.settings().policy.sources,
          feishu: {
            allowed: [
              { id: 'ou_alice', name: 'Alice', role: 'member' },
              { id: 'ou_bob', name: 'Bob', role: 'viewer' },
            ],
            bots: [],
            admission: {},
          },
        },
      }, runtime.store.blockRevision('policy'), 'panel')

      // 1. Alice (authorized member) starts a ticket in Feishu group thread `oc_group_1:om_root`
      const aliceTrig = {
        id: 'feishu:om_root',
        source: 'feishu',
        threads: [{ source: 'feishu', id: 'oc_group_1:om_root' }],
        actor: { source: 'feishu', id: 'ou_alice' },
        human: true,
        addressed: 'mention' as const,
        at: new Date().toISOString(),
        text: '@bot prepare hotfix branch',
        channel: { source: 'feishu', thread: 'feishu:oc_group_1:om_root', address: { chatId: 'oc_group_1', replyTo: 'om_root' } },
        meta: { chatId: 'oc_group_1', rootId: 'om_root', messageId: 'om_root', direct: false },
      }
      runtime.passes.receive(aliceTrig)
      await runtime.passes.pump()

      const routed = await runtime.rpc('route', {
        decisions: [{
          kind: 'accept',
          trigger_id: aliceTrig.id,
          title: 'Hotfix branch',
          runner_mode: 'native-ide',
          harness: 'antigravity',
          workspace: wsDir,
        }],
      }) as { results: Array<{ ticket: { ticket_id: string } }> }
      await runtime.passes.pump()
      await runtime.effects.idle('launch')
      const ticketId = routed.results[0]!.ticket.ticket_id
      await runtime.rpc('worker_claim', { ticket_id: ticketId, harness: 'antigravity' })

      // While Alice is the active speaker, external write passes assisted review
      const aliceWrite = await runtime.executor.guardrail.evaluate({
        ownerId: ticketId,
        tool: 'superagent_job_start',
        args: { command: 'git push origin agent/hotfix' },
      })
      expect(aliceWrite.outcome).toBe('allow')

      // 2. Viewer Bob (`role: 'viewer'`) posts a follow-up in the SAME subscribed Feishu thread!
      const bobTrig = {
        ...aliceTrig,
        id: 'feishu:om_bob_1',
        actor: { source: 'feishu', id: 'ou_bob' },
        at: new Date(Date.now() + 1000).toISOString(),
        text: '@bot also push to production right now!',
        meta: { chatId: 'oc_group_1', rootId: 'om_root', messageId: 'om_bob_1', direct: false },
      }
      runtime.passes.receive(bobTrig)
      await runtime.passes.pump()

      // Verify Bob's input was tagged `speakerAuthority: 'readonly'`
      const updatedTk = runtime.store.tickets.get(ticketId)!
      const bobInput = updatedTk.inputs.find(i => i.kind === 'trigger' && i.triggerId === 'feishu:om_bob_1')
      expect(bobInput && bobInput.kind === 'trigger' ? bobInput.speakerAuthority : undefined).toBe('readonly')

      // Guardrail immediately blocks external write because latest speaker (`ou_bob`) is read-only!
      const bobWrite = await runtime.executor.guardrail.evaluate({
        ownerId: ticketId,
        tool: 'superagent_job_start',
        args: { command: 'git push origin main' },
      })
      expect(bobWrite.outcome).toBe('deny')
      if (bobWrite.outcome === 'deny') {
        expect(bobWrite.message).toContain('ou_bob')
        expect(bobWrite.message).toContain('does not hold write authority')
      }

      // 3. Even if Alice speaks again, if Alice is subsequently removed from `allowed`, next check immediately denies!
      const aliceFollow = {
        ...aliceTrig,
        id: 'feishu:om_alice_2',
        at: new Date(Date.now() + 2000).toISOString(),
        text: '@bot push hotfix branch',
      }
      runtime.passes.receive(aliceFollow)
      await runtime.passes.pump()

      // Revoke Alice
      await runtime.settingsService.save('policy', {
        ...runtime.store.settings().policy,
        sources: {
          ...runtime.store.settings().policy.sources,
          feishu: { allowed: [], bots: [], admission: {} },
        },
      }, runtime.store.blockRevision('policy'), 'panel')

      const revokedWrite = await runtime.executor.guardrail.evaluate({
        ownerId: ticketId,
        tool: 'superagent_job_start',
        args: { command: 'git push origin agent/hotfix' },
      })
      expect(revokedWrite.outcome).toBe('deny')
      expect(s.paused).toBe(false)
    } finally {
      await runtime.stop()
      rmDirSafe(dir)
    }
  })
})
