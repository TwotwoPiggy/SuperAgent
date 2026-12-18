/** Token-cost & batch-efficiency benchmark aggregation across OpenAI/DeepSeek transcripts. */

export interface TokenUsageSample {
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
}

export interface TranscriptStepTelemetry extends TokenUsageSample {
  llmLatencyMs?: number
  toolExecMs?: number
  logicalOps?: number
  toolNames?: string[]
}

export interface TicketTranscriptInput {
  ticketId: string
  entries: ReadonlyArray<{
    role?: string
    content?: string
    toolName?: string
    meta?: Record<string, unknown>
    timestamp?: string
  }>
}

export interface BenchmarkReport {
  ticketCount: number
  totalTurns: number
  totalToolCalls: number
  totalLogicalOps: number
  packingRatio: number
  turnsPer10LogicalOps: number
  inputTokens: number
  cacheReadTokens: number
  outputTokens: number
  cacheHitRate: number
  totalEqTokens: number
  avgEqTokensPerTicket: number
  readonlySearchShellRatio: number
  duplicateEditFileRatio: number
  cacheMissReasons: {
    coldStart: number
    prefixChanged: number
    unknown: number
  }
  recommendations: string[]
}

const READONLY_SHELL_RE =
  /^(?:grep|egrep|fgrep|rg|find|cat|head|tail|ls|tree|wc|get-childitem|gci|select-string|sls|get-content|git\s+(?:status|diff|log|show|grep|ls-files|rev-parse))\b/i
const WRITE_REDIRECTION_RE = /(?:^|[^2&])>{1,2}(?!\s*(?:\/dev\/null|nul|\$null)\b)/i
const FIND_MUTATING_RE = /\s-(?:delete|exec|execdir|ok|okdir|fprint|fprint0|fprintf|fls)\b/
const SHELL_TOOL_RE = /^(?:run_command|execute_command|shell|bash|powershell)$/i
const SEARCH_TOOL_RE = /(?:^|_)(?:batch_search|quick_outline|grep|glob|find|search|grep_search|find_by_name)$/i
const EDIT_FILE_TOOL_RE = /(?:^|_)(?:edit_file|replace_file_content|multi_replace_file_content)$/i
const PACKABLE_TOOL_RE = /(?:^|[_:./-])(batch_search|quick_outline|apply_edits|run_checks)$/

function toFiniteNonNeg(val: unknown): number | undefined {
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : undefined
}

// @biz BIZ-20261208-01 [RULE-03]: 同时兼容 OpenAI prompt_tokens_details.cached_tokens 与 DeepSeek prompt_cache_hit_tokens
export function extractUsageFromOpenAIResponse(usage: unknown): TokenUsageSample | undefined {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined
  const u = usage as Record<string, unknown>

  const directPrompt = toFiniteNonNeg(u.prompt_tokens) ?? toFiniteNonNeg(u.input_tokens) ?? toFiniteNonNeg(u.inputTokens)
  const hitTokens = toFiniteNonNeg(u.prompt_cache_hit_tokens)
  const missTokens = toFiniteNonNeg(u.prompt_cache_miss_tokens)
  const inputTokens = directPrompt !== undefined
    ? directPrompt
    : (hitTokens !== undefined || missTokens !== undefined)
      ? (hitTokens ?? 0) + (missTokens ?? 0)
      : undefined

  if (inputTokens === undefined) return undefined

  const outputTokens = toFiniteNonNeg(u.completion_tokens)
    ?? toFiniteNonNeg(u.output_tokens)
    ?? toFiniteNonNeg(u.outputTokens)
    ?? 0

  const details = u.prompt_tokens_details && typeof u.prompt_tokens_details === 'object'
    ? (u.prompt_tokens_details as Record<string, unknown>)
    : undefined
  const rawCached = toFiniteNonNeg(details?.cached_tokens)
    ?? hitTokens
    ?? toFiniteNonNeg(u.cached_tokens)
    ?? toFiniteNonNeg(u.cacheReadTokens)
    ?? 0

  const cacheReadTokens = Math.min(inputTokens, Math.max(0, rawCached))
  return { inputTokens, cacheReadTokens, outputTokens }
}

/** Computes weighted equivalent tokens: uncached*1.0 + cacheRead*0.1 + output*5.0 (rounded to 2 decimals). */
export function computeEquivalentTokens(sample: TokenUsageSample): number {
  const cached = Math.max(0, sample.cacheReadTokens)
  const uncached = Math.max(0, sample.inputTokens - cached)
  const output = Math.max(0, sample.outputTokens)
  return Math.round((uncached * 1.0 + cached * 0.1 + output * 5.0) * 100) / 100
}

function parseArgsObject(args: unknown): Record<string, unknown> {
  if (args && typeof args === 'object' && !Array.isArray(args)) {
    return args as Record<string, unknown>
  }
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (trimmed.startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>
        }
      } catch {
        return {}
      }
    }
  }
  return {}
}

/** Counts logical operations packed inside a single tool call (`batch_search`, `quick_outline`, `apply_edits`, `run_checks`). */
export function countLogicalOpsForToolCall(toolName: string, args: unknown): number {
  const match = PACKABLE_TOOL_RE.exec(toolName)
  if (!match) return 1
  const kind = match[1]
  const a = parseArgsObject(args)

  switch (kind) {
    case 'batch_search':
      return Array.isArray(a.queries) ? Math.max(1, a.queries.length) : 1
    case 'quick_outline':
      return Array.isArray(a.paths) ? Math.max(1, a.paths.length) : 1
    case 'apply_edits': {
      const editOps = Array.isArray(a.edits)
        ? a.edits.reduce((sum: number, item) => {
          const rec = item && typeof item === 'object' ? (item as Record<string, unknown>) : undefined
          const hunkCount = Array.isArray(rec?.hunks) ? Math.max(1, rec.hunks.length) : 1
          return sum + hunkCount
        }, 0)
        : 1
      const verifyOp = typeof a.verify === 'string' && a.verify.trim() ? 1 : 0
      return Math.max(1, editOps) + verifyOp
    }
    case 'run_checks':
      return Array.isArray(a.commands) ? Math.max(1, a.commands.length) : 1
    default:
      return 1
  }
}

function extractCommandText(argsObj: Record<string, unknown>, rawArgs: unknown): string {
  const cmd = argsObj.CommandLine ?? argsObj.commandLine ?? argsObj.command ?? argsObj.cmd
  if (typeof cmd === 'string') return cmd.trim()
  if (typeof rawArgs === 'string' && !rawArgs.trim().startsWith('{')) return rawArgs.trim()
  return ''
}

function isReadonlySearchShellCommand(commandText: string): boolean {
  const trimmed = commandText.trim()
  if (!trimmed) return false
  if (WRITE_REDIRECTION_RE.test(trimmed)) return false
  if (trimmed.includes('`') || trimmed.includes('$(')) return false
  if (!READONLY_SHELL_RE.test(trimmed)) return false
  if (/^find\b/i.test(trimmed) && FIND_MUTATING_RE.test(trimmed)) return false
  return true
}

function extractTargetPath(argsObj: Record<string, unknown>): string {
  const p = argsObj.Path ?? argsObj.path ?? argsObj.TargetFile ?? argsObj.targetFile ?? argsObj.file_path ?? argsObj.filePath
  return typeof p === 'string' ? p.trim() : ''
}

function roundRatio(num: number): number {
  return Math.round(num * 10000) / 10000
}

/** Aggregates per-ticket transcripts into packing, cache-hit, cost, and anti-pattern recommendations. */
export function aggregateBenchmarkMetrics(inputs: readonly TicketTranscriptInput[]): BenchmarkReport {
  let totalTurns = 0
  let totalToolCalls = 0
  let totalLogicalOps = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let outputTokens = 0
  let totalEqTokens = 0
  let searchAndShellCalls = 0
  let readonlySearchShellCalls = 0
  let editFileCalls = 0
  let duplicateEditFileCalls = 0
  const cacheMissReasons = { coldStart: 0, prefixChanged: 0, unknown: 0 }

  for (const ticket of inputs) {
    let seenAssistantTurn = false
    let prevToolWasEditFile = false
    let prevEditPath = ''

    for (const entry of ticket.entries) {
      const meta = entry.meta ?? {}
      if (entry.role === 'assistant') {
        totalTurns++
        const usage = extractUsageFromOpenAIResponse(meta.usage) ?? extractUsageFromOpenAIResponse(meta)
        if (usage) {
          inputTokens += usage.inputTokens
          cacheReadTokens += usage.cacheReadTokens
          outputTokens += usage.outputTokens
          totalEqTokens += computeEquivalentTokens(usage)
          if (usage.inputTokens > 0 && usage.cacheReadTokens === 0) {
            if (!seenAssistantTurn) cacheMissReasons.coldStart++
            else if (meta.toolsChanged) cacheMissReasons.prefixChanged++
            else cacheMissReasons.unknown++
          }
        }
        seenAssistantTurn = true
        continue
      }

      if (entry.role === 'tool_call') {
        const toolName = (entry.toolName ?? (typeof meta.tool === 'string' ? meta.tool : '')).trim()
        const rawArgs = meta.args ?? entry.content
        const argsObj = parseArgsObject(rawArgs)

        totalToolCalls++
        const metaOps = typeof meta.logicalOps === 'number' && Number.isFinite(meta.logicalOps) && meta.logicalOps > 0
          ? meta.logicalOps
          : undefined
        totalLogicalOps += metaOps ?? countLogicalOpsForToolCall(toolName, rawArgs)

        if (SHELL_TOOL_RE.test(toolName)) {
          searchAndShellCalls++
          if (isReadonlySearchShellCommand(extractCommandText(argsObj, rawArgs))) {
            readonlySearchShellCalls++
          }
          prevToolWasEditFile = false
          prevEditPath = ''
        } else {
          if (SEARCH_TOOL_RE.test(toolName)) {
            searchAndShellCalls++
          }
          if (EDIT_FILE_TOOL_RE.test(toolName)) {
            editFileCalls++
            const targetPath = extractTargetPath(argsObj)
            if (prevToolWasEditFile && targetPath && targetPath === prevEditPath) {
              duplicateEditFileCalls++
            }
            prevToolWasEditFile = true
            prevEditPath = targetPath
          } else {
            prevToolWasEditFile = false
            prevEditPath = ''
          }
        }
      }
    }
  }

  const ticketCount = inputs.length
  const packingRatio = totalToolCalls > 0 ? roundRatio(totalLogicalOps / totalToolCalls) : 0
  const turnsPer10LogicalOps = totalLogicalOps > 0 ? roundRatio((totalTurns / totalLogicalOps) * 10) : 0
  const cacheHitRate = inputTokens > 0 ? roundRatio(cacheReadTokens / inputTokens) : 0
  const roundedEqTokens = Math.round(totalEqTokens * 100) / 100
  const avgEqTokensPerTicket = ticketCount > 0 ? Math.round((roundedEqTokens / ticketCount) * 100) / 100 : 0
  const readonlySearchShellRatio = searchAndShellCalls > 0 ? roundRatio(readonlySearchShellCalls / searchAndShellCalls) : 0
  const duplicateEditFileRatio = editFileCalls > 0 ? roundRatio(duplicateEditFileCalls / editFileCalls) : 0

  const recommendations: string[] = []
  if (inputTokens > 0 && cacheHitRate < 0.5) {
    recommendations.push(
      `Prompt cache hit rate is low (${Math.round(cacheHitRate * 100)}%); keep tool schemas and system prefix stable across turns.`,
    )
  }
  if (readonlySearchShellRatio > 0.25) {
    recommendations.push(
      `Read-only search commands via shell account for ${Math.round(readonlySearchShellRatio * 100)}% of search/command calls; route them to batch_search or quick_outline.`,
    )
  }
  if (duplicateEditFileRatio > 0.2) {
    recommendations.push(
      `Consecutive single-file edits on the same path reached ${Math.round(duplicateEditFileRatio * 100)}%; batch multi-hunk edits into apply_edits.`,
    )
  }
  if (totalToolCalls > 0 && packingRatio < 1.2) {
    recommendations.push(
      `Average batch packing ratio is ${packingRatio}; combine multi-query searches, edits, and checks into batch primitives.`,
    )
  }

  return {
    ticketCount,
    totalTurns,
    totalToolCalls,
    totalLogicalOps,
    packingRatio,
    turnsPer10LogicalOps,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    cacheHitRate,
    totalEqTokens: roundedEqTokens,
    avgEqTokensPerTicket,
    readonlySearchShellRatio,
    duplicateEditFileRatio,
    cacheMissReasons,
    recommendations,
  }
}
