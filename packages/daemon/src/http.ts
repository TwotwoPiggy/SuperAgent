/** Loopback / BYOM-authenticated HTTP server for the Web Management Panel, Watchdog, BYOM nodes, and cross-IDE MCP RPC proxy. */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { PromptConflict, UserError, readResource, ticketCard } from '@superagent/core'
import { acceptWsControlUpgrade } from '@superagent/executor'
import { renderPanelHtml } from '@superagent/panel'
import { ZodError } from 'zod'
import { listDecisionCards, listRecentTriggerCards, listThreadCards, type SuperAgentRuntime } from './runtime.js'
import { SettingsConflict } from './settings-service.js'

class RouteError extends Error {
  constructor(readonly status: 400 | 401 | 404, message: string) { super(message) }
}

async function readJsonBody(req: IncomingMessage, maxBytes = 512 * 1024): Promise<unknown> {
  const chunks: Buffer[] = []
  let size = 0
  for await (const chunk of req) {
    const b = Buffer.from(chunk)
    size += b.length
    if (size > maxBytes) throw new RouteError(400, `Request body exceeds ${maxBytes} bytes`)
    chunks.push(b)
  }
  const text = Buffer.concat(chunks).toString('utf8').trim()
  if (!text) return {}
  try { return JSON.parse(text) as unknown }
  catch { throw new RouteError(400, 'Request body is not valid JSON') }
}

function sendJson(res: ServerResponse, status: number, value: unknown): void {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  res.end(JSON.stringify(value))
}

export function sameOriginGuard(req: Pick<IncomingMessage, 'headers'>, port: number): boolean {
  const host = req.headers.host
  if (host && host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) return false
  if (req.headers['x-orchestrator-request'] !== '1') return false
  const origin = req.headers.origin
  return origin === undefined || !host || origin === `http://${host}`
}

function authorizedByomRequest(
  req: Pick<IncomingMessage, 'headers'>,
  port: number,
  byomToken: string | undefined,
  runtime: SuperAgentRuntime,
  nodeIdHint?: string,
): boolean {
  const auth = req.headers.authorization
  const bearer = typeof auth === 'string' && auth.startsWith('Bearer ') ? auth.slice('Bearer '.length).trim() : undefined
  if (bearer && runtime.executor.byomBroker.validateSessionToken(bearer, nodeIdHint) && req.headers['x-orchestrator-request'] === '1') {
    return true
  }
  if (byomToken) {
    if (auth === `Bearer ${byomToken}` && req.headers['x-orchestrator-request'] === '1') return true
    return false
  }
  return sameOriginGuard(req, port)
}

function mapError(error: unknown): [number, Record<string, unknown>] {
  if (error instanceof ZodError) {
    return [400, { error: 'Validation failed', issues: error.issues.map(i => ({ path: i.path.join('.'), message: i.message })) }]
  }
  if (error instanceof RouteError) return [error.status, { error: error.message }]
  if (error instanceof UserError) return [error.missing ? 404 : 400, { error: error.message, code: error.code, values: error.values }]
  if (error instanceof SettingsConflict || error instanceof PromptConflict) return [409, { error: error.message }]
  return [500, { error: error instanceof Error ? error.message : String(error) }]
}

export interface HttpServerHandle {
  server: Server
  port: number
  url: string
  close(): Promise<void>
}

export async function startDaemonHttpServer(
  runtime: SuperAgentRuntime,
  options: { host?: string; port?: number; byomToken?: string } = {},
): Promise<HttpServerHandle> {
  const bindHost = options.host ?? '127.0.0.1'
  const byomToken = options.byomToken ?? process.env.SUPERAGENT_BYOM_TOKEN
  let boundPort = options.port ?? 3088

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host || `${bindHost}:${boundPort}`}`)
      const path = url.pathname
      const method = req.method || 'GET'

      if (method === 'GET' && (path === '/' || path === '/panel')) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' })
        res.end(renderPanelHtml({ apiBase: '' }))
        return
      }

      if (!path.startsWith('/api/')) {
        throw new RouteError(404, 'Not found')
      }

      const isByomEdgeRoute = path === '/api/byom/register' || path === '/api/byom/result' || path === '/api/byom/event' || path.startsWith('/api/byom/poll/')
      if (isByomEdgeRoute) {
        const headerNodeHint = typeof req.headers['x-byom-node-id'] === 'string' ? req.headers['x-byom-node-id'].trim() : undefined
        const pollNodeHint = path.startsWith('/api/byom/poll/') ? decodeURIComponent(path.slice('/api/byom/poll/'.length)) : headerNodeHint
        if (!authorizedByomRequest(req, boundPort, byomToken, runtime, pollNodeHint)) {
          sendJson(res, byomToken ? 401 : 403, { error: byomToken ? 'Unauthorized: invalid BYOM bearer token' : 'Forbidden: missing x-orchestrator-request header or invalid origin' })
          return
        }
      } else if (!sameOriginGuard(req, boundPort)) {
        sendJson(res, 403, { error: 'Forbidden: missing x-orchestrator-request header or invalid origin' })
        return
      }

      if (method === 'GET' && path === '/api/state') {
        sendJson(res, 200, runtime.stateView())
        return
      }
      if (method === 'GET' && path === '/api/overview') {
        sendJson(res, 200, runtime.overviewView())
        return
      }
      if (method === 'GET' && path === '/api/tickets') {
        sendJson(res, 200, { items: runtime.store.tickets.list().map(ticketCard) })
        return
      }
      if (method === 'GET' && path === '/api/tickets/raw') {
        sendJson(res, 200, { tickets: runtime.store.tickets.list() })
        return
      }
      if (method === 'GET' && path.startsWith('/api/tickets/') && path.endsWith('/transcript')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length, -'/transcript'.length))
        const limit = Number(url.searchParams.get('limit') || 50)
        const entries = await runtime.executor.transcripts.inspect(id, Number.isFinite(limit) ? limit : 50)
        sendJson(res, 200, { ticket_id: id, entries })
        return
      }
      if (method === 'GET' && path.startsWith('/api/tickets/')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length))
        sendJson(res, 200, await readResource({ store: runtime.store, prompts: runtime.prompts, transcripts: runtime.executor.transcripts }, `ticket/${id}`))
        return
      }
      if (method === 'GET' && path === '/api/threads') {
        sendJson(res, 200, { items: listThreadCards(runtime.store) })
        return
      }
      if (method === 'GET' && path === '/api/threads/raw') {
        sendJson(res, 200, { threads: runtime.store.threads.list() })
        return
      }
      if (method === 'GET' && path === '/api/triggers') {
        sendJson(res, 200, { items: listRecentTriggerCards(runtime.store) })
        return
      }
      if (method === 'GET' && path === '/api/decisions') {
        sendJson(res, 200, { items: listDecisionCards(runtime.store) })
        return
      }
      if (method === 'GET' && path === '/api/evals') {
        sendJson(res, 200, { items: runtime.assessor.listPending() })
        return
      }
      if (method === 'GET' && path === '/api/outbox') {
        sendJson(res, 200, { items: runtime.store.receipts.list(50), idePending: runtime.listIdeOutboxSummary() })
        return
      }
      if (method === 'GET' && path === '/api/jobs') {
        const owner = url.searchParams.get('owner_id') ?? undefined
        sendJson(res, 200, { items: runtime.executor.jobs.list(owner) })
        return
      }
      if (method === 'GET' && path === '/api/byom/nodes') {
        sendJson(res, 200, { nodes: runtime.executor.byomBroker.listNodes() })
        return
      }
      if (method === 'GET' && path === '/api/settings') {
        sendJson(res, 200, runtime.settingsService.view())
        return
      }
      if (method === 'GET' && path === '/api/prompts') {
        sendJson(res, 200, {
          current: runtime.prompts.current(),
          history: runtime.prompts.history(20),
          canary: runtime.canary.getCanary() ?? null,
          canaryEvaluation: runtime.canary.evaluateCanary(),
        })
        return
      }
      if (method === 'GET' && path === '/api/benchmark') {
        const recent = Number(url.searchParams.get('recent') || 20)
        sendJson(res, 200, runtime.benchmarkReport({ recent: Number.isFinite(recent) ? recent : 20 }))
        return
      }
      if (method === 'GET' && path === '/api/sources') {
        sendJson(res, 200, runtime.sources.list().map(k => {
          const inst = runtime.sources.instance(k.kind)
          return {
            kind: k.kind,
            title: k.title,
            description: k.description,
            enabled: inst?.enabled ?? false,
            config: inst?.config ?? {},
            canPoll: !!k.lifecycle?.pollNow,
            revision: runtime.store.blockRevision(`source:${k.kind}`),
          }
        }))
        return
      }
      if (method === 'GET' && path === '/api/watchdog') {
        sendJson(res, 200, runtime.latestWatchdogReport())
        return
      }
      if (method === 'GET' && path === '/api/workspaces') {
        const list = runtime.listWorkspaces()
        sendJson(res, 200, {
          workspaces: list,
          default_workspace: list.find(w => w.default)?.path ?? list[0]?.path ?? runtime.workspaceDir ?? null,
          revision: runtime.store.blockRevision('workspaces'),
        })
        return
      }
      if (method === 'GET' && path === '/api/yongle/drafts') {
        const ws = url.searchParams.get('workspace') ?? undefined
        const drafts = runtime.yongle.listDrafts(ws || runtime.workspaceDir)
        sendJson(res, 200, { ok: true, drafts })
        return
      }
      if (method === 'POST' && path === '/api/yongle/drafts/confirm') {
        const body = await readJsonBody(req) as { draftId?: string; draftPath?: string; targetLevel?: 'project' | 'user' | 'global'; workspace?: string }
        const target = body.targetLevel === 'user' || body.targetLevel === 'global' ? body.targetLevel : 'project'
        const result = runtime.yongle.confirmDraft(
          body.draftPath || body.draftId || '',
          target,
          body.workspace || runtime.workspaceDir,
        )
        sendJson(res, result.ok ? 200 : 400, result)
        return
      }
      if (method === 'GET' && path === '/api/customizations') {
        const ws = url.searchParams.get('workspace') ?? undefined
        sendJson(res, 200, runtime.inspectCustomizations(ws))
        return
      }

      const body = (method === 'POST' || method === 'PUT') ? await readJsonBody(req) as Record<string, unknown> : {}

      if (method === 'POST' && path === '/api/intake') {
        sendJson(res, 200, await runtime.rpc('intake', body))
        return
      }
      if (method === 'POST' && path === '/api/intake/external') {
        sendJson(res, 200, await runtime.rpc('intake_external', body))
        return
      }

      if (method === 'POST' && path === '/api/workspaces') {
        const action = String(body.action || 'add')
        if (action === 'remove') {
          const target = String(body.id ?? body.path ?? '').trim()
          if (!target) throw new RouteError(400, 'id or path is required')
          sendJson(res, 200, await runtime.removeWorkspace(target, 'panel'))
          return
        }
        if (action === 'default') {
          const target = String(body.id ?? body.path ?? '').trim()
          if (!target) throw new RouteError(400, 'id or path is required')
          sendJson(res, 200, await runtime.setDefaultWorkspace(target, 'panel'))
          return
        }
        const pathVal = String(body.path || '').trim()
        if (!pathVal) throw new RouteError(400, 'path is required')
        sendJson(res, 200, await runtime.registerWorkspace({
          id: body.id ? String(body.id) : undefined,
          path: pathVal,
          repository: body.repository ? String(body.repository) : undefined,
          default: typeof body.default === 'boolean' ? body.default : undefined,
        }, 'panel'))
        return
      }

      if (method === 'POST' && path === '/api/executor/pause') {
        sendJson(res, 200, runtime.settingsService.pause(Boolean(body.paused), 'panel'))
        return
      }
      if (method === 'POST' && path.startsWith('/api/tickets/') && path.endsWith('/retry')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length, -'/retry'.length))
        const retryOpts = {
          ...(body.force === true ? { force: true } : {}),
          ...(typeof body.reason === 'string' && body.reason.trim() ? { reason: body.reason.trim() } : {}),
          ...(typeof body.note === 'string' && body.note.trim() ? { note: body.note.trim() } : {}),
        }
        runtime.engine.retryTicket(id, Object.keys(retryOpts).length ? retryOpts : undefined)
        runtime.passes.request()
        sendJson(res, 200, { retried: true, ...(retryOpts.force ? { forced: true } : {}) })
        return
      }
      if (method === 'POST' && path.startsWith('/api/tickets/') && path.endsWith('/stop')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length, -'/stop'.length))
        runtime.engine.stopTicket(id, typeof body.reason === 'string' ? body.reason : undefined)
        runtime.passes.request()
        sendJson(res, 200, { stopped: true })
        return
      }
      if (method === 'POST' && path.startsWith('/api/tickets/') && path.endsWith('/note')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length, -'/note'.length))
        const text = String(body.text || '').trim()
        if (!text) throw new RouteError(400, 'note text is required')
        const updated = runtime.engine.note(id, text)
        runtime.passes.request()
        sendJson(res, 200, { ticket: ticketCard(updated) })
        return
      }
      if (method === 'POST' && path.startsWith('/api/tickets/') && path.endsWith('/reply')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length, -'/reply'.length))
        sendJson(res, 200, await runtime.rpc('ticket_reply', { ...body, ticket_id: id }))
        return
      }
      if (method === 'POST' && path.startsWith('/api/tickets/') && path.endsWith('/guardrail')) {
        const id = decodeURIComponent(path.slice('/api/tickets/'.length, -'/guardrail'.length))
        const result = await runtime.rpc('guardrail_resolve', {
          ticket_id: id,
          action: body.action ?? 'approve',
          ...(body.actorId ? { actor_id: body.actorId } : {}),
          ...(body.fingerprint ? { fingerprint: body.fingerprint } : {}),
        })
        sendJson(res, 200, result)
        return
      }
      if (method === 'POST' && path.startsWith('/api/triggers/') && path.endsWith('/reevaluate')) {
        const id = decodeURIComponent(path.slice('/api/triggers/'.length, -'/reevaluate'.length))
        const requeued = runtime.engine.reevaluate(id)
        runtime.passes.request()
        sendJson(res, 200, { requeued })
        return
      }
      if (method === 'POST' && path.startsWith('/api/decisions/') && path.endsWith('/dismiss')) {
        const id = decodeURIComponent(path.slice('/api/decisions/'.length, -'/dismiss'.length))
        const decision = runtime.engine.dismiss(id)
        sendJson(res, 200, { dismissed: true, decision_id: decision.id })
        return
      }
      if (method === 'POST' && path.startsWith('/api/jobs/') && path.endsWith('/kill')) {
        const id = decodeURIComponent(path.slice('/api/jobs/'.length, -'/kill'.length))
        sendJson(res, 200, { killed: runtime.executor.jobs.kill(id) })
        return
      }
      if (method === 'POST' && path.startsWith('/api/outbox/') && (path.endsWith('/confirm') || path.endsWith('/resend'))) {
        const isResend = path.endsWith('/resend')
        const suffix = isResend ? '/resend' : '/confirm'
        const id = decodeURIComponent(path.slice('/api/outbox/'.length, -suffix.length))
        sendJson(res, 200, await runtime.rpc('outbox_resolve', { id, action: isResend ? 'resend' : 'confirm' }))
        return
      }
      if (method === 'POST' && path.startsWith('/api/sources/') && path.endsWith('/poll')) {
        const kind = decodeURIComponent(path.slice('/api/sources/'.length, -'/poll'.length))
        sendJson(res, 200, await runtime.pollSource(kind))
        return
      }
      if (method === 'PUT' && path.startsWith('/api/settings/')) {
        const block = decodeURIComponent(path.slice('/api/settings/'.length))
        const resSave = await runtime.settingsService.save(block as never, body.value, Number(body.revision ?? 0), 'panel')
        sendJson(res, 200, resSave)
        return
      }
      if (method === 'PUT' && path === '/api/prompts') {
        const src = body.source === 'watchdog' ? 'watchdog' : body.source === 'rsi' ? 'rsi' : 'panel'
        const ver = runtime.prompts.save(body.config as never, Number(body.baseRevision ?? 0), src)
        sendJson(res, 200, { revision: ver.revision })
        return
      }
      if (method === 'POST' && path === '/api/prompts/canary') {
        sendJson(res, 200, await runtime.rpc('prompts_canary', {
          action: body.action ?? 'status',
          ...(body.config ? { config: body.config } : {}),
          ...(typeof body.trafficPercent === 'number' ? { traffic_percent: body.trafficPercent } : {}),
        }))
        return
      }
      if (method === 'POST' && path === '/api/watchdog/probe') {
        const autoHeal = (body.autoHeal === 'safe' || body.autoHeal === 'full' || body.autoHeal === 'off') ? body.autoHeal : 'off'
        const report = await runtime.runWatchdogProbe({
          serverUrl: `http://${bindHost}:${boundPort}`,
          autoHeal,
          stalledMinutes: typeof body.stalledMinutes === 'number' ? body.stalledMinutes : undefined,
        })
        sendJson(res, 200, report)
        return
      }
      if (method === 'POST' && path === '/api/byom/register') {
        sendJson(res, 200, runtime.executor.byomBroker.registerNode(body as never))
        return
      }
      if (method === 'POST' && path.startsWith('/api/byom/poll/')) {
        const nodeId = decodeURIComponent(path.slice('/api/byom/poll/'.length))
        const waitMs = Number(url.searchParams.get('waitMs') || 0)
        const polled = await runtime.executor.byomBroker.waitForTasks(nodeId, Number.isFinite(waitMs) ? waitMs : 0)
        sendJson(res, 200, polled)
        return
      }
      if (method === 'POST' && path === '/api/byom/result') {
        sendJson(res, 200, { accepted: runtime.executor.byomBroker.submitResult(body as never) })
        return
      }
      if (method === 'POST' && path === '/api/byom/event') {
        sendJson(res, 200, { accepted: runtime.executor.byomBroker.receiveNodeEvent(body as never) })
        return
      }
      if (method === 'POST' && path === '/api/byom/dispatch') {
        const nodeId = String(body.nodeId || body.node_id || '')
        const command = String(body.command || '')
        if (!nodeId || !command) throw new RouteError(400, 'nodeId and command are required')
        const node = runtime.executor.byomBroker.listNodes().find(n => n.nodeId === nodeId)
        const cwd = String(body.cwd || node?.workspaces[0] || runtime.workspaceDir || runtime.stateDir)
        const timeoutMs = typeof body.timeoutMs === 'number' ? body.timeoutMs : 30_000
        const result = await runtime.executor.byomBroker.dispatch(nodeId, command, cwd, timeoutMs)
        sendJson(res, 200, result)
        return
      }
      if (method === 'POST' && path === '/api/rpc') {
        const result = await runtime.rpc(String(body.method), (body.params as Record<string, unknown>) ?? {})
        sendJson(res, 200, { ok: true, result })
        return
      }

      throw new RouteError(404, `Unknown API route: ${method} ${path}`)
    } catch (error) {
      const [status, payload] = mapError(error)
      sendJson(res, status, payload)
    }
  })

  server.on('upgrade', (req, socket) => {
    try {
      const url = new URL(req.url ?? '/', `http://${req.headers.host || `${bindHost}:${boundPort}`}`)
      if (url.pathname !== '/api/byom/control') {
        socket.destroy()
        return
      }
      const nodeId = (url.searchParams.get('nodeId') || '').trim()
      const tok = (url.searchParams.get('token') || '').trim()
      if (!nodeId) {
        socket.destroy()
        return
      }
      const tokenAuthorized = byomToken
        ? (tok === byomToken || runtime.executor.byomBroker.validateNodeSessionToken(nodeId, tok))
        : (!tok || runtime.executor.byomBroker.validateNodeSessionToken(nodeId, tok))
      if (!tokenAuthorized) {
        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n')
        socket.destroy()
        return
      }
      const conn = acceptWsControlUpgrade(req, socket, nodeId, () => {
        runtime.executor.byomBroker.detachControlStream(nodeId, conn ?? undefined)
      })
      if (conn) {
        runtime.executor.byomBroker.attachControlStream(nodeId, conn)
      }
    } catch {
      socket.destroy()
    }
  })

  const WHATWG_BAD_PORTS = new Set([6000, 6566, 6665, 6666, 6667, 6668, 6669, 6697, 10080])
  for (let attempt = 0; attempt < 5; attempt++) {
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(options.port ?? 3088, bindHost, () => {
        server.off('error', reject)
        resolve()
      })
    })
    const addr = server.address()
    if (addr && typeof addr === 'object') boundPort = addr.port
    if (options.port === 0 && WHATWG_BAD_PORTS.has(boundPort)) {
      await new Promise<void>(resolve => server.close(() => resolve()))
      continue
    }
    break
  }
  const url = `http://${bindHost}:${boundPort}`
  return {
    server,
    port: boundPort,
    url,
    close: () => {
      runtime.executor.byomBroker.closeControlStreams()
      return new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()))
    },
  }
}
