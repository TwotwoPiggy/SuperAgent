/**
 * SystemOne (TypeSafe / Jev-compatible) decision-protocol client.
 *
 * The decision model never generates text: one `POST /v1/systemone` carries a shared `state`
 * plus 1..16 typed questions and returns calibrated probabilities per question.
 *
 * Protocol notes that matter for us:
 * - `noul` MUST always carry `criteria` (the 端砚 gateway rejects a bare noul with HTTP 400),
 *   even though the upstream model card treats it as optional.
 * - `score` criteria MUST be an ordered ARRAY; `choice` / `noul` criteria are objects.
 * - Input is capped (~8192 tokens) and rejected rather than truncated, so callers budget.
 * - Streaming is unsupported (HTTP 422) and there is no output-token concept.
 */

export type SystemOneQuestion =
  | { type: 'noul'; instructions: string; criteria: { true: string; false: string } }
  | { type: 'choice'; instructions: string; criteria: Record<string, string> }
  | { type: 'score'; instructions: string; criteria: string[] }

export interface SystemOneRequest {
  model: string
  state: string | Record<string, unknown> | readonly unknown[]
  questions: Record<string, SystemOneQuestion>
}

export type SystemOneAnswer =
  | { type: 'noul'; noul: number }
  | { type: 'choice'; choice: string; probabilities: Record<string, number>; confidence?: number }
  | { type: 'score'; score: number; probabilities: Record<string, number>; confidence?: number; legend?: unknown }

export interface SystemOneResponse {
  model: string
  answers: Record<string, SystemOneAnswer>
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }
}

export interface SystemOneClientOptions {
  /** Full endpoint URL, e.g. https://discovery-api.intern-ai.org.cn/v1/systemone */
  endpoint: string
  model?: string
  apiKey: string
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch
  timeoutMs?: number
  /** Hard cap on questions per request; the protocol allows 1..16. */
  maxQuestions?: number
}

export const SYSTEMONE_DEFAULT_MODEL = 'intern-decision-4b'
export const SYSTEMONE_DEFAULT_ENDPOINT = 'https://discovery-api.intern-ai.org.cn/v1/systemone'
export const SYSTEMONE_MAX_QUESTIONS = 16
/**
 * Conservative serialized-state ceiling. The backend rejects (never truncates) input beyond
 * ~8192 tokens, and CJK text costs roughly one token per character, so a character budget
 * near 8000 is the only figure that is safe for mixed-language candidate cards.
 */
export const SYSTEMONE_MAX_STATE_CHARS = 8_000

export class SystemOneError extends Error {
  constructor(message: string, readonly status?: number, readonly body?: string) {
    super(message)
    this.name = 'SystemOneError'
  }
}

export class SystemOneClient {
  private readonly endpoint: string
  private readonly model: string
  private readonly apiKey: string
  private readonly fetchImpl: typeof fetch
  private readonly timeoutMs: number
  private readonly maxQuestions: number

  constructor(options: SystemOneClientOptions) {
    this.endpoint = options.endpoint
    this.model = options.model ?? SYSTEMONE_DEFAULT_MODEL
    this.apiKey = options.apiKey
    this.fetchImpl = options.fetchImpl ?? fetch
    this.timeoutMs = options.timeoutMs ?? 30_000
    this.maxQuestions = Math.min(options.maxQuestions ?? SYSTEMONE_MAX_QUESTIONS, SYSTEMONE_MAX_QUESTIONS)
  }

  /**
   * Sends one decision request. Answers are returned keyed by question id.
   * Throws SystemOneError on transport or protocol failure so callers can degrade explicitly.
   */
  async decide(state: SystemOneRequest['state'], questions: Record<string, SystemOneQuestion>): Promise<SystemOneResponse> {
    const ids = Object.keys(questions)
    if (!ids.length) throw new SystemOneError('SystemOne requires at least one question')
    if (ids.length > this.maxQuestions) {
      throw new SystemOneError(`SystemOne allows at most ${this.maxQuestions} questions per request, got ${ids.length}`)
    }
    const serializedState = typeof state === 'string' ? state : JSON.stringify(state)
    if (serializedState.length > SYSTEMONE_MAX_STATE_CHARS) {
      throw new SystemOneError(`SystemOne state exceeds ${SYSTEMONE_MAX_STATE_CHARS} chars; it is rejected (not truncated) upstream`)
    }

    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), this.timeoutMs)
    timer.unref?.()
    try {
      const res = await this.fetchImpl(this.endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: this.model, state, questions }),
        signal: controller.signal,
      })
      const text = await res.text()
      if (!res.ok) {
        throw new SystemOneError(`SystemOne HTTP ${res.status}`, res.status, text.slice(0, 600))
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new SystemOneError('SystemOne returned non-JSON body', res.status, text.slice(0, 600))
      }
      const response = parsed as Partial<SystemOneResponse>
      if (!response || typeof response !== 'object' || !response.answers || typeof response.answers !== 'object') {
        throw new SystemOneError('SystemOne response is missing `answers`', res.status, text.slice(0, 600))
      }
      return { model: response.model ?? this.model, answers: response.answers, ...(response.usage ? { usage: response.usage } : {}) }
    } finally {
      clearTimeout(timer)
    }
  }
}

/** P(yes) for a noul answer; undefined when the answer is missing or malformed. */
export function noulProbability(answer: SystemOneAnswer | undefined): number | undefined {
  if (!answer || answer.type !== 'noul') return undefined
  return clampUnit(answer.noul)
}

/** Winning option for a choice answer; undefined when missing or malformed. */
export function choiceOf(answer: SystemOneAnswer | undefined): string | undefined {
  if (!answer || answer.type !== 'choice') return undefined
  return typeof answer.choice === 'string' ? answer.choice : undefined
}

/** Probability of one specific option inside a choice answer. */
export function choiceProbability(answer: SystemOneAnswer | undefined, option: string): number | undefined {
  if (!answer || answer.type !== 'choice' || !answer.probabilities) return undefined
  return clampUnit(answer.probabilities[option])
}

function clampUnit(value: unknown): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
  return Math.min(1, Math.max(0, value))
}

/**
 * Confidence of the winning answer, used to decide whether the gate should abstain.
 * Falls back to the runner-up margin when the service omits `confidence`.
 */
export function decisionConfidence(answer: SystemOneAnswer | undefined): number | undefined {
  if (!answer) return undefined
  if (answer.type === 'noul') {
    const p = clampUnit(answer.noul)
    return p === undefined ? undefined : Math.abs(p - 0.5) * 2
  }
  if (answer.confidence !== undefined) return clampUnit(answer.confidence)
  if (answer.type === 'choice' || answer.type === 'score') {
    const values = Object.values(answer.probabilities ?? {}).filter((v): v is number => Number.isFinite(v))
    if (values.length < 2) return values.length === 1 ? 1 : undefined
    const sorted = [...values].sort((a, b) => b - a)
    return clampUnit(sorted[0]! - sorted[1]!)
  }
  return undefined
}
