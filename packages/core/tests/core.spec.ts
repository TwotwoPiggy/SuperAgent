import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { z } from 'zod'
import {
  Engine, Effects, ExecutorConfigSchema, HealthBoard, Prompts, Store,
  UserError, checkedImText, followupOwners, key, readResource, settingsPolicy,
  type Assessor, type Executor, type Outbox, type Trigger,
} from '@superagent/core'
import { SourceRegistry } from '@superagent/sources'

function makeEngineHarness(evalMode: 'off' | 'observe' | 'auto' = 'auto') {
  const dir = mkdtempSync(join(tmpdir(), 'sa-core-'))
  const store = new Store(join(dir, 'test.sqlite'))
  const board = new HealthBoard()
  const effects = new Effects(store, board)
  const prompts = new Prompts(store)
  const sources = new SourceRegistry(() => store.settings(), board)

  sources.register({
    kind: 'mock',
    title: { zh: 'Mock', en: 'Mock' },
    description: { zh: 'Mock', en: 'Mock' },
    schema: z.object({}).passthrough(),
    fields: [],
    health: ['mock'],
    scope: () => ({ listened: true, observed: true, row: 'room' }),
  })

  const cur = store.settings()
  store.saveSettings({
    ...cur,
    eval: { ...cur.eval, mode: evalMode },
    policy: {
      ...cur.policy,
      sources: {
        mock: {
          allowed: [{ id: 'alice', name: 'Alice' }],
          admission: { room: { listedUnaddressed: 'inferred', unlistedAddressed: 'ignore', unlistedUnaddressed: 'inferred' } },
        },
      },
    },
  })

  const candidates: string[] = []
  const started: string[] = []
  const delivered: string[] = []
  const sentMessages: Array<{ id: string; text: string }> = []

  const assessor: Assessor = {
    request(c) { candidates.push(c.evalId) },
  }
  const executor: Executor = {
    start(t, a) { started.push(`${t.id}:${a.id}`) },
    deliver(t, a) { delivered.push(`${t.id}:${a.id}`) },
    stop() {},
  }
  const outbox: Outbox = {
    send(msg) { sentMessages.push({ id: msg.id, text: msg.text }) },
    status(id) { return sentMessages.some(m => m.id === id) ? 'sent' : undefined },
    withdraw() {},
  }

  const engine = new Engine({
    repo: store,
    scope: sources,
    policy: () => settingsPolicy(store.settings(), sources),
    assessor,
    executor,
    outbox,
    prepareTicket: (ticket, outcome) => ({
      ...ticket,
      execution: { name: outcome.name || 'fix-task', directory: join(dir, 'work', ticket.id), assignment: outcome.scope },
    }),
  })

  return {
    dir, store, engine, prompts, effects, candidates, started, delivered, sentMessages,
    cleanup() { store.close(); rmSync(dir, { recursive: true, force: true }) },
  }
}

describe('@superagent/core domain & cross-platform policy', () => {
  it('validates Windows & POSIX absolute directories in ExecutorConfigSchema', () => {
    expect(ExecutorConfigSchema.parse({ directory: '' }).directory).toBe('')
    expect(ExecutorConfigSchema.parse({ directory: 'D:\\worktrees\\repo' }).directory).toBe('D:\\worktrees\\repo')
    expect(ExecutorConfigSchema.parse({ directory: '/srv/worktrees/repo' }).directory).toBe('/srv/worktrees/repo')
    expect(() => ExecutorConfigSchema.parse({ directory: 'relative/path' })).toThrow()
  })

  it('enforces 100-word IM cap for mixed Chinese and English messages', () => {
    expect(checkedImText('已收到，正在修复登录页按钮对齐问题。')).toContain('已收到')
    const longZh = '修复登录接口鉴权异常并补充单元测试用例。'.repeat(18)
    expect(() => checkedImText(longZh)).toThrow(/maximum is 100/)
  })

  it('routes explicit triggers -> ticket -> M:N thread passthrough -> handback', () => {
    const h = makeEngineHarness('auto')
    try {
      const t1: Trigger = {
        id: 'trg-1',
        source: 'mock',
        threads: [{ source: 'mock', id: 'room-1' }],
        actor: { source: 'mock', id: 'alice' },
        human: true,
        addressed: 'mention',
        at: '2026-11-19T10:00:00.000Z',
        text: '@bot fix button alignment',
        channel: { source: 'mock', thread: 'mock:room-1', address: { room: 'room-1' } },
        meta: {},
      }
      expect(h.engine.receive(t1)).toBe('stored')
      expect(h.engine.receive(t1)).toBe('duplicate')
      h.engine.evaluateDue()
      expect(h.candidates.length).toBe(1)

      const dec = h.engine.decide('trg-1', {
        kind: 'accept',
        title: 'Fix button alignment',
        scope: 'Fix button alignment CSS',
        reason: 'Explicit request',
        acknowledgement: 'On it: fixing the button alignment.',
        name: 'fix-button',
      })
      expect(dec.kind).toBe('accept')
      expect(h.started.length).toBe(1)
      expect(h.sentMessages.length).toBe(1)
      const ticketId = dec.ticketId!
      const assignmentId = h.store.tickets.get(ticketId)!.assignments[0]!.id
      h.engine.assignmentStarted(ticketId, assignmentId)

      // Follow-up on same subscribed thread bypasses Eval via passthrough!
      const t2: Trigger = {
        ...t1,
        id: 'trg-2',
        at: '2026-11-19T10:01:00.000Z',
        text: 'Also check mobile width please',
      }
      expect(h.engine.receive(t2)).toBe('stored')
      h.engine.evaluateDue()
      // Still only 1 candidate because t2 went straight to the worker!
      expect(h.candidates.length).toBe(1)
      expect(followupOwners(t2, h.store)).toEqual([ticketId])

      // Router cannot accept/ignore a follow-up owned by a worker
      expect(() => h.engine.decide('trg-2', { kind: 'ignore', reason: 'test' })).toThrow(UserError)

      // Worker hands back out-of-scope follow-up -> queued for Router Eval
      expect(h.engine.handback(ticketId, 'trg-2', 'Separate mobile layout task')).toBe(true)
      h.engine.evaluateDue()
      expect(h.candidates.length).toBe(2)
    } finally {
      h.cleanup()
    }
  })

  it('enforces Worker resource isolation and Chain-of-Recall pagination', async () => {
    const h = makeEngineHarness('auto')
    try {
      const longText = 'Line of context. '.repeat(400) // > 4000 chars
      const t1: Trigger = {
        id: 'trg-long',
        source: 'mock',
        threads: [{ source: 'mock', id: 'room-2' }],
        actor: { source: 'mock', id: 'alice' },
        human: true,
        addressed: 'mention',
        at: '2026-11-19T10:00:00.000Z',
        text: longText,
        meta: {},
      }
      h.engine.receive(t1)
      const dec = h.engine.decide('trg-long', { kind: 'accept', title: 'Long task', scope: 'Handle long task', reason: 'explicit' })
      const ticketId = dec.ticketId!

      // Worker cannot read global tickets or settings
      await expect(readResource({ store: h.store, prompts: h.prompts }, 'tickets', 0, undefined, ticketId)).rejects.toThrow()
      await expect(readResource({ store: h.store, prompts: h.prompts }, 'settings', 0, undefined, ticketId)).rejects.toThrow()

      // Worker can paginate its own trigger across pages
      const page0 = await readResource({ store: h.store, prompts: h.prompts }, 'trigger/trg-long', 0, 2000, ticketId)
      expect(page0.next_offset).toBe(2000)
      const page1 = await readResource({ store: h.store, prompts: h.prompts }, 'trigger/trg-long', 2000, 2000, ticketId)
      expect(String(page0.text).length).toBe(2000)
      expect(String(page1.text).length).toBe(2000)

      // Stable content key sanity
      expect(key('a', 'b')).toBe(key('a', 'b'))

      // Chain-of-Recall job/<id> & ticket/<id>/jobs pagination and worker isolation
      const fullLog = 'BEGIN_LOG\n' + 'x'.repeat(5500) + '\nEND_STACK_TRACE'
      const mockJobs = {
        readJobLog(jobId: string) {
          if (jobId === 'job-own') {
            return {
              id: 'job-own', ownerId: ticketId, command: 'pnpm test', status: 'completed',
              exitCode: 0, startedAt: '2026-11-19T10:00:00.000Z', content: fullLog,
            }
          }
          if (jobId === 'job-other') {
            return {
              id: 'job-other', ownerId: 'tk-other', command: 'secret', status: 'completed',
              exitCode: 0, startedAt: '2026-11-19T10:00:00.000Z', content: 'top-secret',
            }
          }
          return undefined
        },
        listJobs(ownerId?: string) {
          return ownerId === ticketId
            ? [{ id: 'job-own', ownerId: ticketId, command: 'pnpm test', status: 'completed', exitCode: 0, startedAt: '2026-11-19T10:00:00.000Z' }]
            : []
        },
      }

      const detail = await readResource({ store: h.store, prompts: h.prompts, jobs: mockJobs }, `ticket/${ticketId}`, 0, undefined, ticketId)
      expect(detail.jobs).toBe(`ticket/${ticketId}/jobs`)

      const jobsPage = await readResource({ store: h.store, prompts: h.prompts, jobs: mockJobs }, `ticket/${ticketId}/jobs`, 0, 10, ticketId) as { items: Array<{ job_id: string; read: string }> }
      expect(jobsPage.items).toHaveLength(1)
      expect(jobsPage.items[0]!.read).toBe('job/job-own')

      const jp0 = await readResource({ store: h.store, prompts: h.prompts, jobs: mockJobs }, 'job/job-own', -50, 3000, ticketId)
      expect(jp0.offset).toBe(0)
      expect(jp0.next_offset).toBe(3000)
      expect(jp0.ticket).toBe(`ticket/${ticketId}`)
      const jp1 = await readResource({ store: h.store, prompts: h.prompts, jobs: mockJobs }, 'job/job-own', 3000, 3000, ticketId)
      expect(jp1.next_offset).toBeNull()
      expect(`${String(jp0.text)}${String(jp1.text)}`).toBe(fullLog)

      // Worker cannot read another ticket's job log, nor missing job
      await expect(readResource({ store: h.store, prompts: h.prompts, jobs: mockJobs }, 'job/job-other', 0, 1000, ticketId)).rejects.toThrow(/own job logs/)
      await expect(readResource({ store: h.store, prompts: h.prompts, jobs: mockJobs }, 'job/missing', 0, 1000, ticketId)).rejects.toThrow(/Unknown job/)
    } finally {
      h.cleanup()
    }
  })
})
