/**
 * Deterministic Multi-Stage Bypass Coordinator (`implement -> review -> verify` + `rejectTo` rework).
 * Transitions intermediate `pass` and `rework` decisions in-process without waking the global Router.
 */
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import {
  KV, applyGateDecision, auditWorktreeBizAnchorDiff, buildGateInstructionBlock, buildSanshengBizBriefForWorkspace,
  evaluateAdaptiveFastTrack, getStageSpec,
  liveTicket, reportRelay, shouldUseMultiStagePipeline,
  type AppliedGateAction, type ExecutionMode, type GateFinding, type Relay,
  type StageGateResult, type StageNodeSpec, type TicketStageState, type WorkspaceDiffStats,
} from '@superagent/core'
import { createLocalExecutionBackend, type WorkerExecutionBackend, type WorkerRunContext, type WorkerRunner } from './runners/types.js'
import { runZhifangsiPreGate, type ZhifangsiGateRunner } from './zhifangsi-gate.js'
import { formatHubCollisionNote, type HubCollisionGuardPort } from './zhifangsi-hub-guard.js'

export const DEFAULT_MAX_STAGE_REWORKS = 2
const MAX_PIPELINE_HOPS = 12

interface MutatingBackendTracker {
  readonly backend: WorkerExecutionBackend
  snapshotDiff(directory: string): WorkspaceDiffStats
}

function isInternalIgnoredDiffPath(relPath: string): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  // @biz BIZ-20261205-01 [RULE-02]: .planning/yongle/ 为永乐大典知识库索引与草稿目录，不计入工单业务代码 Diff
  return norm.startsWith('.superagent/') || norm === '.superagent' || norm.startsWith('.planning/yongle/') || norm === '.planning/yongle'
}

function createMutatingBackendTracker(baseBackend: WorkerExecutionBackend, directory: string): MutatingBackendTracker {
  const touchedPaths = new Set<string>()
  let trackedLineDelta = 0

  const countLines = (text: string): number => text ? text.split(/\r?\n/).length : 0

  const wrapped: WorkerExecutionBackend = {
    ...baseBackend,
    async writeFile(path: string, content: string) {
      let prevLines = 0
      if (baseBackend.kind === 'local') {
        try {
          const full = join(directory, path)
          if (existsSync(full) && statSync(full).isFile()) {
            prevLines = countLines(readFileSync(full, 'utf8'))
          }
        } catch { /* ignore */ }
      }
      const res = await baseBackend.writeFile(path, content)
      if (!isInternalIgnoredDiffPath(path)) {
        touchedPaths.add(path)
        const nextLines = countLines(content)
        trackedLineDelta += Math.max(1, Math.abs(nextLines - prevLines) || nextLines)
      }
      return res
    },
    async editFile(path: string, target: string, replacement: string) {
      const res = await baseBackend.editFile(path, target, replacement)
      if (!isInternalIgnoredDiffPath(path)) {
        touchedPaths.add(path)
        trackedLineDelta += Math.max(countLines(target), countLines(replacement))
      }
      return res
    },
    ...(baseBackend.applyEdits ? {
      async applyEdits(args: Parameters<NonNullable<WorkerExecutionBackend['applyEdits']>>[0]) {
        const res = await baseBackend.applyEdits!(args)
        for (const p of res.appliedFiles) {
          if (!isInternalIgnoredDiffPath(p)) {
            touchedPaths.add(p)
            trackedLineDelta += 1
          }
        }
        return res
      },
    } : {}),
  }

  return {
    backend: wrapped,
    snapshotDiff(dir: string): WorkspaceDiffStats {
      const allPaths = new Set<string>(touchedPaths)
      let gitLines = 0

      if (baseBackend.kind === 'local' && existsSync(join(dir, '.git'))) {
        try {
          const statusOut = execFileSync('git', ['status', '--porcelain'], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 2000,
            windowsHide: true,
          })
          for (const rawLine of statusOut.split(/\r?\n/)) {
            if (rawLine.length < 4) continue
            const statusCode = rawLine.slice(0, 2)
            const relPath = rawLine.slice(3).trim().replace(/^"(.*)"$/, '$1')
            if (!relPath || isInternalIgnoredDiffPath(relPath)) continue
            allPaths.add(relPath)
            if (statusCode === '??') {
              try {
                const abs = join(dir, relPath)
                const st = statSync(abs)
                if (st.isFile() && st.size <= 65_536) {
                  gitLines += countLines(readFileSync(abs, 'utf8'))
                } else if (st.isFile()) {
                  gitLines += 100
                }
              } catch { /* ignore */ }
            }
          }

          const numstatOut = execFileSync('git', ['diff', '--numstat', 'HEAD'], {
            cwd: dir,
            encoding: 'utf8',
            timeout: 2000,
            windowsHide: true,
          })
          for (const row of numstatOut.split(/\r?\n/)) {
            if (!row.trim()) continue
            const [added, deleted, file] = row.split('\t')
            if (!file || isInternalIgnoredDiffPath(file)) continue
            allPaths.add(file)
            const a = Number(added)
            const d = Number(deleted)
            gitLines += (Number.isFinite(a) ? a : 50) + (Number.isFinite(d) ? d : 50)
          }
        } catch {
          // Non-fatal: fall back to tool-tracked stats (e.g. unborn HEAD)
        }
      }

      const changedFilesCount = allPaths.size
      const changedLines = Math.max(gitLines, trackedLineDelta)
      return {
        changedFilesCount,
        changedLines: changedFilesCount > 0 ? Math.max(1, changedLines) : 0,
        changedPaths: [...allPaths],
      }
    },
  }
}

function formatFindingsBlock(findings: readonly GateFinding[]): string {
  if (!findings.length) return '(no structured findings attached)'
  return findings.map((f, idx) => {
    const loc = f.file ? ` [${f.file}]` : ''
    const ev = f.evidence ? `\n   Evidence: ${f.evidence}` : ''
    return `${idx + 1}. [${f.severity.toUpperCase()}]${loc} ${f.title}${ev}`
  }).join('\n')
}

export class StageCoordinator {
  constructor(
    private readonly onRelay?: (relay: Relay) => void,
    private readonly onAttention?: (ticket: import('@superagent/core').Ticket, question: string) => void,
    private readonly zhifangsiGate: ZhifangsiGateRunner = runZhifangsiPreGate,
    private readonly hubGuard?: HubCollisionGuardPort,
  ) {}

  async run(
    runner: WorkerRunner,
    baseCtx: WorkerRunContext,
    executionMode: ExecutionMode,
  ): Promise<{ reported: boolean; summary?: string }> {
    const { store, ticket } = baseCtx
    const gateSetting = baseCtx.settings.executor.gatePipeline
    const useMultiStage = runner.kind === 'openai-compat' && shouldUseMultiStagePipeline(executionMode, gateSetting)
    const desiredPipeline: TicketStageState['pipeline'] = useMultiStage ? 'coding-3stage' : 'single'

    let state = store.get(KV.stages.state(ticket.id))
    if (!state || state.pipeline !== desiredPipeline) {
      state = {
        pipeline: desiredPipeline,
        currentStage: desiredPipeline === 'coding-3stage' ? 'implement' : 'single',
        reworkCount: 0,
        maxReworks: DEFAULT_MAX_STAGE_REWORKS,
        history: [],
      }
      store.set(KV.stages.state(ticket.id), state)
    }

    let lastSummary: string | undefined
    const diffTracker = createMutatingBackendTracker(
      baseCtx.backend ?? createLocalExecutionBackend(baseCtx.directory, baseCtx.jobs),
      baseCtx.directory,
    )

    for (let hop = 0; hop < MAX_PIPELINE_HOPS; hop++) {
      baseCtx.signal.throwIfAborted()
      const currentTicket = store.tickets.get(ticket.id) ?? ticket
      if (!liveTicket(currentTicket)) {
        store.delete(KV.stages.state(ticket.id))
        return { reported: true, summary: lastSummary }
      }

      const spec = getStageSpec(state.pipeline, state.currentStage)
      let capturedAction: AppliedGateAction | undefined

      const recordGate = (rawGate: unknown): { parsed: StageGateResult; action: AppliedGateAction } => {
        const evaluated = applyGateDecision(rawGate, spec, state!)
        capturedAction = evaluated.action
        state!.history.push({
          stage: spec.id,
          decision: evaluated.parsed.decision,
          reason: evaluated.parsed.reason,
          ...(evaluated.parsed.findings?.length ? { findingsCount: evaluated.parsed.findings.length } : {}),
          at: new Date().toISOString(),
        })
        if (spec.id === 'implement' && evaluated.parsed.decision === 'pass') {
          state!.lastImplementSummary = evaluated.parsed.summary || evaluated.parsed.reason
        }
        store.set(KV.stages.state(ticket.id), state!)
        baseCtx.appendTranscript({
          event: 'stage.gate_submitted',
          stage: spec.id,
          decision: evaluated.parsed.decision,
          reason: evaluated.parsed.reason,
          findingsCount: evaluated.parsed.findings?.length ?? 0,
        })
        return evaluated
      }

      // Wrap engine so premature `superagent_worker_report(state="ready")` in intermediate stages
      // cannot skip independent `review` and `verify` stages.
      const stageEngine: WorkerRunContext['engine'] = {
        ...baseCtx.engine,
        report: (tid, rep) => {
          if (state!.pipeline === 'coding-3stage' && spec.next !== null && rep.state === 'ready') {
            recordGate({
              decision: 'pass',
              reason: rep.summary || `Completed ${spec.id} stage`,
              summary: rep.summary,
            })
            return store.tickets.get(tid) ?? currentTicket
          }
          const updated = baseCtx.engine.report(tid, rep)
          if (rep.question && updated.attention) {
            const relay = reportRelay(updated, rep)
            if (relay) this.onRelay?.(relay)
            this.onAttention?.(updated, updated.attention.question)
          }
          return updated
        },
      }

      const sanshengBrief = baseCtx.settings.bridges?.sansheng !== false && (spec.id === 'single' || spec.id === 'implement') && hop === 0 && state.reworkCount === 0
        ? (buildSanshengBizBriefForWorkspace(baseCtx.directory) || (currentTicket.execution?.workspaceDir ? buildSanshengBizBriefForWorkspace(currentTicket.execution.workspaceDir) : ''))
        : ''
      const stagePrompt = this.composeStagePrompt(baseCtx.initialPrompt, currentTicket.title, currentTicket.mandate.scope, baseCtx.directory, spec, state, hop, sanshengBrief)

      const stageCtx: WorkerRunContext = {
        ...baseCtx,
        ticket: currentTicket,
        backend: diffTracker.backend,
        engine: stageEngine,
        initialPrompt: stagePrompt,
        stageSpec: spec,
        submitGateResult: async rawGate => {
          const { parsed, action } = recordGate(rawGate)
          return {
            accepted: true,
            stage: spec.id,
            decision: parsed.decision,
            nextAction: action.kind,
          }
        },
      }

      const res = await runner.run(stageCtx)
      if (res.summary) lastSummary = res.summary

      const refreshed = store.tickets.get(ticket.id)
      if (refreshed && !liveTicket(refreshed)) {
        store.delete(KV.stages.state(ticket.id))
        const finalState = refreshed.assignments.at(-1)?.report?.state
        if (finalState) {
          const relay = reportRelay(refreshed, { state: finalState, summary: refreshed.assignments.at(-1)?.report?.summary ?? '' })
          if (relay) this.onRelay?.(relay)
        }
        return { reported: true, summary: lastSummary }
      }

      if (!capturedAction) {
        // Stage yielded (`waiting` / `blocked` / awaiting confirmation / unreported turn end)
        return res
      }

      if (capturedAction.kind === 'advance') {
        const fromStage = state.currentStage
        if (fromStage === 'implement') {
          const diff = diffTracker.snapshotDiff(baseCtx.directory)
          let touchedTopHubs: string[] = []
          if (diff.changedFilesCount > 0 && baseCtx.backend?.kind !== 'byom') {
            const zfsGate = await this.zhifangsiGate({
              worktreeDir: baseCtx.directory,
              workspaceDir: currentTicket.execution?.workspaceDir,
              changedPaths: diff.changedPaths,
              settings: baseCtx.settings,
            })
            if (!zfsGate.skipped) {
              touchedTopHubs = zfsGate.touchedTopHubs
              baseCtx.appendTranscript({
                event: 'stage.zhifangsi_gate',
                blockingCount: zfsGate.blockingFindings.length,
                warningCount: zfsGate.warningLines.length,
                touchedTopHubs: zfsGate.touchedTopHubs,
                affectedWorkflows: zfsGate.affectedWorkflows,
              })
              if (zfsGate.blockingFindings.length > 0) {
                const nextRework = state.reworkCount + 1
                const reason = zfsGate.blockingReason ?? 'Zhifangsi architectural invariant check failed.'
                if (nextRework > state.maxReworks) {
                  const summary = `Exceeded maximum rework cycles (${state.maxReworks}) on zhifangsi architectural gate: ${reason}`
                  const updated = baseCtx.engine.report(ticket.id, { state: 'failed', summary })
                  store.delete(KV.stages.state(ticket.id))
                  const relay = reportRelay(updated, { state: 'failed', summary })
                  if (relay) this.onRelay?.(relay)
                  return { reported: true, summary }
                }
                state.currentStage = 'implement'
                state.reworkCount = nextRework
                state.lastReworkReason = reason
                state.lastFindings = zfsGate.blockingFindings
                state.history.push({
                  stage: 'implement',
                  decision: 'rework',
                  reason,
                  findingsCount: zfsGate.blockingFindings.length,
                  at: new Date().toISOString(),
                })
                store.set(KV.stages.state(ticket.id), state)
                baseCtx.appendTranscript({
                  event: 'stage.rework_dispatch',
                  from: 'implement',
                  to: 'implement',
                  source: 'zhifangsi-pre-gate',
                  reworkCount: nextRework,
                  findingsCount: zfsGate.blockingFindings.length,
                  routerWoken: false,
                })
                continue
              }
              const warningLines = [...zfsGate.warningLines]
              if (this.hubGuard && zfsGate.touchedTopHubs.length > 0) {
                const repoKeyDir = currentTicket.execution?.workspaceDir ?? baseCtx.directory
                const collisions = this.hubGuard.record(repoKeyDir, ticket.id, zfsGate.touchedTopHubs)
                if (collisions.length > 0) {
                  baseCtx.appendTranscript({
                    event: 'stage.hub_collision_alert',
                    ticketId: ticket.id,
                    collisions,
                  })
                  warningLines.push(formatHubCollisionNote(ticket.id, collisions))
                  this.hubGuard.notifyCollision?.(ticket.id, collisions)
                }
              }
              state.zhifangsiHints = {
                warningLines,
                touchedTopHubs: zfsGate.touchedTopHubs,
                affectedWorkflows: zfsGate.affectedWorkflows,
              }
            }

            if (baseCtx.settings.bridges?.sansheng !== false) {
              const menxiaAudit = auditWorktreeBizAnchorDiff(baseCtx.directory, {
                workspaceDir: currentTicket.execution?.workspaceDir,
              })
              if (!menxiaAudit.skipped) {
                baseCtx.appendTranscript({
                  event: 'stage.sansheng_menxia_gate',
                  passed: menxiaAudit.passed,
                  blockingCount: menxiaAudit.findings.length,
                })
                if (!menxiaAudit.passed && menxiaAudit.findings.length > 0) {
                  const nextRework = state.reworkCount + 1
                  const reason = menxiaAudit.blockingReason ?? 'Menxia 0-Token @biz/@why anchor protection check failed.'
                  if (nextRework > state.maxReworks) {
                    const summary = `Exceeded maximum rework cycles (${state.maxReworks}) on sansheng menxia @biz gate: ${reason}`
                    const updated = baseCtx.engine.report(ticket.id, { state: 'failed', summary })
                    store.delete(KV.stages.state(ticket.id))
                    const relay = reportRelay(updated, { state: 'failed', summary })
                    if (relay) this.onRelay?.(relay)
                    return { reported: true, summary }
                  }
                  state.currentStage = 'implement'
                  state.reworkCount = nextRework
                  state.lastReworkReason = reason
                  state.lastFindings = menxiaAudit.findings
                  state.history.push({
                    stage: 'implement',
                    decision: 'rework',
                    reason,
                    findingsCount: menxiaAudit.findings.length,
                    at: new Date().toISOString(),
                  })
                  store.set(KV.stages.state(ticket.id), state)
                  baseCtx.appendTranscript({
                    event: 'stage.rework_dispatch',
                    from: 'implement',
                    to: 'implement',
                    source: 'sansheng-menxia-pre-gate',
                    reworkCount: nextRework,
                    findingsCount: menxiaAudit.findings.length,
                    routerWoken: false,
                  })
                  continue
                }
              }
            }
          }
          const fast = evaluateAdaptiveFastTrack({
            gatePipelineSetting: gateSetting,
            mandateStrength: currentTicket.mandate?.strength === 'inferred' ? 'inferred' : 'explicit',
            title: currentTicket.title,
            scope: currentTicket.mandate?.scope ?? '',
            reworkCount: state.reworkCount,
            diff,
            touchedTopHubs,
          })
          if (fast.fastTrack) {
            const summary = capturedAction.summary || state.lastImplementSummary || lastSummary || 'Completed via adaptive single-stage fast-track.'
            baseCtx.appendTranscript({
              event: 'stage.fast_track_complete',
              reason: fast.reason,
              changedFilesCount: diff.changedFilesCount,
              changedLines: diff.changedLines,
              routerWoken: true,
            })
            const updated = baseCtx.engine.report(ticket.id, { state: 'ready', summary })
            store.delete(KV.stages.state(ticket.id))
            const relay = reportRelay(updated, { state: 'ready', summary })
            if (relay) this.onRelay?.(relay)
            return { reported: true, summary }
          }
        }
        state.currentStage = capturedAction.nextStage
        store.set(KV.stages.state(ticket.id), state)
        baseCtx.appendTranscript({
          event: 'stage.bypass_dispatch',
          from: fromStage,
          to: capturedAction.nextStage,
          routerWoken: false,
        })
        continue
      }

      if (capturedAction.kind === 'rework') {
        const fromStage = state.currentStage
        state.currentStage = capturedAction.targetStage
        state.reworkCount = capturedAction.reworkCount
        state.lastReworkReason = capturedAction.reason
        state.lastFindings = capturedAction.findings
        store.set(KV.stages.state(ticket.id), state)
        baseCtx.appendTranscript({
          event: 'stage.rework_dispatch',
          from: fromStage,
          to: capturedAction.targetStage,
          reworkCount: capturedAction.reworkCount,
          findingsCount: capturedAction.findings.length,
          routerWoken: false,
        })
        continue
      }

      if (capturedAction.kind === 'complete') {
        this.hubGuard?.release(ticket.id)
        if (capturedAction.prNumber) {
          baseCtx.engine.bindThread(ticket.id, { source: 'github', id: String(capturedAction.prNumber) }, true)
        }
        const updated = baseCtx.engine.report(ticket.id, {
          state: 'ready',
          summary: capturedAction.summary,
        })
        store.delete(KV.stages.state(ticket.id))
        const relay = reportRelay(updated, { state: 'ready', summary: capturedAction.summary })
        if (relay) this.onRelay?.(relay)
        return { reported: true, summary: capturedAction.summary }
      }

      if (capturedAction.kind === 'human') {
        const originTrig = store.triggers.get(currentTicket.origin.triggerId)
        const askedBy = originTrig?.human && originTrig.channel ? originTrig.id : undefined
        const updated = baseCtx.engine.report(ticket.id, {
          state: 'waiting',
          summary: capturedAction.reason,
          question: capturedAction.actionRequired,
          ...(askedBy ? { askedBy } : {}),
        })
        const relay = reportRelay(updated, {
          state: 'waiting',
          summary: capturedAction.reason,
          question: capturedAction.actionRequired,
        })
        if (relay) this.onRelay?.(relay)
        this.onAttention?.(updated, capturedAction.actionRequired)
        return { reported: true, summary: capturedAction.reason }
      }

      if (capturedAction.kind === 'fail') {
        this.hubGuard?.release(ticket.id)
        const updated = baseCtx.engine.report(ticket.id, {
          state: 'failed',
          summary: capturedAction.summary,
        })
        store.delete(KV.stages.state(ticket.id))
        const relay = reportRelay(updated, { state: 'failed', summary: capturedAction.summary })
        if (relay) this.onRelay?.(relay)
        return { reported: true, summary: capturedAction.summary }
      }
    }

    const fallbackMsg = `Exceeded maximum stage transitions (${MAX_PIPELINE_HOPS}) on ticket ${ticket.id}`
    const updated = baseCtx.engine.report(ticket.id, { state: 'failed', summary: fallbackMsg })
    store.delete(KV.stages.state(ticket.id))
    const relay = reportRelay(updated, { state: 'failed', summary: fallbackMsg })
    if (relay) this.onRelay?.(relay)
    return { reported: true, summary: fallbackMsg }
  }

  private composeStagePrompt(
    initialPrompt: string,
    title: string,
    mandateScope: string,
    directory: string,
    spec: StageNodeSpec,
    state: TicketStageState,
    hop: number,
    sanshengBrief = '',
  ): string {
    const gateBlock = buildGateInstructionBlock(spec)
    if (hop === 0 && state.reworkCount === 0 && (spec.id === 'single' || spec.id === 'implement')) {
      return [initialPrompt, sanshengBrief, gateBlock].filter(Boolean).join('\n\n')
    }

    if (spec.id === 'implement' && state.reworkCount > 0) {
      return [
        `[Upstream Rework Cycle ${state.reworkCount}/${state.maxReworks}]`,
        `Ticket Title: ${title}`,
        `Mandate Scope: ${mandateScope}`,
        `Workspace Directory: ${directory}`,
        `Upstream Review/Verify Rejection Reason:\n${state.lastReworkReason ?? 'Defects detected'}`,
        `Structured Findings to Fix:\n${formatFindingsBlock(state.lastFindings ?? [])}`,
        gateBlock,
      ].join('\n\n')
    }

    const zfsHints = state.zhifangsiHints
    const zfsBlock: string[] = []
    if (zfsHints) {
      if (spec.id === 'review') {
        if (zfsHints.touchedTopHubs.length > 0) {
          zfsBlock.push(`[Zhifangsi High-Coupling Hubs Touched]\nReview these Top PageRank hub files carefully for blast radius:\n${zfsHints.touchedTopHubs.map(h => `- ${h}`).join('\n')}`)
        }
        if (zfsHints.warningLines.length > 0) {
          zfsBlock.push(`[Zhifangsi Advisory Warnings / Draft Rules]\n${zfsHints.warningLines.map(w => `- ${w}`).join('\n')}`)
        }
      }
      if (spec.id === 'verify' && zfsHints.affectedWorkflows.length > 0) {
        zfsBlock.push(`[Zhifangsi Recommended Regression Workflows]\nPrioritize verifying tests covering these affected workflows:\n${zfsHints.affectedWorkflows.map(w => `- ${w}`).join('\n')}`)
      }
    }

    return [
      `[Deterministic Stage Transition -> ${spec.label} (${spec.id})]`,
      `Ticket Title: ${title}`,
      `Mandate Scope: ${mandateScope}`,
      `Workspace Directory: ${directory}`,
      state.lastImplementSummary ? `Upstream Implementation Summary:\n${state.lastImplementSummary}` : '',
      ...zfsBlock,
      gateBlock,
    ].filter(Boolean).join('\n\n')
  }
}
