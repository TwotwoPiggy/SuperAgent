/** Soft-coupled Yongle Dadian knowledge bridge for SuperAgent Daemon (pure node:sqlite FTS5, zero hard npm dependency). */
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type {
  KnowledgeEntryPage, KnowledgeProvider, KnowledgeSearchHit, Settings, Ticket, TicketStageState,
} from '@superagent/core'
import type { ErrorHintMatch } from '@superagent/executor'

export type YongleLevel = 'project' | 'user' | 'global'

export interface YongleDraftSummary {
  id: string
  level: YongleLevel
  title: string
  summary: string
  resolutionType: string
  tags: string[]
  hostAgent: string
  sourceTicketId: string
  draftPath: string
  updatedAt: string
}

export interface YongleDistillInput {
  ticket: Ticket
  outcome: string
  originText?: string
  summary?: string
  transcript?: readonly Record<string, unknown>[]
  stageState?: TicketStageState
  jobs?: readonly { id: string; command: string; status: string; exitCode?: number | null; outputTail?: string }[]
  workspaceDir?: string
  settings: Settings
  llmFetch?: typeof fetch
}

export interface YongleDistillResult {
  ok: boolean
  skipped?: boolean
  reason?: string
  id?: string
  level?: YongleLevel
  draftPath?: string
  error?: string
}

const FTS_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'have', 'been', 'were', 'into',
  'error', 'failed', 'exit', 'code', 'command', 'node', 'at', 'in', 'on', 'to', 'of',
])

function resolveLevelRoot(level: YongleLevel, workspaceDir?: string, home = process.env.USERPROFILE || process.env.HOME || homedir()): string | null {
  if (level === 'project') {
    return workspaceDir ? join(workspaceDir, '.planning', 'yongle') : null
  }
  if (level === 'user') {
    return process.env.YONGLE_HOME?.trim() || join(home, '.yongle_knowledge')
  }
  const g = process.env.YONGLE_GLOBAL_HOME?.trim()
  return g ? g : null
}

function parseFrontmatter(raw: string): { meta: Record<string, unknown>; body: string } {
  const m = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!m) return { meta: {}, body: raw }
  const meta: Record<string, unknown> = {}
  let currentKey: string | null = null
  for (const line of m[1]!.split(/\r?\n/)) {
    const arrItem = line.match(/^\s*-\s+(.+)$/)
    if (arrItem && currentKey) {
      const prev = Array.isArray(meta[currentKey]) ? (meta[currentKey] as string[]) : []
      prev.push(arrItem[1]!.trim().replace(/^["']|["']$/g, ''))
      meta[currentKey] = prev
      continue
    }
    const kv = line.match(/^([A-Za-z_][\w]*):\s*(.*)$/)
    if (!kv) continue
    currentKey = kv[1]!
    const val = kv[2]!.trim()
    if (val === '[]') {
      meta[currentKey] = []
    } else if (val === 'true') {
      meta[currentKey] = true
    } else if (val === 'false') {
      meta[currentKey] = false
    } else if (val === '') {
      meta[currentKey] = []
    } else {
      meta[currentKey] = val.replace(/^["']|["']$/g, '').replace(/\\"/g, '"')
    }
  }
  return { meta, body: m[2] ?? '' }
}

function extractFtsTerms(query: string): string[] {
  const raw = query.replace(/[^\w\u4e00-\u9fa5-]+/g, ' ').trim()
  if (!raw) return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const tok of raw.split(/\s+/)) {
    const clean = tok.replace(/^"+|"+$/g, '').trim()
    if (clean.length < 2) continue
    const lower = clean.toLowerCase()
    if (FTS_STOPWORDS.has(lower)) continue
    if (seen.has(lower)) continue
    seen.add(lower)
    out.push(clean)
    if (out.length >= 8) break
  }
  if (!out.length) {
    for (const tok of raw.split(/\s+/)) {
      const clean = tok.trim()
      if (clean.length >= 2) {
        out.push(clean)
        if (out.length >= 4) break
      }
    }
  }
  return out
}

function ensureSqliteSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS entries (
      id TEXT PRIMARY KEY,
      filepath TEXT,
      scope TEXT,
      date TEXT,
      resolution_type TEXT,
      tags TEXT,
      cause_summary TEXT,
      content TEXT,
      status TEXT DEFAULT 'active'
    );
  `)
  try {
    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS entries_fts USING fts5(
        id, tags, cause_summary, content,
        content='entries',
        content_rowid='rowid'
      );
    `)
  } catch {
    // FTS5 optional fallback
  }
}

function searchLevelSqlite(level: YongleLevel, root: string, query: string, limit: number): KnowledgeSearchHit[] {
  const dbPath = join(root, 'yongle.db')
  const terms = extractFtsTerms(query)
  if (!terms.length) return []

  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const ftsQuery = terms.map(t => `"${t.replace(/"/g, '""')}"`).join(' OR ')
      let rows: Array<Record<string, unknown>> = []
      try {
        rows = db.prepare(`
          SELECT e.id, e.cause_summary, e.resolution_type, e.filepath, e.status, bm25(entries_fts) AS rank
          FROM entries_fts f
          JOIN entries e ON e.rowid = f.rowid
          WHERE entries_fts MATCH ?
            AND COALESCE(e.status, 'active') != 'superseded'
          ORDER BY rank ASC
          LIMIT ?
        `).all(ftsQuery, limit) as Array<Record<string, unknown>>
      } catch {
        const like = `%${terms[0]}%`
        rows = db.prepare(`
          SELECT id, cause_summary, resolution_type, filepath, status
          FROM entries
          WHERE (id LIKE ? OR cause_summary LIKE ? OR tags LIKE ? OR content LIKE ?)
            AND COALESCE(status, 'active') != 'superseded'
          LIMIT ?
        `).all(like, like, like, like, limit) as Array<Record<string, unknown>>
      }
      return rows.map((r, idx) => {
        const id = String(r.id ?? '')
        const summary = String(r.cause_summary ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
        return {
          id,
          level,
          title: id,
          snippet: summary || id,
          entryType: String(r.resolution_type ?? 'other'),
          score: typeof r.rank === 'number' ? Number((-r.rank).toFixed(4)) : Number((1 / (idx + 1)).toFixed(4)),
          read: `yongle/${level}/${id}`,
        }
      })
    } catch {
      return []
    } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }

  // Fallback: lightweight scan of memory/*.md when yongle.db hasn't been built yet
  const memDir = join(root, 'memory')
  if (!existsSync(memDir)) return []
  const hits: KnowledgeSearchHit[] = []
  try {
    for (const file of readdirSync(memDir).filter(f => f.endsWith('.md') && !f.endsWith('.draft.md'))) {
      const full = join(memDir, file)
      const raw = readFileSync(full, 'utf8')
      const lower = raw.toLowerCase()
      const matchedCount = terms.filter(t => lower.includes(t.toLowerCase())).length
      if (matchedCount === 0) continue
      const { meta } = parseFrontmatter(raw)
      if (meta.status === 'superseded') continue
      const id = String(meta.id || basename(file, '.md'))
      const snippet = String(meta.cause_summary || id).replace(/\s+/g, ' ').trim().slice(0, 160)
      hits.push({
        id,
        level,
        title: id,
        snippet,
        entryType: String(meta.resolution_type || 'other'),
        score: matchedCount / terms.length,
        read: `yongle/${level}/${id}`,
      })
    }
  } catch {
    return []
  }
  return hits.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit)
}

function readLevelEntry(
  level: YongleLevel,
  root: string,
  entryId: string,
  offset: number,
  limit: number,
): KnowledgeEntryPage | undefined {
  const cleanId = entryId.replace(/\.md$/i, '').trim()
  let filePath: string | null = null
  const dbPath = join(root, 'yongle.db')
  if (existsSync(dbPath)) {
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath, { readOnly: true })
      const row = db.prepare('SELECT filepath FROM entries WHERE id = ? LIMIT 1').get(cleanId) as { filepath?: string } | undefined
      if (row?.filepath && existsSync(row.filepath)) {
        filePath = row.filepath
      }
    } catch { /* ignore */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }
  }
  if (!filePath) {
    const direct = join(root, 'memory', `${cleanId}.md`)
    if (existsSync(direct)) filePath = direct
  }
  if (!filePath || !existsSync(filePath)) return undefined

  const raw = readFileSync(filePath, 'utf8')
  const { meta, body } = parseFrontmatter(raw)
  const content = body.trim() || raw
  const safeOffset = Math.max(0, Math.floor(offset))
  const safeLimit = Math.max(100, Math.min(32000, Math.floor(limit)))
  const text = content.slice(safeOffset, safeOffset + safeLimit)
  const nextOffset = safeOffset + text.length < content.length ? safeOffset + text.length : null
  const id = String(meta.id || cleanId)
  return {
    id,
    level,
    title: id,
    summary: String(meta.cause_summary || ''),
    tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
    filepath: filePath,
    read: `yongle/${level}/${id}`,
    text,
    offset: safeOffset,
    limit: safeLimit,
    totalChars: content.length,
    truncated: nextOffset !== null,
    nextOffset,
  }
}

export class YongleKnowledgeBridge implements KnowledgeProvider {
  constructor(
    private readonly defaultWorkspaceDir?: string,
    private readonly homeDir = process.env.USERPROFILE || process.env.HOME || homedir(),
  ) {}

  private activeLevels(level: string | undefined, workspaceDir?: string): Array<{ level: YongleLevel; root: string }> {
    const ws = workspaceDir || this.defaultWorkspaceDir
    const requested: YongleLevel[] = level && level !== 'auto'
      ? [level === 'local' ? 'project' : (level as YongleLevel)]
      : ['project', 'user', 'global']
    const out: Array<{ level: YongleLevel; root: string }> = []
    for (const lv of requested) {
      if (lv !== 'project' && lv !== 'user' && lv !== 'global') continue
      const root = resolveLevelRoot(lv, ws, this.homeDir)
      if (root && existsSync(root)) out.push({ level: lv, root })
    }
    return out
  }

  search(
    query: string,
    opts?: { level?: string; limit?: number; workspaceDir?: string; ftsOnly?: boolean },
  ): KnowledgeSearchHit[] {
    const limit = Math.max(1, Math.min(10, opts?.limit ?? 5))
    const merged: KnowledgeSearchHit[] = []
    const seen = new Set<string>()
    for (const { level, root } of this.activeLevels(opts?.level, opts?.workspaceDir)) {
      for (const hit of searchLevelSqlite(level, root, query, limit)) {
        const k = `${hit.level}:${hit.id}`
        if (seen.has(k)) continue
        seen.add(k)
        merged.push(hit)
      }
    }
    return merged.sort((a, b) => (b.score ?? 0) - (a.score ?? 0)).slice(0, limit)
  }

  readEntry(
    level: string,
    id: string,
    opts?: { offset?: number; limit?: number; workspaceDir?: string },
  ): KnowledgeEntryPage | undefined {
    const offset = opts?.offset ?? 0
    const limit = opts?.limit ?? 4000
    for (const item of this.activeLevels(level, opts?.workspaceDir)) {
      const page = readLevelEntry(item.level, item.root, id, offset, limit)
      if (page) return page
    }
    return undefined
  }

  /** Pure local FTS5 millisecond lookup for Worker command/job failure hints (never calls remote embedding). */
  lookupErrorHint(errorText: string, _ticketId: string, workspaceDir?: string): ErrorHintMatch | undefined {
    const tail = String(errorText || '').trim().slice(-240)
    if (tail.length < 4) return undefined
    const started = Date.now()
    const hits = this.search(tail, { level: 'auto', limit: 1, workspaceDir, ftsOnly: true })
    if (Date.now() - started > 500 || hits.length === 0) return undefined
    const top = hits[0]!
    return {
      entryId: `${top.level}/${top.id}`,
      hint: `[yongle hint] Known fix: "${top.title}" — ${top.snippet} (read: "${top.read}")`,
    }
  }

  listDrafts(workspaceDir?: string): YongleDraftSummary[] {
    const items: Array<YongleDraftSummary & { mtimeMs: number }> = []
    const seen = new Set<string>()
    for (const { level, root } of this.activeLevels('auto', workspaceDir)) {
      const dirs = [
        { dir: join(root, 'drafts'), filter: (f: string) => f.endsWith('.md') },
        { dir: root, filter: (f: string) => f.endsWith('.draft.md') },
      ]
      for (const { dir, filter } of dirs) {
        if (!existsSync(dir)) continue
        let files: string[] = []
        try { files = readdirSync(dir).filter(filter) } catch { files = [] }
        for (const f of files) {
          const full = join(dir, f)
          if (seen.has(full)) continue
          seen.add(full)
          try {
            const st = statSync(full)
            if (!st.isFile()) continue
            const raw = readFileSync(full, 'utf8')
            const { meta, body } = parseFrontmatter(raw)
            const h1 = body.match(/^#\s+(.+)$/m)
            const id = String(meta.id || basename(f, '.md').replace(/\.draft$/, ''))
            items.push({
              id,
              level,
              title: h1 ? h1[1]!.trim() : id,
              summary: String(meta.cause_summary || ''),
              resolutionType: String(meta.resolution_type || 'other'),
              tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
              hostAgent: String(meta.host_agent || ''),
              sourceTicketId: String(meta.source_ticket_id || ''),
              draftPath: full,
              updatedAt: new Date(st.mtimeMs).toISOString(),
              mtimeMs: st.mtimeMs,
            })
          } catch { /* ignore */ }
        }
      }
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs || a.id.localeCompare(b.id))
    return items.map(({ mtimeMs: _m, ...rest }) => rest)
  }

  confirmDraft(
    draftIdOrPath: string,
    targetLevel: YongleLevel = 'project',
    workspaceDir?: string,
  ): { ok: boolean; id?: string; level?: YongleLevel; filepath?: string; error?: string } {
    const key = String(draftIdOrPath || '').trim()
    if (!key) return { ok: false, error: 'draftId or draftPath is required' }
    const drafts = this.listDrafts(workspaceDir)
    const found = drafts.find(d => d.id === key || d.draftPath === key || basename(d.draftPath, '.md') === key)
    if (!found || !existsSync(found.draftPath)) {
      return { ok: false, error: `Draft not found: ${key}` }
    }

    const ws = workspaceDir || this.defaultWorkspaceDir
    const targetRoot = resolveLevelRoot(targetLevel, ws, this.homeDir)
    if (!targetRoot) return { ok: false, error: `Target level '${targetLevel}' is not configured` }

    const raw = readFileSync(found.draftPath, 'utf8')
    const cleaned = raw.replace(/^draft:\s*true\r?\n/im, '')
    const { meta, body } = parseFrontmatter(cleaned)
    const memDir = join(targetRoot, 'memory')
    mkdirSync(memDir, { recursive: true })
    const finalName = basename(found.draftPath).replace(/\.draft\.md$/i, '.md')
    const finalPath = join(memDir, finalName)
    writeFileSync(finalPath, cleaned, 'utf8')
    try { unlinkSync(found.draftPath) } catch { /* ignore */ }

    const entryId = String(meta.id || found.id)
    const dbPath = join(targetRoot, 'yongle.db')
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(dbPath)
      ensureSqliteSchema(db)
      const tagsStr = Array.isArray(meta.tags) ? meta.tags.map(String).join(',') : ''
      const summary = String(meta.cause_summary || found.summary || '')
      const dateStr = String(meta.date || new Date().toISOString().slice(0, 10))
      const resType = String(meta.resolution_type || found.resolutionType || 'bug-fix')
      db.prepare(`
        INSERT INTO entries (id, filepath, scope, date, resolution_type, tags, cause_summary, content, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active')
        ON CONFLICT(id) DO UPDATE SET
          filepath=excluded.filepath, scope=excluded.scope, date=excluded.date,
          resolution_type=excluded.resolution_type, tags=excluded.tags,
          cause_summary=excluded.cause_summary, content=excluded.content, status='active'
      `).run(entryId, finalPath, targetLevel, dateStr, resType, tagsStr, summary, body.trim())
      try {
        db.exec(`INSERT INTO entries_fts(entries_fts) VALUES('rebuild');`)
      } catch { /* ignore if fts5 unavailable */ }
    } catch { /* ignore sqlite errors, file is already saved */ } finally {
      try { db?.close() } catch { /* ignore */ }
    }

    return { ok: true, id: entryId, level: targetLevel, filepath: finalPath }
  }

  /**
   * Strict-gate Ticket postmortem draft generator:
   * // @biz BIZ-20261205-01 [RULE-03]: 仅对 ready 且经历 gate rework 或失败命令恢复的工单生成 .draft.md；dropped 与零曲折工单严禁蒸馏
   */
  async maybeDistillTicketDraft(input: YongleDistillInput): Promise<YongleDistillResult> {
    if (!input.settings.bridges?.yongle) {
      return { ok: false, skipped: true, reason: 'bridge_disabled' }
    }
    if (input.outcome !== 'completed' && input.outcome !== 'merged') {
      return { ok: false, skipped: true, reason: `ticket_outcome_${input.outcome}` }
    }

    const reworkCount = Number(input.stageState?.reworkCount ?? 0)
    const failedJobs = (input.jobs ?? []).filter(
      j => j.status === 'failed' || (typeof j.exitCode === 'number' && j.exitCode !== 0),
    )
    const failedTranscript = (input.transcript ?? []).filter(
      e => e.isError === true || e.status === 'failed' || (typeof e.exitCode === 'number' && e.exitCode !== 0),
    )

    if (reworkCount < 1 && failedJobs.length < 1 && failedTranscript.length < 1) {
      return { ok: false, skipped: true, reason: 'zero_friction_pass' }
    }

    const ws = input.workspaceDir || input.ticket.execution?.workspaceDir || this.defaultWorkspaceDir
    const level: YongleLevel = ws ? 'project' : 'user'
    const root = resolveLevelRoot(level, ws, this.homeDir)
    if (!root) return { ok: false, skipped: true, reason: 'no_storage_root' }

    const reworkFindings: string[] = []
    for (const h of input.stageState?.history ?? []) {
      if (h.decision !== 'rework') continue
      const findings = (h as unknown as { findings?: Array<{ severity?: string; title?: string; file?: string; evidence?: string }> }).findings
      if (Array.isArray(findings) && findings.length > 0) {
        for (const f of findings) {
          reworkFindings.push(`[${h.stage}/${f.severity || 'issue'}] ${f.title || ''}${f.file ? ` (${f.file})` : ''}${f.evidence ? `: ${f.evidence}` : ''}`)
        }
      } else if (h.reason) {
        reworkFindings.push(`[${h.stage}] ${h.reason}`)
      }
    }
    const failedJobLines = failedJobs.slice(0, 4).map(
      j => `${j.command} (exit=${j.exitCode ?? 'failed'}): ${(j.outputTail || '').slice(-160)}`,
    )
    const finalSummary = input.summary
      || input.ticket.assignments.at(-1)?.report?.summary
      || input.ticket.title

    let title = input.ticket.title || `ticket-${input.ticket.id.slice(0, 8)}`
    let rootCause = reworkFindings[0] || failedJobLines[0] || 'Recovered after rework or command failure.'
    let solution = finalSummary
    let resolutionType = 'bug-fix'
    let tags = ['superagent', reworkCount > 0 ? 'gate-rework' : 'error-recovery']

    // Optional LLM distillation when eval/executor model or injected llmFetch is configured
    const modelCfg = input.settings.eval.model ?? input.settings.executor.model
    const apiKey = (modelCfg?.apiKeyEnv ? process.env[modelCfg.apiKeyEnv] : undefined)
      || process.env.SUPERAGENT_LLM_API_KEY
      || process.env.DEEPSEEK_API_KEY
      || process.env.OPENAI_API_KEY
      || (input.llmFetch ? 'test-key' : '')
    if (apiKey) {
      try {
        const baseUrl = modelCfg?.baseUrl || process.env.SUPERAGENT_LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.deepseek.com/v1'
        const model = modelCfg?.model || process.env.SUPERAGENT_LLM_MODEL || 'deepseek-chat'
        const fetchImpl = input.llmFetch ?? fetch
        const userPrompt = [
          `Ticket: ${input.ticket.title}`,
          input.originText ? `Origin: ${input.originText.slice(0, 400)}` : '',
          reworkFindings.length ? `Gate Rework Findings:\n- ${reworkFindings.slice(0, 4).join('\n- ')}` : '',
          failedJobLines.length ? `Failed Commands:\n- ${failedJobLines.join('\n- ')}` : '',
          `Final Verified Solution: ${finalSummary.slice(0, 600)}`,
        ].filter(Boolean).join('\n\n')
        const resp = await fetchImpl(`${baseUrl.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({
            model,
            temperature: 0,
            messages: [
              {
                role: 'system',
                content: 'Extract one concise developer-experience JSON: {"title":"...","root_cause":"...","solution":"...","resolution_type":"bug-fix|config-fix|logic-error|other","tags":["..."]}. Strict JSON only.',
              },
              { role: 'user', content: userPrompt },
            ],
          }),
        })
        if (resp.ok) {
          const data = await resp.json() as { choices?: Array<{ message?: { content?: string } }> }
          const rawContent = (data.choices?.[0]?.message?.content ?? '').trim().replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/, '')
          const parsed = JSON.parse(rawContent) as Record<string, unknown>
          if (typeof parsed.title === 'string' && parsed.title.trim()) title = parsed.title.trim()
          if (typeof parsed.root_cause === 'string' && parsed.root_cause.trim()) rootCause = parsed.root_cause.trim()
          if (typeof parsed.solution === 'string' && parsed.solution.trim()) solution = parsed.solution.trim()
          if (typeof parsed.resolution_type === 'string' && parsed.resolution_type.trim()) resolutionType = parsed.resolution_type.trim()
          if (Array.isArray(parsed.tags) && parsed.tags.length) tags = parsed.tags.map(String).slice(0, 5)
        }
      } catch {
        // Fall back to deterministic structured draft so background distillation never crashes
      }
    }

    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`
    const dateStr = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
    const slug = title.toLowerCase().replace(/[^\w\u4e00-\u9fa5]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'superagent-fix'
    const id = `${stamp}-${slug}`

    const draftDir = join(root, 'drafts')
    mkdirSync(draftDir, { recursive: true })
    const draftPath = join(draftDir, `${id}.draft.md`)
    const safeSummary = rootCause.replace(/\s+/g, ' ').replace(/"/g, '\\"').slice(0, 180)
    const md = [
      '---',
      `id: "${id}"`,
      `date: "${dateStr}"`,
      'draft: true',
      `resolution_type: "${resolutionType}"`,
      'tags:',
      ...tags.map(t => `  - ${t}`),
      `cause_summary: "${safeSummary}"`,
      'host_agent: "universal-superagent"',
      `source_ticket_id: "${input.ticket.id}"`,
      '---',
      '',
      `# ${title}`,
      '',
      '## 根因分析',
      '',
      rootCause,
      '',
      ...(reworkFindings.length ? ['## 门禁打回记录 (Negative Trials)', '', ...reworkFindings.map(f => `- ${f}`), ''] : []),
      '## 解决方案',
      '',
      solution,
      '',
    ].join('\n')
    writeFileSync(draftPath, md, 'utf8')
    return { ok: true, id, level, draftPath }
  }
}
