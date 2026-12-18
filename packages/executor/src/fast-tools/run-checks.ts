/**
 * Concurrent verification runner (`run_checks`) with Windows redundant PowerShell
 * unwrapping, `compact` PASS folding, high-signal log filtering, and UTF-8 water-fill budgeting.
 */
import { performance } from 'node:perf_hooks'
import {
  computeWaterFillBudgets, filterHighSignalLogLines, formatCompactPassLine,
  normalizeTerminalOutput, parseMaybeJsonArray, sliceUtf8Bytes, truncateHeadTailWithByteNotice,
} from '@superagent/core'

export interface CheckCommandSpec {
  name?: string
  command: string
  timeoutSec?: number
}

export interface RunChecksArgs {
  commands: Array<CheckCommandSpec | string> | string
  concurrency?: number
  timeoutSec?: number
  outputMode?: 'compact' | 'full'
  failFast?: boolean
  maxChars?: number
}

export interface RunCheckItemResult {
  name: string
  command: string
  exitCode: number | null
  durationMs: number
  status: 'passed' | 'failed' | 'blocked' | 'not_run'
  output: string
}

export interface RunChecksResult {
  ok: boolean
  passed: number
  failed: number
  notRun: number
  summary: string
  items: RunCheckItemResult[]
}

const MAX_COMMANDS = 12
const MAX_OUTPUT_BYTES = 8800
const DEFAULT_MAX_CHARS = 8500

const SAFE_UNWRAP_CLI_RE = /^(?:node|npm|pnpm|npx|yarn|git|tsc|vitest|jest|python|python3|pytest|cargo|go|ruff|eslint|prettier)(?:\.exe|\.cmd)?(?:\s|$)/i
const PS_SYNTAX_RE = /\$(?:\{|\(|[A-Za-z_])|@\{|\|\s*(?:ForEach-Object|Where-Object|Select-Object|Out-|Format-|Sort-Object|Group-Object)|-(?:ErrorAction|WarningAction|InformationAction)\b/i

/**
 * Strips redundant outer `powershell(.exe) -NoProfile -Command "..."` wrappers around
 * standard cross-platform CLI invocations when no PowerShell-specific syntax is used.
 */
export function unwrapRedundantWindowsPowerShell(command: string): string {
  const trimmed = command.trim()
  const match = /^(?:powershell(?:\.exe)?|pwsh(?:\.exe)?)\s+([\s\S]+)$/i.exec(trimmed)
  if (!match?.[1]) return command

  let rest = match[1].trim()
  const flagStripRe = /^-(?:NoProfile|NonInteractive|NoLogo|Sta|Mta|ExecutionPolicy\s+\S+|OutputFormat\s+\S+|InputFormat\s+\S+)\s+/i
  while (flagStripRe.test(rest)) {
    rest = rest.replace(flagStripRe, '').trim()
  }

  const cmdFlagMatch = /^-(?:Command|c)\s+([\s\S]+)$/i.exec(rest)
  if (!cmdFlagMatch?.[1]) return command

  let inner = cmdFlagMatch[1].trim()
  if (
    (inner.startsWith('"') && inner.endsWith('"') && inner.length >= 2)
    || (inner.startsWith("'") && inner.endsWith("'") && inner.length >= 2)
  ) {
    inner = inner.slice(1, -1).trim()
  }

  if (!inner || !SAFE_UNWRAP_CLI_RE.test(inner) || PS_SYNTAX_RE.test(inner)) {
    return command
  }
  return inner
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(raw)))
}

/**
 * Executes 1..12 check commands using a bounded concurrency pool (`1..8`, default `4`),
 * formatting `compact` 1-line PASS summaries and water-filled high-signal FAIL logs (`<= 8800` bytes).
 */
export async function executeRunChecks(
  _cwd: string,
  args: RunChecksArgs,
  runSingle: (
    command: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number | null; stdout?: string; stderr?: string; blocked?: boolean; error?: string }>,
): Promise<RunChecksResult> {
  const rawCommands = parseMaybeJsonArray<CheckCommandSpec | string>(
    args?.commands,
    'commands',
    '[{"name":"test","command":"pnpm test"}]',
  )
  if (rawCommands.length === 0 || rawCommands.length > MAX_COMMANDS) {
    throw new Error(`commands must contain 1..${MAX_COMMANDS} entries`)
  }

  const concurrency = clampInt(args.concurrency, 1, 8, 4)
  const defaultTimeoutSec = clampInt(args.timeoutSec, 1, 150, 60)
  const outputMode = args.outputMode === 'full' ? 'full' : 'compact'
  const failFast = args.failFast === true
  const maxBytes = Math.min(clampInt(args.maxChars, 500, MAX_OUTPUT_BYTES, DEFAULT_MAX_CHARS), MAX_OUTPUT_BYTES)

  const specs = rawCommands.map((raw, idx) => {
    const obj = typeof raw === 'string' ? { command: raw } : raw
    if (!obj || typeof obj.command !== 'string' || !obj.command.trim()) {
      throw new Error(`commands[${idx}] must contain a non-empty command string`)
    }
    const unwrapped = unwrapRedundantWindowsPowerShell(obj.command)
    const timeoutSec = clampInt(obj.timeoutSec, 1, 150, defaultTimeoutSec)
    return {
      index: idx,
      name: obj.name?.trim() || `check-${idx + 1}`,
      command: unwrapped,
      timeoutMs: timeoutSec * 1000,
    }
  })

  const items = new Array<RunCheckItemResult>(specs.length)
  let nextIdx = 0
  let abortedByFailFast = false

  async function worker(): Promise<void> {
    while (true) {
      const idx = nextIdx++
      if (idx >= specs.length) return
      const spec = specs[idx]!
      if (abortedByFailFast) {
        items[idx] = {
          name: spec.name,
          command: spec.command,
          exitCode: null,
          durationMs: 0,
          status: 'not_run',
          output: '',
        }
        continue
      }

      const t0 = performance.now()
      try {
        const res = await runSingle(spec.command, spec.timeoutMs)
        const durationMs = Math.round(performance.now() - t0)
        const rawCombined = [res.stdout ?? '', res.stderr ?? '', res.error ?? ''].filter(Boolean).join('\n')
        const cleaned = filterHighSignalLogLines(normalizeTerminalOutput(rawCombined))

        if (res.blocked) {
          if (failFast) abortedByFailFast = true
          items[idx] = {
            name: spec.name,
            command: spec.command,
            exitCode: res.exitCode ?? null,
            durationMs,
            status: 'blocked',
            output: cleaned || res.error || 'Blocked by guardrail/hook',
          }
          continue
        }

        const passed = !res.error && res.exitCode === 0
        if (!passed && failFast) abortedByFailFast = true

        items[idx] = {
          name: spec.name,
          command: spec.command,
          exitCode: res.exitCode,
          durationMs,
          status: passed ? 'passed' : 'failed',
          output: cleaned,
        }
      } catch (err) {
        const durationMs = Math.round(performance.now() - t0)
        if (failFast) abortedByFailFast = true
        items[idx] = {
          name: spec.name,
          command: spec.command,
          exitCode: null,
          durationMs,
          status: 'failed',
          output: err instanceof Error ? err.message : String(err),
        }
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, specs.length) }, () => worker()))

  const passed = items.filter(i => i.status === 'passed').length
  const notRun = items.filter(i => i.status === 'not_run').length
  const failed = items.length - passed - notRun

  const header = `Checks: ${passed}/${items.length} passed${failed ? `, ${failed} failed` : ''}${notRun ? `, ${notRun} not run` : ''}`
  const passLines: string[] = []
  const failIndices: number[] = []
  const notRunLines: string[] = []

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!
    if (item.status === 'passed') {
      if (outputMode === 'full' && item.output) {
        passLines.push(`- ${formatCompactPassLine(item.name, item.durationMs)}\n${item.output}`)
      } else {
        passLines.push(`- ${formatCompactPassLine(item.name, item.durationMs)}`)
      }
    } else if (item.status === 'not_run') {
      notRunLines.push(`- NOT RUN ${item.name} (${item.command})`)
    } else {
      failIndices.push(i)
    }
  }

  const fixedParts = [header, ...passLines, ...notRunLines].filter(Boolean)
  const fixedText = fixedParts.join('\n')
  const fixedBytes = Buffer.byteLength(fixedText, 'utf8')

  if (failIndices.length === 0) {
    const summary = Buffer.byteLength(fixedText, 'utf8') <= maxBytes
      ? fixedText
      : sliceUtf8Bytes(fixedText, maxBytes)
    return { ok: failed === 0 && notRun === 0, passed, failed, notRun, summary, items }
  }

  const failHeaderOverhead = failIndices.length * 2 + 16
  const failBudgetTotal = Math.max(256, maxBytes - Math.min(fixedBytes, Math.floor(maxBytes * 0.45)) - failHeaderOverhead)

  const failHeaders = failIndices.map(idx => {
    const item = items[idx]!
    const tag = item.status === 'blocked' ? 'BLOCKED' : `FAIL exit=${item.exitCode ?? 'null'}`
    return `## [${tag}] ${item.name} (${item.durationMs}ms)\n$ ${item.command}`
  })
  const failRawBodies = failIndices.map(idx => items[idx]!.output || '(no output)')
  const failRawSizes = failRawBodies.map((b, j) => Buffer.byteLength(`${failHeaders[j]}\n${b}`, 'utf8'))
  const budgets = computeWaterFillBudgets(failRawSizes, failBudgetTotal)

  const failBlocks = failIndices.map((_idx, j) => {
    const hdr = failHeaders[j]!
    const body = failRawBodies[j]!
    const budget = budgets[j] ?? 256
    const hdrBytes = Buffer.byteLength(`${hdr}\n`, 'utf8')
    const bodyBudget = Math.max(64, budget - hdrBytes)
    const fitted = truncateHeadTailWithByteNotice(body, bodyBudget)
    return `${hdr}\n${fitted.text}`
  })

  const combined = [...fixedParts, ...failBlocks].join('\n\n')
  const summary = Buffer.byteLength(combined, 'utf8') <= maxBytes
    ? combined
    : sliceUtf8Bytes(combined, maxBytes)

  return {
    ok: failed === 0 && notRun === 0,
    passed,
    failed,
    notRun,
    summary,
    items,
  }
}
