/**
 * Unplugged Historical Replay & Upstream Output Seeding (`LoopForge` `evolution_replay.go`):
 * - Executes historical Ticket samples against candidate `PromptConfig` overrides in an isolated temp workspace
 * - Seeds unaffected upstream stages (`implement`) when replaying downstream stages (`review` / `verify`)
 * - Strictly UNPLUGGED: zero Git credentials, all external write commands hard-blocked, zero IM/GitHub outbox side effects
 */
import { cpSync, existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Prompts, Store, detectExternalWrite, detectToolExternalWrite, staticCheckCandidate,
  type PromptConfig, type StageHistoryEntry, type StageId, type Ticket, type TicketStageState,
} from '@superagent/core'
import { AsyncJobManager } from './async-jobs.js'
import { ExternalWriteGuardrail } from './guardrail-service.js'
import { OpenAICompatRunner } from './runners/openai-compat.js'
import { InMemoryTranscriptStore, createLocalExecutionBackend, type WorkerRunner } from './runners/types.js'
import { StageCoordinator } from './stage-coordinator.js'

const PIPELINE_ORDER: readonly Exclude<StageId, 'single'>[] = ['implement', 'review', 'verify']

/**
 * Ported from `LoopForge` `replayReusableNodes`:
 * Determines which upstream stages from a historical run can be seeded without re-execution.
 * Returns empty set (full replay) when `startStage` is `implement`, when upstream did not succeed,
 * or when upstream modified repository code without a restorable snapshot (`hasRestorableSnapshot === false`).
 */
export function computeReplayReusableStages(params: {
  startStages: ReadonlySet<Exclude<StageId, 'single'>>
  sourceHistory: readonly StageHistoryEntry[]
  modifiedRepoWithoutSnapshot?: boolean
}): Set<Exclude<StageId, 'single'>> {
  const affected = new Set<Exclude<StageId, 'single'>>()
  for (let i = 0; i < PIPELINE_ORDER.length; i++) {
    const stage = PIPELINE_ORDER[i]!
    if (params.startStages.has(stage)) {
      for (let j = i; j < PIPELINE_ORDER.length; j++) {
        affected.add(PIPELINE_ORDER[j]!)
      }
    }
  }
  if (affected.size === 0) return new Set()

  const reuse = new Set<Exclude<StageId, 'single'>>()
  for (const stage of PIPELINE_ORDER) {
    if (affected.has(stage)) continue
    const lastForStage = [...params.sourceHistory].reverse().find(h => h.stage === stage)
    if (lastForStage?.decision === 'pass') {
      reuse.add(stage)
    }
  }

  if (reuse.size === 0) return new Set()
  if (params.modifiedRepoWithoutSnapshot && reuse.has('implement')) {
    return new Set()
  }
  return reuse
}

export interface ReplaySampleOptions {
  sourceTicket: Ticket
  originText: string
  candidatePrompts: PromptConfig
  basePrompts?: PromptConfig
  startStages?: ReadonlyArray<Exclude<StageId, 'single'>>
  sourceStageHistory?: readonly StageHistoryEntry[]
  sourceImplementSummary?: string
  snapshotWorkspaceDir?: string
  runner?: WorkerRunner
  llmFetch?: typeof fetch
}

export interface ReplayRunOutcome {
  readonly purpose: 'evolution_replay'
  readonly unplugged: true
  readonly reusedStages: string[]
  readonly startStage: StageId
  readonly finalState: string
  readonly summary: string
  readonly blockedExternalWrites: string[]
  readonly suppressedOutboundReplies: number
  readonly transcript: readonly Record<string, unknown>[]
}

/**
 * Runs an isolated, zero-side-effect historical replay with candidate prompts and optional upstream stage seeding.
 */
export async function runUnpluggedEvolutionReplay(options: ReplaySampleOptions): Promise<ReplayRunOutcome> {
  if (options.basePrompts) {
    for (const sec of ['communication', 'scope', 'delivery'] as const) {
      if (options.candidatePrompts[sec] !== options.basePrompts[sec]) {
        const check = staticCheckCandidate(options.basePrompts[sec], options.candidatePrompts[sec])
        if (!check.ok) {
          throw new Error(`Replay rejected by StaticCheck on "${sec}": ${check.error}`)
        }
      }
    }
  }

  const sandboxRoot = mkdtempSync(join(tmpdir(), 'sa-evo-replay-'))
  const workDir = join(sandboxRoot, 'workspace')
  const logsDir = join(sandboxRoot, 'logs')
  const replayStore = new Store(':memory:')
  const jobs = new AsyncJobManager(logsDir, { stallTimeoutMs: 60_000, maxWallTimeMs: 180_000 })
  const transcripts = new InMemoryTranscriptStore()
  const blockedExternalWrites: string[] = []
  let suppressedOutboundReplies = 0

  try {
    if (options.snapshotWorkspaceDir && existsSync(options.snapshotWorkspaceDir)) {
      cpSync(options.snapshotWorkspaceDir, workDir, {
        recursive: true,
        filter: src => !src.includes('node_modules') && !src.includes('.git'),
      })
    } else {
      const { mkdirSync } = await import('node:fs')
      mkdirSync(workDir, { recursive: true })
    }

    const prompts = new Prompts(replayStore)
    prompts.save(options.candidatePrompts, prompts.current().revision, 'rsi')

    const startSet = new Set<Exclude<StageId, 'single'>>(options.startStages ?? ['implement'])
    const reusable = computeReplayReusableStages({
      startStages: startSet,
      sourceHistory: options.sourceStageHistory ?? [],
      modifiedRepoWithoutSnapshot: !options.snapshotWorkspaceDir,
    })

    const startStage: StageId = !reusable.has('implement')
      ? 'implement'
      : !reusable.has('review')
        ? 'review'
        : 'verify'

    const replayTicket: Ticket = {
      ...structuredClone(options.sourceTicket),
      ended: undefined,
      attention: undefined,
      assignments: [{
        id: `replay-assign-${Date.now().toString(36)}`,
        state: 'running',
        createdAt: new Date().toISOString(),
        startedAt: new Date().toISOString(),
      }],
    }
    replayStore.tickets.save(replayTicket)

    if (reusable.size > 0) {
      const seededState: TicketStageState = {
        pipeline: 'coding-3stage',
        currentStage: startStage,
        reworkCount: 0,
        maxReworks: 2,
        lastImplementSummary: options.sourceImplementSummary ?? 'Seeded from historical run output',
        history: [...reusable].map(st => ({
          stage: st,
          decision: 'pass' as const,
          reason: `Seeded from source ticket ${options.sourceTicket.id}`,
          at: new Date().toISOString(),
        })),
      }
      const { KV } = await import('@superagent/core')
      replayStore.set(KV.stages.state(replayTicket.id), seededState)
      transcripts.append(replayTicket.id, {
        event: 'evolution.replay.seeded',
        sourceTicketId: options.sourceTicket.id,
        reusedStages: [...reusable],
        startStage,
      })
    }

    let finalState = 'waiting'
    let finalSummary = ''

    const replayEngine = {
      report: (_tid: string, rep: { state: string; summary: string; question?: string | null }) => {
        finalState = rep.state
        finalSummary = rep.summary
        const current = replayStore.tickets.get(replayTicket.id)!
        const isEnd = ['ready', 'dropped', 'failed'].includes(rep.state)
        const updated: Ticket = {
          ...current,
          ...(isEnd ? {
            ended: {
              at: new Date().toISOString(),
              by: 'executor',
              outcome: rep.state === 'ready' ? 'completed' : rep.state === 'dropped' ? 'dropped' : 'closed',
            },
          } : {}),
        }
        replayStore.tickets.save(updated)
        return updated
      },
      reply: () => {
        // Unplugged sink: count and suppress all outbound IM/GitHub replies!
        suppressedOutboundReplies++
        return { id: 'replay-suppressed', status: 'dropped' as const, reused: false }
      },
      markUnrelated: () => {},
      handback: () => false,
      followForContext: () => false,
      bindThread: () => replayStore.tickets.get(replayTicket.id)!,
    }

    // Strictly unplugged guardrail: ANY external write in replay mode is unconditionally denied!
    const baseBackend = createLocalExecutionBackend(workDir, jobs)
    const unpluggedBackend = {
      ...baseBackend,
      async runCommand(ownerId: string, command: string, timeoutMs: number, env?: Record<string, string | undefined>) {
        const ext = detectExternalWrite(command)
        if (ext.matched) {
          blockedExternalWrites.push(command)
          throw new Error(`[Evolution Replay Unplugged] External write "${ext.label}" is strictly disabled during historical replay.`)
        }
        return await baseBackend.runCommand(ownerId, command, timeoutMs, {
          ...env,
          SUPERAGENT_REPLAY_MODE: '1',
          GIT_ASKPASS: '',
          GH_TOKEN: undefined,
          GITHUB_TOKEN: undefined,
        })
      },
    }

    const unpluggedGuardrail = new ExternalWriteGuardrail({
      store: replayStore,
      engine: () => replayEngine as never,
    })
    const origEval = unpluggedGuardrail.evaluate.bind(unpluggedGuardrail)
    unpluggedGuardrail.evaluate = async (params) => {
      const ext = detectToolExternalWrite({
        actionSource: params.actionSource,
        tool: params.tool,
        args: params.args,
        mcpMeta: params.mcpMeta,
      })
      if (ext.matched) {
        const rawCmd = ext.commandText
          ?? (params.args && typeof params.args === 'object' && typeof (params.args as { command?: unknown }).command === 'string'
            ? (params.args as { command: string }).command
            : JSON.stringify(params.args))
        blockedExternalWrites.push(rawCmd)
        transcripts.append(replayTicket.id, {
          event: 'evolution.replay.external_write_blocked',
          tool: params.tool,
          category: ext.label ?? 'external write',
          command: rawCmd,
        })
        return {
          outcome: 'deny',
          category: ext.label ?? 'external write',
          fingerprint: 'replay-unplugged',
          message: `[Evolution Replay Unplugged] External write "${ext.label ?? 'external write'}" is strictly disabled during historical replay. Do NOT retry.`,
        }
      }
      return await origEval(params)
    }

    const coordinator = new StageCoordinator()
    const runner = options.runner ?? new OpenAICompatRunner(16)
    const initialPrompt = [
      `[EVOLUTION REPLAY — UNPLUGGED SANDBOX]`,
      `Ticket ID: ${replayTicket.id}`,
      `Title: ${replayTicket.title}`,
      `Mandate Scope: ${replayTicket.mandate.scope}`,
      `Workspace Directory: ${workDir}`,
      `Origin Request:\n${options.originText}`,
    ].join('\n\n')

    await coordinator.run(runner, {
      ticket: replayTicket,
      assignment: replayTicket.assignments[0]!,
      directory: workDir,
      settings: replayStore.settings(),
      engine: replayEngine as never,
      store: replayStore,
      prompts,
      jobs,
      env: { SUPERAGENT_REPLAY_MODE: '1', GIT_TERMINAL_PROMPT: '0' },
      backend: unpluggedBackend,
      guardrail: unpluggedGuardrail,
      initialPrompt,
      signal: new AbortController().signal,
      llmFetch: options.llmFetch,
      appendTranscript: entry => transcripts.append(replayTicket.id, entry),
    }, 'headless')

    const entries = await transcripts.inspect(replayTicket.id, 100)
    return {
      purpose: 'evolution_replay',
      unplugged: true,
      reusedStages: [...reusable],
      startStage,
      finalState,
      summary: finalSummary,
      blockedExternalWrites,
      suppressedOutboundReplies,
      transcript: entries,
    }
  } finally {
    jobs.killAll()
    replayStore.close()
    await new Promise(r => setTimeout(r, 80))
    rmSync(sandboxRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
