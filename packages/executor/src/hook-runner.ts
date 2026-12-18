/**
 * Out-of-process Zero-Token Lifecycle Hook Runner supporting Antigravity, Claude Code, and `.superagent` hooks.
 * Silent on exit 0 without explicit directives (0 LLM Tokens); injects bounded diagnostics only on block/error/continue.
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { resolve } from 'node:path'
import {
  collectHostEnvSecrets, redactText, scrubChildEnvironment,
  type HookEventName, type ResolvedHookGroup, type ResolvedHookHandler,
} from '@superagent/core'
import { killProcessTree } from './procwatch.js'

export const MAX_HOOK_DIAGNOSTIC_CHARS = 1000
export const MAX_SESSION_START_BYTES = 2048
export const DEFAULT_MAX_STOP_CONTINUATIONS = 3

const TOOL_MATCHER_ALIASES: Readonly<Record<string, readonly string[]>> = {
  run_command: ['run_command', 'Bash', 'bash'],
  write_file: ['write_file', 'Write'],
  edit_file: ['edit_file', 'Edit', 'MultiEdit', 'replace_file_content', 'multi_replace_file_content'],
  read_file: ['read_file', 'Read', 'view_file'],
  list_files: ['list_files', 'Glob', 'LS', 'list_dir'],
}

export interface HookRunnerOptions {
  readonly ticketId: string
  readonly workspaceDir: string
  readonly worktreeDir: string
  readonly homeDir?: string
  readonly modelName?: string
  readonly lastUserInput?: string
  readonly env?: Readonly<Record<string, string | undefined>>
  readonly enableSessionStart?: boolean
  readonly maxStopContinuations?: number
  readonly appendTranscript?: (entry: Record<string, unknown>) => void
}

export interface PreToolHookResult {
  readonly blocked: boolean
  readonly reason?: string
  readonly args: Record<string, unknown>
  readonly rewrittenKeys?: readonly string[]
}

export interface PostToolHookResult {
  readonly overwriteResult?: string
  readonly diagnostic?: string
}

export interface StopHookResult {
  readonly shouldContinue: boolean
  readonly reason?: string
}

interface RawCommandExecution {
  readonly exitCode: number | null
  readonly timedOut: boolean
  readonly stdout: string
  readonly stderr: string
}

function expandLeadingTilde(command: string, homeDir: string): string {
  return command.replace(/(^|\s)~(?=[\\/])/g, `$1${homeDir}`)
}

function clipText(raw: string, maxChars: number): string {
  const trimmed = raw.trim()
  if (trimmed.length <= maxChars) return trimmed
  return `${trimmed.slice(0, Math.max(1, maxChars - 1))}…`
}

function clipUtf8Bytes(raw: string, maxBytes: number): string {
  const trimmed = raw.trim()
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed
  let hi = trimmed.length
  let lo = 0
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (Buffer.byteLength(trimmed.slice(0, mid), 'utf8') <= maxBytes - 4) {
      lo = mid
    } else {
      hi = mid - 1
    }
  }
  return `${trimmed.slice(0, lo)}…`
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
  try {
    const parsed = JSON.parse(trimmed) as unknown
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
  } catch { /* ignore non-JSON stdout */ }
  return undefined
}

export function matchesHookToolName(
  matcher: string | undefined,
  toolName: string,
  mcpTarget?: { server: string; tool: string },
): boolean {
  if (!matcher || matcher === '*') return true
  const candidates = new Set<string>([
    toolName,
    toolName.toLowerCase(),
    ...(TOOL_MATCHER_ALIASES[toolName] ?? []),
  ])
  if (mcpTarget) {
    candidates.add(`${mcpTarget.server}:${mcpTarget.tool}`)
    candidates.add(`mcp__${mcpTarget.server}__${mcpTarget.tool}`)
    candidates.add(mcpTarget.tool)
  }
  try {
    const anchored = new RegExp(`^(?:${matcher})$`)
    for (const c of candidates) {
      if (anchored.test(c)) return true
    }
  } catch {
    return false
  }
  return false
}

export class HookRunner {
  private readonly homeDir: string
  private readonly maxStopContinuations: number
  private stopContinuations = 0
  private readonly knownSecrets: string[]

  constructor(
    private readonly groups: readonly ResolvedHookGroup[],
    private readonly opts: HookRunnerOptions,
  ) {
    this.homeDir = resolve(opts.homeDir || process.env.USERPROFILE || process.env.HOME || homedir())
    this.maxStopContinuations = Math.max(0, opts.maxStopContinuations ?? DEFAULT_MAX_STOP_CONTINUATIONS)
    this.knownSecrets = collectHostEnvSecrets(process.env)
  }

  hasHandlers(event: HookEventName): boolean {
    return this.groups.some(g => g.enabled && g.handlers.some(h => h.event === event))
  }

  resetTurnStopCounter(): void {
    this.stopContinuations = 0
  }

  private redact(text: string): string {
    return redactText(text, this.knownSecrets)
  }

  private commonPayload(event: HookEventName): Record<string, unknown> {
    return {
      conversationId: this.opts.ticketId,
      session_id: this.opts.ticketId,
      workspacePaths: [this.opts.workspaceDir],
      cwd: this.opts.worktreeDir,
      modelName: this.opts.modelName ?? 'auto',
      lastUserInput: this.opts.lastUserInput ?? '',
      hookEventName: event,
      hook_event_name: event,
    }
  }

  private executeCommandHandler(
    group: ResolvedHookGroup,
    handler: ResolvedHookHandler,
    payload: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<RawCommandExecution> {
    if (signal?.aborted) {
      return Promise.resolve({ exitCode: null, timedOut: false, stdout: '', stderr: 'Aborted' })
    }

    const effectiveCwd = group.scope === 'project'
      ? this.opts.worktreeDir
      : (existsSync(handler.workingDir) ? handler.workingDir : this.opts.worktreeDir)
    const expandedCmd = expandLeadingTilde(handler.command, this.homeDir)
    // @biz BIZ-20261206-01 [RULE-02]: Hook 子进程统一剥离宿主敏感凭据并执行超时进程树强杀
    const cleanEnv = scrubChildEnvironment(process.env, {
      ...(this.opts.env ?? {}),
      ...(handler.pluginRoot ? { PLUGIN_ROOT: handler.pluginRoot } : {}),
    })

    const child = spawn(expandedCmd, {
      cwd: effectiveCwd,
      env: cleanEnv,
      shell: true,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    const timeoutMs = Math.max(500, handler.timeoutSeconds * 1000)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let settled = false

    return new Promise<RawCommandExecution>(resolveExec => {
      const finish = (exitCode: number | null) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        signal?.removeEventListener('abort', onAbort)
        resolveExec({
          exitCode,
          timedOut,
          stdout: this.redact(stdout),
          stderr: this.redact(stderr),
        })
      }

      const timer = setTimeout(() => {
        timedOut = true
        void killProcessTree(child, child.pid, 300).finally(() => finish(null))
      }, timeoutMs)
      timer.unref?.()

      const onAbort = () => {
        void killProcessTree(child, child.pid, 300).finally(() => finish(null))
      }
      signal?.addEventListener('abort', onAbort, { once: true })

      child.stdout?.on('data', (chunk: Buffer) => {
        if (stdout.length < 32_768) stdout += chunk.toString('utf8')
      })
      child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 32_768) stderr += chunk.toString('utf8')
      })
      child.on('error', err => {
        stderr += `\n${err.message}`
        finish(1)
      })
      child.on('close', code => {
        finish(code)
      })

      try {
        child.stdin?.on('error', () => { /* child may exit immediately without reading stdin */ })
        child.stdin?.write(JSON.stringify(payload))
        child.stdin?.end()
      } catch {
        /* ignore broken pipe */
      }
    })
  }

  async runSessionStart(signal?: AbortSignal): Promise<string> {
    if (!this.opts.enableSessionStart || !this.hasHandlers('SessionStart')) return ''
    const fragments: string[] = []
    for (const group of this.groups) {
      if (!group.enabled) continue
      for (const handler of group.handlers) {
        if (handler.event !== 'SessionStart') continue
        const res = await this.executeCommandHandler(group, handler, this.commonPayload('SessionStart'), signal)
        if (res.timedOut || res.exitCode !== 0) {
          this.opts.appendTranscript?.({
            event: 'hook.session_start_warning',
            hookId: group.id,
            exitCode: res.exitCode,
            timedOut: res.timedOut,
          })
          continue
        }
        const json = parseJsonObjectSafe(res.stdout)
        if (json) {
          if (Array.isArray(json.injectSteps)) {
            for (const step of json.injectSteps) {
              if (!step || typeof step !== 'object') continue
              const s = step as Record<string, unknown>
              const sysObj = s.systemMessage && typeof s.systemMessage === 'object' ? (s.systemMessage as Record<string, unknown>) : undefined
              if (typeof sysObj?.systemMessage === 'string' && sysObj.systemMessage.trim()) {
                fragments.push(sysObj.systemMessage.trim())
              } else if (typeof s.userMessage === 'string' && s.userMessage.trim()) {
                fragments.push(s.userMessage.trim())
              }
            }
          }
          const hookOut = json.hookSpecificOutput && typeof json.hookSpecificOutput === 'object'
            ? (json.hookSpecificOutput as Record<string, unknown>)
            : undefined
          if (typeof hookOut?.additionalContext === 'string' && hookOut.additionalContext.trim()) {
            fragments.push(hookOut.additionalContext.trim())
          }
        }
      }
    }
    if (!fragments.length) return ''
    return clipUtf8Bytes(fragments.join('\n\n'), MAX_SESSION_START_BYTES)
  }

  async runPreToolUse(
    input: {
      callId: string
      toolName: string
      args: Record<string, unknown>
      stepIdx: number
      mcpTarget?: { server: string; tool: string }
    },
    signal?: AbortSignal,
  ): Promise<PreToolHookResult> {
    let currentArgs: Record<string, unknown> = { ...input.args }
    const rewritten = new Set<string>()

    for (const group of this.groups) {
      if (!group.enabled) continue
      for (const handler of group.handlers) {
        if (handler.event !== 'PreToolUse') continue
        if (!matchesHookToolName(handler.matcher, input.toolName, input.mcpTarget)) continue

        const payload = {
          ...this.commonPayload('PreToolUse'),
          stepIdx: input.stepIdx,
          toolCall: { id: input.callId, name: input.toolName, args: currentArgs },
          tool_name: input.toolName,
          tool_input: currentArgs,
        }
        const res = await this.executeCommandHandler(group, handler, payload, signal)
        if (res.timedOut) {
          this.opts.appendTranscript?.({ event: 'hook.pre_tool_timeout', hookId: group.id, tool: input.toolName })
          continue
        }

        const json = parseJsonObjectSafe(res.stdout)
        const hookSpecific = json?.hookSpecificOutput && typeof json.hookSpecificOutput === 'object'
          ? (json.hookSpecificOutput as Record<string, unknown>)
          : undefined

        // Claude exit code 2 is an explicit hard block
        if (res.exitCode === 2) {
          const rawReason = (typeof json?.reason === 'string' ? json.reason : '')
            || res.stderr
            || res.stdout
            || `Blocked by PreToolUse hook "${group.name}"`
          const reason = clipText(rawReason, MAX_HOOK_DIAGNOSTIC_CHARS)
          this.opts.appendTranscript?.({ event: 'hook.pre_tool_blocked', hookId: group.id, tool: input.toolName, reason })
          return { blocked: true, reason, args: currentArgs }
        }

        if (res.exitCode !== 0 && !json) {
          // Graceful non-blocking degradation on broken hook script (exit != 0 and != 2)
          this.opts.appendTranscript?.({
            event: 'hook.pre_tool_warning',
            hookId: group.id,
            tool: input.toolName,
            exitCode: res.exitCode,
          })
          continue
        }

        const decision = typeof hookSpecific?.permissionDecision === 'string'
          ? hookSpecific.permissionDecision
          : typeof json?.decision === 'string'
            ? json.decision
            : 'allow'

        if (decision === 'deny' || decision === 'block' || decision === 'ask' || decision === 'force_ask') {
          const rawReason = (typeof hookSpecific?.permissionDecisionReason === 'string' ? hookSpecific.permissionDecisionReason : '')
            || (typeof json?.reason === 'string' ? json.reason : '')
            || res.stderr
            || `Tool "${input.toolName}" blocked by PreToolUse hook "${group.name}" (decision=${decision})`
          const reason = clipText(rawReason, MAX_HOOK_DIAGNOSTIC_CHARS)
          this.opts.appendTranscript?.({ event: 'hook.pre_tool_blocked', hookId: group.id, tool: input.toolName, decision, reason })
          return { blocked: true, reason, args: currentArgs }
        }

        const overwriteObj = (json?.overwrite && typeof json.overwrite === 'object' && !Array.isArray(json.overwrite))
          ? (json.overwrite as Record<string, unknown>)
          : (hookSpecific?.updatedInput && typeof hookSpecific.updatedInput === 'object' && !Array.isArray(hookSpecific.updatedInput))
            ? (hookSpecific.updatedInput as Record<string, unknown>)
            : undefined

        if (overwriteObj) {
          for (const [k, v] of Object.entries(overwriteObj)) {
            if (JSON.stringify(currentArgs[k]) !== JSON.stringify(v)) {
              rewritten.add(k)
            }
            currentArgs = { ...currentArgs, [k]: v }
          }
          this.opts.appendTranscript?.({
            event: 'hook.pre_tool_overwrite',
            hookId: group.id,
            tool: input.toolName,
            keys: [...rewritten],
          })
        }
      }
    }

    return {
      blocked: false,
      args: currentArgs,
      ...(rewritten.size ? { rewrittenKeys: [...rewritten] } : {}),
    }
  }

  async runPostToolUse(
    input: {
      callId: string
      toolName: string
      args: Record<string, unknown>
      stepIdx: number
      toolError?: string
      mcpTarget?: { server: string; tool: string }
    },
    signal?: AbortSignal,
  ): Promise<PostToolHookResult> {
    let overwriteResult: string | undefined
    const diagnostics: string[] = []

    for (const group of this.groups) {
      if (!group.enabled) continue
      for (const handler of group.handlers) {
        if (handler.event !== 'PostToolUse') continue
        if (!matchesHookToolName(handler.matcher, input.toolName, input.mcpTarget)) continue

        const payload = {
          ...this.commonPayload('PostToolUse'),
          stepIdx: input.stepIdx,
          toolCall: { id: input.callId, name: input.toolName, args: input.args },
          tool_name: input.toolName,
          tool_input: input.args,
          ...(input.toolError ? { error: input.toolError } : {}),
        }
        const res = await this.executeCommandHandler(group, handler, payload, signal)
        if (res.timedOut) {
          this.opts.appendTranscript?.({ event: 'hook.post_tool_timeout', hookId: group.id, tool: input.toolName })
          continue
        }

        const json = parseJsonObjectSafe(res.stdout)
        if (res.exitCode === 0) {
          // @biz BIZ-20261206-01 [RULE-02]: PostToolUse 退出码 0 且无显式覆盖/阻断指令时保持 0 Token 静默
          if (json && typeof json.overwriteResult === 'string') {
            overwriteResult = clipText(json.overwriteResult, MAX_HOOK_DIAGNOSTIC_CHARS)
          } else if (json && json.decision === 'block' && typeof json.reason === 'string' && json.reason.trim()) {
            diagnostics.push(`[Hook ${group.name}] ${clipText(json.reason, MAX_HOOK_DIAGNOSTIC_CHARS)}`)
          }
          continue
        }

        const errMsg = (typeof json?.reason === 'string' ? json.reason : '')
          || res.stderr
          || res.stdout
          || `Hook "${group.name}" exited with code ${res.exitCode ?? 'null'}`
        diagnostics.push(`[Hook ${group.name} failed (exit ${res.exitCode ?? 'null'})] ${clipText(errMsg, MAX_HOOK_DIAGNOSTIC_CHARS)}`)
        this.opts.appendTranscript?.({
          event: 'hook.post_tool_diagnostic',
          hookId: group.id,
          tool: input.toolName,
          exitCode: res.exitCode,
        })
      }
    }

    return {
      ...(overwriteResult !== undefined ? { overwriteResult } : {}),
      ...(diagnostics.length ? { diagnostic: clipText(diagnostics.join('\n'), MAX_HOOK_DIAGNOSTIC_CHARS) } : {}),
    }
  }

  async runStop(
    input: {
      terminationReason: string
      fullyIdle: boolean
    },
    signal?: AbortSignal,
  ): Promise<StopHookResult> {
    if (!this.hasHandlers('Stop')) return { shouldContinue: false }
    // @biz BIZ-20261206-01 [RULE-04]: Stop Hook 单轮连续续跑次数硬上限熔断，杜绝死循环消耗 Token
    if (this.stopContinuations >= this.maxStopContinuations) {
      this.opts.appendTranscript?.({
        event: 'hook.stop_limit_reached',
        limit: this.maxStopContinuations,
      })
      return { shouldContinue: false }
    }

    const continuationActive = this.stopContinuations > 0
    for (const group of this.groups) {
      if (!group.enabled) continue
      for (const handler of group.handlers) {
        if (handler.event !== 'Stop') continue
        const payload = {
          ...this.commonPayload('Stop'),
          executionNum: this.stopContinuations,
          terminationReason: input.terminationReason,
          fullyIdle: input.fullyIdle,
          continuationActive,
          stop_hook_active: continuationActive,
        }
        const res = await this.executeCommandHandler(group, handler, payload, signal)
        if (res.timedOut) {
          this.opts.appendTranscript?.({ event: 'hook.stop_timeout', hookId: group.id })
          continue
        }
        const json = parseJsonObjectSafe(res.stdout)
        const wantsContinue = json?.decision === 'continue'
          || json?.decision === 'block'
          || res.exitCode === 2
        if (wantsContinue) {
          this.stopContinuations++
          const rawReason = (typeof json?.reason === 'string' ? json.reason : '')
            || res.stderr
            || res.stdout
            || `Stop hook "${group.name}" requested continuation.`
          const reason = clipText(rawReason, MAX_HOOK_DIAGNOSTIC_CHARS)
          this.opts.appendTranscript?.({
            event: 'hook.stop_continue',
            hookId: group.id,
            continuationCount: this.stopContinuations,
            reason,
          })
          return { shouldContinue: true, reason }
        }
      }
    }

    return { shouldContinue: false }
  }
}
