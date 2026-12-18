/** Zero-dependency JSON-RPC 2.0 MCP Server bridging stdio IDE clients to the shared Daemon RPC (or embedded Runtime fallback). */
import { createInterface } from 'node:readline'
import { applyPlatformQueryFilters, coerceTopLevelJsonArrays, extractPlatformQueryParams, fitStructuredToolResult, parseMaybeJsonArray } from '@superagent/core'
import { SUPERAGENT_MCP_TOOLS, type McpToolDefinition } from './tools.js'
import { SuperAgentRuntime } from '../runtime.js'

export type RpcDispatcher = (method: string, params: Record<string, unknown>) => Promise<unknown>
export type McpRoleFilter = 'all' | 'router' | 'worker'

export function filterToolsByRole(
  role: McpRoleFilter = 'all',
  tools: readonly McpToolDefinition[] = SUPERAGENT_MCP_TOOLS,
  options: { excludeOps?: boolean } = {},
): readonly McpToolDefinition[] {
  const base = role === 'all' ? tools : tools.filter(t => t.role === role || t.role === 'shared')
  return options.excludeOps ? base.filter(t => t.tier !== 'ops') : base
}

export function createMcpMessageHandler(
  dispatch: RpcDispatcher,
  toolsOrOptions: readonly McpToolDefinition[] | { role?: McpRoleFilter; excludeOps?: boolean; tools?: readonly McpToolDefinition[] } = SUPERAGENT_MCP_TOOLS,
) {
  const isToolArray = (v: unknown): v is readonly McpToolDefinition[] => Array.isArray(v)
  const tools = isToolArray(toolsOrOptions)
    ? toolsOrOptions
    : filterToolsByRole(toolsOrOptions.role ?? 'all', toolsOrOptions.tools ?? SUPERAGENT_MCP_TOOLS, { excludeOps: toolsOrOptions.excludeOps })
  const toolMap = new Map(tools.map(t => [t.name, t]))

  return async function handleMessage(msg: unknown): Promise<Record<string, unknown> | null> {
    if (!msg || typeof msg !== 'object') {
      return { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid Request' } }
    }
    const { id, method, params = {} } = msg as { id?: unknown; method?: string; params?: Record<string, unknown> }
    if (id === undefined || id === null) return null

    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: (params as { protocolVersion?: string }).protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'universal-superagent', version: '0.1.0' },
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            tools: tools.map(t => ({
              name: t.name,
              description: t.description,
              inputSchema: t.inputSchema,
            })),
          },
        }
      }
      if (method === 'tools/call') {
        const name = String(params.name ?? '')
        const rawArgs = (params.arguments as Record<string, unknown>) ?? {}
        const def = toolMap.get(name)
        if (!def) {
          return { jsonrpc: '2.0', id, error: { code: -32602, message: `Unknown tool: ${name}` } }
        }
        const { cleanArgs, fields, ids } = extractPlatformQueryParams(rawArgs)
        const schemaProps = (def.inputSchema as { properties?: Record<string, { type?: unknown }> })?.properties
        const coercedArgs = coerceTopLevelJsonArrays(cleanArgs, schemaProps)
        if (Array.isArray(coercedArgs.decisions)) {
          coercedArgs.decisions = coercedArgs.decisions.map(item => {
            if (!item || typeof item !== 'object' || Array.isArray(item)) return item
            const rec = { ...(item as Record<string, unknown>) }
            if (typeof rec.focus_paths === 'string') rec.focus_paths = parseMaybeJsonArray(rec.focus_paths, 'focus_paths')
            if (typeof rec.allow_skills === 'string') rec.allow_skills = parseMaybeJsonArray(rec.allow_skills, 'allow_skills')
            if (typeof rec.allow_mcp === 'string') rec.allow_mcp = parseMaybeJsonArray(rec.allow_mcp, 'allow_mcp')
            return rec
          })
        }
        const rawData = await dispatch(def.rpcMethod, coercedArgs)
        const projected = applyPlatformQueryFilters(rawData, { fields, ids })
        const fitted = fitStructuredToolResult(name, projected)
        return {
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: fitted.text }],
            structuredContent: fitted.data,
            isError: false,
          },
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${String(method)}` } }
    } catch (error) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: `Error: ${error instanceof Error ? error.message : String(error)}` }],
          isError: true,
        },
      }
    }
  }
}

export async function createAutoRpcDispatcher(options: { daemonUrl?: string; stateDir: string; workspaceDir?: string }): Promise<{
  dispatch: RpcDispatcher
  close(): Promise<void>
}> {
  const daemonUrl = (options.daemonUrl || process.env.SUPERAGENT_DAEMON_URL || 'http://127.0.0.1:3088').replace(/\/+$/, '')
  let localRuntime: SuperAgentRuntime | undefined

  const callRemote = async (method: string, params: Record<string, unknown>): Promise<unknown> => {
    const res = await fetch(`${daemonUrl}/api/rpc`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-orchestrator-request': '1' },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(10_000),
    })
    const payload = await res.json() as { ok?: boolean; result?: unknown; error?: string }
    if (!res.ok || !payload.ok) throw new Error(payload.error || `Daemon HTTP ${res.status}`)
    return payload.result
  }

  const ensureLocal = async (): Promise<SuperAgentRuntime> => {
    if (!localRuntime) {
      localRuntime = new SuperAgentRuntime({
        stateDir: options.stateDir,
        workspaceDir: options.workspaceDir,
        serverUrl: daemonUrl,
      })
      await localRuntime.start()
    }
    return localRuntime
  }

  const withWorkspaceDefault = (method: string, params: Record<string, unknown>): Record<string, unknown> => {
    if (!options.workspaceDir) return params
    if (method === 'intake' && !params.workspace) {
      return { ...params, workspace: options.workspaceDir }
    }
    if (method === 'route' && Array.isArray(params.decisions)) {
      return {
        ...params,
        decisions: params.decisions.map(item => (
          item && typeof item === 'object' && (item as Record<string, unknown>).kind === 'accept' && !(item as Record<string, unknown>).workspace
            ? { ...(item as Record<string, unknown>), workspace: options.workspaceDir }
            : item
        )),
      }
    }
    return params
  }

  const dispatch: RpcDispatcher = async (method, params) => {
    const effectiveParams = withWorkspaceDefault(method, params)
    try {
      return await callRemote(method, effectiveParams)
    } catch (err) {
      // Only fall back to local runtime when the daemon socket itself is unreachable.
      const msg = err instanceof Error ? err.message : String(err)
      if (!/fetch failed|ECONNREFUSED|AbortError|timeout/i.test(msg)) throw err
      const rt = await ensureLocal()
      return await rt.rpc(method, effectiveParams)
    }
  }

  return {
    dispatch,
    close: async () => { await localRuntime?.stop() },
  }
}

export function startStdioMcpServer(
  dispatch: RpcDispatcher,
  onClose?: () => Promise<void>,
  options: { role?: McpRoleFilter; excludeOps?: boolean } = {},
) {
  const handleMessage = createMcpMessageHandler(dispatch, {
    role: options.role ?? 'all',
    excludeOps: options.excludeOps,
  })
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })

  rl.on('line', async line => {
    const trimmed = line.trim()
    if (!trimmed) return
    let msg: unknown
    try {
      msg = JSON.parse(trimmed)
    } catch (error) {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: `Parse error: ${String(error)}` } }) + '\n')
      return
    }
    const reply = await handleMessage(msg)
    if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
  })

  rl.on('close', () => {
    if (onClose) void onClose().finally(() => process.exit(0))
  })
}
