/** Built-in pure-Node OpenAI-compatible Full-Duplex Async ReAct runner supporting local & BYOM backends and complete Worker tools. */
import {
  PromptCanaryManager, SINGLE_STAGE_SPEC, applyGateDecision, applyPlatformQueryFilters,
  buildMissingGateRetryPrompt, composePrompt, detectToolExternalWrite, extractPlatformQueryParams,
  fitStructuredToolResult, readResolvedSkillFile, readResource, resolveCustomizations,
  type ResolvedWorkspaceCustomizations, type RoleModel,
} from '@superagent/core'
import { ExternalMcpHub } from '../mcp-client.js'
import { createLocalExecutionBackend, type LiveWorkerEvent, type WorkerExecutionBackend, type WorkerRunContext, type WorkerRunner } from './types.js'

interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null
  tool_call_id?: string
  tool_calls?: { id: string; type: 'function'; function: { name: string; arguments: string } }[]
}

const TOOL_DEFS = [
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read a file inside the ticket workspace directory.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, startLine: { type: 'number' }, endLine: { type: 'number' } }, required: ['path'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file inside the ticket workspace directory.',
      parameters: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace exact target text inside a file in the ticket workspace directory.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string' }, target: { type: 'string' }, replacement: { type: 'string' } },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_files',
      description: 'List files in a directory inside the ticket workspace.',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  },
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Run a shell command in the ticket workspace; moves to background job automatically after 5 seconds.',
      parameters: { type: 'object', properties: { command: { type: 'string' }, timeoutMs: { type: 'number' } }, required: ['command'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'job_output',
      description: 'Inspect status and log tail of a background job, paginate spilled command logs (offset/limit), or list all jobs owned by this ticket.',
      parameters: {
        type: 'object',
        properties: {
          job_id: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'job_kill',
      description: 'Terminate a running background job by ID.',
      parameters: { type: 'object', properties: { job_id: { type: 'string' } }, required: ['job_id'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'superagent_read',
      description: 'Read paginated Chain-of-Recall resources (ticket/<id>, ticket/<id>/jobs, job/<id>, trigger/<id>, thread/<key>, yongle/search:<query>, yongle/<level>/<id>) scoped to this ticket. Supports optional fields/ids projection.',
      parameters: {
        type: 'object',
        properties: {
          resource: { type: 'string' },
          offset: { type: 'number' },
          limit: { type: 'number' },
          fields: { type: 'string' },
          ids: { type: 'string' },
        },
        required: ['resource'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'superagent_worker_ack',
      description: 'Acknowledge a human trigger before doing work.',
      parameters: { type: 'object', properties: { trigger_id: { type: 'string' }, text: { type: 'string' } }, required: ['trigger_id', 'text'] },
    },
  },
  {
    type: 'function',
    function: {
      name: 'submit_gate_result',
      description: 'Submit the mandatory structured terminal gate decision for the current Worker stage: pass, rework (with concrete findings for upstream stage), human (requires actionRequired), or fail (unrecoverable environment error).',
      parameters: {
        type: 'object',
        properties: {
          decision: { type: 'string', enum: ['pass', 'rework', 'human', 'fail'] },
          reason: { type: 'string', description: 'Factual evidence explaining this terminal decision.' },
          summary: { type: 'string', description: 'Optional concise delivery summary.' },
          actionRequired: { type: 'string', description: 'Required when decision="human": state one clear question for the user.' },
          findings: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                title: { type: 'string' },
                severity: { type: 'string' },
                file: { type: 'string' },
                evidence: { type: 'string' },
              },
              required: ['title'],
            },
          },
          prNumber: { type: 'number' },
        },
        required: ['decision', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'superagent_worker_report',
      description: 'Report progress, waiting, ready, blocked, failed, or dropped status for this ticket.',
      parameters: {
        type: 'object',
        properties: {
          state: { type: 'string', enum: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'] },
          summary: { type: 'string' },
          human_action: { type: 'string' },
          question_for_trigger_id: { type: 'string' },
          reply_to_trigger_id: { type: 'string' },
          pr_number: { type: 'number' },
        },
        required: ['state', 'summary'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'superagent_worker_handback',
      description: 'Hand back an out-of-scope human follow-up trigger to the Router for fresh assessment.',
      parameters: {
        type: 'object',
        properties: { trigger_id: { type: 'string' }, reason: { type: 'string' } },
        required: ['trigger_id', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'superagent_thread_unrelated',
      description: 'Detach an unrelated subscribed thread from this ticket.',
      parameters: {
        type: 'object',
        properties: { thread: { type: 'string' }, reason: { type: 'string' } },
        required: ['thread', 'reason'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'superagent_thread_follow',
      description: 'Follow a related thread (<source>:<id>) for read-only context.',
      parameters: {
        type: 'object',
        properties: { thread: { type: 'string' } },
        required: ['thread'],
      },
    },
  },
]

const ACTIVATE_SKILL_TOOL_DEF = {
  type: 'function',
  function: {
    name: 'activate_skill',
    description: 'Load full instructions or an auxiliary file from an available global or project SKILL.md on demand.',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill name from the catalog' },
        subpath: { type: 'string', description: 'Optional relative file inside the skill directory (defaults to SKILL.md)' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
      required: ['name'],
    },
  },
}

const MCP_LIST_TOOLS_DEF = {
  type: 'function',
  function: {
    name: 'mcp_list_tools',
    description: 'List configured external MCP servers, or lazily connect to one server to inspect its tools and input schemas.',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'External MCP server name (omit to list available servers)' },
        tool: { type: 'string', description: 'Optional tool name to fetch full inputSchema' },
      },
    },
  },
}

const MCP_CALL_TOOL_DEF = {
  type: 'function',
  function: {
    name: 'mcp_call_tool',
    description: 'Invoke a tool on a configured external MCP server (subject to read-only stage constraints and ExternalWriteGuardrail).',
    parameters: {
      type: 'object',
      properties: {
        server: { type: 'string', description: 'External MCP server name' },
        tool: { type: 'string', description: 'Tool name on that MCP server' },
        arguments: { type: 'object', description: 'JSON arguments for the external MCP tool' },
      },
      required: ['server', 'tool'],
    },
  },
}

function argsStateIsTerminal(rawArgs: string): boolean {
  try {
    const parsed = JSON.parse(rawArgs || '{}') as { state?: unknown }
    return typeof parsed.state === 'string' && ['ready', 'dropped', 'blocked', 'failed'].includes(parsed.state)
  } catch {
    return false
  }
}

function formatEventsForPrompt(
  events: LiveWorkerEvent[],
  lookupHint?: (errorText: string) => string | undefined,
): string {
  return events.map(evt => {
    if (evt.kind === 'job-completed') {
      const node = evt.nodeId ? ` on BYOM node ${evt.nodeId}` : ''
      const isFailed = evt.status === 'failed' || (typeof evt.exitCode === 'number' && evt.exitCode !== 0)
      const hintLine = isFailed && lookupHint ? lookupHint(`${evt.command}\n${evt.outputTail}`) : undefined
      return `[Async Job Completed${node}] job_id=${evt.jobId} status=${evt.status} exitCode=${evt.exitCode ?? 'null'} command=${JSON.stringify(evt.command)}\nRecall full log: superagent_read("job/${evt.jobId}")\nOutput tail:\n${evt.outputTail || '(empty)'}${hintLine ? `\n${hintLine}` : ''}`
    }
    return `[Live Ticket Input] id=${evt.inputId}\n${evt.summary}`
  }).join('\n\n---\n\n')
}

export class OpenAICompatRunner implements WorkerRunner {
  readonly kind = 'openai-compat' as const

  constructor(
    private readonly maxTurns = 32,
    private readonly backgroundPollSliceMs = 60_000,
    private readonly llmRequestTimeoutMsOverride?: number,
  ) {}

  private resolveEndpoint(modelCfg: RoleModel | null, hasCustomFetch: boolean): { url: string; apiKey: string; model: string } {
    const baseUrl = modelCfg?.baseUrl || process.env.SUPERAGENT_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
    const apiKey = (modelCfg?.apiKeyEnv ? process.env[modelCfg.apiKeyEnv] : undefined)
      || process.env.SUPERAGENT_LLM_API_KEY
      || process.env.DEEPSEEK_API_KEY
      || process.env.OPENAI_API_KEY
      || (hasCustomFetch ? 'test-key' : '')
    if (!apiKey) throw new Error('No API key configured for openai-compat headless runner')
    const model = modelCfg?.model || process.env.SUPERAGENT_LLM_MODEL || 'deepseek-chat'
    return { url: `${baseUrl.replace(/\/+$/, '')}/chat/completions`, apiKey, model }
  }

  private injectEvents(
    ctx: WorkerRunContext,
    messages: ChatMessage[],
    events: LiveWorkerEvent[],
    lookupHint?: (errorText: string) => string | undefined,
  ): boolean {
    if (!events.length) return false
    const inputIds = events.flatMap(e => e.kind === 'ticket-input' ? [e.inputId] : [])
    if (inputIds.length) ctx.markInputsRead?.(inputIds)
    const content = formatEventsForPrompt(events, lookupHint)
    messages.push({ role: 'user', content })
    ctx.appendTranscript({
      role: 'system',
      event: 'worker.live_events_injected',
      count: events.length,
      kinds: events.map(e => e.kind),
      inputIds,
    })
    return true
  }

  async run(ctx: WorkerRunContext): Promise<{ reported: boolean; summary?: string }> {
    const fetchImpl = ctx.llmFetch ?? fetch
    const { url, apiKey, model } = this.resolveEndpoint(ctx.settings.executor.model, !!ctx.llmFetch)
    const backend: WorkerExecutionBackend = ctx.backend ?? createLocalExecutionBackend(ctx.directory, ctx.jobs)
    const promptCfg = new PromptCanaryManager(ctx.store, ctx.prompts).resolveForTicket(ctx.ticket.id)
    const customizations = ctx.customizations ?? resolveCustomizations({
      workspaceDir: ctx.ticket.execution?.workspaceDir ?? ctx.directory,
      worktreeDir: ctx.directory,
      settings: ctx.settings,
      promptConfig: promptCfg,
    })
    const ownsLocalHub = !ctx.mcpHub && !backend.mcpListTools && customizations.mcpServers.length > 0
    const mcpHub = ctx.mcpHub ?? (ownsLocalHub ? new ExternalMcpHub(customizations.mcpServers, ctx.directory) : undefined)
    const eagerBindings = new Map<string, { server: string; tool: string }>()
    const seenErrorHints = new Set<string>()
    const lookupDedupErrorHint = (errorText: string): string | undefined => {
      // @biz BIZ-20261205-01 [RULE-04]: 纯本地 FTS 毫秒级单次去重提示，同一 Ticket 同条目绝不重复注入
      if (!ctx.errorHintLookup || !errorText.trim()) return undefined
      try {
        const hit = ctx.errorHintLookup(errorText, ctx.ticket.id, ctx.ticket.execution?.workspaceDir ?? ctx.directory)
        if (!hit || !hit.entryId || !hit.hint || seenErrorHints.has(hit.entryId)) return undefined
        seenErrorHints.add(hit.entryId)
        return hit.hint
      } catch {
        return undefined
      }
    }

    const systemPrompt = composePrompt('worker', promptCfg, ctx.settings, {
      SUPERAGENT_TICKET_ID: ctx.ticket.id,
      SUPERAGENT_DIRECTORY: ctx.directory,
      ...(backend.nodeId ? { SUPERAGENT_BYOM_NODE: backend.nodeId } : {}),
    })

    const messages: ChatMessage[] = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: ctx.initialPrompt },
    ]

    let reported = false
    let terminalReport = false
    let retriedMissingGate = false
    let lastSummary = ''
    const isSubStageReadOnly = !!ctx.stageSpec?.readOnly
    const hasSubscribedThreads = (ctx.ticket.channels?.length ?? 0) > 0
      || (((ctx.ticket as unknown as { threads?: unknown[] }).threads?.length ?? 0) > 0)
    const baseTools = TOOL_DEFS.filter(t => {
      const name = t.function.name
      if (isSubStageReadOnly) {
        // Independent review/verify stages never edit files, send human acks, or mutate thread subscriptions
        return name !== 'write_file'
          && name !== 'edit_file'
          && name !== 'superagent_worker_ack'
          && name !== 'superagent_worker_handback'
          && name !== 'superagent_thread_unrelated'
          && name !== 'superagent_thread_follow'
      }
      if (ctx.forceReadOnlyTurn && (name === 'write_file' || name === 'edit_file')) {
        return false
      }
      if (!hasSubscribedThreads && (name === 'superagent_thread_unrelated' || name === 'superagent_thread_follow')) {
        return false
      }
      return true
    })
    const activeTools: Array<{ type: string; function: { name: string; description: string; parameters: Record<string, unknown> } }> = [...baseTools]
    if (customizations.skills.length > 0) {
      activeTools.push(ACTIVATE_SKILL_TOOL_DEF)
    }
    if (customizations.mcpServers.length > 0 || backend.mcpListTools) {
      activeTools.push(MCP_LIST_TOOLS_DEF, MCP_CALL_TOOL_DEF)
      if (mcpHub) {
        const eagerDefs = await mcpHub.getEagerToolDefinitions()
        for (const item of eagerDefs) {
          const alias = `mcp__${item.server.replace(/[^a-zA-Z0-9_-]/g, '_')}__${item.tool.name.replace(/[^a-zA-Z0-9_-]/g, '_')}`
          if (eagerBindings.has(alias) || activeTools.some(t => t.function.name === alias)) continue
          eagerBindings.set(alias, { server: item.server, tool: item.tool.name })
          activeTools.push({
            type: 'function',
            function: {
              name: alias,
              description: `[MCP ${item.server}:${item.tool.name}] ${item.tool.description ?? ''}`.trim(),
              parameters: (item.tool.inputSchema ?? { type: 'object', properties: {} }) as never,
            },
          })
        }
      }
    }
    const waitDeadline = Date.now() + (ctx.backgroundWaitMs ?? ctx.settings.executor.backgroundWaitMs ?? 10 * 60_000)

    try {
      for (let step = 0; step < this.maxTurns; step++) {
        ctx.signal.throwIfAborted()
        this.injectEvents(ctx, messages, ctx.drainEvents?.() ?? [], lookupDedupErrorHint)

        const llmTimeoutMs = this.llmRequestTimeoutMsOverride
          ?? Math.max(5_000, (ctx.settings.executor.llmRequestTimeoutSeconds ?? 120) * 1000)
        const reqCtrl = new AbortController()
        const reqTimer = setTimeout(() => {
          reqCtrl.abort(new Error(`LLM request timed out after ${llmTimeoutMs}ms`))
        }, llmTimeoutMs)
        reqTimer.unref?.()
        const stepSignal = AbortSignal.any([ctx.signal, reqCtrl.signal])

        let data: {
          choices?: Array<{ message?: { content?: string | null; tool_calls?: ChatMessage['tool_calls'] } }>
        }
        try {
          const res = await fetchImpl(url, {
            method: 'POST',
            signal: stepSignal,
            headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
            body: JSON.stringify({ model, messages, tools: activeTools }),
          })
          if (!res.ok) {
            const errText = await res.text().catch(() => '')
            const err = new Error(`LLM HTTP ${res.status}: ${errText.slice(0, 300)}`) as Error & { status?: number }
            err.status = res.status
            throw err
          }
          data = await res.json() as typeof data
        } catch (error) {
          if (reqCtrl.signal.aborted && !ctx.signal.aborted) {
            const err = new Error(`LLM request timed out after ${llmTimeoutMs}ms`) as Error & { status?: number }
            err.status = 408
            ctx.appendTranscript({ step, event: 'worker.llm_timeout', timeoutMs: llmTimeoutMs })
            throw err
          }
          throw error
        } finally {
          clearTimeout(reqTimer)
        }
        const msg = data.choices?.[0]?.message
        if (!msg) break

        messages.push({ role: 'assistant', content: msg.content ?? null, ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}) })
        ctx.appendTranscript({ step, role: 'assistant', content: msg.content, toolCalls: msg.tool_calls?.map(t => t.function.name) })
        if (msg.content) lastSummary = msg.content

        if (msg.tool_calls?.length) {
          for (const call of msg.tool_calls) {
            const out = await this.execTool(
              ctx, backend, call.function.name, call.function.arguments,
              { customizations, mcpHub, eagerBindings, lookupErrorHint: lookupDedupErrorHint },
            )
            if (out && typeof out === 'object' && (out as { status?: unknown }).status === 'awaiting_confirmation') {
              reported = true
              terminalReport = true
            }
            if (call.function.name === 'submit_gate_result' && out && typeof out === 'object' && (out as { accepted?: unknown }).accepted === true) {
              reported = true
              terminalReport = true
            }
            if (call.function.name === 'superagent_worker_report' && !(out && typeof out === 'object' && 'error' in out)) {
              reported = true
              const latestTicket = ctx.store.tickets.get(ctx.ticket.id)
              const latestAssign = latestTicket?.assignments.find(a => a.id === ctx.assignment.id)
              const st = latestAssign?.report?.state
              if (latestTicket?.ended || argsStateIsTerminal(call.function.arguments) || (st && ['ready', 'dropped', 'blocked', 'failed'].includes(st))) {
                terminalReport = true
              }
            }
            const parsedCallArgs = (() => {
              try { return JSON.parse(call.function.arguments || '{}') as Record<string, unknown> } catch { return {} }
            })()
            const { fields, ids } = extractPlatformQueryParams(parsedCallArgs)
            const projectedOut = applyPlatformQueryFilters(out, { fields, ids })
            const fittedOut = fitStructuredToolResult(call.function.name, projectedOut)
            messages.push({ role: 'tool', tool_call_id: call.id, content: fittedOut.text })
          }

          if (terminalReport) break
          // Continue immediately to next step after tool calls
          continue
        }

        // No tool calls in this turn: check if live inputs arrived or background jobs are still running (full-duplex untilQuiet)
        if (terminalReport) break
        const arrivedNow = ctx.drainEvents?.() ?? []
        if (arrivedNow.length) {
          this.injectEvents(ctx, messages, arrivedNow, lookupDedupErrorHint)
          continue
        }

        if (ctx.waitForEvents && (await backend.hasRunningJobs(ctx.ticket.id))) {
          let woke = false
          let loggedAwait = false
          while (!ctx.signal.aborted) {
            const remainingWait = waitDeadline - Date.now()
            if (remainingWait <= 0) break
            if (!loggedAwait) {
              loggedAwait = true
              ctx.appendTranscript({ step, event: 'worker.awaiting_background_jobs', remainingWaitMs: remainingWait })
            }
            const sliceMs = Math.min(remainingWait, Math.max(10, this.backgroundPollSliceMs))
            const wokeEvents = await ctx.waitForEvents(sliceMs, ctx.signal)
            if (wokeEvents.length) {
              this.injectEvents(ctx, messages, wokeEvents, lookupDedupErrorHint)
              woke = true
              break
            }
            if (ctx.signal.aborted) break
            // Deterministic liveness check only — never inject synthetic prompts or burn idle LLM turns.
            if (!(await backend.hasRunningJobs(ctx.ticket.id))) {
              const lateEvents = ctx.drainEvents?.() ?? []
              if (lateEvents.length) {
                this.injectEvents(ctx, messages, lateEvents, lookupDedupErrorHint)
                woke = true
              }
              break
            }
          }
          if (woke) continue
        }

        // Missing-gate 1-turn retry nudge (LoopForge `appendSubmitGateInstruction(..., retry=true)`):
        // If the model exited with plain text and zero active background jobs without submitting a gate/report, retry once.
        if (!reported && !retriedMissingGate && step + 1 < this.maxTurns) {
          retriedMissingGate = true
          const nudge = buildMissingGateRetryPrompt(ctx.stageSpec ?? SINGLE_STAGE_SPEC)
          messages.push({ role: 'user', content: nudge })
          ctx.appendTranscript({ step, event: 'worker.missing_gate_retry', stage: ctx.stageSpec?.id ?? 'single' })
          continue
        }
        break
      }
    } finally {
      if (ownsLocalHub && mcpHub) {
        await mcpHub.close()
      }
    }

    return { reported, summary: lastSummary }
  }

  private async invokeExternalMcp(
    ctx: WorkerRunContext,
    backend: WorkerExecutionBackend,
    mcpHub: ExternalMcpHub | undefined,
    serverName: string,
    toolName: string,
    toolArgs: Record<string, unknown>,
  ): Promise<unknown> {
    if (!serverName || !toolName) {
      return { error: 'Both server and tool are required for mcp_call_tool' }
    }
    const mcpMeta = mcpHub
      ? await mcpHub.getToolMeta(serverName, toolName)
      : { server: serverName, tool: toolName, serverTrust: 'default' as const }

    if (ctx.stageSpec?.readOnly || ctx.forceReadOnlyTurn) {
      const extWrite = detectToolExternalWrite({
        actionSource: 'external-mcp',
        tool: `${serverName}:${toolName}`,
        args: toolArgs,
        mcpMeta,
      })
      if (extWrite.matched) {
        return {
          error: `External MCP tool "${serverName}:${toolName}" is disabled in read-only mode (${ctx.forceReadOnlyTurn ? 'speaker is read-only' : `read-only stage "${ctx.stageSpec?.id}"`}).`,
        }
      }
    }

    if (ctx.guardrail) {
      const decision = await ctx.guardrail.evaluate({
        ownerId: ctx.ticket.id,
        tool: `${serverName}:${toolName}`,
        args: toolArgs,
        actionSource: 'external-mcp',
        mcpMeta,
      })
      if (decision.outcome === 'confirm') {
        return {
          blocked: true,
          status: 'awaiting_confirmation',
          category: decision.category,
          fingerprint: decision.fingerprint,
          message: decision.message,
        }
      }
      if (decision.outcome === 'deny') {
        return {
          blocked: true,
          status: 'denied',
          category: decision.category,
          fingerprint: decision.fingerprint,
          retryForbidden: true,
          error: decision.message,
        }
      }
    }

    const result = backend.mcpCallTool
      ? await backend.mcpCallTool(serverName, toolName, toolArgs)
      : mcpHub
        ? await mcpHub.callTool(serverName, toolName, toolArgs)
        : { error: 'No external MCP hub or backend available' }
    ctx.appendTranscript({ event: 'worker.external_mcp_call', server: serverName, tool: toolName })
    return result
  }

  private async execTool(
    ctx: WorkerRunContext,
    backend: WorkerExecutionBackend,
    name: string,
    rawArgs: string,
    ext: {
      customizations: ResolvedWorkspaceCustomizations
      mcpHub?: ExternalMcpHub
      eagerBindings: Map<string, { server: string; tool: string }>
      lookupErrorHint?: (errorText: string) => string | undefined
    },
  ): Promise<unknown> {
    try {
      const args = JSON.parse(rawArgs || '{}') as Record<string, unknown>
      if ((ctx.stageSpec?.readOnly || ctx.forceReadOnlyTurn) && (name === 'write_file' || name === 'edit_file')) {
        return {
          error: `Tool "${name}" is disabled (${ctx.forceReadOnlyTurn ? 'speaker is read-only' : `read-only stage "${ctx.stageSpec?.id}"`}).`,
        }
      }
      if (name === 'read_file') {
        return await backend.readFile(
          String(args.path),
          typeof args.startLine === 'number' ? args.startLine : undefined,
          typeof args.endLine === 'number' ? args.endLine : undefined,
        )
      }
      if (name === 'write_file') {
        return await backend.writeFile(String(args.path), String(args.content ?? ''))
      }
      if (name === 'edit_file') {
        return await backend.editFile(String(args.path), String(args.target ?? ''), String(args.replacement ?? ''))
      }
      if (name === 'list_files') {
        return await backend.listFiles(String(args.path ?? '.'))
      }
      if (name === 'run_command') {
        const commandStr = String(args.command ?? '')
        if (ctx.guardrail) {
          const decision = await ctx.guardrail.evaluate({
            ownerId: ctx.ticket.id,
            tool: 'run_command',
            args: { command: commandStr },
            actionSource: 'command',
          })
          if (decision.outcome === 'confirm') {
            return {
              blocked: true,
              status: 'awaiting_confirmation',
              category: decision.category,
              fingerprint: decision.fingerprint,
              message: decision.message,
            }
          }
          if (decision.outcome === 'deny') {
            return {
              blocked: true,
              status: 'denied',
              category: decision.category,
              fingerprint: decision.fingerprint,
              retryForbidden: true,
              error: decision.message,
            }
          }
        }
        const timeoutMs = typeof args.timeoutMs === 'number' ? Math.min(Math.max(100, args.timeoutMs), 5000) : 5000
        const cmdRes = await backend.runCommand(ctx.ticket.id, commandStr, timeoutMs, ctx.env)
        if (cmdRes.completed && typeof cmdRes.exitCode === 'number' && cmdRes.exitCode !== 0) {
          const hint = ext.lookupErrorHint?.(`${commandStr}\n${cmdRes.stderr || cmdRes.stdout || ''}`)
          if (hint) {
            return {
              ...cmdRes,
              stderr: `${cmdRes.stderr || ''}${cmdRes.stderr ? '\n' : ''}${hint}`,
              yongleHint: hint,
            }
          }
        }
        return cmdRes
      }
      if (name === 'job_output') {
        const offset = typeof args.offset === 'number' ? args.offset : undefined
        const limit = typeof args.limit === 'number' ? args.limit : undefined
        return await backend.jobOutput(args.job_id ? String(args.job_id) : undefined, ctx.ticket.id, offset, limit)
      }
      if (name === 'job_kill') {
        return await backend.jobKill(String(args.job_id))
      }
      if (name === 'superagent_read') {
        const resource = String(args.resource)
        const offset = typeof args.offset === 'number' ? args.offset : 0
        const limit = typeof args.limit === 'number' ? args.limit : undefined
        if (resource.startsWith('job/') && backend.kind === 'byom') {
          return await backend.jobOutput(resource.slice('job/'.length), ctx.ticket.id, offset, limit ?? 4000)
        }
        return await readResource(
          {
            store: ctx.store,
            prompts: ctx.prompts,
            jobs: ctx.jobs,
            knowledge: ctx.knowledge,
            customizations: () => ext.customizations,
          },
          resource,
          offset,
          limit,
          ctx.ticket.id,
        )
      }
      if (name === 'activate_skill') {
        const skillName = String(args.name ?? '').trim()
        const found = ext.customizations.skills.find(s => s.name === skillName)
        if (!found) return { error: `Unknown skill: ${skillName}` }
        return readResolvedSkillFile(
          found,
          typeof args.subpath === 'string' ? args.subpath : undefined,
          typeof args.offset === 'number' ? args.offset : 0,
          typeof args.limit === 'number' ? args.limit : 4000,
        )
      }
      if (name === 'mcp_list_tools') {
        const serverName = typeof args.server === 'string' && args.server.trim() ? args.server.trim() : undefined
        const toolName = typeof args.tool === 'string' && args.tool.trim() ? args.tool.trim() : undefined
        if (backend.mcpListTools) return await backend.mcpListTools(serverName, toolName)
        if (!ext.mcpHub) return { servers: [] }
        return await ext.mcpHub.listTools(serverName, toolName)
      }
      if (name === 'mcp_call_tool') {
        const serverName = String(args.server ?? '').trim()
        const toolName = String(args.tool ?? '').trim()
        const toolArgs = (args.arguments && typeof args.arguments === 'object' && !Array.isArray(args.arguments)
          ? args.arguments
          : {}) as Record<string, unknown>
        return await this.invokeExternalMcp(ctx, backend, ext.mcpHub, serverName, toolName, toolArgs)
      }
      const eagerBinding = ext.eagerBindings.get(name)
      if (eagerBinding) {
        return await this.invokeExternalMcp(ctx, backend, ext.mcpHub, eagerBinding.server, eagerBinding.tool, args)
      }
      if (name === 'superagent_worker_ack') {
        return ctx.engine.reply({ purpose: 'acknowledgement', ticketId: ctx.ticket.id, triggerId: String(args.trigger_id), text: String(args.text) })
      }
      if (name === 'submit_gate_result') {
        if (ctx.submitGateResult) {
          return await ctx.submitGateResult(args)
        }
        const { parsed, action } = applyGateDecision(args, ctx.stageSpec ?? SINGLE_STAGE_SPEC, { reworkCount: 0, maxReworks: 0 })
        if (action.kind === 'complete') {
          if (action.prNumber) ctx.engine.bindThread(ctx.ticket.id, { source: 'github', id: String(action.prNumber) }, true)
          ctx.engine.report(ctx.ticket.id, { state: 'ready', summary: action.summary })
        } else if (action.kind === 'human') {
          ctx.engine.report(ctx.ticket.id, { state: 'waiting', summary: action.reason, question: action.actionRequired })
        } else if (action.kind === 'fail') {
          ctx.engine.report(ctx.ticket.id, { state: 'failed', summary: action.summary })
        }
        return { accepted: true, stage: ctx.stageSpec?.id ?? 'single', decision: parsed.decision, nextAction: action.kind }
      }
      if (name === 'superagent_worker_report') {
        if (typeof args.pr_number === 'number') {
          ctx.engine.bindThread(ctx.ticket.id, { source: 'github', id: String(args.pr_number) }, true)
        }
        const updated = ctx.engine.report(ctx.ticket.id, {
          state: args.state as never,
          summary: String(args.summary),
          ...(args.human_action !== undefined ? { question: args.human_action as string | null } : {}),
          ...(args.question_for_trigger_id ? { askedBy: String(args.question_for_trigger_id) } : {}),
          ...(args.reply_to_trigger_id ? { answers: String(args.reply_to_trigger_id) } : {}),
        })
        return { reported: true, state: updated.ended?.outcome ?? args.state }
      }
      if (name === 'superagent_worker_handback') {
        return {
          trigger_id: args.trigger_id,
          queued: ctx.engine.handback(ctx.ticket.id, String(args.trigger_id), String(args.reason)),
        }
      }
      if (name === 'superagent_thread_unrelated') {
        ctx.engine.markUnrelated(ctx.ticket.id, String(args.thread), String(args.reason))
        return { removed: true, thread: args.thread }
      }
      if (name === 'superagent_thread_follow') {
        const threadStr = String(args.thread)
        const at = threadStr.indexOf(':')
        if (at < 1 || at === threadStr.length - 1) throw new Error('thread must be <source>:<id>')
        return { followed: ctx.engine.followForContext(ctx.ticket.id, { source: threadStr.slice(0, at), id: threadStr.slice(at + 1) }) }
      }
      return { error: `Unknown tool: ${name}` }
    } catch (error) {
      return { error: error instanceof Error ? error.message : String(error) }
    }
  }
}
