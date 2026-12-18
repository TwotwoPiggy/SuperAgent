/**
 * Parallel multi-query batch search (`text`, `regex`, `glob`, `fuzzy`, read-only `git`)
 * with ripgrep auto-detection, pure-Node bounded fallback, workspace boundary enforcement,
 * and water-filling UTF-8 output budget control (`<= 8800` bytes).
 */
import { execFile } from 'node:child_process'
import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import { computeWaterFillBudgets, parseMaybeJsonArray, sliceUtf8Bytes } from '@superagent/core'
import { safeWorkspacePath } from '../runners/types.js'
import { rankFuzzyPaths } from './fuzzy-match.js'

export type BatchSearchQueryType = 'text' | 'regex' | 'glob' | 'fuzzy' | 'git'

export interface BatchSearchQuery {
  type: BatchSearchQueryType
  pattern: string
  path?: string
  glob?: string
  caseSensitive?: boolean
  contextLines?: number
  maxResults?: number
  outputMode?: 'content' | 'files_with_matches' | 'count'
}

export interface BatchSearchArgs {
  queries: BatchSearchQuery[] | string
  maxChars?: number
}

export interface BatchSearchResult {
  text: string
  queryCount: number
  matchCount: number
  usedRipgrep: boolean
}

const MAX_QUERIES = 20
const MAX_OUTPUT_BYTES = 8800
const DEFAULT_MAX_CHARS = 8500
const MAX_NODE_FILE_BYTES = 1024 * 1024
const DEFAULT_IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'target',
  'coverage',
  '__pycache__',
  '.venv',
  '.next',
  '.superagent',
])
const LOCKFILES = new Set([
  'package-lock.json',
  'pnpm-lock.yaml',
  'yarn.lock',
  'bun.lockb',
  'cargo.lock',
  'poetry.lock',
  'composer.lock',
  'gemfile.lock',
])

const READONLY_GIT_SUBCOMMANDS = new Set([
  'status',
  'diff',
  'log',
  'show',
  'branch',
  'rev-parse',
  'ls-files',
  'blame',
])

const FORBIDDEN_GIT_FLAGS = new Set([
  '-c',
  '--config',
  '--config-env',
  '--exec-path',
  '--ext-diff',
  '--textconv',
  '--output',
  '--exec',
  '--upload-pack',
  '--git-dir',
  '--work-tree',
])

const HARDENED_GIT_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gpg.program=false',
  '--no-pager',
] as const

let cachedRgAvailable: boolean | undefined

/** Resets cached ripgrep availability (intended for testing). */
export function resetRipgrepProbeCache(): void {
  cachedRgAvailable = undefined
}

async function isRipgrepAvailable(): Promise<boolean> {
  if (cachedRgAvailable !== undefined) return cachedRgAvailable
  cachedRgAvailable = await new Promise<boolean>(resolve => {
    execFile('rg', ['--version'], { timeout: 1500, windowsHide: true }, err => {
      resolve(!err)
    })
  })
  return cachedRgAvailable
}

function tokenizeCommandArgs(input: string): string[] {
  const tokens: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escape = false

  for (let i = 0; i < input.length; i++) {
    const ch = input[i]!
    if (escape) {
      current += ch
      escape = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escape = true
      continue
    }
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (/\s/.test(ch)) {
      if (current.length > 0) {
        tokens.push(current)
        current = ''
      }
      continue
    }
    current += ch
  }
  if (quote) throw new Error('Unterminated quote in git query')
  if (current.length > 0) tokens.push(current)
  return tokens
}

// @biz BIZ-20261208-01 [RULE-01]: batch_search git 模式严格限制只读子命令白名单并拦截外部命令/写文件参数
export function validateReadonlyGitQuery(pattern: string): string[] {
  const rawTokens = tokenizeCommandArgs(pattern.trim())
  const tokens = rawTokens[0] === 'git' ? rawTokens.slice(1) : rawTokens
  if (tokens.length === 0) {
    throw new Error('Empty git query. Example: "status --short" or "log -n 5 --oneline"')
  }
  const subcmd = tokens[0]!
  if (subcmd.startsWith('-')) {
    throw new Error(`Git query must start with a read-only subcommand (got '${subcmd}')`)
  }
  if (!READONLY_GIT_SUBCOMMANDS.has(subcmd)) {
    throw new Error(
      `Git subcommand '${subcmd}' is not allowed in batch_search (allowed: ${[...READONLY_GIT_SUBCOMMANDS].join(', ')})`,
    )
  }

  const rest = tokens.slice(1)
  for (const arg of rest) {
    if (arg === '&&' || arg === '||' || arg === ';' || arg === '|') {
      throw new Error(`Shell operator '${arg}' is not allowed in batch_search git query`)
    }
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (
      FORBIDDEN_GIT_FLAGS.has(flagName)
      || arg.startsWith('--output=')
      || flagName === '--ext'
      || flagName.startsWith('--ext-')
      || flagName.startsWith('--textc')
      || (arg.startsWith('-c') && arg.length > 2)
    ) {
      throw new Error(`Flag '${arg}' is not allowed in read-only git query`)
    }
  }

  if (subcmd === 'status') {
    for (const arg of rest) {
      if (arg === '--') break
      if (arg === '-v' || arg === '--verbose' || (arg.startsWith('-') && !arg.startsWith('--') && arg.includes('v'))) {
        throw new Error(`Flag '${arg}' is not allowed in read-only git status query`)
      }
    }
  } else if (subcmd === 'branch') {
    let hasList = false
    for (const arg of rest) {
      if (arg === '--list' || arg === '-l' || arg === '-a' || arg === '--all' || arg === '-r' || arg === '--remotes' || arg === '--show-current') {
        if (arg === '--list' || arg === '-l') hasList = true
        continue
      }
      if (arg === '-d' || arg === '-D' || arg === '-m' || arg === '-M' || arg === '-C' || arg === '--delete' || arg === '--move' || arg === '--copy' || arg === '--set-upstream-to' || arg === '--unset-upstream') {
        throw new Error(`Mutating branch flag '${arg}' is not allowed in read-only git query`)
      }
      if (!arg.startsWith('-') && !hasList) {
        throw new Error(`Positional branch argument '${arg}' is only allowed with --list in read-only mode`)
      }
    }
  }

  return [subcmd, ...rest]
}

function toPosix(p: string): string {
  return p.replace(/\\/g, '/')
}

function globToRegExp(glob: string): RegExp {
  const norm = toPosix(glob.trim())
  let regex = '^'
  let i = 0
  while (i < norm.length) {
    const ch = norm[i]!
    if (ch === '*') {
      if (norm[i + 1] === '*') {
        if (norm[i + 2] === '/') {
          regex += '(?:.*/)?'
          i += 3
          continue
        }
        regex += '.*'
        i += 2
        continue
      }
      regex += '[^/]*'
      i++
    } else if (ch === '?') {
      regex += '[^/]'
      i++
    } else if (ch === '{') {
      const close = norm.indexOf('}', i)
      if (close > i) {
        const alts = norm.slice(i + 1, close).split(',').map(s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
        regex += `(?:${alts.join('|')})`
        i = close + 1
        continue
      }
      regex += '\\{'
      i++
    } else if (/[.+^$()|[\]\\]/.test(ch)) {
      regex += `\\${ch}`
      i++
    } else {
      regex += ch
      i++
    }
  }
  regex += '$'
  return new RegExp(regex, process.platform === 'win32' ? 'i' : '')
}

function isDefaultSkippedFile(relPosix: string): boolean {
  const base = path.posix.basename(relPosix).toLowerCase()
  if (LOCKFILES.has(base)) return true
  if (base.endsWith('.map')) return true
  if (/\.min\.(?:js|css|mjs|cjs)$/i.test(base)) return true
  return false
}

function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 4096)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

async function walkWorkspaceFiles(
  searchRoot: string,
  baseCwd: string,
  opts: { globFilter?: string; includeSkipped?: boolean; maxFiles?: number } = {},
): Promise<string[]> {
  const maxFiles = opts.maxFiles ?? 8000
  const results: string[] = []

  let globNegated = false
  let globRe: RegExp | null = null
  if (opts.globFilter?.trim()) {
    const raw = opts.globFilter.trim()
    globNegated = raw.startsWith('!')
    globRe = globToRegExp(globNegated ? raw.slice(1) : raw)
  }

  const rootStat = await fs.stat(searchRoot).catch(() => null)
  if (!rootStat) return results

  const matchesGlob = (relPosix: string): boolean => {
    if (!globRe) return true
    const base = path.posix.basename(relPosix)
    const hit = globRe.test(relPosix) || globRe.test(base)
    return globNegated ? !hit : hit
  }

  if (rootStat.isFile()) {
    const rel = toPosix(path.relative(baseCwd, searchRoot))
    if (matchesGlob(rel)) results.push(searchRoot)
    return results
  }

  const queue: string[] = [searchRoot]
  while (queue.length > 0 && results.length < maxFiles) {
    const dir = queue.shift()!
    let entries: Dirent[]
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      continue
    }
    entries.sort((a, b) => a.name.localeCompare(b.name))
    for (const entry of entries) {
      if (results.length >= maxFiles) break
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!DEFAULT_IGNORE_DIRS.has(entry.name) && !entry.name.startsWith('.git')) {
          queue.push(full)
        }
      } else if (entry.isFile()) {
        const rel = toPosix(path.relative(baseCwd, full))
        if (!opts.includeSkipped && isDefaultSkippedFile(rel)) continue
        if (!matchesGlob(rel)) continue
        results.push(full)
      }
    }
  }
  return results
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(raw)))
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

async function runTextOrRegexNode(
  q: BatchSearchQuery,
  searchRoot: string,
  baseCwd: string,
): Promise<{ lines: string[]; matchCount: number }> {
  const maxResults = clampInt(q.maxResults, 1, 100, 30)
  const contextLines = clampInt(q.contextLines, 0, 10, 0)
  const mode = q.outputMode ?? 'content'
  const flags = q.caseSensitive === false ? 'i' : ''
  const patternRe = q.type === 'text'
    ? new RegExp(escapeRegExp(q.pattern), flags)
    : new RegExp(q.pattern, flags)

  const files = await walkWorkspaceFiles(searchRoot, baseCwd, { globFilter: q.glob })
  const outLines: string[] = []
  let totalHits = 0
  let stopped = false

  for (const file of files) {
    if (stopped) break
    let st
    try {
      st = await fs.stat(file)
    } catch {
      continue
    }
    if (st.size > MAX_NODE_FILE_BYTES) continue
    let buf: Buffer
    try {
      buf = await fs.readFile(file)
    } catch {
      continue
    }
    if (isLikelyBinary(buf)) continue

    const rel = toPosix(path.relative(baseCwd, file))
    const fileLines = buf.toString('utf8').split(/\r?\n/)
    const matchedIndices: number[] = []
    for (let i = 0; i < fileLines.length; i++) {
      patternRe.lastIndex = 0
      if (patternRe.test(fileLines[i]!)) {
        matchedIndices.push(i)
      }
    }
    if (matchedIndices.length === 0) continue

    if (mode === 'files_with_matches') {
      outLines.push(rel)
      totalHits++
      if (totalHits >= maxResults) stopped = true
      continue
    }
    if (mode === 'count') {
      outLines.push(`${rel}: ${matchedIndices.length}`)
      totalHits += matchedIndices.length
      if (outLines.length >= maxResults) stopped = true
      continue
    }

    const printed = new Set<number>()
    for (const idx of matchedIndices) {
      if (totalHits >= maxResults) {
        stopped = true
        break
      }
      totalHits++
      const from = Math.max(0, idx - contextLines)
      const to = Math.min(fileLines.length - 1, idx + contextLines)
      for (let ln = from; ln <= to; ln++) {
        if (printed.has(ln)) continue
        printed.add(ln)
        const sep = ln === idx ? ':' : '-'
        const textLine = (fileLines[ln] ?? '').slice(0, 240)
        outLines.push(`${rel}${sep}${ln + 1}${sep} ${textLine}`)
      }
    }
  }

  return { lines: outLines, matchCount: totalHits }
}

async function runTextOrRegexRg(
  q: BatchSearchQuery,
  searchRoot: string,
  baseCwd: string,
): Promise<{ lines: string[]; matchCount: number }> {
  const maxResults = clampInt(q.maxResults, 1, 100, 30)
  const contextLines = clampInt(q.contextLines, 0, 10, 0)
  const mode = q.outputMode ?? 'content'

  const rgArgs = ['--no-config', '--no-messages', '--max-filesize', '1M', '--crlf']
  if (q.type === 'text') rgArgs.push('--fixed-strings')
  if (q.caseSensitive === false) rgArgs.push('--ignore-case')
  if (q.glob) rgArgs.push(`--glob=${q.glob}`)
  for (const dir of DEFAULT_IGNORE_DIRS) {
    rgArgs.push(`--glob=!**/${dir}/**`)
  }
  for (const lf of LOCKFILES) {
    rgArgs.push(`--glob=!**/${lf}`)
  }
  rgArgs.push('--glob=!*.map', '--glob=!*.min.*')

  if (mode === 'files_with_matches') {
    rgArgs.push('--files-with-matches')
  } else if (mode === 'count') {
    rgArgs.push('--count', '--with-filename')
  } else {
    rgArgs.push('--line-number', '--with-filename', '--max-count', String(maxResults))
    if (contextLines > 0) rgArgs.push('--context', String(contextLines))
  }

  const relTarget = toPosix(path.relative(baseCwd, searchRoot)) || '.'
  rgArgs.push('--', q.pattern, relTarget)

  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      'rg',
      rgArgs,
      { cwd: baseCwd, timeout: 15_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true },
      (err, out, stderr) => {
        const code = (err as { code?: number | string } | null)?.code
        if (err && code !== 1) {
          reject(new Error(stderr?.trim() || err.message))
          return
        }
        resolve(String(out ?? ''))
      },
    )
  })

  const rawLines = stdout.split(/\r?\n/).filter(Boolean)
  const lines = rawLines.slice(0, maxResults * (contextLines > 0 ? contextLines * 2 + 1 : 1)).map(l => toPosix(l))
  return { lines, matchCount: Math.min(rawLines.length, maxResults) }
}

async function runGlobQuery(
  q: BatchSearchQuery,
  searchRoot: string,
  baseCwd: string,
): Promise<{ lines: string[]; matchCount: number }> {
  const maxResults = clampInt(q.maxResults, 1, 100, 30)
  const files = await walkWorkspaceFiles(searchRoot, baseCwd, { globFilter: q.pattern, includeSkipped: true })
  const rels = files.slice(0, maxResults).map(f => toPosix(path.relative(baseCwd, f)))
  return { lines: rels, matchCount: rels.length }
}

async function runFuzzyQuery(
  q: BatchSearchQuery,
  searchRoot: string,
  baseCwd: string,
): Promise<{ lines: string[]; matchCount: number }> {
  const maxResults = clampInt(q.maxResults, 1, 100, 30)
  const files = await walkWorkspaceFiles(searchRoot, baseCwd, { globFilter: q.glob, includeSkipped: true })
  const rels = files.map(f => toPosix(path.relative(baseCwd, f)))
  const ranked = rankFuzzyPaths(q.pattern, rels, maxResults)
  return { lines: ranked, matchCount: ranked.length }
}

async function runGitQuery(
  q: BatchSearchQuery,
  searchRoot: string,
): Promise<{ lines: string[]; matchCount: number }> {
  const gitArgs = validateReadonlyGitQuery(q.pattern)
  const maxResults = clampInt(q.maxResults, 1, 100, 30)
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      'git',
      [...HARDENED_GIT_ARGS, ...gitArgs],
      {
        cwd: searchRoot,
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      },
      (err, out, stderr) => {
        if (err) {
          reject(new Error(stderr?.trim() || err.message))
          return
        }
        resolve(String(out ?? ''))
      },
    )
  })
  const allLines = stdout.split(/\r?\n/).filter(l => l.length > 0)
  const sliced = allLines.slice(0, maxResults)
  return { lines: sliced, matchCount: sliced.length }
}

/**
 * Executes 1..20 search queries in parallel, enforcing workspace boundaries, read-only git
 * subcommand whitelisting, ripgrep-first with pure-Node fallback, and UTF-8 water-fill budgets.
 */
export async function executeBatchSearch(
  cwd: string,
  args: BatchSearchArgs,
  opts: { forceNodeFallback?: boolean } = {},
): Promise<BatchSearchResult> {
  const queries = parseMaybeJsonArray<BatchSearchQuery>(
    args?.queries,
    'queries',
    '[{"type":"text","pattern":"foo"}]',
  )
  if (queries.length === 0 || queries.length > MAX_QUERIES) {
    throw new Error(`queries must contain 1..${MAX_QUERIES} entries`)
  }

  const maxChars = clampInt(args.maxChars, 500, MAX_OUTPUT_BYTES, DEFAULT_MAX_CHARS)
  const maxBytes = Math.min(maxChars, MAX_OUTPUT_BYTES)

  const needsTextOrRegex = queries.some(q => q?.type === 'text' || q?.type === 'regex')
  const useRg = needsTextOrRegex && !opts.forceNodeFallback && (await isRipgrepAvailable())

  const sections = await Promise.all(
    queries.map(async (q, idx) => {
      if (!q || typeof q !== 'object' || typeof q.pattern !== 'string' || !q.pattern.trim()) {
        throw new Error(`queries[${idx}] must specify type and non-empty pattern`)
      }
      const searchRoot = q.path ? safeWorkspacePath(cwd, q.path) : safeWorkspacePath(cwd, '.')
      const header = `## Query ${idx + 1} [${q.type}] ${q.pattern}`

      let res: { lines: string[]; matchCount: number }
      switch (q.type) {
        case 'text':
        case 'regex':
          res = useRg
            ? await runTextOrRegexRg(q, searchRoot, cwd)
            : await runTextOrRegexNode(q, searchRoot, cwd)
          break
        case 'glob':
          res = await runGlobQuery(q, searchRoot, cwd)
          break
        case 'fuzzy':
          res = await runFuzzyQuery(q, searchRoot, cwd)
          break
        case 'git':
          res = await runGitQuery(q, searchRoot)
          break
        default:
          throw new Error(`Unsupported query type: ${String((q as { type?: unknown }).type)}`)
      }

      const body = res.lines.length > 0 ? res.lines.join('\n') : '(no matches)'
      return {
        block: `${header}\n${body}`,
        matchCount: res.matchCount,
      }
    }),
  )

  const totalMatches = sections.reduce((sum, s) => sum + s.matchCount, 0)
  const sep = '\n\n'
  const sepBytes = Buffer.byteLength(sep, 'utf8') * Math.max(0, sections.length - 1)
  const availBytes = Math.max(128, maxBytes - sepBytes)
  const rawSizes = sections.map(s => Buffer.byteLength(s.block, 'utf8'))
  const budgets = computeWaterFillBudgets(rawSizes, availBytes)

  const fittedBlocks = sections.map((s, idx) => {
    const budget = budgets[idx] ?? 0
    if (Buffer.byteLength(s.block, 'utf8') <= budget) return s.block
    const suffix = '\n... [truncated]'
    const suffixBytes = Buffer.byteLength(suffix, 'utf8')
    if (budget <= suffixBytes + 16) return sliceUtf8Bytes(s.block, budget)
    const cut = sliceUtf8Bytes(s.block, budget - suffixBytes)
    const nl = cut.lastIndexOf('\n')
    return `${nl > 0 ? cut.slice(0, nl) : cut}${suffix}`
  })

  let text = fittedBlocks.join(sep)
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    text = sliceUtf8Bytes(text, maxBytes)
  }

  return {
    text,
    queryCount: queries.length,
    matchCount: totalMatches,
    usedRipgrep: useRg,
  }
}
