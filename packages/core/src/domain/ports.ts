/** Ports the core depends on, completely decoupled from Cordis/DSH or any single IDE. */
import type { Assignment, AssignmentRunner, ChannelRef, Decision, DecisionKind, Mandate, MandateBasis, SpeakerAuthority, Strength, Thread, Ticket, TicketEndBy, TicketOutcome, Trigger, TriggerDisposition }
  from './model.js'
import type { Reason } from './reasons.js'

export type GateResult = { admissible: false; reason: string } | { admissible: true; strength: Strength; basis: MandateBasis }
export type ScopeResult = { listened: true; observed: boolean; row?: string } | { listened: false; reason: string }

export interface SourceScope {
  scope(input: { source: string; meta: Record<string, unknown> }): ScopeResult
}

export interface Policy {
  version: string
  paused: boolean
  gate(trigger: Trigger, thread: Thread, tickets: Ticket[]): GateResult
  revalidate(mandate: Mandate): boolean
  admitsInferred(rules: readonly string[], workspaceHint?: string): boolean
  speakerAuthority?(trigger: Pick<Trigger, 'actor' | 'human' | 'source' | 'meta'>): SpeakerAuthority
  evalTimeoutMs: number
}

export interface Candidate {
  evalId: string
  thread: Thread
  triggers: Trigger[]
  strength: Strength
  policyVersion: string
  tickets: Ticket[]
}

export type AssessmentOutcome =
  | { kind: 'ignore'; reason: string | Reason; audit?: Record<string, unknown> }
  | { kind: 'unavailable'; reason: string | Reason; audit?: Record<string, unknown> }
  | { kind: 'accept'; title: string; scope: string; reason: string | Reason; acknowledgement?: string; rules?: string[]; audit?: Record<string, unknown>;
    name?: string; note?: string; workspace?: string; runner?: AssignmentRunner;
    focusPaths?: string[]; allowSkills?: string[]; allowMcpServers?: string[] }
  | { kind: 'stop'; ticketId: string; reason: string | Reason; audit?: Record<string, unknown> }

export interface Assessor {
  request(candidate: Candidate): void
  release?(evalId: string): void
}

export interface Executor {
  start(ticket: Ticket, assignment: Assignment): void
  deliver(ticket: Ticket, assignment: Assignment): void
  stop(ticket: Ticket, assignment: Assignment, reason: string): void
}

export interface OutboundMessage {
  id: string
  channel: ChannelRef
  text: string
  kind: 'acknowledgement' | 'reply' | 'notice'
  ticketId?: string
  sendKey?: string
  deliveryGeneration?: number
}
export type ReplyStatus = 'pending' | 'sent' | 'dropped' | 'reply_unknown' | 'reply_failed'

export interface Outbox {
  send(message: OutboundMessage): void
  status(id: string): ReplyStatus | undefined
  withdraw(id: string): void
}

export interface TranscriptProvider {
  inspect(ticketId: string, limit?: number): Promise<readonly Record<string, unknown>[]>
}

export interface JobLogSnapshot {
  id: string
  ownerId: string
  command: string
  status: string
  exitCode?: number | null
  startedAt: string
  finishedAt?: string
  content: string
}

export interface JobLogProvider {
  readJobLog(jobId: string): JobLogSnapshot | undefined
  listJobs?(ownerId?: string): ReadonlyArray<Omit<JobLogSnapshot, 'content'>>
}

export interface KnowledgeSearchHit {
  id: string
  level: 'project' | 'user' | 'global'
  title: string
  snippet: string
  entryType?: string
  score?: number
  read: string
}

export interface KnowledgeEntryPage {
  id: string
  level: 'project' | 'user' | 'global'
  title: string
  summary?: string
  tags?: readonly string[]
  filepath?: string
  read: string
  text: string
  offset: number
  limit: number
  totalChars: number
  truncated: boolean
  nextOffset: number | null
}

export interface KnowledgeProvider {
  search(
    query: string,
    opts?: { level?: string; limit?: number; workspaceDir?: string; ftsOnly?: boolean },
  ): Promise<readonly KnowledgeSearchHit[]> | readonly KnowledgeSearchHit[]
  readEntry(
    level: string,
    id: string,
    opts?: { offset?: number; limit?: number; workspaceDir?: string },
  ): Promise<KnowledgeEntryPage | undefined> | KnowledgeEntryPage | undefined
}

export interface DomainEvents {
  'trigger.received': { triggerId: string; threads: string[] }
  'eval.started': { evalId: string; threadKey: string; triggerIds: string[]; strength: Strength }
  'decision.recorded': { decisionId: string; kind: DecisionKind; threadKey: string }
  'ticket.created': { ticketId: string; decisionId: string; strength: Strength }
  'ticket.resumed': { ticketId: string; triggerId: string }
  'ticket.ended': { ticketId: string; by: TicketEndBy; outcome: TicketOutcome; reason?: string }
  'assignment.started': { ticketId: string; assignmentId: string }
  'assignment.ended': { ticketId: string; assignmentId: string; reason: string }
  'thread.subscribed': { threadKey: string; ticketId: string }
  'thread.unsubscribed': { threadKey: string; ticketId: string; by: 'person' | 'executor'; reason?: string }
  'trigger.requeued': { triggerId: string }
  'trigger.followup': { triggerId: string }
  'policy.changed': { from: string; to: string }
}

export type DomainEvent = { [K in keyof DomainEvents]: { type: K; at: string; data: DomainEvents[K] } }[keyof DomainEvents]

export interface Repositories {
  atomic<T>(work: () => T): T
  triggers: {
    get(id: string): Trigger | undefined
    save(trigger: Trigger): void
    disposition(id: string): TriggerDisposition | undefined
    saveDisposition(id: string, value: TriggerDisposition): void
  }
  threads: {
    get(key: string): Thread | undefined
    save(thread: Thread): void
    list(): Thread[]
    active(): Thread[]
  }
  tickets: {
    get(id: string): Ticket | undefined
    save(ticket: Ticket): void
    list(): Ticket[]
    open(): Ticket[]
    active(): Ticket[]
  }
  decisions: {
    get(id: string): Decision | undefined
    save(decision: Decision): void
    byThread(key: string): Decision[]
  }
}
