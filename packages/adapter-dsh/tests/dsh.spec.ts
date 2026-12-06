import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SuperAgentRuntime, startDaemonHttpServer } from '@superagent/daemon'
import { apply, checkRouterNoWaitGuard, guardToolInvocation, name } from '../src/index.js'

describe('@superagent/adapter-dsh Cordis plugin', () => {
  it('enforces Router noWait guard and forbidden tool isolation', () => {
    expect(checkRouterNoWaitGuard('bash', { command: 'sleep 10' })).toContain('sleep is forbidden')
    expect(checkRouterNoWaitGuard('pwsh', { command: 'echo hi; sleep 5' })).toContain('sleep is forbidden')
    expect(checkRouterNoWaitGuard('bash', { command: 'npm test', timeoutMs: 45_000 })).toContain('forbidden')
    expect(checkRouterNoWaitGuard('job_output', { wait: true, timeout_ms: 10_000 })).toContain('job wait')
    expect(checkRouterNoWaitGuard('bash', { command: 'git status', timeoutMs: 5_000 })).toBeUndefined()

    expect(guardToolInvocation('router', 'write_file', {})).toContain('forbidden on the Router')
    expect(guardToolInvocation('router', 'edit', {})).toContain('forbidden on the Router')
    expect(guardToolInvocation('router', 'superagent_job_start', { command: 'sleep 5' })).toContain('sleep is forbidden')
    expect(guardToolInvocation('worker', 'write_file', {})).toBeUndefined()
  })

  it('registers superagent_* tools in attached mode, attaches tool/before guard, and cleans up on dispose', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-dsh-'))
    const runtime = new SuperAgentRuntime({ stateDir: join(dir, 'state'), workspaceDir: dir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      const registered: Array<{ name: string; execute: (args: Record<string, unknown>) => Promise<unknown> }> = []
      const beforeHooks: Array<(toolName: string, args: unknown) => unknown> = []
      const cleanups: Array<() => void | Promise<void>> = []

      await apply({
        tools: {
          register(tool) {
            registered.push(tool as never)
            return () => {
              const idx = registered.findIndex(t => t.name === (tool as { name: string }).name)
              if (idx >= 0) registered.splice(idx, 1)
            }
          },
          beforeExecute(hook) {
            beforeHooks.push(hook)
            return () => {
              const idx = beforeHooks.indexOf(hook)
              if (idx >= 0) beforeHooks.splice(idx, 1)
            }
          },
        },
        effect(cb) { cleanups.push(cb()) },
      }, { mode: 'attached', role: 'router', daemonUrl: http.url, stateDir: join(dir, 'state'), workspaceDir: dir })

      expect(name).toBe('universal-superagent')
      // Role=router registers Router + Shared tools, but NOT Worker-only tools
      expect(registered.some(t => t.name === 'superagent_route')).toBe(true)
      expect(registered.some(t => t.name === 'superagent_read')).toBe(true)
      expect(registered.some(t => t.name === 'superagent_worker_claim')).toBe(false)
      expect(registered.some(t => t.name === 'superagent_job_start')).toBe(false)

      // Mounted beforeExecute guard rejects edit & sleep
      expect(beforeHooks).toHaveLength(1)
      expect(beforeHooks[0]!('edit_file', {})).toContain('forbidden on the Router')
      expect(beforeHooks[0]!('bash', { command: 'sleep 3' })).toContain('sleep is forbidden')

      const statusTool = registered.find(t => t.name === 'superagent_status')!
      const status = await statusTool.execute({}) as { paused: boolean }
      expect(status.paused).toBe(false)

      for (const fn of cleanups) await fn()
      expect(registered).toHaveLength(0)
      expect(beforeHooks).toHaveLength(0)
    } finally {
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })

  it('filters Worker-only + Shared tools when role=worker', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sa-dsh-w-'))
    const runtime = new SuperAgentRuntime({ stateDir: join(dir, 'state'), workspaceDir: dir, skipLock: true })
    await runtime.start()
    const http = await startDaemonHttpServer(runtime, { port: 0 })

    try {
      const registered: Array<{ name: string }> = []
      const cleanups: Array<() => void | Promise<void>> = []

      await apply({
        tools: {
          register(tool) {
            registered.push(tool as { name: string })
            return () => {}
          },
        },
        effect(cb) { cleanups.push(cb()) },
      }, { mode: 'attached', role: 'worker', daemonUrl: http.url, stateDir: join(dir, 'state'), workspaceDir: dir })

      expect(registered.some(t => t.name === 'superagent_worker_claim')).toBe(true)
      expect(registered.some(t => t.name === 'superagent_job_start')).toBe(true)
      expect(registered.some(t => t.name === 'superagent_read')).toBe(true)
      expect(registered.some(t => t.name === 'superagent_route')).toBe(false)
      expect(registered.some(t => t.name === 'superagent_eval_decide')).toBe(false)

      for (const fn of cleanups) await fn()
    } finally {
      await http.close()
      await runtime.stop()
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
    }
  })
})
