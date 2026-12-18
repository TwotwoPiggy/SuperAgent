/** Paginated Inline & Spill resource reader implementing Chain of Recall and role-scoped access control. */
import {
  pruneCustomizationsForExecution, readResolvedSkillFile, resolveCustomizations,
  type ResolvedWorkspaceCustomizations,
} from '../customizations/index.js'
import { UserError } from '../domain/errors.js'
import { latestReport, reached, runningAssignment, threadKey } from '../domain/model.js'
import type { Ticket, Trigger } from '../domain/model.js'
import type { JobLogProvider, KnowledgeProvider, TranscriptProvider } from '../domain/ports.js'
import { readSanshengResource } from '../infra/bridges.js'
import type { Store } from '../storage/store.js'
import {
  ASSIGNMENTS_PAGE_SIZE, INPUTS_PAGE_SIZE, assignmentLine, batchLine, decisionCard, decisionDetails,
  inputLine, inputResource, newestPage, preview, textPage, threadCard, ticketCard, ticketDetails,
  triggerCard, triggerMessage, type TicketThread,
} from './cards.js'
import { builtInParts, type Prompts } from './prompts.js'
import { readZhifangsiResource, type ZhifangsiResourceCli } from './zhifangsi-resources.js'

export const RESOURCES: readonly { name: string; holds: string; executor?: true }[] = [
  { name: 'tickets', holds: 'ticket cards, newest first' },
  { name: 'triggers', holds: 'trigger cards with disposition, newest first' },
  { name: 'threads', holds: 'subscribed threads, newest activity first' },
  { name: 'thread/<key>', holds: 'one thread with its tickets, decisions, and triggers', executor: true },
  { name: 'decisions', holds: 'decisions, newest first' },
  { name: 'decision/<id>', holds: 'one decision with its audit' },
  { name: 'ticket/<id>', holds: 'ticket details, threads, assignments, inputs, and resource pointers', executor: true },
  { name: 'ticket/<id>/assignment', holds: 'full assignment text', executor: true },
  { name: 'ticket/<id>/assignments', holds: 'paginated assignments', executor: true },
  { name: 'ticket/<id>/inputs', holds: 'paginated inputs', executor: true },
  { name: 'ticket/<id>/input/<id>', holds: 'full text of one delivered input', executor: true },
  { name: 'ticket/<id>/result', holds: 'latest report summary', executor: true },
  { name: 'ticket/<id>/report/<id>', holds: 'report of one assignment', executor: true },
  { name: 'ticket/<id>/transcript', holds: 'worker execution transcript entries', executor: true },
  { name: 'ticket/<id>/jobs', holds: 'command & background jobs owned by this ticket', executor: true },
  { name: 'job/<id>', holds: 'paginated command/job log output with ticket back-link', executor: true },
  { name: 'trigger/<id>', holds: 'full trigger text, disposition, and thread neighbours', executor: true },
  { name: 'settings', holds: 'settings overview' },
  { name: 'settings/<block>', holds: 'full settings block' },
  { name: 'prompts', holds: 'current prompt revision and history' },
  { name: 'prompts/<revision>', holds: 'one prompt revision or current', executor: true },
  { name: 'prompts/defaults', holds: 'built-in prompt templates' },
  { name: 'customizations', holds: 'resolved global + project rules, skills, and external MCP servers', executor: true },
  { name: 'skills', holds: 'available global + project skills index', executor: true },
  { name: 'skill/<name>', holds: 'full SKILL.md or contained skill file', executor: true },
  { name: 'rules', holds: 'resolved global + project instruction rules index', executor: true },
  { name: 'rule/<id>', holds: 'full instruction rule content', executor: true },
  { name: 'yongle/search:<query>', holds: 'compact Yongle Dadian knowledge hits with read pointers', executor: true },
  { name: 'yongle/<level>/<id>', holds: 'paginated full body of a Yongle Dadian knowledge entry', executor: true },
  { name: 'sansheng/board', holds: 'sansheng-liubu active task HUD (.sansheng/TASK.md)', executor: true },
  { name: 'sansheng/<id>', holds: 'paginated sansheng-liubu object (BIZ/TASK/REQ/UAT/ALIGN) with bidirectional recall pointers', executor: true },
  { name: 'zfs/index', holds: 'zhifangsi workspace wiki index (modules, workflows, invariants)', executor: true },
  { name: 'zfs/map', holds: 'zhifangsi codebase strategic map (CLI or CODEBASE_MAP.md fallback)', executor: true },
  { name: 'zfs/module/<name>', holds: 'zhifangsi module contract markdown', executor: true },
  { name: 'zfs/invariant/<id>', holds: 'zhifangsi architectural invariant rule markdown', executor: true },
  { name: 'zfs/workflow/<name>', holds: 'zhifangsi workflow trace markdown', executor: true },
  { name: 'zfs/skeleton/<target>', holds: 'zhifangsi 1-hop neighborhood code skeleton (paginated)', executor: true },
]

export interface ResourceContext {
  store: Store
  prompts: Prompts
  transcripts?: TranscriptProvider
  jobs?: JobLogProvider
  knowledge?: KnowledgeProvider
  customizations?: (ticketId?: string) => ResolvedWorkspaceCustomizations | undefined
  zhifangsiCli?: ZhifangsiResourceCli
}

const DEFAULT_PAGE_CHARS = 4000

const readableTrigger = (store: Store, ticket: Ticket, trigger: Trigger): boolean =>
  reached(ticket, trigger, k => store.threads.get(k))
  || ticket.origin.triggerIds.includes(trigger.id)
  || trigger.threads.some(ref => ticket.follows?.some(follow => follow.thread === threadKey(ref)))

const ticketThreads = (store: Store, ticket: Ticket): TicketThread[] => {
  const keys = new Set<string>()
  for (const t of store.threads.list()) if (t.subscriptions.includes(ticket.id)) keys.add(t.key)
  for (const f of ticket.follows ?? []) keys.add(f.thread)
  return [...keys].map(k => {
    const thread = store.threads.get(k)
    const bound = ticket.follows?.some(f => f.thread === k) ? { bound: true as const } : {}
    const context = thread?.context?.includes(ticket.id) ? { context: true as const } : {}
    return { thread: k, ...bound, ...context }
  })
}

function paginateList<T>(offset: number, limit: number | undefined, fetch: (o: number, c: number) => T[]) {
  const size = Math.min(limit ?? 20, 50)
  const items = fetch(offset, size + 1)
  return { items: items.slice(0, size), next_offset: items.length > size ? offset + size : null }
}

function requireMain(ticketId?: string): void {
  if (ticketId) throw new Error('This resource belongs to the Router (main session) only')
}

function requireTicket(store: Store, requestedId: string, scopeTicketId?: string): Ticket {
  if (scopeTicketId && scopeTicketId !== requestedId) throw new Error('Workers may read only their own ticket')
  const ticket = store.tickets.get(requestedId)
  if (!ticket) throw new UserError('unknownTicket')
  return ticket
}

export async function readResource(
  ctx: ResourceContext,
  resource: string,
  offset = 0,
  limit?: number,
  workerTicketId?: string,
): Promise<Record<string, unknown>> {
  const { store, prompts } = ctx

  if (resource === 'tickets') {
    requireMain(workerTicketId)
    const all = store.tickets.list()
    return paginateList(offset, limit, (o, c) => all.slice(o, o + c).map(ticketCard))
  }
  if (resource === 'triggers') {
    requireMain(workerTicketId)
    return paginateList(offset, limit, (o, c) =>
      store.read.recentTriggers(o, c).map(t => triggerCard(t, store.triggers.disposition(t.id))))
  }
  if (resource === 'threads') {
    requireMain(workerTicketId)
    const threads = store.read.subscribedThreads().sort((a, b) => (b.lastAt ?? b.createdAt).localeCompare(a.lastAt ?? a.createdAt))
    return paginateList(offset, limit, (o, c) => threads.slice(o, o + c).map(t => threadCard(t, String(t.meta.label ?? t.key))))
  }
  if (resource === 'decisions') {
    requireMain(workerTicketId)
    return paginateList(offset, limit, (o, c) => store.read.recentDecisions(o, c).map(decisionCard))
  }
  if (resource.startsWith('decision/')) {
    requireMain(workerTicketId)
    const id = resource.slice('decision/'.length)
    const d = store.decisions.get(id)
    if (!d) throw new Error('Unknown decision')
    return decisionDetails(d)
  }
  if (resource.startsWith('thread/')) {
    const keyVal = resource.slice('thread/'.length)
    const thread = store.threads.get(keyVal)
    const scopeTicket = workerTicketId ? store.tickets.get(workerTicketId) : undefined
    if (!thread || (workerTicketId && !(thread.subscriptions.includes(workerTicketId) || scopeTicket?.follows?.some(f => f.thread === keyVal)))) {
      throw new Error('Unknown or inaccessible thread')
    }
    const triggers = store.read.threadPage(keyVal, offset, limit ?? 20).map(t => ({
      trigger_id: t.id, actor: t.actor.id, human: t.human, at: t.at, preview: preview(t.text), chars: t.text.length, read: `trigger/${t.id}`,
    }))
    return {
      ...threadCard(thread, String(thread.meta.label ?? thread.key)),
      decisions: store.decisions.byThread(keyVal).slice(-5).reverse().map(decisionCard),
      triggers,
    }
  }
  if (resource.startsWith('trigger/')) {
    const id = resource.slice('trigger/'.length)
    const t = store.triggers.get(id)
    if (!t) throw new UserError('unknownTrigger')
    if (workerTicketId) {
      const ticket = requireTicket(store, workerTicketId)
      if (!readableTrigger(store, ticket, t)) throw new UserError('notReached')
    }
    const primary = threadKey(t.threads[0]!)
    const neighbours = store.read.neighbours(primary, t.at, t.id)
    const page = textPage(resource, t.text, offset, limit ?? DEFAULT_PAGE_CHARS)
    return {
      ...page,
      trigger_id: t.id,
      source: t.source,
      thread: primary,
      actor: t.actor.id,
      human: t.human,
      at: t.at,
      ...(t.url ? { source_url: t.url } : {}),
      ...(offset === 0 ? {
        disposition: store.triggers.disposition(t.id),
        neighbours: {
          ...(neighbours.before ? { before: triggerMessage(neighbours.before) } : {}),
          ...(neighbours.after ? { after: triggerMessage(neighbours.after) } : {}),
        },
      } : {}),
    }
  }
  if (resource.startsWith('ticket/')) {
    const rest = resource.slice('ticket/'.length)
    const slash = rest.indexOf('/')
    const id = slash === -1 ? rest : rest.slice(0, slash)
    const sub = slash === -1 ? '' : rest.slice(slash + 1)
    const ticket = requireTicket(store, id, workerTicketId)

    if (!sub) {
      const batch = ticket.origin.triggerIds.filter(tid => tid !== ticket.origin.triggerId).flatMap(tid => store.triggers.get(tid) ?? [])
      return ticketDetails(ticket, ticketThreads(store, ticket), batch, !!workerTicketId)
    }
    if (sub === 'assignment') {
      return textPage(resource, ticket.execution?.assignment ?? '', offset, limit ?? DEFAULT_PAGE_CHARS)
    }
    if (sub === 'assignments') {
      return newestPage(ticket.assignments, offset, limit ?? ASSIGNMENTS_PAGE_SIZE, item => assignmentLine(ticket, item), resource)
    }
    if (sub === 'inputs') {
      return newestPage(ticket.inputs, offset, limit ?? INPUTS_PAGE_SIZE, item => inputLine(ticket, item, !!workerTicketId), resource)
    }
    if (sub.startsWith('input/')) {
      const inputId = sub.slice('input/'.length)
      const input = ticket.inputs.find(i => i.id === inputId || inputResource(ticket.id, i.id) === resource)
      if (!input) throw new Error('Unknown ticket input')
      return textPage(resource, JSON.stringify(input, null, 2), offset, limit ?? DEFAULT_PAGE_CHARS)
    }
    if (sub === 'result') {
      const report = latestReport(ticket)
      return textPage(resource, report?.summary ?? '', offset, limit ?? DEFAULT_PAGE_CHARS)
    }
    if (sub.startsWith('report/')) {
      const assignId = sub.slice('report/'.length)
      const assign = ticket.assignments.find(a => a.id === assignId)
      if (!assign?.report) throw new Error('Unknown assignment report')
      return textPage(resource, assign.report.summary, offset, limit ?? DEFAULT_PAGE_CHARS)
    }
    if (sub === 'transcript') {
      const entries = ctx.transcripts ? await ctx.transcripts.inspect(ticket.id, limit ?? 30) : []
      return { resource, ticket_id: ticket.id, running_assignment: runningAssignment(ticket)?.id ?? null, entries }
    }
    if (sub === 'jobs') {
      const allJobs = ctx.jobs?.listJobs?.(ticket.id) ?? []
      return newestPage(allJobs, offset, limit ?? 20, j => ({
        job_id: j.id,
        command: j.command,
        status: j.status,
        ...(j.exitCode !== undefined ? { exit_code: j.exitCode } : {}),
        started_at: j.startedAt,
        ...(j.finishedAt ? { finished_at: j.finishedAt } : {}),
        read: `job/${j.id}`,
      }), resource)
    }
    throw new Error(`Unknown ticket resource: ${resource}`)
  }
  if (resource.startsWith('job/')) {
    const id = resource.slice('job/'.length)
    const snap = ctx.jobs?.readJobLog(id)
    if (!snap) throw new Error(`Unknown job: ${id}`)
    if (workerTicketId && snap.ownerId !== workerTicketId) {
      throw new Error('Workers may read only their own job logs')
    }
    const page = textPage(resource, snap.content, offset, limit ?? DEFAULT_PAGE_CHARS)
    return {
      ...page,
      job_id: snap.id,
      owner_id: snap.ownerId,
      command: snap.command,
      status: snap.status,
      ...(snap.exitCode !== undefined ? { exit_code: snap.exitCode } : {}),
      started_at: snap.startedAt,
      ...(snap.finishedAt ? { finished_at: snap.finishedAt } : {}),
      ...(snap.ownerId !== 'global' ? { ticket: `ticket/${snap.ownerId}` } : {}),
    }
  }
  if (resource === 'settings') {
    requireMain(workerTicketId)
    return { settings: store.settings() }
  }
  if (resource.startsWith('settings/')) {
    requireMain(workerTicketId)
    const block = resource.slice('settings/'.length)
    const settings = store.settings()
    if (block === 'policy' || block === 'eval' || block === 'executor' || block === 'bridges' || block === 'workspaces' || block === 'customizations') {
      return { block, value: settings[block] }
    }
    if (block === 'pause') return { block, value: { paused: settings.paused } }
    if (block.startsWith('source:')) {
      const id = block.slice('source:'.length)
      return { block, value: settings.sources[id] ?? null }
    }
    throw new UserError('unknownBlock', { block })
  }
  if (resource === 'prompts') {
    requireMain(workerTicketId)
    return { current: prompts.current(), history: prompts.history(10).map(v => ({ revision: v.revision, savedAt: v.savedAt, source: v.source })) }
  }
  if (resource === 'prompts/defaults') {
    requireMain(workerTicketId)
    return { parts: builtInParts() }
  }
  if (resource.startsWith('prompts/')) {
    const revStr = resource.slice('prompts/'.length)
    const ver = revStr === 'current' ? prompts.current() : prompts.version(Number(revStr))
    if (!ver) throw new UserError('unknownPromptRevision', { revision: revStr })
    return { version: ver }
  }

  const resolveScopeCustomizations = (): ResolvedWorkspaceCustomizations => {
    if (ctx.customizations) {
      const provided = ctx.customizations(workerTicketId)
      if (provided) return provided
    }
    const settings = store.settings()
    const ticket = workerTicketId ? store.tickets.get(workerTicketId) : undefined
    const defaultWs = settings.workspaces.find(w => w.default)?.path ?? settings.workspaces[0]?.path
    const baseResolved = resolveCustomizations({
      workspaceDir: ticket?.execution?.workspaceDir ?? defaultWs,
      worktreeDir: ticket?.execution?.directory,
      settings,
      promptConfig: prompts.current().config,
    })
    return ticket?.execution ? pruneCustomizationsForExecution(baseResolved, ticket.execution) : baseResolved
  }

  if (resource === 'customizations') {
    const resolved = resolveScopeCustomizations()
    return {
      workspace_dir: resolved.workspaceDir ?? null,
      worktree_dir: resolved.worktreeDir ?? null,
      effective_customizations_config: resolved.effectiveCustomizationsConfig,
      instruction_rules: resolved.instructionRules.map(r => ({
        id: r.id, name: r.name, scope: r.scope, always_apply: r.alwaysApply,
        ...(r.globs ? { globs: r.globs } : {}),
        read: `rule/${r.id}`,
      })),
      effective_policy_rules: resolved.effectivePolicyRules,
      skills: resolved.skills.map(s => ({
        name: s.name, scope: s.scope, source_kind: s.sourceKind, description: s.description, read: `skill/${s.name}`,
      })),
      mcp_servers: resolved.mcpServers.map(m => ({
        name: m.name, scope: m.scope, transport: m.transport, trust: m.trust ?? 'default',
        ...(m.eager ? { eager: true } : {}),
        ...(m.cachedToolSummaries ? { cached_tools_count: m.cachedToolSummaries.length } : {}),
      })),
      hooks: resolved.hooks.map(h => ({
        id: h.id, name: h.name, scope: h.scope, format: h.format,
        events: [...new Set(h.handlers.map(item => item.event))],
        handlers_count: h.handlers.length,
        source_path: h.sourcePath,
      })),
      warnings: resolved.warnings,
    }
  }
  if (resource === 'hooks') {
    const resolved = resolveScopeCustomizations()
    return paginateList(offset, limit, (o, c) =>
      resolved.hooks.slice(o, c + o).map(h => ({
        id: h.id,
        name: h.name,
        scope: h.scope,
        format: h.format,
        source_path: h.sourcePath,
        handlers: h.handlers.map(item => ({
          event: item.event,
          ...(item.matcher ? { matcher: item.matcher } : {}),
          command: item.command,
          timeout_seconds: item.timeoutSeconds,
        })),
      })))
  }
  if (resource === 'skills') {
    const resolved = resolveScopeCustomizations()
    return paginateList(offset, limit, (o, c) =>
      resolved.skills.slice(o, o + c).map(s => ({
        name: s.name,
        scope: s.scope,
        source_kind: s.sourceKind,
        description: s.description,
        read: `skill/${s.name}`,
      })))
  }
  if (resource.startsWith('skill/')) {
    const rest = resource.slice('skill/'.length).trim()
    if (!rest) throw new Error('Skill name is required')
    const slash = rest.indexOf('/')
    const skillName = slash === -1 ? rest : rest.slice(0, slash)
    const subpath = slash === -1 ? undefined : rest.slice(slash + 1)
    const resolved = resolveScopeCustomizations()
    const found = resolved.skills.find(s => s.name === skillName)
    if (!found) throw new Error(`Unknown skill: ${skillName}`)
    return readResolvedSkillFile(found, subpath, offset, limit ?? DEFAULT_PAGE_CHARS)
  }
  if (resource === 'rules') {
    const resolved = resolveScopeCustomizations()
    return paginateList(offset, limit, (o, c) =>
      resolved.instructionRules.slice(o, o + c).map(r => ({
        id: r.id,
        name: r.name,
        scope: r.scope,
        always_apply: r.alwaysApply,
        ...(r.globs ? { globs: r.globs } : {}),
        ...(r.description ? { description: r.description } : {}),
        byte_length: r.byteLength,
        read: `rule/${r.id}`,
      })))
  }
  if (resource.startsWith('rule/')) {
    const ruleId = resource.slice('rule/'.length).trim()
    if (!ruleId) throw new Error('Rule ID is required')
    const resolved = resolveScopeCustomizations()
    const found = resolved.instructionRules.find(r => r.id === ruleId)
    if (!found) throw new Error(`Unknown rule: ${ruleId}`)
    const page = textPage(resource, found.content, offset, limit ?? DEFAULT_PAGE_CHARS)
    return {
      ...page,
      rule_id: found.id,
      name: found.name,
      scope: found.scope,
      source_path: found.sourcePath,
      always_apply: found.alwaysApply,
      ...(found.globs ? { globs: found.globs } : {}),
    }
  }
  if (resource.startsWith('yongle/')) {
    const rest = resource.slice('yongle/'.length).trim()
    if (!rest) throw new Error('Yongle resource path is required (use yongle/search:<query> or yongle/<level>/<id>)')
    if (!ctx.knowledge) {
      return {
        resource,
        available: false,
        error: 'Yongle Dadian knowledge bridge is not active on this Daemon.',
      }
    }
    const settings = store.settings()
    const ticket = workerTicketId ? store.tickets.get(workerTicketId) : undefined
    const defaultWs = settings.workspaces.find(w => w.default)?.path ?? settings.workspaces[0]?.path
    const workspaceDir = ticket?.execution?.workspaceDir ?? defaultWs

    if (rest.startsWith('search:')) {
      const query = rest.slice('search:'.length).trim()
      if (!query) throw new Error('Search query is required for yongle/search:<query>')
      const hits = await ctx.knowledge.search(query, {
        level: 'auto',
        limit: Math.max(1, Math.min(10, limit ?? 5)),
        workspaceDir,
      })
      return {
        resource,
        available: true,
        query,
        hits,
      }
    }

    const slash = rest.indexOf('/')
    const level = slash > 0 ? rest.slice(0, slash).trim() : 'auto'
    const id = slash > 0 ? rest.slice(slash + 1).trim() : rest
    if (!id) throw new Error(`Invalid yongle entry resource: ${resource}`)
    const entry = await ctx.knowledge.readEntry(level, id, {
      offset,
      limit: limit ?? DEFAULT_PAGE_CHARS,
      workspaceDir,
    })
    if (!entry) {
      return {
        resource,
        available: true,
        found: false,
        error: `Yongle knowledge entry not found: ${rest}`,
      }
    }
    return {
      resource,
      available: true,
      found: true,
      ...entry,
    }
  }
  if (resource === 'sansheng/board' || resource.startsWith('sansheng/')) {
    const targetId = resource.slice('sansheng/'.length).trim()
    if (!targetId) throw new Error('Sansheng resource id is required')
    const settings = store.settings()
    const ticket = workerTicketId ? store.tickets.get(workerTicketId) : undefined
    if (workerTicketId && !ticket) throw new UserError('unknownTicket')
    const defaultWs = ctx.customizations?.(workerTicketId)?.workspaceDir
      ?? settings.workspaces.find(w => w.default)?.path
      ?? settings.workspaces[0]?.path
    const scopedDirs = workerTicketId
      ? [ticket?.execution?.directory, ticket?.execution?.workspaceDir].filter((d): d is string => Boolean(d))
      : [defaultWs].filter((d): d is string => Boolean(d))

    let snapshot
    for (const dir of scopedDirs) {
      snapshot = readSanshengResource(dir, targetId)
      if (snapshot) break
    }
    if (!snapshot) throw new Error(`Unknown sansheng resource: ${targetId}`)
    const page = textPage(resource, snapshot.content, offset, limit ?? DEFAULT_PAGE_CHARS)
    return {
      ...page,
      sansheng_id: snapshot.id,
      kind: snapshot.kind,
      source_path: snapshot.sourcePath,
      related: snapshot.related,
    }
  }
  if (resource.startsWith('zfs/')) {
    const settings = store.settings()
    const ticket = workerTicketId ? store.tickets.get(workerTicketId) : undefined
    if (workerTicketId && !ticket) throw new UserError('unknownTicket')
    const defaultWs = ctx.customizations?.(workerTicketId)?.workspaceDir
      ?? settings.workspaces.find(w => w.default)?.path
      ?? settings.workspaces[0]?.path
    return await readZhifangsiResource({
      resource,
      workspaceDir: ticket?.execution?.workspaceDir ?? defaultWs,
      worktreeDir: ticket?.execution?.directory,
      settings,
      offset,
      limit: limit ?? DEFAULT_PAGE_CHARS,
      execCli: ctx.zhifangsiCli,
    })
  }
  throw new Error(`Unknown resource: ${resource}`)
}
