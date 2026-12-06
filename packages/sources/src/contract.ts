/** SourceKind plugin SPI decoupled from Cordis/DSH. */
import type { z } from 'zod'
import type {
  Family, Health, Key, OutboundMessage, ReceiveResult, ScopeResult, SetupProblem,
  Thread, ThreadFact, ThreadRef, Ticket, Trigger,
} from '@superagent/core'
import type { Commands, DeploymentAccounts } from './commands.js'

export interface Localized { zh: string; en: string }

interface FieldBase { key: string; label: Localized; hint?: Localized; advanced?: true }
export type FieldSpec =
  | FieldBase & { type: 'switch' }
  | FieldBase & { type: 'select'; options: { value: string; label: Localized }[] }
  | FieldBase & { type: 'number'; min: number; max: number }
  | FieldBase & { type: 'text'; pattern?: string; readonly?: boolean; choose?: Localized }
  | FieldBase & { type: 'fact'; settings?: 'deployment' }
  | FieldBase & { type: 'rows'; columns: ({ key: string; label: Localized; type: 'text'; pattern?: string; optional?: boolean; choose?: Localized; refresh?: Localized } | { key: string; label: Localized; type: 'select'; options: { value: string; label: Localized }[] })[] }

export interface VariableSpec { key: string; description: Localized }
export interface EnvironmentInput<C> { deployment: DeploymentAccounts; config: C; trigger?: Trigger }
export interface AdmissionRowView { id: string; label: Localized | string; note: Localized; cells: { listedUnaddressed: boolean; unlistedAddressed: boolean; unlistedUnaddressed: boolean } }

export interface SourcePolicyPart<P extends Record<string, unknown> = Record<string, unknown>> {
  schema: z.ZodType<P>
  fields: FieldSpec[]
  explicit: Localized
  unnamed?: { person: Localized; bot: Localized }
  rows?(config: Record<string, unknown>): AdmissionRowView[]
  sync?: { label: Localized; ready(part: P): boolean; run(host: SourceHost, part: P, signal: AbortSignal): Promise<P> }
}

export interface ChannelLink { url: string; label: Localized; triggerId?: string }
export interface SourceChannel<C> {
  idempotency?: 'uuid-window' | 'none'
  allowed?(address: Record<string, string>, config: C): boolean
  send(host: Pick<SourceContext, 'commands' | 'state'>, message: OutboundMessage): Promise<'sent' | 'gone'>
  link?(address: Record<string, string>, deployment: DeploymentAccounts): ChannelLink
}

export interface ContextMessage {
  id: string; from: string; at: string; text: string
  bot?: true; deleted?: true; reply_to?: string; url?: string; path?: string; line?: number
}
export type ContextPartName = 'thread' | 'root' | 'parent'
export interface ContextPart { messages: ContextMessage[]; next?: string | undefined; body: Record<string, unknown>; status?: string }

export interface ThreadContext<C> {
  messageId(trigger: Trigger): string
  read(commands: Commands, trigger: Trigger, part: ContextPartName, cursor: string | undefined, config: C): Promise<ContextPart>
  images?(text: string): string[]
}

export interface TriggerContext {
  readonly messageId: string
  read(commands: Commands, part: ContextPartName, cursor?: string): Promise<ContextPart>
  images(text: string): string[]
}

export interface ThreadDescription { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }

export interface SourceContext {
  readonly deployment: DeploymentAccounts
  readonly commands: Commands
  readonly ready: Promise<void>
  configured(): boolean
  readonly problem?: SetupProblem | undefined
  config<C extends Record<string, unknown>>(kind: string): C | undefined
  receive(trigger: Trigger): ReceiveResult | Promise<ReceiveResult>
  atomic<T>(work: () => T): T
  state: {
    get<V>(key: Key<V>): V | undefined
    set<V>(key: Key<V>, value: V | undefined): void
    keys<V>(family: Family<V, never>): Key<V>[]
  }
  threads: {
    get(key: string): Thread | undefined
    subscribed(source: string): Thread[]
    describe(key: string, description: ThreadDescription): void
    patch(key: string, meta: Record<string, unknown>): void
  }
  tickets: {
    get(id: string): Ticket | undefined
    open(): Ticket[]
    bindThread(id: string, thread: ThreadRef, own: boolean): void
    threadClosed(thread: ThreadRef, outcome: 'merged' | 'closed', at: string): void
  }
  triggers: { get(id: string): Trigger | undefined; latest(thread: string): Trigger | undefined }
  workspaces?: () => readonly { id: string; path: string; repository?: string; default?: boolean }[]
  notify(message: OutboundMessage): void
  report(entry: string, health: Health): void
}

export interface SourceHost {
  context(kind: { kind: string; health: readonly string[] }): SourceContext
}

export interface SourceLifecycle {
  start?(ctx: SourceContext): void | Promise<void>
  stop?(): void | Promise<void>
  pollNow?(ctx: SourceContext): Promise<void>
}

export interface SourceKind<C extends Record<string, unknown> = Record<string, unknown>> {
  kind: string
  title: Localized
  description: Localized
  facts?(deployment: DeploymentAccounts | undefined): Record<string, Localized | string>
  schema: z.ZodType<C>
  fields: FieldSpec[]
  health: string[]
  scope?(input: { meta: Record<string, unknown> }, config: C): ScopeResult
  channel?: SourceChannel<C>
  threadContext?: ThreadContext<C>
  find?(query: string): { threads: string[]; terms: string[] }
  repliesTo?(trigger: Trigger): string | undefined
  policy?: SourcePolicyPart<Record<string, unknown> & { allowed: { id: string; name?: string }[] }>
  refreshLabels?(host: SourceHost, signal?: AbortSignal): Promise<Record<string, string>>
  environment?: { variables: readonly VariableSpec[]; values(input: EnvironmentInput<C>): Record<string, string> }
  lifecycle?: SourceLifecycle
}

export interface SourceInstance<C extends Record<string, unknown> = Record<string, unknown>> {
  id: string
  kind: string
  enabled: boolean
  config: C
}
