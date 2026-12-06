/** Converts domain events and worker reports into Router notices and relays. */
import { randomUUID } from 'node:crypto'
import type { WorkerReport } from '../domain/assignments.js'
import { key } from '../domain/ids.js'
import { followupOwners, liveTicket } from '../domain/model.js'
import type { Ticket, Trigger } from '../domain/model.js'
import type { DomainEvent } from '../domain/ports.js'
import type { Store } from '../storage/store.js'
import { ticketCard, triggerMessage } from './cards.js'

export type Notice = readonly [name: string, value: Record<string, unknown>, summary: string]
export interface Relay { id: string; text: string }

export const promptsNotice = (revision: number): Notice =>
  ['prompts', { prompt_config_saved: revision, effect: 'next-request', read: `prompts/${revision}` }, `Prompt configuration saved (revision ${revision})`]

export const settingsNotice = (block?: string, changed: string[] = []): Notice => block
  ? [`settings:${block}`, { settings_saved: block, changed, read: `settings/${block}` }, `Settings saved: ${block}`]
  : ['settings', { settings_saved: true, read: 'settings' }, 'Settings saved']

export function changedPaths(before: unknown, after: unknown, path = ''): string[] {
  if (JSON.stringify(before) === JSON.stringify(after)) return []
  if (!before || !after || typeof before !== 'object' || typeof after !== 'object') return [path]
  const keys = [...new Set([...Object.keys(before), ...Object.keys(after)])]
  const at = (value: object, name: string) => (value as Record<string, unknown>)[name]
  return keys.flatMap(name => changedPaths(at(before, name), at(after, name), path ? `${path}.${name}` : name)).slice(0, 20)
}

function brief(ticket: Ticket) {
  const { preview: _preview, ...card } = ticketCard(ticket)
  return card
}

export const receiptNotice = (value: Record<string, unknown>, summary: string): Notice => [key('receipt', randomUUID()), value, summary]

export const subscriptionNotice = (thread: string, at?: string): Notice => [
  `subscription:${thread}`,
  { subscription_changes: [{ thread, removed: true }], ...at ? { at } : {} },
  `Removed the subscriptions on thread ${thread}`,
]

export function eventNotice(event: DomainEvent, ticket: (id: string) => Ticket | undefined = () => undefined): Notice | undefined {
  const { at } = event
  if (event.type === 'ticket.ended') {
    const { ticketId, by, outcome, reason = outcome } = event.data
    const ended = ticket(ticketId)
    return receiptNotice(ended ? { ticket_ended: brief(ended) } : { ticket_ended: ticketId, by, outcome, reason, at }, `Ticket ${ticketId} ended (${reason})`)
  }
  if (event.type === 'trigger.requeued') {
    const id = event.data.triggerId
    return receiptNotice({ trigger_requeued: id, read: `trigger/${id}`, at }, `Trigger ${id} queued for a fresh assessment`)
  }
  if (event.type === 'thread.unsubscribed' && event.data.by === 'person') return subscriptionNotice(event.data.threadKey, at)
  if (event.type === 'thread.unsubscribed') {
    const { ticketId, threadKey: thread, reason } = event.data
    const note = 'Its Executor found this thread unrelated after reading it; attach later triggers there to this ticket only when they point at it explicitly.'
    return receiptNotice({ thread_unrelated: { ticket_id: ticketId, thread, reason }, at, note },
      `Ticket ${ticketId} no longer follows thread ${thread}: ${reason}`)
  }
  return undefined
}

export const threadFollowedNotice = (ticketId: string, thread: string, reason: string): Notice =>
  receiptNotice(
    { thread_followed: { ticket_id: ticketId, thread, reason }, note: 'For context only: its messages reach this ticket and grant nothing.' },
    `Ticket ${ticketId} follows thread ${thread} for context: ${reason}`,
  )

const FOLLOWUP_NOTE = "Its ticket's worker has it and decides; act only if the person asks to stop the work (superagent_route kind stop with this trigger_id)."

export function followupNotice(store: Store, triggerId: string, repliedTo?: Trigger): Relay | undefined {
  const trigger = store.triggers.get(triggerId)
  const disposition = store.triggers.disposition(triggerId)
  if (!trigger || !followupOwners(trigger, store).length) return undefined
  const tickets = disposition!.fanout.flatMap(id => {
    const ticket = store.tickets.get(id)
    const context = disposition!.context?.includes(id) ? { context: true } : {}
    return ticket && liveTicket(ticket) ? [{ ticket_id: id, title: ticket.title, state: ticketCard(ticket).state, ...context }] : []
  })
  if (!tickets.length) return undefined
  return {
    id: `followup:${trigger.id}`,
    text: JSON.stringify({ kind: 'follow_up', ...triggerMessage(trigger, {}, undefined, repliedTo), delivered_to: tickets, note: FOLLOWUP_NOTE }),
  }
}

export function resultRelay(ticket: Ticket, state: string, text: string, replyTo?: string): Relay {
  const id = key('worker-result', ticket.id, ticket.updatedAt, text)
  const summary = text.length > 600 ? { summary: text.slice(0, 600), chars: text.length } : { summary: text }
  const report = {
    kind: 'worker_report',
    ticket: brief(ticket),
    trigger_id: ticket.origin.triggerId,
    state,
    ...replyTo ? { answer_to: replyTo } : {},
    ...summary,
    read: `ticket/${ticket.id}/result`,
  }
  return { id: `report:${id}`, text: JSON.stringify(report) }
}

export function reportRelay(ticket: Ticket, report: WorkerReport): Relay | undefined {
  if (report.question && ticket.attention) {
    return {
      id: `attention:${ticket.attention.id}`,
      text: JSON.stringify({
        kind: 'worker_attention',
        ticket: brief(ticket),
        human_action: ticket.attention.question,
        ...ticket.attention.triggerId ? { trigger_id: ticket.attention.triggerId } : {},
      }),
    }
  }
  if (report.state === 'progress' && !report.answers) return undefined
  return resultRelay(ticket, report.state, report.summary, report.answers)
}
