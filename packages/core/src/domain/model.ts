/** Domain model of the universal Super Agent, decoupled from any specific IDE or harness runtime. */
import type { Reason } from './reasons.js'

export interface ActorRef { source: string; id: string }
export interface ThreadRef { source: string; id: string }
export interface ChannelRef { source: string; thread: string; address: Record<string, string> }

export type HarnessKind = 'dsh' | 'antigravity' | 'copilot' | 'qoder' | 'headless' | 'byom'
export type ExecutionMode = 'headless' | 'native-ide' | 'remote-byom'

export interface AssignmentRunner {
  mode: ExecutionMode
  harness: HarnessKind
  externalId?: string
  nodeId?: string
}

export const threadKey = (ref: ThreadRef): string => `${ref.source}:${ref.id}`

export function isoTime(value: string): string {
  const time = Date.parse(value)
  return Number.isFinite(time) ? new Date(time).toISOString() : value
}

export interface Trigger {
  id: string
  source: string
  threads: ThreadRef[]
  actor: ActorRef
  human: boolean
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  channel?: ChannelRef
  url?: string
  meta: Record<string, unknown>
}

export interface TriggerDisposition {
  filtered?: Reason
  evalId?: string
  decisionId?: string
  fanout: string[]
  context?: string[]
  requeued?: true
  handbacks?: { ticketId: string; reason: string; at: string }[]
  acked?: string[]
  at: string
}

export interface FollowupRecords {
  tickets: { get(id: string): Ticket | undefined }
  threads: { get(key: string): Thread | undefined }
  triggers: { disposition(id: string): TriggerDisposition | undefined }
}

export function followupOwners(trigger: Pick<Trigger, 'id' | 'human' | 'threads'>, records: FollowupRecords): string[] {
  if (!trigger.human) return []
  const disposition = records.triggers.disposition(trigger.id)
  if (!disposition || disposition.requeued) return []
  const returned = new Set(disposition.handbacks?.map(item => item.ticketId))
  const reached = disposition.fanout.filter(id => !returned.has(id) && !disposition.context?.includes(id))
  if (!reached.length || records.threads.get(threadKey(trigger.threads[0]!))?.evaluating?.triggerIds.includes(trigger.id)) return []
  return reached.filter(id => {
    const ticket = records.tickets.get(id)
    return !!ticket && (liveTicket(ticket) || (ticket.ended?.by !== 'human'
      && ticket.inputs.some(input => input.kind === 'trigger' && input.triggerId === trigger.id && ticket.undelivered.includes(input.id))))
  })
}

export const settled = (decision: Pick<Decision, 'kind' | 'reason'>): boolean => !['stop', 'unavailable'].includes(decision.kind)
  && !decision.reason.some(reason => ['stopNotExplicit', 'stopUnknown', 'routed'].includes(reason.code))

export type Strength = 'explicit' | 'inferred'
export type SpeakerAuthority = 'authorized' | 'readonly'
export type AdmissionCell = 'listedUnaddressed' | 'unlistedAddressed' | 'unlistedUnaddressed'
export type AcceptMode = 'off' | 'observe' | 'auto'

interface Received { source?: string; scope?: Record<string, unknown>; row?: string }
export type MandateBasis = Received & { sender?: string; rules?: string[] } & (
  | { via: 'addressed'; addressed: 'mention' | 'direct' }
  | { via: 'followup'; authority?: string }
  | { via: 'admission'; cell: AdmissionCell; addressed?: 'mention' | 'direct'; observation?: { mode: AcceptMode } }
  | { via: 'listed'; addressed?: 'mention' | 'direct'; observation?: { mode?: AcceptMode }; authority?: string }
  | { via: 'bot'; addressed?: 'mention' | 'direct'; observation: { mode: AcceptMode } }
)

export interface Mandate {
  strength: Strength
  policyVersion: string
  basis: MandateBasis
  actor: ActorRef
  scope: string
}

export interface Evaluation {
  id: string
  threadKey: string
  triggerIds: string[]
  primary?: string
  strength: Strength
  actor: ActorRef
  basis: MandateBasis
  policyVersion: string
  startedAt: string
  delivered?: string
  deadline: string
  pausedAt?: string
}

export interface Thread {
  key: string
  ref: ThreadRef
  createdAt: string
  lastAt?: string
  subscriptions: string[]
  context?: string[]
  correlated: string[]
  pending: string[]
  evaluating?: Evaluation
  expired?: number
  meta: Record<string, unknown>
}

export type Text = string | { zh: string; en: string }
export interface ThreadFact { label?: Text; value: Text; problem?: true }
export type ThreadFacts = Record<string, ThreadFact>

export type DecisionKind = 'ignore' | 'accept' | 'reopen' | 'stop' | 'unavailable'
export interface Decision {
  id: string
  evalId: string
  threadKey: string
  triggerIds: string[]
  policyVersion: string
  at: string
  kind: DecisionKind
  reason: Reason[]
  strength: Strength
  ticketId?: string
  mandate?: Mandate
  audit?: Record<string, unknown>
  dismissed?: true
}

export type AssignmentState = 'pending' | 'running' | 'ended'
export type ReportState = 'progress' | 'waiting' | 'ready' | 'blocked' | 'failed' | 'dropped'
export interface Assignment {
  id: string
  state: AssignmentState
  createdAt: string
  startedAt?: string
  endedAt?: string
  endedReason?: string
  report?: { state: ReportState; summary: string; at: string }
  deliveredAt?: string
  idleAt?: string
  runner?: AssignmentRunner
}

export type TicketInput =
  | { id: string; kind: 'trigger'; triggerId: string; at: string; note?: string; human?: true
    speakerAuthority?: SpeakerAuthority
    context?: true
    readAt?: string | null
    deliveredTo?: string
    deliveredAt?: string }
  | { id: string; kind: 'policy-changed'; from: string; to: string; at: string; effect?: PolicyEffect }
  | { id: string; kind: 'reopen'; decisionId: string; at: string }
  | { id: string; kind: 'resumed'; triggerId: string; at: string }
  | { id: string; kind: 'text'; text: string; at: string }
  | { id: string; kind: 'note'; text: string; at: string }

export interface PolicyEffect {
  rules?: { id: string; name: string; change: 'changed' | 'disabled'; instruction?: string }[]
  proactive?: false
  requesterAllowed?: false
  requester?: ActorRef
}

export type TicketEndBy = 'executor' | 'human'
export type TicketOutcome = 'completed' | 'merged' | 'closed' | 'dropped' | 'stopped'
export interface Attention { id: string; question: string; triggerId?: string }

export interface Ticket {
  id: string
  title: string
  decisionId: string
  mandate: Mandate
  channels: ChannelRef[]
  ended?: { at: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  attention?: Attention
  assignments: Assignment[]
  inputs: TicketInput[]
  undelivered: string[]
  follows?: Follow[]
  answers?: string[]
  createdAt: string
  updatedAt: string
  origin: { triggerId: string; triggerIds: string[] }
  execution?: Execution
  delivery?: { error: string; at: string }
}

export interface Follow { thread: string; own: boolean; closed?: { at: string; outcome: 'merged' | 'closed' } }
export interface Execution {
  name: string
  directory: string
  assignment: string
  workspaceDir?: string
  preferredRunner?: AssignmentRunner
  focusPaths?: string[]
  allowSkills?: string[]
  allowMcpServers?: string[]
}

export const liveTicket = (ticket: Pick<Ticket, 'ended'>): boolean => !ticket.ended
export const ticketOutcome = (ticket: Pick<Ticket, 'ended'>): TicketOutcome | undefined => ticket.ended?.outcome
export const runningAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.find(assignment => assignment.state === 'running')

export function reached(ticket: Ticket, trigger: Trigger, thread: (key: string) => Thread | undefined, context = true): boolean {
  if (ticket.origin.triggerId === trigger.id) return true
  const input = ticket.inputs.some(item => item.kind === 'trigger' && item.triggerId === trigger.id)
  return trigger.threads.some(ref => {
    const current = thread(threadKey(ref))
    return current?.subscriptions.includes(ticket.id) === true && (context || !current.context?.includes(ticket.id))
  }) || (input && (context || !trigger.threads.every(ref => thread(threadKey(ref))?.context?.includes(ticket.id))))
}

export const latestAssignment = (ticket: Ticket): Assignment | undefined => ticket.assignments.at(-1)
export const latestReport = (ticket: Pick<Ticket, 'assignments'>): Assignment['report'] => ticket.assignments.findLast(assignment => assignment.report)?.report

export function readUntil(ticket: Pick<Ticket, 'assignments'>, progress = true): string {
  const report = ticket.assignments.findLast(assignment => assignment.report && (progress || assignment.report.state !== 'progress'))?.report
  return [report?.at ?? '', ...ticket.assignments.map(assignment => assignment.idleAt ?? '')].reduce((a, b) => a > b ? a : b)
}

export function waitsForPerson(ticket: Ticket): boolean {
  const report = latestAssignment(ticket)?.report
  if (report?.state !== 'blocked' && report?.state !== 'failed') return false
  return !ticket.inputs.some(input => input.kind === 'trigger' && input.human && !input.context && input.at > report.at)
}
