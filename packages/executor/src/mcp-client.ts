/** Zero-dependency JSON-RPC 2.0 External MCP Client Hub supporting stdio & Streamable HTTP transports. */
import { execSync, spawn, type ChildProcess } from 'node:child_process'
import { scrubChildEnvironment, type ResolvedMcpServer } from '@superagent/core'

export interface McpToolAnnotations {
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
}

export interface ExternalMcpToolInfo {
  readonly name: string
  readonly description?: string
  readonly inputSchema?: Record<string, unknown>
  readonly annotations?: McpToolAnnotations
}

export interface ExternalMcpServerSummary {
  readonly name: string
  readonly scope: string
  readonly transport: 'stdio' | 'http'
  readonly trust: 'default' | 'readonly'
  readonly eager: boolean
  readonly connected: boolean
  readonly toolsCount?: number
  readonly cachedToolSummaries?: ReadonlyArray<{ readonly name: string; readonly description?: string }>
}

interface PendingRequest {
  readonly resolve: (value: unknown) => void
  readonly reject: (reason: Error) => void
  readonly timer: ReturnType<typeof setTimeout>
}

interface McpTransportClient {
  readonly server: ResolvedMcpServer
  initialize(): Promise<void>
  listTools(): Promise<ExternalMcpToolInfo[]>
  callTool(toolName: string, args: Record<string, unknown>): Promise<unknown>
  close(): Promise<void>
}

function normalizeToolsList(raw: unknown): ExternalMcpToolInfo[] {
  const rec = (raw ?? {}) as { tools?: unknown }
  if (!Array.isArray(rec.tools)) return []
  const out: ExternalMcpToolInfo[] = []
  for (const item of rec.tools) {
    if (!item || typeof item !== 'object') continue
    const t = item as Record<string, unknown>
    if (typeof t.name !== 'string' || !t.name.trim()) continue
    const annRaw = t.annotations && typeof t.annotations === 'object' ? (t.annotations as Record<string, unknown>) : undefined
    out.push({
      name: t.name.trim(),
      ...(typeof t.description === 'string' && t.description.trim() ? { description: t.description.trim() } : {}),
      ...(t.inputSchema && typeof t.inputSchema === 'object' ? { inputSchema: t.inputSchema as Record<string, unknown> } : {}),
      ...(annRaw
        ? {
            annotations: {
              ...(typeof annRaw.readOnlyHint === 'boolean' ? { readOnlyHint: annRaw.readOnlyHint } : {}),
              ...(typeof annRaw.destructiveHint === 'boolean' ? { destructiveHint: annRaw.destructiveHint } : {}),
            },
          }
        : {}),
    })
  }
  return out
}

function formatCallToolResult(raw: unknown): unknown {
  if (!raw || typeof raw !== 'object') return raw
  const rec = raw as { isError?: unknown; structuredContent?: unknown; content?: unknown }
  if (rec.isError === true) {
    const text = Array.isArray(rec.content)
      ? rec.content
          .map(part => (part && typeof part === 'object' && 'text' in part ? String((part as { text: unknown }).text) : JSON.stringify(part)))
          .join('\n')
      : JSON.stringify(rec.content ?? 'External MCP tool returned an error')
    throw new Error(text || 'External MCP tool failed')
  }
  if (rec.structuredContent !== undefined) return rec.structuredContent
  if (Array.isArray(rec.content) && rec.content.length === 1) {
    const first = rec.content[0] as { type?: unknown; text?: unknown } | undefined
    if (first?.type === 'text' && typeof first.text === 'string') {
      try {
        return JSON.parse(first.text) as unknown
      } catch {
        return { text: first.text }
      }
    }
  }
  return raw
}

function killProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  try {
    if (process.platform === 'win32') {
      execSync(`taskkill /pid ${pid} /T /F`, { stdio: 'ignore', windowsHide: true })
    } else {
      child.kill('SIGTERM')
    }
  } catch { /* process may have already exited */ }
}

class StdioMcpClient implements McpTransportClient {
  private child?: ChildProcess
  private nextId = 1
  private buffer = Buffer.alloc(0)
  private readonly pending = new Map<number, PendingRequest>()
  private initialized = false
  private closed = false

  constructor(
    readonly server: ResolvedMcpServer,
    private readonly defaultCwd: string,
    private readonly timeoutMs: number,
  ) {}

  private ensureProcess(): ChildProcess {
    if (this.closed) throw new Error(`MCP server "${this.server.name}" is closed`)
    if (this.child && !this.child.killed) return this.child
    if (!this.server.command) throw new Error(`MCP server "${this.server.name}" is missing command`)

    const cleanEnv = scrubChildEnvironment(process.env, this.server.env ?? {})
    const child = spawn(this.server.command, [...(this.server.args ?? [])], {
      cwd: this.server.cwd || this.defaultCwd,
      env: cleanEnv,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    })

    child.stdout?.on('data', (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk])
      this.drainBuffer()
    })

    const failAll = (reason: string) => {
      for (const [id, req] of this.pending.entries()) {
        clearTimeout(req.timer)
        req.reject(new Error(reason))
        this.pending.delete(id)
      }
    }

    child.on('error', err => failAll(`MCP "${this.server.name}" process error: ${err.message}`))
    child.on('close', code => {
      this.child = undefined
      this.initialized = false
      if (!this.closed) {
        failAll(`MCP "${this.server.name}" exited unexpectedly (code=${code ?? 'null'})`)
      }
    })

    this.child = child
    return child
  }

  private drainBuffer(): void {
    while (this.buffer.length > 0) {
      // Trim leading whitespace/newlines for line-delimited JSON-RPC
      let lead = 0
      while (lead < this.buffer.length && (this.buffer[lead] === 0x0d || this.buffer[lead] === 0x0a || this.buffer[lead] === 0x20 || this.buffer[lead] === 0x09)) {
        lead++
      }
      if (lead > 0) this.buffer = this.buffer.subarray(lead)
      if (!this.buffer.length) break

      // Support both LSP/legacy `Content-Length` framing and newline-delimited JSON
      const preview = this.buffer.subarray(0, Math.min(32, this.buffer.length)).toString('ascii')
      if (/^content-length:/i.test(preview)) {
        let sepIdx = this.buffer.indexOf('\r\n\r\n')
        let sepLen = 4
        if (sepIdx === -1) {
          sepIdx = this.buffer.indexOf('\n\n')
          sepLen = 2
        }
        if (sepIdx === -1) break
        const header = this.buffer.subarray(0, sepIdx).toString('ascii')
        const match = /content-length:\s*(\d+)/i.exec(header)
        if (!match) {
          this.buffer = this.buffer.subarray(sepIdx + sepLen)
          continue
        }
        const len = Number(match[1])
        const frameEnd = sepIdx + sepLen + len
        if (this.buffer.length < frameEnd) break
        const payload = this.buffer.subarray(sepIdx + sepLen, frameEnd).toString('utf8')
        this.buffer = this.buffer.subarray(frameEnd)
        this.handleJsonText(payload)
        continue
      }

      const nl = this.buffer.indexOf('\n')
      if (nl === -1) break
      const line = this.buffer.subarray(0, nl).toString('utf8').trim()
      this.buffer = this.buffer.subarray(nl + 1)
      if (line) this.handleJsonText(line)
    }
  }

  private handleJsonText(raw: string): void {
    try {
      const msg = JSON.parse(raw) as { id?: unknown; result?: unknown; error?: { code?: number; message?: string } }
      if (typeof msg.id !== 'number') return
      const req = this.pending.get(msg.id)
      if (!req) return
      clearTimeout(req.timer)
      this.pending.delete(msg.id)
      if (msg.error) {
        req.reject(new Error(`MCP error ${msg.error.code ?? -32000}: ${msg.error.message || 'Unknown error'}`))
      } else {
        req.resolve(msg.result)
      }
    } catch { /* ignore non-JSON diagnostic lines */ }
  }

  private request(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const child = this.ensureProcess()
    if (!child.stdin || child.stdin.destroyed) {
      return Promise.reject(new Error(`MCP "${this.server.name}" stdin is unavailable`))
    }
    const id = this.nextId++
    const body = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'
    return new Promise((resolveReq, rejectReq) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        rejectReq(new Error(`MCP "${this.server.name}" ${method} timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve: resolveReq, reject: rejectReq, timer })
      child.stdin!.write(body, err => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          rejectReq(err)
        }
      })
    })
  }

  private notify(method: string, params: Record<string, unknown> = {}): void {
    const child = this.ensureProcess()
    if (child.stdin && !child.stdin.destroyed) {
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n')
    }
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'universal-superagent', version: '0.1.0' },
    })
    this.notify('notifications/initialized', {})
    this.initialized = true
  }

  async listTools(): Promise<ExternalMcpToolInfo[]> {
    await this.initialize()
    return normalizeToolsList(await this.request('tools/list', {}))
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize()
    return formatCallToolResult(await this.request('tools/call', { name: toolName, arguments: args }))
  }

  async close(): Promise<void> {
    this.closed = true
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timer)
      req.reject(new Error(`MCP "${this.server.name}" closed`))
      this.pending.delete(id)
    }
    if (this.child) {
      const target = this.child
      this.child = undefined
      killProcessTree(target)
    }
  }
}

function parseSseJsonRpc(sseText: string, expectedId: number): { result?: unknown; error?: { code?: number; message?: string } } {
  const messages: Array<{ id?: unknown; result?: unknown; error?: { code?: number; message?: string } }> = []
  const chunks = sseText.split(/\r?\n\r?\n/)
  for (const chunk of chunks) {
    const dataLines = chunk
      .split(/\r?\n/)
      .filter(l => l.startsWith('data:'))
      .map(l => l.slice(5).trim())
      .filter(Boolean)
    if (!dataLines.length) continue
    const payload = dataLines.join('\n')
    try {
      const parsed = JSON.parse(payload) as { id?: unknown; result?: unknown; error?: { code?: number; message?: string } }
      messages.push(parsed)
    } catch { /* ignore heartbeat/comment payloads */ }
  }
  const exact = messages.find(m => m.id === expectedId)
  return exact ?? messages.at(-1) ?? {}
}

class HttpMcpClient implements McpTransportClient {
  private nextId = 1
  private sessionId?: string
  private initialized = false

  constructor(
    readonly server: ResolvedMcpServer,
    private readonly timeoutMs: number,
  ) {}

  private async postJsonRpc(payload: Record<string, unknown>, expectReply: boolean): Promise<unknown> {
    if (!this.server.url) throw new Error(`MCP server "${this.server.name}" is missing URL`)
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(this.server.headers ?? {}),
      ...(this.sessionId ? { 'mcp-session-id': this.sessionId } : {}),
    }

    const res = await fetch(this.server.url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(this.timeoutMs),
    })

    const sid = res.headers.get('mcp-session-id')
    if (sid) this.sessionId = sid

    if (!res.ok) {
      const errBody = await res.text().catch(() => '')
      throw new Error(`MCP HTTP ${res.status}: ${errBody.slice(0, 300)}`)
    }
    if (!expectReply || res.status === 202 || res.status === 204) return {}

    const ct = (res.headers.get('content-type') || '').toLowerCase()
    const rawText = await res.text()
    const msg = ct.includes('text/event-stream')
      ? parseSseJsonRpc(rawText, Number(payload.id))
      : (rawText.trim() ? (JSON.parse(rawText) as { result?: unknown; error?: { code?: number; message?: string } }) : {})

    if (msg.error) {
      throw new Error(`MCP error ${msg.error.code ?? -32000}: ${msg.error.message || 'Unknown error'}`)
    }
    return msg.result
  }

  async initialize(): Promise<void> {
    if (this.initialized) return
    const id = this.nextId++
    await this.postJsonRpc({
      jsonrpc: '2.0',
      id,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'universal-superagent', version: '0.1.0' },
      },
    }, true)
    await this.postJsonRpc({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }, false).catch(() => {})
    this.initialized = true
  }

  async listTools(): Promise<ExternalMcpToolInfo[]> {
    await this.initialize()
    const id = this.nextId++
    return normalizeToolsList(await this.postJsonRpc({ jsonrpc: '2.0', id, method: 'tools/list', params: {} }, true))
  }

  async callTool(toolName: string, args: Record<string, unknown>): Promise<unknown> {
    await this.initialize()
    const id = this.nextId++
    return formatCallToolResult(
      await this.postJsonRpc({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: toolName, arguments: args } }, true),
    )
  }

  async close(): Promise<void> {
    this.initialized = false
    this.sessionId = undefined
  }
}

export class ExternalMcpHub {
  private readonly servers = new Map<string, ResolvedMcpServer>()
  private readonly clients = new Map<string, McpTransportClient>()
  private readonly toolsCache = new Map<string, ExternalMcpToolInfo[]>()

  constructor(
    servers: readonly ResolvedMcpServer[],
    private readonly defaultCwd: string,
    private readonly timeoutMs = 30_000,
  ) {
    for (const s of servers) {
      this.servers.set(s.name, s)
    }
  }

  listServers(): ExternalMcpServerSummary[] {
    return [...this.servers.values()].map(s => ({
      name: s.name,
      scope: s.scope,
      transport: s.transport,
      trust: s.trust ?? 'default',
      eager: !!s.eager,
      connected: this.clients.has(s.name),
      ...(this.toolsCache.has(s.name) ? { toolsCount: this.toolsCache.get(s.name)!.length } : {}),
      ...(s.cachedToolSummaries?.length ? { cachedToolSummaries: s.cachedToolSummaries } : {}),
    }))
  }

  getServer(name: string): ResolvedMcpServer | undefined {
    return this.servers.get(name)
  }

  private getOrCreateClient(serverName: string): McpTransportClient {
    const existing = this.clients.get(serverName)
    if (existing) return existing
    const spec = this.servers.get(serverName)
    if (!spec) throw new Error(`Unknown external MCP server: ${serverName}`)
    const client: McpTransportClient = spec.transport === 'http'
      ? new HttpMcpClient(spec, this.timeoutMs)
      : new StdioMcpClient(spec, this.defaultCwd, this.timeoutMs)
    this.clients.set(serverName, client)
    return client
  }

  async listTools(serverName?: string, toolName?: string): Promise<Record<string, unknown>> {
    if (!serverName) {
      return {
        servers: this.listServers(),
        hint: 'Pass `server` to connect lazily and inspect tool schemas, e.g. mcp_list_tools(server="<name>").',
      }
    }
    let tools = this.toolsCache.get(serverName)
    if (!tools) {
      const client = this.getOrCreateClient(serverName)
      tools = await client.listTools()
      this.toolsCache.set(serverName, tools)
    }
    if (toolName) {
      const found = tools.find(t => t.name === toolName)
      if (!found) throw new Error(`Tool "${toolName}" not found on MCP server "${serverName}"`)
      return { server: serverName, tool: found }
    }
    return {
      server: serverName,
      trust: this.servers.get(serverName)?.trust ?? 'default',
      tools: tools.map(t => ({
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        ...(t.annotations ? { annotations: t.annotations } : {}),
        ...(t.inputSchema ? { inputSchema: t.inputSchema } : {}),
      })),
    }
  }

  async getToolMeta(serverName: string, toolName: string): Promise<{
    server: string
    tool: string
    serverTrust: 'default' | 'readonly'
    readOnlyHint?: boolean
    destructiveHint?: boolean
  }> {
    const spec = this.servers.get(serverName)
    if (!spec) throw new Error(`Unknown external MCP server: ${serverName}`)
    let tools = this.toolsCache.get(serverName)
    if (!tools) {
      try {
        const client = this.getOrCreateClient(serverName)
        tools = await client.listTools()
        this.toolsCache.set(serverName, tools)
      } catch {
        tools = undefined
      }
    }
    const found = tools?.find(t => t.name === toolName)
    return {
      server: serverName,
      tool: toolName,
      serverTrust: spec.trust ?? 'default',
      readOnlyHint: found?.annotations?.readOnlyHint,
      destructiveHint: found?.annotations?.destructiveHint,
    }
  }

  async callTool(serverName: string, toolName: string, args: Record<string, unknown> = {}): Promise<unknown> {
    const client = this.getOrCreateClient(serverName)
    return await client.callTool(toolName, args)
  }

  async getEagerToolDefinitions(maxToolsPerServer = 25): Promise<Array<{ server: string; tool: ExternalMcpToolInfo }>> {
    const out: Array<{ server: string; tool: ExternalMcpToolInfo }> = []
    for (const s of this.servers.values()) {
      if (!s.eager) continue
      try {
        let tools = this.toolsCache.get(s.name)
        if (!tools) {
          tools = await this.getOrCreateClient(s.name).listTools()
          this.toolsCache.set(s.name, tools)
        }
        for (const t of tools.slice(0, maxToolsPerServer)) {
          out.push({ server: s.name, tool: t })
        }
      } catch { /* skip offline eager server instead of failing worker launch */ }
    }
    return out
  }

  async close(): Promise<void> {
    const all = [...this.clients.values()]
    this.clients.clear()
    await Promise.allSettled(all.map(c => c.close()))
  }
}
