import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Trigger } from '@superagent/core'
import { createLocalGitSource, type LocalGitConfig, type ZhifangsiDiffSignal } from '../src/local-watch.js'
import type { SourceContext } from '../src/contract.js'

describe('local-git 0-Token Fast Path & Zhifangsi Speculative Drift Trigger', () => {
  let root: string
  let ws: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sa-local-drift-'))
    ws = join(root, 'repo')
    mkdirSync(join(ws, '.git'), { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  function makeContext(cfg: Partial<LocalGitConfig>, shaRef: { sha: string }, received: Trigger[]): SourceContext {
    const state = new Map<string, unknown>([[`local:git:${ws}`, { head: 'main', sha: '11111111' }]])
    return {
      config: <T,>() => ({
        workspaces: [ws],
        inheritRegisteredWorkspaces: false,
        excludeDirs: ['node_modules', '.git'],
        debounceMs: 1500,
        watchFiles: false,
        pollGitSeconds: 3600,
        zhifangsiDiffCheck: true,
        zhifangsiOnlyOnDrift: false,
        ...cfg,
      } as unknown as T),
      state: {
        get: <T,>(k: string) => state.get(k) as T | undefined,
        set: (k: string, v: unknown) => { state.set(k, v) },
      } as any,
      commands: {
        run: async (_cmd: string, args: string[]) => (args.includes('--abbrev-ref') ? 'main' : shaRef.sha),
      } as any,
      receive: async (t: Trigger) => { received.push(t) },
      report: () => {},
    } as unknown as SourceContext
  }

  it('emits architecture-drift trigger when diff-check detects Wiki Drift or invariant violations', async () => {
    const received: Trigger[] = []
    const driftSignal: ZhifangsiDiffSignal = {
      hasDrift: true,
      needsAttention: true,
      dirtyModules: ['auth'],
      driftSummary: ['auth: +revokeSession'],
      blockingCount: 0,
      cycleCount: 0,
    }
    const source = createLocalGitSource({ probeDiffDrift: async () => driftSignal })
    const ctx = makeContext({}, { sha: '22222222' }, received)
    source.lifecycle.start(ctx)
    await source.lifecycle.stop()

    expect(received.length).toBe(1)
    expect(received[0].meta.kind).toBe('architecture-drift')
    expect(received[0].text).toContain('revokeSession')
    expect(received[0].meta.dirtyModules).toEqual(['auth'])
  })

  it('silently drops clean commits in 0-Token Fast Path when zhifangsiOnlyOnDrift=true, and fails open to git-head when unavailable', async () => {
    const dropped: Trigger[] = []
    const cleanSource = createLocalGitSource({
      probeDiffDrift: async () => ({
        hasDrift: false,
        needsAttention: false,
        dirtyModules: [],
        driftSummary: [],
        blockingCount: 0,
        cycleCount: 0,
      }),
    })
    cleanSource.lifecycle.start(makeContext({ zhifangsiOnlyOnDrift: true }, { sha: '33333333' }, dropped))
    await cleanSource.lifecycle.stop()
    expect(dropped.length).toBe(0)

    const fallback: Trigger[] = []
    const failOpenSource = createLocalGitSource({ probeDiffDrift: async () => undefined })
    failOpenSource.lifecycle.start(makeContext({ zhifangsiOnlyOnDrift: true }, { sha: '44444444' }, fallback))
    await failOpenSource.lifecycle.stop()
    expect(fallback.length).toBe(1)
    expect(fallback[0].meta.kind).toBe('git-head')
  })
})
