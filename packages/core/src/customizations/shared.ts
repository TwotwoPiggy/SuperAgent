/** Shared filesystem, YAML frontmatter, path-dedup, and placeholder helpers for customizations loaders. */
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, extname, isAbsolute, join, relative, resolve } from 'node:path'

export function resolveHomeDir(explicit?: string): string {
  return resolve(explicit || process.env.USERPROFILE || process.env.HOME || homedir())
}

export function normalizePathKey(p: string): string {
  const r = resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

export function candidateProjectRoots(workspaceDir?: string, worktreeDir?: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of [workspaceDir, worktreeDir]) {
    if (!raw) continue
    const abs = resolve(raw)
    if (!existsSync(abs)) continue
    const k = normalizePathKey(abs)
    if (!seen.has(k)) {
      seen.add(k)
      out.push(abs)
    }
  }
  return out
}

export function readTextSafe(filePath: string): string | undefined {
  try {
    if (!existsSync(filePath)) return undefined
    const st = statSync(filePath)
    if (!st.isFile()) return undefined
    return readFileSync(filePath, 'utf8')
  } catch {
    return undefined
  }
}

export function readJsonSafe(filePath: string, warnings?: string[]): unknown {
  const raw = readTextSafe(filePath)
  if (raw === undefined) return undefined
  try {
    return JSON.parse(raw) as unknown
  } catch (err) {
    warnings?.push(`Failed to parse JSON at ${filePath}: ${err instanceof Error ? err.message : String(err)}`)
    return undefined
  }
}

export function listDirEntriesSafe(dirPath: string): Array<{ name: string; isDirectory: boolean; isFile: boolean }> {
  try {
    if (!existsSync(dirPath)) return []
    return readdirSync(dirPath, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      isDirectory: entry.isDirectory(),
      isFile: entry.isFile(),
    }))
  } catch {
    return []
  }
}

export function collectMarkdownFiles(dirPath: string, extensions: readonly string[] = ['.md', '.mdc']): string[] {
  const entries = listDirEntriesSafe(dirPath)
    .filter(e => e.isFile && extensions.includes(extname(e.name).toLowerCase()))
    .sort((a, b) => a.name.localeCompare(b.name))
  return entries.map(e => join(dirPath, e.name))
}

export function statStamp(path: string): string {
  try {
    const st = statSync(path)
    return `${st.mtimeMs}:${st.size}`
  } catch {
    return 'missing'
  }
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if ((trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))) {
    return trimmed.slice(1, -1)
  }
  return trimmed
}

function parseYamlValue(raw: string): unknown {
  const trimmed = raw.trim()
  if (trimmed === 'true') return true
  if (trimmed === 'false') return false
  if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
    const inner = trimmed.slice(1, -1).trim()
    if (!inner) return []
    return inner.split(',').map(item => unquoteYamlScalar(item)).filter(Boolean)
  }
  return unquoteYamlScalar(trimmed)
}

/**
 * Dependency-free parser for Markdown YAML frontmatter (`---\n...\n---`).
 * Handles scalar strings/booleans, inline arrays (`[a, b]`), dash lists (`- item`), and folded/literal blocks (`>-` / `|`).
 */
export function parseFrontmatter(raw: string): { attributes: Record<string, unknown>; body: string } {
  const normalized = raw.replace(/\r\n/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { attributes: {}, body: normalized }
  }
  const endMarker = normalized.indexOf('\n---\n', 4)
  const eofMarker = endMarker === -1 && normalized.endsWith('\n---') ? normalized.length - 4 : -1
  const closeIdx = endMarker !== -1 ? endMarker : eofMarker
  if (closeIdx === -1) {
    return { attributes: {}, body: normalized }
  }

  const headerLines = normalized.slice(4, closeIdx).split('\n')
  const bodyStart = endMarker !== -1 ? closeIdx + 5 : normalized.length
  const body = normalized.slice(bodyStart).replace(/^\n+/, '')

  const attributes: Record<string, unknown> = {}
  let activeKey: string | undefined
  let activeKind: 'list' | 'block' | undefined
  let blockFolded = false

  for (const line of headerLines) {
    if (!line.trim() || line.trim().startsWith('#')) continue

    const isIndented = /^[ \t]+/.test(line)
    if (isIndented && activeKey) {
      const trimmed = line.trim()
      if (activeKind === 'list' && trimmed.startsWith('- ')) {
        const list = (attributes[activeKey] as string[]) ?? []
        list.push(unquoteYamlScalar(trimmed.slice(2)))
        attributes[activeKey] = list
        continue
      }
      if (activeKind === 'block') {
        const prev = typeof attributes[activeKey] === 'string' ? (attributes[activeKey] as string) : ''
        const sep = prev ? (blockFolded ? ' ' : '\n') : ''
        attributes[activeKey] = `${prev}${sep}${trimmed}`
        continue
      }
    }

    const colon = line.indexOf(':')
    if (colon <= 0) {
      activeKey = undefined
      activeKind = undefined
      continue
    }
    const k = line.slice(0, colon).trim()
    const rest = line.slice(colon + 1).trim()
    if (!k) continue

    if (rest === '' || rest === '|' || rest === '|-' || rest === '>' || rest === '>-') {
      activeKey = k
      if (rest === '') {
        activeKind = 'list'
        attributes[k] = []
      } else {
        activeKind = 'block'
        blockFolded = rest.startsWith('>')
        attributes[k] = ''
      }
      continue
    }

    activeKey = undefined
    activeKind = undefined
    attributes[k] = parseYamlValue(rest)
  }

  // Clean empty auto-initialized lists if followed by nothing
  for (const [k, v] of Object.entries(attributes)) {
    if (Array.isArray(v) && v.length === 0 && !headerLines.some(l => l.trim().startsWith('- '))) {
      attributes[k] = ''
    }
  }

  return { attributes, body }
}

export function normalizeSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'item'
}

export function firstParagraphPreview(markdown: string, maxChars = 140): string {
  const stripped = markdown
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'))
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim()
  if (!stripped) return 'Custom instruction or skill'
  return stripped.length <= maxChars ? stripped : `${stripped.slice(0, maxChars - 1)}…`
}

export function expandPlaceholders(
  raw: string,
  vars: Readonly<Record<string, string | undefined>>,
): string {
  return raw.replace(/\$\{(env:)?([A-Za-z0-9_.-]+)\}/g, (match, envPrefix: string | undefined, key: string) => {
    if (envPrefix) {
      return process.env[key] ?? ''
    }
    if (Object.hasOwn(vars, key) && vars[key] !== undefined) {
      return vars[key]!
    }
    if (Object.hasOwn(process.env, key) && process.env[key] !== undefined) {
      return process.env[key]!
    }
    return match
  })
}

export function resolveRealSafe(p: string): string {
  try {
    return realpathSync.native ? realpathSync.native(p) : realpathSync(p)
  } catch {
    return resolve(p)
  }
}

export function isPathInsideRoot(rootDir: string, candidatePath: string): boolean {
  const realRoot = resolveRealSafe(resolve(rootDir))
  const realCandidate = resolveRealSafe(resolve(candidatePath))
  const normRoot = process.platform === 'win32' ? realRoot.toLowerCase() : realRoot
  const normCand = process.platform === 'win32' ? realCandidate.toLowerCase() : realCandidate
  const rel = relative(normRoot, normCand)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

/** Resolves a subpath inside `rootDir`, checking symlinks and canonical realpath so nothing escapes `rootDir`. */
export function safeContainedFile(rootDir: string, relSubpath: string): string {
  const cleanRoot = resolveRealSafe(resolve(rootDir))
  const lexical = resolve(cleanRoot, relSubpath)
  const normRoot = process.platform === 'win32' ? cleanRoot.toLowerCase() : cleanRoot
  const normLex = process.platform === 'win32' ? lexical.toLowerCase() : lexical
  const lexRel = relative(normRoot, normLex)
  if (lexRel.startsWith('..') || isAbsolute(lexRel)) {
    throw new Error(`Path escapes skill directory: ${relSubpath}`)
  }

  try {
    const st = lstatSync(lexical)
    if (st.isSymbolicLink() && !isPathInsideRoot(cleanRoot, lexical)) {
      throw new Error(`Symlink escapes skill directory: ${relSubpath}`)
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('escapes skill directory')) throw err
  }

  if (!existsSync(lexical)) {
    throw new Error(`Skill file not found: ${basename(relSubpath)}`)
  }
  const realTarget = resolveRealSafe(lexical)
  if (!isPathInsideRoot(cleanRoot, realTarget)) {
    throw new Error(`Resolved path escapes skill directory: ${relSubpath}`)
  }
  if (!statSync(realTarget).isFile()) {
    throw new Error(`Skill target is not a file: ${relSubpath}`)
  }
  return realTarget
}

function globTokenToRegexSource(pattern: string): string {
  let out = ''
  let i = 0
  while (i < pattern.length) {
    const ch = pattern[i]!
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          out += '(?:.*/)?'
          i += 3
          continue
        }
        out += '.*'
        i += 2
        continue
      }
      out += '[^/]*'
      i++
      continue
    }
    if (ch === '?') {
      out += '[^/]'
      i++
      continue
    }
    if (ch === '{') {
      const close = pattern.indexOf('}', i + 1)
      if (close > i + 1) {
        const alts = pattern
          .slice(i + 1, close)
          .split(',')
          .map(s => globTokenToRegexSource(s.trim()))
          .filter(Boolean)
        if (alts.length > 0) {
          out += `(?:${alts.join('|')})`
          i = close + 1
          continue
        }
      }
    }
    if ('\\.^$+()[]|{}'.includes(ch)) {
      out += `\\${ch}`
    } else {
      out += ch
    }
    i++
  }
  return out
}

/** Case-insensitive wildcard matcher (`*` and `?`) for customization allowlists/denylists. */
export function matchesWildcardPattern(value: string, rawPattern: string): boolean {
  const pattern = rawPattern.trim().toLowerCase()
  if (!pattern) return false
  if (pattern === '*') return true
  const target = value.trim().toLowerCase()
  let reSrc = '^'
  for (const ch of pattern) {
    if (ch === '*') reSrc += '.*'
    else if (ch === '?') reSrc += '.'
    else if ('\\.^$+()[]{}|'.includes(ch)) reSrc += `\\${ch}`
    else reSrc += ch
  }
  reSrc += '$'
  return new RegExp(reSrc, 'i').test(target)
}

export function matchesAnyWildcard(identifiers: readonly string[], patterns: readonly string[]): boolean {
  if (!patterns.length || !identifiers.length) return false
  for (const id of identifiers) {
    if (!id) continue
    for (const pat of patterns) {
      if (matchesWildcardPattern(id, pat)) return true
    }
  }
  return false
}

export function isCustomizationItemAllowed(opts: {
  scope: 'global' | 'project'
  identifiers: readonly string[]
  disabledPatterns?: readonly string[]
  allowGlobalPatterns?: readonly string[]
}): boolean {
  // @biz BIZ-20261206-01 [RULE-01]: Deny-Wins 优先于白名单；白名单仅约束 global 作用域，绝不误删 project 本地项
  if (opts.disabledPatterns?.length && matchesAnyWildcard(opts.identifiers, opts.disabledPatterns)) {
    return false
  }
  if (opts.scope === 'global' && opts.allowGlobalPatterns !== undefined) {
    if (opts.allowGlobalPatterns.length === 0) return false
    return matchesAnyWildcard(opts.identifiers, opts.allowGlobalPatterns)
  }
  return true
}

function normalizePosixRelPath(raw: string): string {
  return raw
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '')
    .replace(/#L\d+(?:-L?\d+)?$/i, '')
    .replace(/:\d+(?::\d+)?$/, '')
    .replace(/\/+$/, '')
}

/** Matches candidate relative paths/globs against rule `globs` (supports `**`, `*`, `{a,b}`, basename & directory prefix). */
export function matchesPathGlobs(candidatePaths: readonly string[], globs: readonly string[]): boolean {
  if (!candidatePaths.length || !globs.length) return false
  const cleanCandidates = candidatePaths.map(normalizePosixRelPath).filter(Boolean)
  if (!cleanCandidates.length) return false

  for (const rawGlob of globs) {
    const cleanGlob = normalizePosixRelPath(rawGlob)
    if (!cleanGlob) continue
    const hasSlash = cleanGlob.includes('/')
    const re = new RegExp(`^${globTokenToRegexSource(cleanGlob)}$`, 'i')
    const staticPrefix = cleanGlob.split(/[*?{]/)[0]?.replace(/\/+$/, '') ?? ''

    for (const cand of cleanCandidates) {
      const target = hasSlash ? cand : basename(cand)
      if (re.test(target) || (hasSlash && re.test(cand))) return true
      // Directory focus hint (e.g. `packages/ui`) matches globs scoped under `packages/ui/**`
      if (hasSlash && staticPrefix && (cand.toLowerCase() === staticPrefix.toLowerCase() || staticPrefix.toLowerCase().startsWith(`${cand.toLowerCase()}/`))) {
        return true
      }
      // Extension/wildcard hint (e.g. `*.tsx`) against glob ending with same suffix
      if (cand.startsWith('*.') && cleanGlob.toLowerCase().endsWith(cand.slice(1).toLowerCase())) {
        return true
      }
    }
  }
  return false
}

const PATH_TOKEN_RE = /(?:^|[\s`"'([<,:])((?:\.?\.?\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_*.-]+(?:\.[A-Za-z0-9]+)?|[A-Za-z0-9_-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|mdc|yml|yaml|py|go|rs|java|css|scss|html|vue|svelte|sql|sh|ps1))\b/g

/** Deterministically extracts mentioned file/directory paths from mandate title, notes, and trigger text (0-Token). */
export function extractCandidatePathsFromText(...texts: ReadonlyArray<string | undefined>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const text of texts) {
    if (!text) continue
    PATH_TOKEN_RE.lastIndex = 0
    let match: RegExpExecArray | null
    while ((match = PATH_TOKEN_RE.exec(text)) !== null) {
      const token = match[1] ?? ''
      if (/^(?:https?:|file:|mailto:)/i.test(token)) continue
      const norm = normalizePosixRelPath(token)
      if (!norm || norm === '.' || norm === '..') continue
      const key = norm.toLowerCase()
      if (!seen.has(key)) {
        seen.add(key)
        out.push(norm)
        if (out.length >= 64) return out
      }
    }
  }
  return out
}

