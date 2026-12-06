import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  KV, Store, evaluateAdaptiveFastTrack, type Ticket,
} from '@superagent/core'
import { StageCoordinator } from '../src/stage-coordinator.js'
import { runZhifangsiPreGate, type ZhifangsiGateRunner } from '../src/zhifangsi-gate.js'
import type { WorkerRunContext, WorkerRunner } from '../src/runners/types.js'

describe('Zhifangsi 0-Token Architectural Pre-Gate & StageCoordinator Integration', () => {
  let root: string
  let ws: string
  let home: string
  let store: Store

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'sa-zfs-gate-'))
    ws = join(root, 'workspace')
    home = join(root, 'home')
    mkdirSync(ws, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(ws, 'CODEBASE_MAP.md'), '# map', 'utf8')
    store = new Store(join(root, 'state.sqlite'))
  })

  afterEach(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('Fail-Open when zhifangsi bridge is disabled, not detected, or CLI errors/times out', async () => {
    const disabled = await runZhifangsiPreGate({
      worktreeDir: ws,
      changedPaths: ['src/a.ts'],
      settings: { bridges: { zhifangsi: false, yongle: true, sansheng: true } },
      homeDir: home,
    })
    expect(disabled.skipped).toBe(true)
    expect(disabled.skipReason).toBe('bridge_disabled')

    const emptyWs = join(root, 'empty-ws')
    mkdirSync(emptyWs, { recursive: true })
    const notDetected = await runZhifangsiPreGate({
      worktreeDir: emptyWs,
      changedPaths: ['src/a.ts'],
      settings: { bridges: { zhifangsi: true, yongle: true, sansheng: true } },
      homeDir: home,
    })
    expect(notDetected.skipped).toBe(true)
    expect(notDetected.skipReason).toBe('not_detected')

    const failingCli = await runZhifangsiPreGate({
      worktreeDir: ws,
      changedPaths: ['src/a.ts'],
      settings: { bridges: { zhifangsi: true, yongle: true, sansheng: true } },
      homeDir: home,
      execCli: async () => { throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' }) },
    })
    expect(failingCli.skipped).toBe(true)
    expect(failingCli.skipReason).toBe('cli_unavailable_or_timeout')
  })

  it('parses error violations & touched cycles as blocking while keeping warning/draft advisory', async () => {
    const report = await runZhifangsiPreGate({
      worktreeDir: ws,
      changedPaths: ['src/ui/view.ts'],
      settings: { bridges: { zhifangsi: true, yongle: true, sansheng: true } },
      homeDir: home,
      execCli: async (args) => {
        if (args[0] === 'check') {
          return {
            exitCode: 1,
            stderr: '',
            stdout: JSON.stringify({
              passed: false,
              violations: [
                { invariantId: 'no-ui-db', invariantTitle: 'UI 禁直连 DB', severity: 'error', sourceFile: 'src/ui/view.ts', targetFile: 'src/db/client.ts', line: 3, message: 'forbidden import' },
                { invariantId: 'soft-rule', invariantTitle: '软提醒', severity: 'warning', sourceFile: 'src/ui/view.ts', message: 'prefer facade' },
              ],
              draftViolations: [
                { invariantId: 'draft-1', sourceFile: 'src/ui/view.ts', message: 'draft check' },
              ],
              circularDependencies: [['src/ui/view.ts', 'src/core/x.ts', 'src/ui/view.ts']],
            }),
          }
        }
        return {
          exitCode: 0,
          stderr: '',
          stdout: JSON.stringify({
            affectedWorkflows: ['checkout-flow'],
            touchedTopHubs: [{ filePath: 'src/ui/view.ts', rankIndex: 1, scorePercent: '18.00%' }],
          }),
        }
      },
    })

    expect(report.skipped).toBe(false)
    expect(report.blockingFindings.length).toBe(1)
    expect(report.blockingFindings[0].file).toBe('src/ui/view.ts')
    expect(report.warningLines.length).toBe(2)
    expect(report.touchedTopHubs).toEqual(['src/ui/view.ts'])
    expect(report.affectedWorkflows).toEqual(['checkout-flow'])
  })

  it('blocks AdaptiveFastTrack when touchedTopHubs is non-empty even for single-file micro-diff', () => {
    const decision = evaluateAdaptiveFastTrack({
      gatePipelineSetting: 'auto-headless',
      mandateStrength: 'explicit',
      title: 'Fix typo in core router',
      scope: 'Tiny fix',
      reworkCount: 0,
      diff: { changedFilesCount: 1, changedLines: 3, changedPaths: ['src/core/router.ts'] },
      touchedTopHubs: ['src/core/router.ts'],
    })
    expect(decision.fastTrack).toBe(false)
    expect(decision.reason).toBe('zhifangsi-top-hub-modified')
  })

  it('StageCoordinator auto-reworks on 0-Token zhifangsi error without invoking review, then injects hub/workflow hints into review & verify', async () => {
    const ticket: Ticket = {
      id: 'tkt_zfs_1',
      title: 'Update UI checkout component',
      state: 'open',
      origin: { triggerId: 'trg_1', triggerIds: ['trg_1'] },
      mandate: { strength: 'explicit', scope: 'Update src/ui/view.ts', basis: { version: '1', rules: [] } },
      assignments: [],
      inputs: [],
      execution: { name: 'wt-1', directory: ws, workspaceDir: ws, assignment: 'Update UI' },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    }
    store.tickets.save(ticket)

    let gateCall = 0
    const mockGate: ZhifangsiGateRunner = async () => {
      gateCall++
      if (gateCall === 1) {
        return {
          skipped: false,
          blockingFindings: [{ title: '[zhifangsi] UI 禁直连 DB', severity: 'high', file: 'src/ui/view.ts', evidence: 'src/ui/view.ts:1 -> src/db/client.ts' }],
          blockingReason: 'Zhifangsi blocked error violation',
          warningLines: [],
          touchedTopHubs: [],
          affectedWorkflows: [],
        }
      }
      return {
        skipped: false,
        blockingFindings: [],
        warningLines: ['[WARNING] soft-rule: prefer facade'],
        touchedTopHubs: ['src/ui/view.ts'],
        affectedWorkflows: ['checkout-flow'],
      }
    }

    const stagesSeen: string[] = []
    const promptsSeen: Record<string, string> = {}
    const reportedStates: string[] = []

    const mockRunner: WorkerRunner = {
      kind: 'openai-compat',
      async run(ctx: WorkerRunContext) {
        const stageId = ctx.stageSpec?.id ?? 'single'
        stagesSeen.push(stageId)
        promptsSeen[`${stageId}#${stagesSeen.length}`] = ctx.initialPrompt
        if (stageId === 'implement') {
          await ctx.backend!.writeFile('src/ui/view.ts', `export const x = ${stagesSeen.length}\n`)
        }
        await ctx.submitGateResult!({ decision: 'pass', reason: `${stageId} ok` })
        return { reported: false, summary: `${stageId} done` }
      },
    }

    const settings = store.settings()
    const coordinator = new StageCoordinator(undefined, undefined, mockGate)
    const transcript: Record<string, unknown>[] = []

    const res = await coordinator.run(mockRunner, {
      ticket,
      assignment: { id: 'asg_1', startedAt: new Date().toISOString(), inputs: [] },
      directory: ws,
      systemPrompt: 'sys',
      initialPrompt: 'Implement UI update',
      store,
      settings,
      jobs: {} as any,
      engine: {
        report: (_tid, rep) => { reportedStates.push(rep.state); return ticket },
        reply: () => ({} as any),
        markUnrelated: () => ticket,
        handback: () => ticket,
        followForContext: () => ticket,
        bindThread: () => ticket,
      },
      appendTranscript: (e) => transcript.push(e),
      signal: new AbortController().signal,
    }, 'headless')

    expect(res.reported).toBe(true)
    expect(reportedStates).toEqual(['ready'])
    // implement#1 -> 0-Token rework -> implement#2 -> review (forced despite 1-line diff due to Top Hub!) -> verify
    expect(stagesSeen).toEqual(['implement', 'implement', 'review', 'verify'])
    expect(promptsSeen['implement#2']).toContain('UI 禁直连 DB')
    expect(promptsSeen['review#3']).toContain('Zhifangsi High-Coupling Hubs Touched')
    expect(promptsSeen['review#3']).toContain('prefer facade')
    expect(promptsSeen['verify#4']).toContain('checkout-flow')
    expect(transcript.some(e => e.event === 'stage.zhifangsi_gate')).toBe(true)
    expect(store.get(KV.stages.state(ticket.id))).toBeUndefined()
  })
})
