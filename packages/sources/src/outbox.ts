/**
 * Persistent Outbox delivering replies via SourceRegistry with 100-word IM limit,
 * `sendKey`/`deliveryGeneration` idempotency, and `reply_unknown` anti-spam state machine.
 */
import {
  FAILURES_BEFORE_ERROR, Later, checkedImText,
  type Effects, type OutboundMessage, type Outbox as OutboxPort, type Receipt, type ReplyStatus, type Store,
} from '@superagent/core'
import type { Commands } from './commands.js'
import type { SourceContext } from './contract.js'
import { classifyDeliveryFailure } from './delivery-policy.js'
import type { SourceRegistry } from './registry.js'

const IM_CHANNEL_SOURCES = new Set(['feishu', 'im', 'slack', 'dingtalk', 'wecom'])

export interface OutboxHost {
  readonly store: Pick<Store, 'atomic' | 'receipts'>
  readonly effects: Pick<Effects, 'enqueue' | 'cancel' | 'handle' | 'idle'>
  readonly sources: SourceRegistry
  readonly commands: Commands
  readonly state: SourceContext['state']
  paused(): boolean
}

export class Outbox implements OutboxPort {
  constructor(private readonly host: OutboxHost) {
    host.effects.handle('reply', (_payload, id) => this.deliver(id), {
      limit: () => host.paused() ? 0 : 1,
      retry: [5000, 300_000],
    })
  }

  send(message: OutboundMessage): void {
    if (message.kind === 'reply' && IM_CHANNEL_SOURCES.has(message.channel.source)) {
      checkedImText(message.text)
    }
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.add(message)) effects.enqueue('reply', message.id, {}) })
  }

  status(id: string): ReplyStatus | undefined { return this.host.store.receipts.get(id)?.status }

  withdraw(id: string): void {
    const { store, effects } = this.host
    store.atomic(() => { if (store.receipts.withdraw(id)) effects.cancel('reply', id) })
  }

  /** Marks a `reply_unknown` or `reply_failed` receipt as manually confirmed delivered without resending. */
  confirmDelivered(id: string): Receipt | undefined {
    return this.host.store.atomic(() => this.host.store.receipts.confirmDelivered(id))
  }

  /** Requeues a `reply_unknown` or `reply_failed` receipt under `deliveryGeneration + 1` and a fresh `sendKey`. */
  resend(id: string): Receipt | undefined {
    const { store, effects } = this.host
    return store.atomic(() => {
      const updated = store.receipts.requeueNewGeneration(id)
      if (updated) effects.enqueue('reply', updated.id, {})
      return updated
    })
  }

  sent(): Promise<void> { return this.host.effects.idle('reply') }

  private async deliver(id: string): Promise<void> {
    const { store, sources, commands, state } = this.host
    const receipt = store.receipts.get(id)
    if (receipt?.status !== 'pending') return
    if (!sources.instance(receipt.channel.source)?.enabled) throw new Later('The Source is off or not installed')
    if (store.receipts.behind(id, FAILURES_BEFORE_ERROR)) throw new Later('An earlier message of this ticket to this conversation waits')
    if (!sources.channelAllowed(receipt.channel)) { store.receipts.settle(receipt, 'channelIgnored'); return }

    const attempted = store.receipts.recordAttempt(id) ?? receipt
    const idempotency = sources.channelIdempotency(attempted.channel.source)
    try {
      const result = await sources.send({ commands, state }, attempted)
      if (result === 'waiting') throw new Later('The Source is not installed')
      store.receipts.settle(attempted, result === 'gone' ? 'channelGone' : 'sent')
    } catch (error) {
      if (error instanceof Later) throw error
      const firstMs = attempted.firstAttemptAt ? Date.parse(attempted.firstAttemptAt) : Date.now()
      const decision = classifyDeliveryFailure({
        error,
        idempotency,
        firstAttemptAtMs: Number.isFinite(firstMs) ? firstMs : Date.now(),
        attempts: attempted.attempts ?? 1,
      })
      if (decision.action === 'retry') {
        throw new Later(decision.reason)
      }
      store.receipts.markOutcome(id, decision.action, decision.reason)
    }
  }
}
