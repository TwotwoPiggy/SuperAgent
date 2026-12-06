/**
 * Enterprise IM Delivery State Machine (`reply_unknown` / `reply_failed` / `uuid-window`)
 * and 2.5s Inbound Ack Deadline Guard, ported from LoopForge `docs/im-channels.md` & `inbound.go`.
 */

export type ChannelIdempotency = 'uuid-window' | 'none'

/** Feishu deduplicates identical `uuid` values for 1 hour; safe retry window is 55 minutes. */
export const FEISHU_UUID_RETRY_WINDOW_MS = 55 * 60_000
export const MAX_DEFINITE_UNSENT_RETRIES = 3
export const DEFAULT_INBOUND_ACK_DEADLINE_MS = 2500

const DEFINITE_UNSENT_RE = /ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|not found in PATH|\b429\b|\b130101\b|rate.?limit|token.*(?:expired|invalid)|credential_invalid/i
const PERMANENT_REJECT_RE = /\b(?:400|403|404|410)\b|withdrawn|recalled|sessionWebhook.*expired|bot_deleted/i

/** Thrown by a channel adapter when a request was already transmitted (or timed out after write) so receipt is indeterminate. */
export class DeliveryOutcomeUnknownError extends Error {
  readonly outcomeUnknown = true as const

  constructor(message: string) {
    super(message)
    this.name = 'DeliveryOutcomeUnknownError'
  }
}

export class InboundAckTimeoutError extends Error {
  readonly status = 500 as const

  constructor(deadlineMs: number) {
    super(`Inbound event persistence exceeded ${deadlineMs}ms ack deadline; returning 500 for platform redelivery`)
    this.name = 'InboundAckTimeoutError'
  }
}

export function isDeliveryOutcomeUnknownError(error: unknown): boolean {
  if (error instanceof DeliveryOutcomeUnknownError) return true
  if (error && typeof error === 'object' && (error as { outcomeUnknown?: unknown }).outcomeUnknown === true) return true
  const msg = error instanceof Error ? error.message : String(error)
  return /ETIMEDOUT|ESOCKETTIMEDOUT|AbortError|timed?\s*out|\b50[0234]\b|ECONNRESET|socket hang up|system busy|\(-1\)/i.test(msg)
}

export function retryBackoffMs(attempt: number): number {
  if (attempt <= 1) return 5_000
  if (attempt === 2) return 30_000
  return 120_000
}

export type DeliveryFailureResolution =
  | { action: 'retry'; delayMs: number; reason: string }
  | { action: 'reply_unknown'; reason: string }
  | { action: 'reply_failed'; reason: string }

/**
 * Classifies an outbound IM send error into `retry` (safe idempotent retry), `reply_unknown` (never auto-resend
 * on unkeyed channels to prevent duplicate spam), or `reply_failed`.
 */
export function classifyDeliveryFailure(params: {
  error: unknown
  idempotency: ChannelIdempotency
  firstAttemptAtMs: number
  attempts: number
  nowMs?: number
}): DeliveryFailureResolution {
  const { error, idempotency, firstAttemptAtMs, attempts, nowMs = Date.now() } = params
  const msg = error instanceof Error ? error.message : String(error)

  if (PERMANENT_REJECT_RE.test(msg) && !DEFINITE_UNSENT_RE.test(msg)) {
    return { action: 'reply_failed', reason: msg }
  }

  if (DEFINITE_UNSENT_RE.test(msg) && !isDeliveryOutcomeUnknownError(error)) {
    if (attempts < MAX_DEFINITE_UNSENT_RETRIES) {
      return { action: 'retry', delayMs: retryBackoffMs(attempts), reason: msg }
    }
    return { action: 'reply_failed', reason: `Exhausted ${MAX_DEFINITE_UNSENT_RETRIES} retries for unsent message: ${msg}` }
  }

  if (isDeliveryOutcomeUnknownError(error)) {
    if (idempotency === 'uuid-window') {
      const elapsed = Math.max(0, nowMs - firstAttemptAtMs)
      if (elapsed <= FEISHU_UUID_RETRY_WINDOW_MS) {
        return {
          action: 'retry',
          delayMs: retryBackoffMs(attempts),
          reason: `Outcome unknown within 55m idempotency window; retrying with same sendKey: ${msg}`,
        }
      }
      return {
        action: 'reply_unknown',
        reason: `Exceeded 55m uuid idempotency window without confirmation: ${msg}`,
      }
    }
    // Unkeyed channels (e.g. DingTalk sessionWebhook / generic webhook): NEVER auto-resend once outcome is unknown!
    return {
      action: 'reply_unknown',
      reason: `Outcome unknown on non-idempotent channel (auto-resend suppressed to prevent duplicate delivery): ${msg}`,
    }
  }

  if (attempts < MAX_DEFINITE_UNSENT_RETRIES && idempotency === 'uuid-window') {
    return { action: 'retry', delayMs: retryBackoffMs(attempts), reason: msg }
  }
  return { action: 'reply_failed', reason: msg }
}

/**
 * Enforces the 2.5s inbound persistence deadline (`LoopForge` R1-06):
 * if storage/ingestion takes longer than `deadlineMs`, rejects with HTTP 500 `InboundAckTimeoutError`
 * so the IM platform redelivers, while `Intake.receive` deduplicates by platform message ID.
 */
export async function withInboundAckDeadline<T>(
  work: () => T | Promise<T>,
  deadlineMs = DEFAULT_INBOUND_ACK_DEADLINE_MS,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve().then(work),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new InboundAckTimeoutError(deadlineMs)), deadlineMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}
