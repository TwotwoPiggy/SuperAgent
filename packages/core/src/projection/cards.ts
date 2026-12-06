/** Compact, bounded model-facing projections (Inline & Spill + Chain of Recall). */
import { latestReport, reasonText, threadKey, ticketStage } from '../domain/index.js'
import type { Decision, Mandate, Thread, Ticket, TicketInput, Trigger, TriggerDisposition } from '../domain/model.js'

export const TRIGGER_INLINE_CHARS = 600
export const ASSIGNMENT_INLINE_CHARS = 1500
export const INPUTS_PAGE_SIZE = 10
export const ASSIGNMENTS_PAGE_SIZE = 3
const INPUT_TEXT_INLINE = 80

export function preview(text: string): string {
  return text.replace(/\s+/g, ' ').slice(0, 160)
}

export const inputResource = (ticketId: string, inputId: string): string => `ticket/${ticketId}/input/${inputId}`

export const batchLine = (trigger: Trigger) => ({
  trigger_id: trigger.id,
  from: trigger.actor.id,
  at: trigger.at,
  preview: preview(trigger.text),
  read: `trigger/${trigger.id}`,
})

export const capped = (text: string, limit: number, read: string) =>
  text.length <= limit ? { text } : { text: `${text.slice(0, limit)}…`, chars: text.length, read }

export function triggerMessage(
  trigger: Trigger,
  link: { source_url?: string; source_url_read?: string } = {},
  note?: string,
  repliesTo?: Trigger,
) {
  return {
    trigger_id: trigger.id,
    from: trigger.actor.id,
    thread: threadKey(trigger.threads[0]!),
    at: trigger.at,
    ...capped(trigger.text, TRIGGER_INLINE_CHARS, `trigger/${trigger.id}`),
    ...link,
    ...(note ? { routing_note: note } : {}),
    ...(repliesTo ? { replies_to: { trigger_id: repliesTo.id, preview: preview(repliesTo.text) } } : {}),
  }
}

export function triggerCard(trigger: Trigger, disposition?: TriggerDisposition) {
  return {
    trigger_id: trigger.id,
    source: trigger.source,
    ...(trigger.url ? { source_url: trigger.url } : {}),
    actor: trigger.actor.id,
    thread: threadKey(trigger.threads[0]!),
    human: trigger.human,
    at: trigger.at,
    preview: preview(trigger.text),
    chars: trigger.text.length,
    read: `trigger/${trigger.id}`,
    ...(disposition ? {
      disposition: {
        ...(disposition.filtered ? { filtered: reasonText(disposition.filtered) } : {}),
        ...(disposition.decisionId ? { decision_id: disposition.decisionId } : {}),
        delivered_to: disposition.fanout,
      },
    } : {}),
  }
}

export const TICKET_STATES = [
  'person/delivery', 'person/answer', 'person/review', 'person/blocked', 'person/failed',
  'working', 'working/queued', 'idle',
  'completed', 'merged', 'closed', 'dropped', 'stopped',
] as const
export type TicketCardState = typeof TICKET_STATES[number]

function pullOf(ticket: Pick<Ticket, 'follows'>): number | undefined {
  const nums = (ticket.follows ?? [])
    .map(f => f.thread.startsWith('github:') ? Number(f.thread.slice('github:'.length)) : NaN)
    .filter(n => Number.isFinite(n))
  return nums.at(-1)
}

export function cardState(ticket: Ticket): TicketCardState {
  if (ticket.ended) return ticket.ended.outcome
  const stage = ticketStage(ticket)
  if (stage.stage === 'person') return `person/${stage.action}`
  return stage.stage === 'idle' ? 'idle' : stage.stage === 'working' && stage.action ? 'working/queued' : 'working'
}

export function ticketCard(ticket: Ticket) {
  const ended = ticket.ended && { at: ticket.ended.at, by: ticket.ended.by, reason: ticket.ended.reason ?? ticket.ended.outcome }
  const { attention } = ticket
  const pr = pullOf(ticket)
  return {
    ticket_id: ticket.id,
    title: ticket.title,
    state: cardState(ticket),
    strength: ticket.mandate.strength,
    ...(ticket.execution?.workspaceDir ? { workspace_dir: ticket.execution.workspaceDir } : {}),
    ...(pr ? { pr_number: pr } : {}),
    ...(ended ? { ended } : {}),
    ...(attention ? { attention: { question: attention.question, ...attention.triggerId ? { trigger_id: attention.triggerId } : {} } } : {}),
    preview: preview(latestReport(ticket)?.summary ?? ''),
    read: `ticket/${ticket.id}`,
  }
}

const mandateOf = ({ policyVersion: _version, ...mandate }: Mandate) => mandate

export function inputLine(ticket: Ticket, input: TicketInput, worker = false) {
  const read = { read: inputResource(ticket.id, input.id) }
  const names = input.kind === 'trigger' || input.kind === 'resumed' ? { trigger_id: input.triggerId }
    : input.kind === 'reopen' && !worker ? { decision_id: input.decisionId }
    : input.kind !== 'text' ? read
    : input.text.length <= INPUT_TEXT_INLINE ? { text: input.text }
    : { preview: preview(input.text).slice(0, INPUT_TEXT_INLINE), chars: input.text.length, ...read }
  return { kind: input.kind, at: input.at, ...names, ...ticket.undelivered.includes(input.id) ? { undelivered: true } : {} }
}

export function assignmentLine(ticket: Ticket, item: Ticket['assignments'][number]) {
  return {
    id: item.id,
    state: item.state,
    at: item.createdAt,
    ...(item.runner ? { runner: item.runner } : {}),
    ...(item.endedReason ? { ended_reason: reasonText({ code: item.endedReason }) } : {}),
    ...(item.report ? {
      report: {
        state: item.report.state,
        at: item.report.at,
        preview: preview(item.report.summary).slice(0, 100),
        chars: item.report.summary.length,
        read: `ticket/${ticket.id}/report/${item.id}`,
      },
    } : {}),
  }
}

export function newestPage<T, L>(items: readonly T[], offset: number, size: number, line: (item: T) => L, next: string) {
  const newest = items.slice().reverse()
  const more = offset + size < newest.length
  return { items: newest.slice(offset, offset + size).map(line), ...more ? { next_resource: next, next_offset: offset + size } : {} }
}

export interface TicketThread { thread: string; context?: true; bound?: true }

export function ticketDetails(ticket: Ticket, threads: TicketThread[], batch: readonly Trigger[], worker = false) {
  const { preview: _preview, ...card } = ticketCard(ticket)
  return {
    ...card,
    trigger_id: ticket.origin.triggerId,
    ...batch.length ? { batch: batch.map(batchLine) } : {},
    ...worker ? {} : { decision_id: ticket.decisionId },
    threads,
    directory: ticket.execution?.directory,
    ...(ticket.execution?.workspaceDir ? { workspace_dir: ticket.execution.workspaceDir } : {}),
    scope: ticket.mandate.scope,
    requested_by: ticket.mandate.actor.id,
    assignments: newestPage(ticket.assignments, 0, ASSIGNMENTS_PAGE_SIZE, item => assignmentLine(ticket, item), `ticket/${ticket.id}/assignments`),
    inputs: newestPage(ticket.inputs, 0, INPUTS_PAGE_SIZE, input => inputLine(ticket, input, worker), `ticket/${ticket.id}/inputs`),
    assignment: `ticket/${ticket.id}/assignment`,
    result: `ticket/${ticket.id}/result`,
    transcript: `ticket/${ticket.id}/transcript`,
    jobs: `ticket/${ticket.id}/jobs`,
  }
}

export function threadCard(thread: Thread, label: string) {
  return {
    thread: thread.key,
    label,
    source: thread.ref.source,
    tickets: thread.subscriptions,
    ...(thread.evaluating ? { evaluating: { since: thread.evaluating.startedAt, deadline: thread.evaluating.deadline } } : {}),
    pending: thread.pending.length,
    ...(thread.meta.pollError ? { error: preview(String(thread.meta.pollError)) } : {}),
    ...(thread.meta.url ? { url: thread.meta.url } : {}),
    read: `thread/${thread.key}`,
  }
}

export function decisionCard(decision: Decision) {
  return {
    decision_id: decision.id,
    kind: decision.kind,
    reason: reasonText(decision.reason),
    strength: decision.strength,
    thread: decision.threadKey,
    trigger_ids: decision.triggerIds,
    ...(decision.ticketId ? { ticket_id: decision.ticketId } : {}),
    at: decision.at,
    read: `decision/${decision.id}`,
  }
}

export function decisionDetails(decision: Decision) {
  return {
    ...decisionCard(decision),
    ...(decision.mandate ? { mandate: mandateOf(decision.mandate) } : {}),
    ...(decision.audit ? { audit: decision.audit } : {}),
  }
}

export function textPage(resource: string, text: string, offset: number, limit: number) {
  const safeOffset = Math.min(text.length, Math.max(0, Math.floor(Number.isFinite(offset) ? offset : 0)))
  const safeLimit = Math.max(1, Math.min(Math.floor(Number.isFinite(limit) ? limit : 4000), 16_000))
  const end = Math.min(text.length, safeOffset + safeLimit)
  return { resource, offset: safeOffset, total_chars: text.length, next_offset: end < text.length ? end : null, text: text.slice(safeOffset, end) }
}

export function relatedTickets(tickets: readonly Ticket[]) {
  const order = [...tickets].sort((a, b) => Number(!a.ended) === Number(!b.ended) ? b.createdAt.localeCompare(a.createdAt) : a.ended ? 1 : -1)
  return { related_tickets: order.slice(0, 8).map(ticketCard), tickets_total: tickets.length }
}
