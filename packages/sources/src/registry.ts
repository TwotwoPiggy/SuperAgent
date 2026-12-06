/** Registry for active SourceKind plugins, configuration validation, scoping, and outbound dispatch. */
import type {
  Health, HealthBoard, HealthEntry, OutboundMessage, ScopeResult, Settings, SourceScope, Trigger,
} from '@superagent/core'
import { health } from '@superagent/core'
import type { Commands } from './commands.js'
import type { SourceContext, SourceInstance, SourceKind, TriggerContext } from './contract.js'

export class SourceRegistry implements SourceScope {
  private readonly kinds = new Map<string, SourceKind>()
  private readonly healthEntries = new Map<string, Map<string, HealthEntry>>()

  constructor(
    private readonly getSettings: () => Settings,
    private readonly board: Pick<HealthBoard, 'claim'>,
    private readonly onRegistered?: (kind: SourceKind) => void,
  ) {}

  register(kind: SourceKind): () => void {
    if (this.kinds.has(kind.kind)) throw new Error(`Source kind already registered: ${kind.kind}`)
    this.kinds.set(kind.kind, kind)
    const map = new Map<string, HealthEntry>()
    for (const entry of kind.health) map.set(entry, this.board.claim(entry, health('starting', 'setupPending')))
    this.healthEntries.set(kind.kind, map)
    this.onRegistered?.(kind)
    return () => {
      this.kinds.delete(kind.kind)
      for (const entry of map.values()) entry.release()
      this.healthEntries.delete(kind.kind)
    }
  }

  get(kind: string): SourceKind | undefined { return this.kinds.get(kind) }
  list(): SourceKind[] { return [...this.kinds.values()] }

  reportHealth(kind: string, entry: string, status: Health): void {
    const owned = this.healthEntries.get(kind)?.get(entry)
    if (!owned) throw new Error(`Undeclared health entry ${entry} for source ${kind}`)
    owned.set(status)
  }

  instance(kind: string): SourceInstance | undefined {
    const k = this.kinds.get(kind)
    if (!k) return undefined
    const raw = this.getSettings().sources[kind]
    const enabled = raw?.enabled ?? true
    const config = k.schema.parse(raw?.config ?? {})
    return { id: kind, kind, enabled, config }
  }

  validate(kind: string, input: { enabled: boolean; config: unknown }): SourceInstance {
    const k = this.kinds.get(kind)
    if (!k) throw new Error(`Unknown source kind: ${kind}`)
    return { id: kind, kind, enabled: input.enabled, config: k.schema.parse(input.config) }
  }

  validatePolicy(parts: Record<string, Record<string, unknown>>): Record<string, Record<string, unknown>> {
    const out: Record<string, Record<string, unknown>> = {}
    for (const [id, part] of Object.entries(parts)) {
      const k = this.kinds.get(id)
      out[id] = k?.policy ? k.policy.schema.parse(part) : part
    }
    return out
  }

  scope(input: { source: string; meta: Record<string, unknown> }): ScopeResult {
    const inst = this.instance(input.source)
    if (!inst) return { listened: false, reason: 'source_missing' }
    if (!inst.enabled) return { listened: false, reason: 'source_disabled' }
    const kind = this.kinds.get(input.source)!
    return kind.scope ? kind.scope({ meta: input.meta }, inst.config) : { listened: true, observed: false }
  }

  channelAllowed(channel: { source: string; address: Record<string, string> }): boolean {
    const inst = this.instance(channel.source)
    if (!inst?.enabled) return false
    const kind = this.kinds.get(channel.source)
    return kind?.channel?.allowed ? kind.channel.allowed(channel.address, inst.config) : true
  }

  channelIdempotency(source: string): 'uuid-window' | 'none' {
    const kind = this.kinds.get(source)
    if (kind?.channel?.idempotency) return kind.channel.idempotency
    if (source === 'dingtalk' || source === 'wecom' || source === 'webhook') return 'none'
    return 'uuid-window'
  }

  async send(ctx: Pick<SourceContext, 'commands' | 'state'>, message: OutboundMessage): Promise<'sent' | 'gone' | 'waiting'> {
    const inst = this.instance(message.channel.source)
    const kind = this.kinds.get(message.channel.source)
    if (!inst?.enabled || !kind?.channel) return 'waiting'
    return kind.channel.send(ctx, message)
  }

  threadContext(trigger: Trigger): TriggerContext | undefined {
    const inst = this.instance(trigger.source)
    const kind = this.kinds.get(trigger.source)
    if (!inst?.enabled || !kind?.threadContext) return undefined
    const tc = kind.threadContext
    return {
      messageId: tc.messageId(trigger),
      read: (commands, part, cursor) => tc.read(commands, trigger, part, cursor, inst.config),
      images: text => tc.images?.(text) ?? [],
    }
  }
}
