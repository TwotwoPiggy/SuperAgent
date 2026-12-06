/**
 * Group-Chat Frozen Draft Confirmation Card & Two-Stage Multi-Member Clarification Router
 * ported from LoopForge `internal/botinteraction/inbound.go` & `internal/httpapi/bot_clarify.go`.
 */
import { KV, sameName, type Store } from '@superagent/core'

export const CLARIFY_CONFIDENCE_THRESHOLD = 0.75

/** Matches numbered answers like `Q1: ...`, `q2：...`, `第3题：...`, `1. ...`, `2）...` */
const NUMBERED_ANSWER_RE = /^\s*(?:[Qq]\s*(\d{1,2})\s*[:：.、．)）]?|第\s*(\d{1,2})\s*[题问个]\s*[:：.、]?|(\d{1,2})\s*[:：.、．)）])\s*(.*)$/

const CONFIRM_YES_RE = /^(?:确认|是|对|没错|yes|y|confirm|ok)$/i
const CONFIRM_NO_RE = /^(?:不是|不对|取消|no|n|cancel)$/i
const CANCEL_CLARIFY_RE = /^(?:\/cancel[-_]?clarify|取消澄清|跳过澄清)$/i

export interface NumberedClarifyAnswer {
  questionNumber: number
  text: string
}

/**
 * Splits a multi-line reply into numbered answers (`1..questionCount`), with optional general preamble (`0`).
 * Returns `null` when no valid numbered question header (`1..questionCount`) is present.
 */
export function parseNumberedClarifyAnswers(text: string, questionCount: number): NumberedClarifyAnswer[] | null {
  if (questionCount <= 0 || !text.trim()) return null
  const out: NumberedClarifyAnswer[] = []
  let sawNumbered = false

  for (const rawLine of text.split(/\r?\n/)) {
    const match = NUMBERED_ANSWER_RE.exec(rawLine)
    if (match) {
      const numStr = match[1] || match[2] || match[3] || ''
      const n = Number.parseInt(numStr, 10)
      if (Number.isFinite(n) && n >= 1 && n <= questionCount) {
        sawNumbered = true
        out.push({ questionNumber: n, text: (match[4] ?? '').trim() })
        continue
      }
    }
    const trimmed = rawLine.trim()
    if (!trimmed) continue
    if (out.length === 0) {
      out.push({ questionNumber: 0, text: '' })
    }
    const last = out[out.length - 1]!
    last.text = last.text ? `${last.text}\n${trimmed}` : trimmed
  }

  if (!sawNumbered) return null
  return out.filter(a => a.text.length > 0)
}

export interface FrozenDraftCard {
  draftId: string
  ticketId: string
  threadKey: string
  requesterActorId: string
  fingerprint: string
  summary: string
  status: 'pending' | 'confirmed' | 'cancelled' | 'expired'
  createdAt: string
  expiresAt: string
  settledAt?: string
}

export type DraftActionResult =
  | { accepted: true; status: 'confirmed' | 'cancelled'; draft: FrozenDraftCard; statusLine: string }
  | { accepted: false; reason: 'unknown_draft' | 'expired' | 'not_requester' | 'already_settled'; toast: string; draft?: FrozenDraftCard }

/**
 * Manages frozen write-confirmation draft cards in group/DM threads:
 * - Strictly enforces `senderId === requesterActorId`
 * - Freezes card state upon first confirmation/cancellation so duplicate clicks are idempotently ignored
 */
export class FrozenDraftManager {
  constructor(private readonly store: Pick<Store, 'get' | 'set'>) {}

  createDraft(params: {
    draftId: string
    ticketId: string
    threadKey: string
    requesterActorId: string
    fingerprint: string
    summary: string
    ttlMs?: number
    nowMs?: number
  }): FrozenDraftCard {
    const now = params.nowMs ?? Date.now()
    const card: FrozenDraftCard = {
      draftId: params.draftId,
      ticketId: params.ticketId,
      threadKey: params.threadKey,
      requesterActorId: params.requesterActorId,
      fingerprint: params.fingerprint,
      summary: params.summary,
      status: 'pending',
      createdAt: new Date(now).toISOString(),
      expiresAt: new Date(now + (params.ttlMs ?? 9 * 60_000)).toISOString(),
    }
    this.store.set(KV.im.drafts(card.draftId), card as unknown as Record<string, unknown>)
    return card
  }

  getDraft(draftId: string): FrozenDraftCard | undefined {
    return this.store.get(KV.im.drafts(draftId)) as unknown as FrozenDraftCard | undefined
  }

  handleAction(params: {
    draftId: string
    senderId: string
    action: 'confirm' | 'cancel'
    nowMs?: number
  }): DraftActionResult {
    const now = params.nowMs ?? Date.now()
    const draft = this.getDraft(params.draftId)
    if (!draft) {
      return { accepted: false, reason: 'unknown_draft', toast: '这张确认卡已失效，请重新发起' }
    }
    if (!sameName(params.senderId, draft.requesterActorId)) {
      return {
        accepted: false,
        reason: 'not_requester',
        toast: `只有发起人（${draft.requesterActorId}）可以确认或取消这份操作`,
        draft,
      }
    }
    if (draft.status !== 'pending') {
      return {
        accepted: false,
        reason: 'already_settled',
        toast: draft.status === 'confirmed' ? '该操作已确认执行，请勿重复点击' : '该操作已取消或已失效',
        draft,
      }
    }
    if (now > Date.parse(draft.expiresAt)) {
      const expired: FrozenDraftCard = { ...draft, status: 'expired', settledAt: new Date(now).toISOString() }
      this.store.set(KV.im.drafts(draft.draftId), expired as unknown as Record<string, unknown>)
      return { accepted: false, reason: 'expired', toast: '确认卡已超时失效，未执行外部写入', draft: expired }
    }

    const nextStatus = params.action === 'confirm' ? 'confirmed' : 'cancelled'
    const settled: FrozenDraftCard = {
      ...draft,
      status: nextStatus,
      settledAt: new Date(now).toISOString(),
    }
    this.store.set(KV.im.drafts(draft.draftId), settled as unknown as Record<string, unknown>)
    const statusLine = nextStatus === 'confirmed'
      ? `${params.senderId} 已确认执行，正在继续任务`
      : `${params.senderId} 已取消，未执行外部写入`
    return { accepted: true, status: nextStatus, draft: settled, statusLine }
  }
}

export interface ClarifyRecordedAnswer {
  questionNumber: number
  speakerId: string
  text: string
  at: string
}

export interface ClarifySession {
  sessionId: string
  ticketId: string
  threadKey: string
  title: string
  botMessageId?: string
  questions: string[]
  answers: Record<string, ClarifyRecordedAnswer>
  pendingConfirm?: {
    speakerId: string
    guessedQuestion: number
    text: string
    askedAt: string
  }
  status: 'open' | 'completed' | 'cancelled'
}

export interface ClarifyClassification {
  ok: boolean
  question: number
  guess?: number
  confidence: number
}

export type ClarifyClassifier = (input: {
  title: string
  questions: readonly string[]
  unanswered: readonly number[]
  speakerId: string
  text: string
  quoted: boolean
}) => Promise<ClarifyClassification>

export type ClarifyRouteOutcome =
  | { handled: false; reason: 'no_active_session' | 'chatter' | 'wrong_confirmer' }
  | { handled: true; kind: 'recorded'; path: 'fast-path' | 'classifier' | 'confirmed'; recorded: ClarifyRecordedAnswer[]; allAnswered: boolean; session: ClarifySession }
  | { handled: true; kind: 'ask_confirm'; guessedQuestion: number; speakerId: string; promptText: string; session: ClarifySession }
  | { handled: true; kind: 'cancelled'; session: ClarifySession }

/**
 * Two-stage group-chat clarification router:
 * 1. 0-Token Fast Path: speaker confirmation of pending guess -> `Q1:/第2题:` regex -> quoted single-question reply -> cancel keyword
 * 2. Slow Path Classifier: confidence >= 0.75 records directly; uncertain guess prompts speaker-bound confirmation
 */
export class ClarifySessionRouter {
  constructor(
    private readonly store: Pick<Store, 'get' | 'set' | 'delete'>,
    private readonly classifier?: ClarifyClassifier,
  ) {}

  openSession(params: {
    sessionId: string
    ticketId: string
    threadKey: string
    title: string
    questions: string[]
    botMessageId?: string
  }): ClarifySession {
    const sess: ClarifySession = {
      sessionId: params.sessionId,
      ticketId: params.ticketId,
      threadKey: params.threadKey,
      title: params.title,
      ...(params.botMessageId ? { botMessageId: params.botMessageId } : {}),
      questions: params.questions,
      answers: {},
      status: 'open',
    }
    this.store.set(KV.im.clarify(params.threadKey), sess as unknown as Record<string, unknown>)
    return sess
  }

  getSession(threadKey: string): ClarifySession | undefined {
    return this.store.get(KV.im.clarify(threadKey)) as unknown as ClarifySession | undefined
  }

  unansweredQuestions(session: ClarifySession): number[] {
    const out: number[] = []
    for (let i = 1; i <= session.questions.length; i++) {
      if (!session.answers[String(i)]) out.push(i)
    }
    return out
  }

  async routeReply(params: {
    threadKey: string
    speakerId: string
    text: string
    isGroup: boolean
    replyToMessageId?: string
    quoteText?: string
  }): Promise<ClarifyRouteOutcome> {
    const sess = this.getSession(params.threadKey)
    if (!sess || sess.status !== 'open') {
      return { handled: false, reason: 'no_active_session' }
    }
    const trimmed = params.text.trim()
    if (!trimmed) return { handled: false, reason: 'chatter' }

    // Fast Path 0: Cancel command
    if (CANCEL_CLARIFY_RE.test(trimmed)) {
      sess.status = 'cancelled'
      delete sess.pendingConfirm
      this.save(sess)
      return { handled: true, kind: 'cancelled', session: sess }
    }

    // Fast Path 1: Pending speaker-bound confirmation ("这是对 Q2 的回答吗？")
    if (sess.pendingConfirm) {
      if (CONFIRM_YES_RE.test(trimmed)) {
        if (!sameName(params.speakerId, sess.pendingConfirm.speakerId)) {
          return { handled: false, reason: 'wrong_confirmer' }
        }
        const pending = sess.pendingConfirm
        delete sess.pendingConfirm
        return this.recordAnswers(sess, params.speakerId, [{ questionNumber: pending.guessedQuestion, text: pending.text }], 'confirmed')
      }
      if (CONFIRM_NO_RE.test(trimmed) && sameName(params.speakerId, sess.pendingConfirm.speakerId)) {
        delete sess.pendingConfirm
        this.save(sess)
        return { handled: false, reason: 'chatter' }
      }
    }

    // Fast Path 2: Explicit numbered answers (`Q1: ...`, `第2题：...`, `1. ...`)
    const numbered = parseNumberedClarifyAnswers(trimmed, sess.questions.length)
    if (numbered && numbered.length > 0) {
      return this.recordAnswers(sess, params.speakerId, numbered, 'fast-path')
    }

    // Direct chat (1:1): single question or single remaining unanswered question routes deterministically with 0 tokens
    if (!params.isGroup) {
      const open = this.unansweredQuestions(sess)
      const targetQ = sess.questions.length === 1 ? 1 : (open.length === 1 ? open[0]! : 0)
      return this.recordAnswers(sess, params.speakerId, [{ questionNumber: targetQ, text: trimmed }], 'fast-path')
    }

    // Fast Path 3: Group chat quote / parent_id reply to the clarification message when only 1 question exists
    const quoted = this.isQuotingClarification(sess, params.replyToMessageId, params.quoteText)
    if (quoted && sess.questions.length === 1) {
      return this.recordAnswers(sess, params.speakerId, [{ questionNumber: 1, text: trimmed }], 'fast-path')
    }

    // Slow Path: Lightweight classifier
    if (this.classifier) {
      const cls = await this.classifier({
        title: sess.title,
        questions: sess.questions,
        unanswered: this.unansweredQuestions(sess),
        speakerId: params.speakerId,
        text: trimmed,
        quoted,
      })
      if (cls.ok && cls.confidence >= CLARIFY_CONFIDENCE_THRESHOLD) {
        if (cls.question >= 1 && cls.question <= sess.questions.length) {
          return this.recordAnswers(sess, params.speakerId, [{ questionNumber: cls.question, text: trimmed }], 'classifier')
        }
        if (quoted) {
          return this.recordAnswers(sess, params.speakerId, [{ questionNumber: 0, text: trimmed }], 'classifier')
        }
        return { handled: false, reason: 'chatter' }
      }

      const guess = (cls.question >= 1 ? cls.question : undefined)
        ?? (cls.guess && cls.guess >= 1 ? cls.guess : undefined)
        ?? (sess.questions.length === 1 ? 1 : undefined)
      if (guess && guess <= sess.questions.length) {
        sess.pendingConfirm = {
          speakerId: params.speakerId,
          guessedQuestion: guess,
          text: trimmed,
          askedAt: new Date().toISOString(),
        }
        this.save(sess)
        return {
          handled: true,
          kind: 'ask_confirm',
          guessedQuestion: guess,
          speakerId: params.speakerId,
          promptText: `@${params.speakerId} 这是对 Q${guess} 的回答吗？请本人回复“确认”归入 Q${guess}，或用 Q1:/Q2: 注明题号。`,
          session: sess,
        }
      }
    }

    if (quoted) {
      return this.recordAnswers(sess, params.speakerId, [{ questionNumber: 0, text: trimmed }], 'fast-path')
    }
    return { handled: false, reason: 'chatter' }
  }

  private isQuotingClarification(sess: ClarifySession, replyToMessageId?: string, quoteText?: string): boolean {
    if (replyToMessageId && sess.botMessageId && replyToMessageId === sess.botMessageId) {
      return true
    }
    if (quoteText && sess.title && quoteText.includes(sess.title)) {
      return true
    }
    return false
  }

  private recordAnswers(
    sess: ClarifySession,
    speakerId: string,
    items: NumberedClarifyAnswer[],
    path: 'fast-path' | 'classifier' | 'confirmed',
  ): ClarifyRouteOutcome {
    const nowIso = new Date().toISOString()
    const recorded: ClarifyRecordedAnswer[] = []
    for (const item of items) {
      const entry: ClarifyRecordedAnswer = {
        questionNumber: item.questionNumber,
        speakerId,
        text: item.text,
        at: nowIso,
      }
      sess.answers[String(item.questionNumber)] = entry
      recorded.push(entry)
    }
    const allAnswered = this.unansweredQuestions(sess).length === 0
    if (allAnswered) sess.status = 'completed'
    this.save(sess)
    return {
      handled: true,
      kind: 'recorded',
      path,
      recorded,
      allAnswered,
      session: sess,
    }
  }

  private save(sess: ClarifySession): void {
    this.store.set(KV.im.clarify(sess.threadKey), sess as unknown as Record<string, unknown>)
  }
}
