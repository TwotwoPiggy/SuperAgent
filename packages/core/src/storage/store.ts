/** Cross-platform SQLite persistence using Node 24 node:sqlite. */
import { randomUUID } from 'node:crypto'
import { DatabaseSync, type SQLInputValue } from 'node:sqlite'
import { chmodSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { key } from '../domain/ids.js'
import { threadKey, type ChannelRef, type Decision, type OutboundMessage, type ReplyStatus, type Repositories } from '../domain/index.js'
import type { Thread, ThreadFact, ThreadFacts, Ticket, Trigger, TriggerDisposition } from '../domain/model.js'
import { KV, type Family, type Key } from '../infra/kv.js'
import { SettingsSchema, type Settings, type SettingsOrigin, type SettingsSave } from '../policy/policy.js'
import { storeReads } from './store-read.js'
import { Versions } from './versions.js'

export interface TimelinePlace { at: string; id: string }
export type DropReason = 'channelGone' | 'channelIgnored'
export interface Receipt extends OutboundMessage {
  status: ReplyStatus
  sendKey: string
  deliveryGeneration: number
  firstAttemptAt?: string
  attempts?: number
  lastError?: string
  settledAt?: string
  dropped?: { at: string; reason: DropReason }
}
export type Dropped = Receipt & { dropped: { at: string; reason: DropReason } }
export interface SettingsVersion {
  revision: number
  savedAt: string
  source: SettingsOrigin | 'internal'
  block?: SettingsSave
  policyVersion: string
  policyChanged: boolean
  notified: string[]
  settings: Settings
}

export const SCHEMA_VERSION = 13

const SETS: Record<string, Record<string, string>> = {
  ticket: {
    open: "INTEGER AS (CASE WHEN value -> '$.ended' IS NULL THEN 1 END)",
    active: `INTEGER AS (CASE WHEN json_array_length(value, '$.undelivered') > 0
      OR value ->> '$.assignments[#-1].state' IN ('pending', 'running') THEN 1 END)`,
  },
  thread: {
    active: "INTEGER AS (CASE WHEN json_array_length(value, '$.pending') > 0 OR value -> '$.evaluating' IS NOT NULL THEN 1 END)",
    subscribed: "TEXT AS (CASE WHEN json_array_length(value, '$.subscriptions') > 0 THEN value ->> '$.ref.source' END)",
  },
  outbox: {
    dropped: "TEXT AS (value ->> '$.dropped.at')",
    pending: `TEXT AS (CASE WHEN value ->> '$.status' = 'pending'
      AND value ->> '$.ticketId' IS NOT NULL THEN (value ->> '$.ticketId') || ' ' || (value ->> '$.channel.thread') END)`,
  },
}

export class Store implements Repositories {
  readonly db: DatabaseSync
  readonly read: ReturnType<typeof storeReads>
  private depth = 0
  private readonly committed: (() => void)[][] = []
  private readonly settingsVersions: Versions<SettingsVersion>

  constructor(path: string, private readonly report: (error: unknown) => void = () => {}) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    this.read = storeReads(this.db)
    this.settingsVersions = new Versions<SettingsVersion>(
      this as unknown as import('./versions.js').KvStorePort,
      KV.settings.revision,
      KV.settings.version as Family<SettingsVersion, [revision: number]>,
    )
    try {
      if (path !== ':memory:') {
        try { chmodSync(path, 0o600) } catch { /* Best-effort on Windows NTFS. */ }
      }
      this.db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)')
      const version = this.get(KV.store.schema)
      if (version !== undefined && version > SCHEMA_VERSION) throw new Error(`Unsupported superagent database version ${version}`)
      this.atomic(() => {
        this.db.exec(`
          CREATE TABLE IF NOT EXISTS trigger (id TEXT PRIMARY KEY, value TEXT NOT NULL, at TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS disposition (id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS thread (key TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS ticket (id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS decision (id TEXT PRIMARY KEY, thread TEXT NOT NULL, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS outbox (id TEXT PRIMARY KEY, value TEXT NOT NULL);
          CREATE TABLE IF NOT EXISTS trigger_thread (thread TEXT NOT NULL, id TEXT NOT NULL, at TEXT NOT NULL, human INTEGER NOT NULL,
            PRIMARY KEY (thread, id));
          CREATE TABLE IF NOT EXISTS effect (kind TEXT NOT NULL, key TEXT NOT NULL, value TEXT NOT NULL, seq INTEGER NOT NULL,
            generation INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '', due INTEGER NOT NULL,
            since TEXT NOT NULL, PRIMARY KEY (kind, key));
          CREATE INDEX IF NOT EXISTS trigger_at ON trigger(at);
          CREATE INDEX IF NOT EXISTS trigger_thread_at ON trigger_thread(thread, at);
          CREATE INDEX IF NOT EXISTS decision_thread ON decision(thread);
          CREATE INDEX IF NOT EXISTS effect_due ON effect(kind, due, seq);
        `)
        this.addColumns()
        if (version !== SCHEMA_VERSION) this.set(KV.store.schema, SCHEMA_VERSION)
      })
    } catch (error) {
      this.db.close()
      throw error
    }
  }

  private addColumns(): void {
    const columns = (table: string) => new Set(this.db.prepare('SELECT name FROM pragma_table_xinfo(?)').all(table).map(row => String(row.name)))
    for (const [table, definitions] of Object.entries(SETS)) {
      const sql = String(this.db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?").get(table)?.sql ?? '')
      const generated = this.db.prepare('SELECT name FROM pragma_table_xinfo(?) WHERE hidden IN (2, 3)').all(table).map(row => String(row.name))
      for (const name of generated) {
        if (definitions[name] && sql.includes(`${name} ${definitions[name]}`)) continue
        this.db.exec(`DROP INDEX IF EXISTS ${table}_${name}; ALTER TABLE ${table} DROP COLUMN ${name}`)
      }
      const existing = columns(table)
      for (const [name, definition] of Object.entries(definitions)) {
        if (!existing.has(name)) this.db.exec(`ALTER TABLE ${table} ADD COLUMN ${name} ${definition}`)
        this.db.exec(`CREATE INDEX IF NOT EXISTS ${table}_${name} ON ${table}(${name}) WHERE ${name} IS NOT NULL`)
      }
    }
  }

  close(): void { this.db.close() }

  private values<T>(sql: string, ...parameters: SQLInputValue[]): T[] {
    return this.db.prepare(sql).all(...parameters).map(row => JSON.parse(String(row.value)) as T)
  }

  private indexThreads(trigger: Trigger): void {
    this.db.prepare('DELETE FROM trigger_thread WHERE id=?').run(trigger.id)
    const insert = this.db.prepare('INSERT OR IGNORE INTO trigger_thread VALUES (?,?,?,?)')
    for (const ref of trigger.threads) insert.run(threadKey(ref), trigger.id, trigger.at, trigger.human ? 1 : 0)
  }

  atomic<T>(operation: () => T): T {
    const level = this.depth++
    const name = `superagent_atomic_${level}`
    this.committed[level] = []
    this.db.exec(`SAVEPOINT ${name}`)
    let value: T
    try { value = operation(); this.db.exec(`RELEASE ${name}`) }
    catch (error) { this.db.exec(`ROLLBACK TO ${name}`); this.db.exec(`RELEASE ${name}`); throw error }
    finally { this.depth-- }
    const actions = this.committed.splice(level)[0]!
    if (level) this.committed[level - 1]!.push(...actions)
    else for (const action of actions) { try { action() } catch (error) { this.report(error) } }
    return value
  }

  afterCommit(action: () => void): void {
    if (this.depth) this.committed[this.depth - 1]!.push(action)
    else action()
  }

  get<V>(name: Key<V>): V | undefined {
    const row = this.db.prepare('SELECT value FROM kv WHERE key=?').get(name)
    return row === undefined ? undefined : JSON.parse(String(row.value)) as V
  }

  set<V>(name: Key<V>, value: V): void {
    this.db.prepare('INSERT INTO kv VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(name, JSON.stringify(value))
  }

  delete(name: string): void { this.db.prepare('DELETE FROM kv WHERE key=?').run(name) }

  keys<V>(family: Family<V, never>): Key<V>[]
  keys(prefix: string): string[]
  keys(family: string | { prefix: string }): string[] {
    const prefix = typeof family === 'string' ? family : family.prefix
    const pattern = `${prefix.replace(/[\\%_]/g, match => `\\${match}`)}%`
    return this.db.prepare("SELECT key FROM kv WHERE key LIKE ? ESCAPE '\\'").all(pattern).map(row => String(row.key))
  }

  settings(): Settings { return SettingsSchema.parse(this.settingsVersions.current()?.settings ?? {}) }
  blockRevision(block: SettingsSave): number { return this.get(KV.settings.block(block)) ?? 0 }

  saveSettings(value: unknown, record: Omit<SettingsVersion, 'revision' | 'savedAt' | 'settings'> = { source: 'internal', policyVersion: '', policyChanged: false, notified: [] }): Settings {
    const settings = SettingsSchema.parse(value)
    return this.atomic(() => {
      this.settingsVersions.save(revision => ({ ...record, revision, savedAt: new Date().toISOString(), settings }))
      if (record.block) this.set(KV.settings.block(record.block), this.blockRevision(record.block) + 1)
      return settings
    })
  }

  settingsHistory(limit = 20): SettingsVersion[] { return this.settingsVersions.list(limit) }

  readonly triggers = {
    get: (id: string): Trigger | undefined => { const row = this.db.prepare('SELECT value FROM trigger WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Trigger : undefined },
    save: (trigger: Trigger): void => this.atomic(() => {
      this.db.prepare('INSERT INTO trigger VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, at=excluded.at').run(trigger.id, JSON.stringify(trigger), trigger.at)
      this.indexThreads(trigger)
    }),
    disposition: (id: string): TriggerDisposition | undefined => { const row = this.db.prepare('SELECT value FROM disposition WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as TriggerDisposition : undefined },
    saveDisposition: (id: string, value: TriggerDisposition): void => { this.db.prepare('INSERT INTO disposition VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(id, JSON.stringify(value)) },
  }

  readonly threads = {
    get: (keyValue: string): Thread | undefined => { const row = this.db.prepare('SELECT value FROM thread WHERE key=?').get(keyValue); return row ? JSON.parse(String(row.value)) as Thread : undefined },
    save: (thread: Thread): void => { this.db.prepare('INSERT INTO thread VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(thread.key, JSON.stringify(thread)) },
    list: (): Thread[] => this.db.prepare('SELECT value FROM thread ORDER BY rowid').all().map(row => JSON.parse(String(row.value)) as Thread),
    active: (): Thread[] => this.values('SELECT value FROM thread WHERE active = 1 ORDER BY rowid'),
    describe: (keyValue: string, patch: { label?: string; url?: string; facts?: Record<string, ThreadFact | null> }): void => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const facts: ThreadFacts = { ...(thread.meta.facts as ThreadFacts | undefined) }
      for (const [id, fact] of Object.entries(patch.facts ?? {})) { if (fact) facts[id] = fact; else delete facts[id] }
      const meta = { ...thread.meta, ...(patch.label === undefined ? {} : { label: patch.label }), ...(patch.url === undefined ? {} : { url: patch.url }), facts }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    },
    patchMeta: (keyValue: string, patch: Record<string, unknown>): void => this.atomic(() => {
      const thread = this.threads.get(keyValue)
      if (!thread) return
      const meta = { ...thread.meta }
      for (const [name, value] of Object.entries(patch)) { if (value === undefined) delete meta[name]; else meta[name] = value }
      if (JSON.stringify(meta) !== JSON.stringify(thread.meta)) this.threads.save({ ...thread, meta })
    }),
  }

  readonly tickets = {
    get: (id: string): Ticket | undefined => { const row = this.db.prepare('SELECT value FROM ticket WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Ticket : undefined },
    save: (ticket: Ticket): void => { this.db.prepare('INSERT INTO ticket VALUES (?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value').run(ticket.id, JSON.stringify(ticket)) },
    list: (): Ticket[] => this.values('SELECT value FROM ticket ORDER BY rowid DESC'),
    open: (): Ticket[] => this.values('SELECT value FROM ticket WHERE open = 1 ORDER BY rowid DESC'),
    active: (): Ticket[] => this.values('SELECT value FROM ticket WHERE active = 1 ORDER BY rowid DESC'),
  }

  readonly decisions = {
    get: (id: string): Decision | undefined => { const row = this.db.prepare('SELECT value FROM decision WHERE id=?').get(id); return row ? JSON.parse(String(row.value)) as Decision : undefined },
    save: (decision: Decision): void => { this.db.prepare('INSERT INTO decision VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET value=excluded.value, thread=excluded.thread').run(decision.id, decision.threadKey, JSON.stringify(decision)) },
    byThread: (threadKeyValue: string): Decision[] => this.db.prepare('SELECT value FROM decision WHERE thread=? ORDER BY rowid').all(threadKeyValue).map(row => JSON.parse(String(row.value)) as Decision),
  }

  replyStatus(id: string): ReplyStatus | undefined { return this.receipts.get(id)?.status }

  readonly receipts = {
    get: (id: string): Receipt | undefined => this.values<Receipt>('SELECT value FROM outbox WHERE id = ?', id)[0],
    list: (limit = 50): Receipt[] => this.values<Receipt>('SELECT value FROM outbox ORDER BY rowid DESC LIMIT ?', limit),
    waiting: (): Receipt[] => this.values("SELECT value FROM outbox WHERE value ->> '$.status' = 'pending' ORDER BY rowid"),
    behind: (id: string, failures: number): boolean => !!this.db.prepare(`SELECT 1 FROM outbox earlier
      JOIN outbox message ON message.id = ? LEFT JOIN effect ON effect.kind = 'reply' AND effect.key = earlier.id
      WHERE earlier.pending = message.pending AND earlier.rowid < message.rowid AND IFNULL(effect.attempts, 0) < ? LIMIT 1`).get(id, failures),
    add: (message: OutboundMessage): boolean => {
      const receipt: Receipt = {
        ...message,
        status: 'pending',
        sendKey: message.sendKey || randomUUID(),
        deliveryGeneration: message.deliveryGeneration ?? 1,
        attempts: 0,
      }
      return Number(this.db.prepare('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)').run(message.id, JSON.stringify(receipt)).changes) > 0
    },
    recordAttempt: (id: string, nowIso = new Date().toISOString()): Receipt | undefined => {
      const current = this.receipts.get(id)
      if (!current) return undefined
      const updated: Receipt = {
        ...current,
        sendKey: current.sendKey || randomUUID(),
        deliveryGeneration: current.deliveryGeneration ?? 1,
        firstAttemptAt: current.firstAttemptAt ?? nowIso,
        attempts: (current.attempts ?? 0) + 1,
      }
      this.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(updated), id)
      return updated
    },
    markOutcome: (id: string, status: 'reply_unknown' | 'reply_failed', lastError: string): boolean => {
      const patch = {
        status,
        lastError: lastError.slice(0, 500),
        settledAt: new Date().toISOString(),
      }
      return Number(
        this.db.prepare("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND value ->> '$.status' = 'pending'")
          .run(JSON.stringify(patch), id).changes,
      ) > 0
    },
    confirmDelivered: (id: string): Receipt | undefined => {
      const current = this.receipts.get(id)
      if (!current || (current.status !== 'reply_unknown' && current.status !== 'reply_failed')) return current
      const next: Receipt = { ...current, status: 'sent', settledAt: new Date().toISOString() }
      this.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(next), id)
      return next
    },
    requeueNewGeneration: (id: string): Receipt | undefined => {
      const current = this.receipts.get(id)
      if (!current || (current.status !== 'reply_unknown' && current.status !== 'reply_failed')) return undefined
      const next: Receipt = {
        ...current,
        status: 'pending',
        sendKey: randomUUID(),
        deliveryGeneration: (current.deliveryGeneration ?? 1) + 1,
        firstAttemptAt: undefined,
        attempts: 0,
        lastError: undefined,
        settledAt: undefined,
      }
      this.db.prepare('UPDATE outbox SET value = ? WHERE id = ?').run(JSON.stringify(next), id)
      return next
    },
    settle: (message: OutboundMessage, outcome: 'sent' | DropReason): void => {
      const nowIso = new Date().toISOString()
      const settled = outcome === 'sent'
        ? { status: 'sent', settledAt: nowIso }
        : { status: 'dropped', settledAt: nowIso, dropped: { at: nowIso, reason: outcome } }
      const { id, channel, text, kind, ticketId } = message
      const updated = this.db.prepare("UPDATE outbox SET value = json_patch(value, ?) WHERE id = ? AND value ->> '$.status' = 'pending'")
        .run(JSON.stringify(settled), id)
      if (!Number(updated.changes)) this.db.prepare('INSERT OR IGNORE INTO outbox (id, value) VALUES (?, ?)')
        .run(id, JSON.stringify({
          id,
          channel,
          text,
          kind,
          sendKey: message.sendKey || randomUUID(),
          deliveryGeneration: message.deliveryGeneration ?? 1,
          ...ticketId ? { ticketId } : {},
          ...settled,
        }))
    },
    withdraw: (id: string): boolean =>
      Number(this.db.prepare("DELETE FROM outbox WHERE id = ? AND value ->> '$.status' = 'pending'").run(id).changes) > 0,
  }
}

export { key, threadKey }
export type { ChannelRef }
