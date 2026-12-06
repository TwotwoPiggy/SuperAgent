/** DeepSeek Harness (dsh) Cordis plugin adapter (attached to shared Daemon or embedded fallback) with Router/Worker guards. */
import { homedir } from 'node:os'
import { join } from 'node:path'
import {
  applyPlatformQueryFilters, detectExternalWrite, extractPlatformQueryParams, fitStructuredToolResult,
} from '@superagent/core'
import {
  SUPERAGENT_MCP_TOOLS, SuperAgentRuntime, createAutoRpcDispatcher, filterToolsByRole, startDaemonHttpServer,
  type HttpServerHandle, type McpRoleFilter, type McpToolDefinition, type RpcDispatcher,
} from '@superagent/daemon'

export const name = 'universal-superagent'
export const inject = ['tools'] as const

export interface DshAdapterConfig {
  mode?: 'attached' | 'embedded'
  role?: McpRoleFilter
  daemonUrl?: string
  stateDir?: string
  workspaceDir?: string
  port?: number
}

export const Config = {
  mode: 'attached',
  role: 'all' as McpRoleFilter,
  daemonUrl: 'http://127.0.0.1:3088',
  stateDir: join(homedir(), '.superagent', 'state'),
  port: 3088,
}

const SLEEP_RE = /(?:^|[;&|({!`\n]|\b(?:do|then|else|elif|if|while|until|time|exec|nohup|command|env)\s)\s*(?:\S*\/)?sleep\b/
const ROUTER_FORBIDDEN_TOOLS = new Set(['write', 'write_file', 'edit', 'edit_file', 'subagent', 'tool-subagent'])

export function checkRouterNoWaitGuard(toolName: string, input: unknown): string | undefined {
  const args = (input ?? {}) as { command?: unknown; timeoutMs?: unknown; wait?: unknown; timeout_ms?: unknown }
  if (toolName === 'bash' || toolName === 'pwsh' || toolName === 'superagent_job_start') {
    if (typeof args.command === 'string' && SLEEP_RE.test(args.command)) {
      return 'Router guard: sleep is forbidden; end turn and wait for asynchronous events.'
    }
    const timeoutVal = typeof args.timeoutMs === 'number' ? args.timeoutMs : typeof args.timeout_ms === 'number' ? args.timeout_ms : undefined
    if (timeoutVal !== undefined && timeoutVal > 30_000) {
      return 'Router guard: foreground shell waits > 30s are forbidden on the Router.'
    }
  }
  if ((toolName === 'job_output' || toolName === 'superagent_job_output') && args.wait === true && typeof args.timeout_ms === 'number' && args.timeout_ms > 5_000) {
    return 'Router guard: job wait > 5s is forbidden on the Router.'
  }
  return undefined
}

export function guardToolInvocation(role: McpRoleFilter, toolName: string, input: unknown): string | undefined {
  if (role === 'router') {
    if (ROUTER_FORBIDDEN_TOOLS.has(toolName)) {
      return `Router guard: tool '${toolName}' is forbidden on the Router; delegate code edits and heavy work to an isolated Worker.`
    }
    const noWait = checkRouterNoWaitGuard(toolName, input)
    if (noWait) return noWait
  }
  return undefined
}

export interface DshContextLike {
  tools?: {
    register(tool: Record<string, unknown>): (() => void) | void
    beforeExecute?(hook: (toolName: string, args: unknown) => string | void | Promise<string | void>): (() => void) | void
  }
  logger?: { info?(...args: unknown[]): void; warn?(...args: unknown[]): void; error?(...args: unknown[]): void }
  effect?(cb: () => () => void | Promise<void>): void
  on?(event: string, listener: (...args: unknown[]) => unknown): (() => void) | void
  bail?(event: string, ...args: unknown[]): unknown
}

function toDshTool(def: McpToolDefinition, dispatch: RpcDispatcher, role: McpRoleFilter) {
  const props = (def.inputSchema.properties ?? {}) as Record<string, { type?: string; description?: string; items?: unknown; enum?: string[] }>
  const required = new Set(Array.isArray(def.inputSchema.required) ? def.inputSchema.required as string[] : [])
  const parameters: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(props)) {
    parameters[k] = {
      type: v.type ?? 'string',
      description: v.description ?? '',
      required: required.has(k),
      ...(v.items ? { items: v.items } : {}),
    }
  }
  return {
    name: def.name,
    description: def.description,
    permissionTier: def.role === 'worker' ? 'dangerous' : 'safe',
    parameters,
    async execute(args: Record<string, unknown>) {
      const blocked = guardToolInvocation(role, def.name, args)
      if (blocked) throw new Error(blocked)
      const { cleanArgs, fields, ids } = extractPlatformQueryParams(args ?? {})
      const raw = await dispatch(def.rpcMethod, cleanArgs)
      return applyPlatformQueryFilters(raw, { fields, ids })
    },
    output: {
      render(_args: Record<string, unknown>, value: unknown) {
        const fitted = fitStructuredToolResult(def.name, value)
        return [{ type: 'text', text: fitted.text }]
      },
    },
  }
}

export async function apply(ctx: DshContextLike, config: DshAdapterConfig = {}): Promise<void> {
  const stateDir = config.stateDir || join(homedir(), '.superagent', 'state')
  const daemonUrl = config.daemonUrl || 'http://127.0.0.1:3088'
  const role: McpRoleFilter = config.role ?? 'all'
  const disposers: (() => void)[] = []

  let runtime: SuperAgentRuntime | undefined
  let httpHandle: HttpServerHandle | undefined
  let closeBridge: (() => Promise<void>) | undefined
  let dispatch: RpcDispatcher

  if (config.mode === 'embedded') {
    runtime = new SuperAgentRuntime({ stateDir, workspaceDir: config.workspaceDir })
    await runtime.start()
    httpHandle = await startDaemonHttpServer(runtime, { port: config.port ?? 3088 })
    dispatch = (m, p) => runtime!.rpc(m, p)
  } else {
    const bridge = await createAutoRpcDispatcher({ daemonUrl, stateDir, workspaceDir: config.workspaceDir })
    dispatch = bridge.dispatch
    closeBridge = bridge.close
  }

  const tools = filterToolsByRole(role, SUPERAGENT_MCP_TOOLS)
  if (ctx.tools && typeof ctx.tools.register === 'function') {
    for (const def of tools) {
      const dispose = ctx.tools.register(toDshTool(def, dispatch, role))
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    if (typeof ctx.tools.beforeExecute === 'function') {
      const offHook = ctx.tools.beforeExecute((toolName, args) => {
        const reason = role === 'router' ? guardToolInvocation('router', toolName, args) : checkRouterNoWaitGuard(toolName, args)
        if (reason) return reason
        // Delegate external writes on native DSH shell tools (`bash`/`pwsh`/`sh`) to the Daemon ExternalWriteGuardrail
        if (toolName !== 'superagent_job_start' && detectExternalWrite(args).matched) {
          const ticketId = process.env.SUPERAGENT_TICKET_ID || 'global'
          return dispatch('guardrail_check', {
            owner_id: ticketId,
            tool: toolName,
            args: args && typeof args === 'object' ? args : { command: String(args ?? '') },
          }).then(decision => {
            const d = decision as { outcome?: string; message?: string } | undefined
            if (d?.outcome === 'deny' || d?.outcome === 'confirm') {
              return d.message || 'External write blocked by Super Agent guardrail.'
            }
          })
        }
      })
      if (typeof offHook === 'function') disposers.push(offHook)
    }
  }

  if (typeof ctx.on === 'function') {
    const offBefore = ctx.on('tool/before', (payload: unknown) => {
      const p = (payload ?? {}) as { name?: string; toolName?: string; input?: unknown; args?: unknown }
      const tName = String(p.name ?? p.toolName ?? '')
      if (!tName) return undefined
      return role === 'router'
        ? guardToolInvocation('router', tName, p.input ?? p.args)
        : checkRouterNoWaitGuard(tName, p.input ?? p.args)
    })
    if (typeof offBefore === 'function') disposers.push(offBefore)
  }

  const cleanup = async () => {
    for (const d of disposers.splice(0)) d()
    await httpHandle?.close()
    await runtime?.stop()
    await closeBridge?.()
  }

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => cleanup)
  } else if (typeof ctx.on === 'function') {
    const off = ctx.on('dispose', () => { void cleanup() })
    if (typeof off === 'function') disposers.push(off)
  }

  ctx.logger?.info?.(`[${name}] active (${config.mode ?? 'attached'} mode, role=${role}, daemon=${httpHandle?.url ?? daemonUrl})`)
}
