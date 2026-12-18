/**
 * Data-loss-preventing tool result fitter (binary-search complete item retention + `fields`/`ids` projection)
 * and SHA-256 directory/catalog deduplication, ported from LoopForge `assistant_tool_result.go` & `assistant_workspace_mode.go`.
 */
import { createHash } from 'node:crypto'
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { matchesPathGlobs } from '../customizations/shared.js'

export const DEFAULT_TOOL_RESULT_BUDGET_BYTES = 48 * 1024
export const WORKSPACE_CATALOG_INLINE_BYTES = 32 * 1024
export const CUSTOMIZATION_RULES_INLINE_BYTES = 24 * 1024

const ID_CANDIDATE_KEYS = [
  'id',
  'ticket_id',
  'trigger_id',
  'decision_id',
  'job_id',
  'nodeId',
  'node_id',
  'evalId',
  'eval_id',
  'thread',
  'revision',
] as const

export function parseCsvParam(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return [...new Set(raw.map(item => String(item).trim()).filter(Boolean))]
  }
  if (typeof raw !== 'string') return []
  const seen = new Set<string>()
  const out: string[] = []
  for (const part of raw.split(',')) {
    const trimmed = part.trim()
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed)
      out.push(trimmed)
    }
  }
  return out
}

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function isObjectList(list: unknown[]): list is Array<Record<string, unknown>> {
  return list.length > 0 && list.every(isObjectRecord)
}

function projectSingleObject(obj: Record<string, unknown>, keep: ReadonlySet<string>): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(obj)) {
    if (keep.has(k)) out[k] = v
  }
  return out
}

/** Projects only the requested fields on list items or top-level objects without mutating non-JSON primitives. */
export function projectResultFields<T>(value: T, fields: readonly string[]): T {
  if (!fields.length || value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  const keep = new Set(fields)
  if (Array.isArray(value)) {
    return value.map(item => (isObjectRecord(item) ? projectSingleObject(item, keep) : item)) as unknown as T
  }
  const rec = value as Record<string, unknown>
  // Check if the object wraps one or more object lists (e.g. `{ items: [...], next_offset }`)
  const hasWrappedObjectList = Object.values(rec).some(v => Array.isArray(v) && isObjectList(v))
  if (hasWrappedObjectList) {
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(rec)) {
      if (Array.isArray(v) && isObjectList(v)) {
        out[k] = v.map(item => projectSingleObject(item, keep))
      } else {
        out[k] = v
      }
    }
    return out as T
  }
  for (const field of keep) {
    if (Object.hasOwn(rec, field)) {
      return projectSingleObject(rec, keep) as T
    }
  }
  return value
}

function matchesAnyId(obj: Record<string, unknown>, keepIds: ReadonlySet<string>): boolean {
  for (const key of ID_CANDIDATE_KEYS) {
    const val = obj[key]
    if ((typeof val === 'string' || typeof val === 'number') && keepIds.has(String(val))) {
      return true
    }
  }
  return false
}

/** Filters list items to those matching `ids`, keeping matched items 100% intact. */
export function filterResultIds<T>(value: T, ids: readonly string[]): T {
  if (!ids.length || value === null || value === undefined || typeof value !== 'object') {
    return value
  }
  const keep = new Set(ids)
  if (Array.isArray(value)) {
    return value.filter(item => isObjectRecord(item) && matchesAnyId(item, keep)) as unknown as T
  }
  const rec = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(rec)) {
    if (Array.isArray(v) && (v.length === 0 || isObjectList(v))) {
      out[k] = v.filter(item => isObjectRecord(item) && matchesAnyId(item, keep))
    } else {
      out[k] = v
    }
  }
  return out as T
}

/** Extracts and strips platform-consumed `fields` and `ids` query parameters from tool arguments. */
export function extractPlatformQueryParams(args: Record<string, unknown>): {
  cleanArgs: Record<string, unknown>
  fields: string[]
  ids: string[]
} {
  const fields = parseCsvParam(args.fields)
  const ids = parseCsvParam(args.ids)
  if (!Object.hasOwn(args, 'fields') && !Object.hasOwn(args, 'ids')) {
    return { cleanArgs: args, fields, ids }
  }
  const cleanArgs: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(args)) {
    if (k === 'fields' || k === 'ids') continue
    cleanArgs[k] = v
  }
  return { cleanArgs, fields, ids }
}

export function applyPlatformQueryFilters<T>(value: T, query: { fields?: readonly string[]; ids?: readonly string[] }): T {
  let current = value
  if (query.ids?.length) {
    current = filterResultIds(current, query.ids)
  }
  if (query.fields?.length) {
    current = projectResultFields(current, query.fields)
  }
  return current
}

export interface FittedToolResult {
  readonly text: string
  readonly data: unknown
  readonly fitted: boolean
  readonly kept?: number
  readonly total?: number
}

function buildFitNotice(toolName: string, originalBytes: number, budgetBytes: number, kept: number, total: number): string {
  return `Result for "${toolName}" was ${originalBytes} bytes (exceeding single-call budget of ${budgetBytes} bytes). Returned the first ${kept} of ${total} items intact without mid-object truncation. Unlisted items still exist: pass \`fields\` (e.g. fields="id,title,state") to inspect all items compactly, or pass \`ids\` (comma-separated IDs) / \`offset\` to fetch specific complete items.`
}

/**
 * Keeps oversized list results under `budgetBytes` by binary-searching the maximum leading `K` complete elements.
 * Never truncates strings inside an element or single-object definitions, preventing partial-write data corruption.
 */
export function fitStructuredToolResult(
  toolName: string,
  value: unknown,
  budgetBytes = DEFAULT_TOOL_RESULT_BUDGET_BYTES,
): FittedToolResult {
  const compact = JSON.stringify(value)
  const originalBytes = Buffer.byteLength(compact, 'utf8')
  if (originalBytes <= budgetBytes || value === null || value === undefined || typeof value !== 'object') {
    return { text: compact, data: value, fitted: false }
  }

  let targetList: unknown[] | undefined
  let rebuild: ((sliced: unknown[]) => unknown) | undefined

  if (Array.isArray(value)) {
    targetList = value
    rebuild = sliced => sliced
  } else {
    const rec = value as Record<string, unknown>
    let largestKey = ''
    let largestBytes = -1
    for (const [k, v] of Object.entries(rec)) {
      if (Array.isArray(v) && v.length > 0) {
        const len = Buffer.byteLength(JSON.stringify(v), 'utf8')
        if (len > largestBytes) {
          largestBytes = len
          largestKey = k
          targetList = v
        }
      }
    }
    if (largestKey && targetList) {
      const chosenKey = largestKey
      rebuild = sliced => ({ ...rec, [chosenKey]: sliced })
    }
  }

  if (!targetList || !rebuild) {
    return { text: compact, data: value, fitted: false }
  }

  let lo = 0
  let hi = targetList.length
  let bestText = ''
  let bestData: unknown = undefined
  let bestKept = 0

  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2)
    const candidateData = {
      notice: buildFitNotice(toolName, originalBytes, budgetBytes, mid, targetList.length),
      result: rebuild(targetList.slice(0, mid)),
    }
    const encoded = JSON.stringify(candidateData)
    if (Buffer.byteLength(encoded, 'utf8') <= budgetBytes) {
      bestText = encoded
      bestData = candidateData
      bestKept = mid
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  if (!bestText) {
    return { text: compact, data: value, fitted: false }
  }

  return {
    text: bestText,
    data: bestData,
    fitted: true,
    kept: bestKept,
    total: targetList.length,
  }
}

export interface CatalogRuleSummary {
  readonly id: string
  readonly name: string
  readonly scope: string
  readonly sourcePath?: string
  readonly description?: string
  readonly globs?: readonly string[]
  readonly alwaysApply: boolean
  readonly roles?: readonly string[]
  readonly content: string
}

export interface CatalogSkillSummary {
  readonly name: string
  readonly scope: string
  readonly description: string
}

export interface CatalogMcpServerSummary {
  readonly name: string
  readonly scope: string
  readonly transport: string
  readonly trust?: string
  readonly cachedToolSummaries?: ReadonlyArray<{ readonly name: string; readonly description?: string }>
}

export interface CatalogContextInput {
  ticketId: string
  directory: string
  workspaces: ReadonlyArray<Record<string, unknown>>
  rules: ReadonlyArray<Record<string, unknown>>
  bridges?: Record<string, unknown>
  instructionRules?: ReadonlyArray<CatalogRuleSummary>
  skills?: ReadonlyArray<CatalogSkillSummary>
  mcpServers?: ReadonlyArray<CatalogMcpServerSummary>
  focusPaths?: ReadonlyArray<string>
  role?: 'orchestrator' | 'worker'
  confirmedHash?: string
  inlineMaxBytes?: number
  rulesInlineMaxBytes?: number
}

export interface CatalogContextResult {
  readonly promptFragment: string
  readonly nextHash: string
  readonly skippedUnchanged: boolean
  readonly spilledFilePath?: string
}

function buildRulesPromptSection(
  rules: ReadonlyArray<CatalogRuleSummary>,
  role: 'orchestrator' | 'worker' | undefined,
  maxBytes: number,
  focusPaths?: ReadonlyArray<string>,
): string {
  const relevant = rules.filter(r => !role || !r.roles?.length || r.roles.includes(role))
  if (!relevant.length) return ''

  const always = relevant.filter(r => r.alwaysApply)
  const matchedConditional = focusPaths?.length
    ? relevant.filter(r => !r.alwaysApply && !!r.globs?.length && matchesPathGlobs(focusPaths, r.globs))
    : []
  const matchedIds = new Set(matchedConditional.map(r => r.id))
  const conditional = relevant.filter(r => !r.alwaysApply && !matchedIds.has(r.id))
  const inlineCandidates = [...always, ...matchedConditional]
  const parts: string[] = []
  let usedBytes = 0

  if (inlineCandidates.length) {
    const alwaysLines: string[] = ['Active Global & Project Rules (project overrides global):']
    for (const r of inlineCandidates) {
      const tag = !r.alwaysApply ? ' [matched-globs]' : ''
      const header = `### [${r.scope}] ${r.name} (id=${r.id})${tag}`
      const entry = `${header}\n${r.content}`
      const entryBytes = Buffer.byteLength(entry, 'utf8')
      if (usedBytes + entryBytes <= maxBytes) {
        alwaysLines.push(entry)
        usedBytes += entryBytes
      } else {
        const remaining = Math.max(0, maxBytes - usedBytes - Buffer.byteLength(header, 'utf8') - 120)
        const snippet = remaining > 120 ? `\n${r.content.slice(0, remaining)}…` : ''
        alwaysLines.push(`${header}${snippet}\n(Omitted/truncated due to rule budget; read full rule via superagent_read("rule/${r.id}"))`)
        usedBytes = maxBytes
      }
    }
    parts.push(alwaysLines.join('\n\n'))
  }

  if (conditional.length) {
    const condLines = conditional.map(r => {
      const globs = r.globs?.length ? ` globs=${JSON.stringify(r.globs)}` : ''
      const desc = r.description ? ` - ${r.description}` : ''
      return `- [${r.scope}] ${r.name} (id=${r.id}${globs})${desc} -> read: superagent_read("rule/${r.id}")`
    })
    parts.push(`Conditional / Path-Scoped Rules (read when editing matching paths):\n${condLines.join('\n')}`)
  }

  return parts.join('\n\n')
}

/**
 * Ported from LoopForge `workspaceRepositoryPrompt`:
 * Computes a SHA-256 fingerprint over workspace/rule/bridge/skill/MCP catalog metadata so resumed/continuation
 * turns skip unchanged context (0 bytes), and oversized catalogs (>32 KiB) spill cleanly to `.jsonl`.
 */
export function computeCatalogContextInjection(input: CatalogContextInput): CatalogContextResult {
  const inlineMax = input.inlineMaxBytes ?? WORKSPACE_CATALOG_INLINE_BYTES
  const rulesMax = input.rulesInlineMaxBytes ?? CUSTOMIZATION_RULES_INLINE_BYTES

  const hasCustomizations = Boolean(
    input.instructionRules?.length || input.skills?.length || input.mcpServers?.length,
  )

  const skillCatalog = input.skills?.map(s => ({
    name: s.name,
    scope: s.scope,
    description: s.description,
    read: `skill/${s.name}`,
  }))
  const mcpCatalog = input.mcpServers?.map(m => ({
    name: m.name,
    scope: m.scope,
    transport: m.transport,
    ...(m.trust ? { trust: m.trust } : {}),
    ...(m.cachedToolSummaries?.length ? { cachedTools: m.cachedToolSummaries.slice(0, 20) } : {}),
  }))

  const catalogPayload: Record<string, unknown> = {
    workspaces: input.workspaces,
    rules: input.rules,
    ...(input.bridges ? { bridges: input.bridges } : {}),
    ...(skillCatalog?.length ? { skills: skillCatalog } : {}),
    ...(mcpCatalog?.length ? { externalMcpServers: mcpCatalog } : {}),
  }
  const normalizedFocus = input.focusPaths?.length
    ? [...new Set(input.focusPaths.map(p => p.trim()).filter(Boolean))].sort()
    : undefined
  const rulesText = input.instructionRules?.length
    ? buildRulesPromptSection(input.instructionRules, input.role, rulesMax, normalizedFocus)
    : ''

  const serializedCatalog = JSON.stringify(catalogPayload)
  const digestSource = hasCustomizations
    ? JSON.stringify({
        catalog: catalogPayload,
        instructionRules: input.instructionRules ?? [],
        ...(normalizedFocus ? { focusPaths: normalizedFocus } : {}),
      })
    : serializedCatalog
  const digest = createHash('sha256')
    .update(`${input.ticketId}\n${input.directory}\n${digestSource}`, 'utf8')
    .digest('hex')

  if (input.confirmedHash === digest) {
    return { promptFragment: '', nextHash: digest, skippedUnchanged: true }
  }

  const fileHash = `file:${digest}`
  const catalogBytes = Buffer.byteLength(serializedCatalog, 'utf8')
  const totalInlineBytes = catalogBytes + Buffer.byteLength(rulesText, 'utf8')
  const fitsInline = hasCustomizations
    ? (catalogBytes <= inlineMax && totalInlineBytes <= inlineMax + rulesMax)
    : (catalogBytes <= inlineMax)

  if (input.confirmedHash !== fileHash && fitsInline) {
    const sections = [`Authoritative Workspace & Policy Catalog (JSON):\n${serializedCatalog}`]
    if (skillCatalog?.length) {
      sections.push('Progressive Skills: Call `activate_skill(name)` (or `superagent_read("skill/<name>")`) on demand when a task matches a skill description above.')
    }
    if (mcpCatalog?.length) {
      sections.push('External MCP Servers: Call `mcp_list_tools(server)` to discover schemas and `mcp_call_tool(server, tool, arguments)` to invoke external tools (writes pass through ExternalWriteGuardrail).')
    }
    if (rulesText) {
      sections.push(rulesText)
    }
    return {
      promptFragment: sections.join('\n\n'),
      nextHash: digest,
      skippedUnchanged: false,
    }
  }

  // Spill oversized catalog to `<worktree>/.superagent/context/workspace-catalog.jsonl`
  const filePath = join(input.directory, '.superagent', 'context', 'workspace-catalog.jsonl')
  const lines: string[] = []
  for (const ws of input.workspaces) lines.push(JSON.stringify({ kind: 'workspace', ...ws }))
  for (const rule of input.rules) lines.push(JSON.stringify({ kind: 'rule', ...rule }))
  if (input.bridges) lines.push(JSON.stringify({ kind: 'bridges', ...input.bridges }))
  for (const ir of input.instructionRules ?? []) {
    lines.push(JSON.stringify({ kind: 'rule-file', id: ir.id, name: ir.name, scope: ir.scope, alwaysApply: ir.alwaysApply, globs: ir.globs, read: `rule/${ir.id}` }))
  }
  for (const sk of skillCatalog ?? []) lines.push(JSON.stringify({ kind: 'skill', ...sk }))
  for (const mcp of mcpCatalog ?? []) lines.push(JSON.stringify({ kind: 'mcp-server', ...mcp }))

  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 })
  writeFileSync(filePath, lines.join('\n') + '\n', { encoding: 'utf8', mode: 0o600 })

  if (input.confirmedHash === fileHash) {
    return {
      promptFragment: '',
      nextHash: fileHash,
      skippedUnchanged: true,
      spilledFilePath: filePath,
    }
  }

  const spilledParts = [
    `Authoritative Workspace & Policy Catalog (${catalogBytes} bytes) is stored at "${filePath}" (JSONL, one JSON record per line). Read or search it in segments when locating repositories, policy rules, skills, or external MCP servers.`,
  ]
  if (rulesText) {
    spilledParts.push(rulesText)
  }

  return {
    promptFragment: spilledParts.join('\n\n'),
    nextHash: fileHash,
    skippedUnchanged: false,
    spilledFilePath: filePath,
  }
}
