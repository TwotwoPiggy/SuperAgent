/**
 * Zero-dependency multi-language structural outline & signature skeleton extractor
 * covering TS/JS/TSX/JSX, Python, Go, Rust, Java, C#, Markdown, JSON, YAML, Vue/HTML, and CSS.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import { computeWaterFillBudgets, parseMaybeJsonArray, sliceUtf8Bytes } from '@superagent/core'
import { safeWorkspacePath } from '../runners/types.js'

export interface QuickOutlineArgs {
  paths: string[] | string
  mode?: 'outline' | 'skeleton'
  maxChars?: number
}

export interface QuickOutlineResult {
  text: string
  fileCount: number
}

interface OutlineSymbol {
  kind: string
  name: string
  startLine: number
  endLine: number
  depth: number
  signature?: string
}

const MAX_FILES = 40
const MAX_OUTPUT_BYTES = 8800
const DEFAULT_MAX_CHARS = 8500
const MAX_FILE_BYTES = 2 * 1024 * 1024

function findBraceEnd(lines: readonly string[], startIdx: number): number {
  let depth = 0
  let seenOpen = false
  const limit = Math.min(lines.length, startIdx + 1500)
  let inBlockComment = false

  for (let i = startIdx; i < limit; i++) {
    const line = lines[i]!
    let inSingle = false
    let inDouble = false
    let inBacktick = false
    let escape = false

    for (let j = 0; j < line.length; j++) {
      const ch = line[j]!
      const next = line[j + 1]
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false
          j++
        }
        continue
      }
      if (escape) {
        escape = false
        continue
      }
      if (inSingle) {
        if (ch === '\\') escape = true
        else if (ch === "'") inSingle = false
        continue
      }
      if (inDouble) {
        if (ch === '\\') escape = true
        else if (ch === '"') inDouble = false
        continue
      }
      if (inBacktick) {
        if (ch === '\\') escape = true
        else if (ch === '`') inBacktick = false
        continue
      }
      if (ch === '/' && next === '/') break
      if (ch === '/' && next === '*') {
        inBlockComment = true
        j++
        continue
      }
      if (ch === "'") { inSingle = true; continue }
      if (ch === '"') { inDouble = true; continue }
      if (ch === '`') { inBacktick = true; continue }
      if (ch === '{') {
        seenOpen = true
        depth++
      } else if (ch === '}') {
        depth--
        if (seenOpen && depth <= 0) return i + 1
      }
    }
    if (!seenOpen && line.trimEnd().endsWith(';')) return i + 1
  }
  return seenOpen ? limit : startIdx + 1
}

function extractTsJs(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  const topPatterns: Array<{ re: RegExp; kind: string }> = [
    { re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/, kind: 'class' },
    { re: /^(?:export\s+)?(?:declare\s+)?interface\s+([A-Za-z_$][\w$]*)/, kind: 'interface' },
    { re: /^(?:export\s+)?(?:declare\s+)?type\s+([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*=/, kind: 'type' },
    { re: /^(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+([A-Za-z_$][\w$]*)/, kind: 'enum' },
    { re: /^(?:export\s+(?:default\s+)?)?(?:declare\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)/, kind: 'function' },
    { re: /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/, kind: 'function' },
    { re: /^export\s+(?:const|let|var)\s+([A-Za-z_$][\w$]*)\b/, kind: 'export' },
  ]
  const methodRe = /^([ \t]{1,4})(?:(?:public|private|protected|static|readonly|override|abstract|async|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/
  const controlKeywords = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'new', 'throw', 'await'])

  let classEnd = -1
  let inBlockComment = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (inBlockComment) {
      if (trimmed.includes('*/')) inBlockComment = false
      continue
    }
    if (trimmed.startsWith('/*')) {
      if (!trimmed.includes('*/')) inBlockComment = true
      continue
    }
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('*')) continue

    if (!line.startsWith(' ') && !line.startsWith('\t')) {
      let matched = false
      for (const p of topPatterns) {
        const m = p.re.exec(line)
        if (m?.[1]) {
          const endLine = findBraceEnd(lines, i)
          symbols.push({ kind: p.kind, name: m[1], startLine: i + 1, endLine, depth: 0, signature: trimmed })
          if (p.kind === 'class') classEnd = endLine
          matched = true
          break
        }
      }
      if (matched) continue
    }

    if (i + 1 <= classEnd) {
      const mm = methodRe.exec(line)
      if (mm?.[2] && !controlKeywords.has(mm[2]) && (line.includes('{') || (lines[i + 1] ?? '').includes('{'))) {
        const endLine = findBraceEnd(lines, i)
        symbols.push({ kind: 'method', name: mm[2], startLine: i + 1, endLine, depth: 1, signature: trimmed })
      }
    }
  }
  return symbols
}

function extractPython(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  const re = /^([ \t]*)(async\s+def|def|class)\s+([A-Za-z_]\w*)/
  const indentOf = (l: string) => (/^[ \t]*/.exec(l)?.[0] ?? '').replace(/\t/g, '    ').length

  const raw: Array<{ indent: number; kind: string; name: string; idx: number; sig: string }> = []
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]!)
    if (!m?.[3]) continue
    const indent = m[1]!.replace(/\t/g, '    ').length
    const kind = m[2] === 'class' ? 'class' : indent > 0 ? 'method' : 'function'
    raw.push({ indent, kind, name: m[3], idx: i, sig: lines[i]!.trim() })
  }

  for (const item of raw) {
    let endIdx = lines.length - 1
    for (let j = item.idx + 1; j < lines.length; j++) {
      const t = lines[j]!.trim()
      if (!t || t.startsWith('#')) continue
      if (indentOf(lines[j]!) <= item.indent) {
        endIdx = j - 1
        break
      }
    }
    while (endIdx > item.idx && !lines[endIdx]!.trim()) endIdx--
    symbols.push({
      kind: item.kind,
      name: item.name,
      startLine: item.idx + 1,
      endLine: Math.max(item.idx + 1, endIdx + 1),
      depth: item.indent > 0 ? 1 : 0,
      signature: item.sig,
    })
  }
  return symbols
}

function extractGo(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  const funcRe = /^func\s+(?:\(([^)]+)\)\s+)?([A-Za-z_]\w*)/
  const typeRe = /^type\s+([A-Za-z_]\w*(?:\[[^\]]*\])?)\s+(struct|interface)\b/
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const fm = funcRe.exec(line)
    if (fm?.[2]) {
      const recv = fm[1]?.trim()
      symbols.push({
        kind: recv ? 'method' : 'function',
        name: recv ? `(${recv}) ${fm[2]}` : fm[2],
        startLine: i + 1,
        endLine: findBraceEnd(lines, i),
        depth: 0,
        signature: line.trim(),
      })
      continue
    }
    const tm = typeRe.exec(line)
    if (tm?.[1] && tm?.[2]) {
      symbols.push({
        kind: tm[2],
        name: tm[1],
        startLine: i + 1,
        endLine: findBraceEnd(lines, i),
        depth: 0,
        signature: line.trim(),
      })
    }
  }
  return symbols
}

function extractRust(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  const re = /^([ \t]*)(?:pub(?:\([^)]*\))?\s+)?(?:(?:async|unsafe|const)\s+)*(fn|struct|enum|trait|impl|mod)\s+([A-Za-z_][\w:<>,+'&\s]*?)(?:\s*[\({;]|$)/
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const m = re.exec(line)
    if (!m?.[2] || !m?.[3]) continue
    const indent = m[1]!.length
    if (indent > 4) continue
    symbols.push({
      kind: m[2],
      name: m[3].trim(),
      startLine: i + 1,
      endLine: findBraceEnd(lines, i),
      depth: indent > 0 ? 1 : 0,
      signature: line.trim(),
    })
  }
  return symbols
}

function extractCLike(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  const typeRe = /^([ \t]{0,4})(?:(?:public|private|protected|internal|static|final|abstract|sealed|partial)\s+)*(class|interface|enum|struct|record|namespace)\s+([A-Za-z_]\w*)/
  const methodRe = /^([ \t]{0,4})(?:(?:public|private|protected|internal|static|final|abstract|override|virtual|async|synchronized)\s+)*(?:[A-Za-z_~][\w:<>,\[\]\s*&]*?\s+)([A-Za-z_~]\w*)\s*\([^;]*$/
  const excluded = new Set(['if', 'for', 'while', 'switch', 'catch', 'else', 'return', 'new', 'throw'])

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const trimmed = line.trim()
    if (!trimmed || trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue
    const tm = typeRe.exec(line)
    if (tm?.[2] && tm?.[3]) {
      symbols.push({
        kind: tm[2],
        name: tm[3],
        startLine: i + 1,
        endLine: findBraceEnd(lines, i),
        depth: (tm[1]?.length ?? 0) > 0 ? 1 : 0,
        signature: trimmed,
      })
      continue
    }
    const mm = methodRe.exec(line)
    if (mm?.[2] && !excluded.has(mm[2]) && !trimmed.includes('=') && (trimmed.includes('{') || (lines[i + 1] ?? '').includes('{'))) {
      symbols.push({
        kind: (mm[1]?.length ?? 0) > 0 ? 'method' : 'function',
        name: mm[2],
        startLine: i + 1,
        endLine: findBraceEnd(lines, i),
        depth: (mm[1]?.length ?? 0) > 0 ? 1 : 0,
        signature: trimmed,
      })
    }
  }
  return symbols
}

function extractMarkdown(lines: readonly string[]): OutlineSymbol[] {
  const raw: Array<{ level: number; name: string; startLine: number }> = []
  let inFence = false
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    if (/^\s*(?:```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue
    const m = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line)
    if (m?.[1] && m?.[2]) {
      raw.push({ level: m[1].length, name: m[2], startLine: i + 1 })
    }
  }
  return raw.map((item, idx) => {
    let endLine = lines.length
    for (let j = idx + 1; j < raw.length; j++) {
      if (raw[j]!.level <= item.level) {
        endLine = raw[j]!.startLine - 1
        break
      }
    }
    return {
      kind: `h${item.level}`,
      name: item.name,
      startLine: item.startLine,
      endLine: Math.max(item.startLine, endLine),
      depth: item.level - 1,
      signature: `${'#'.repeat(item.level)} ${item.name}`,
    }
  })
}

function extractJsonYaml(lines: readonly string[], isJson: boolean): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  if (isJson) {
    let keyIndent: string | null = null
    for (let i = 0; i < lines.length; i++) {
      const m = /^([ \t]+)"([^"]+)"\s*:/.exec(lines[i]!)
      if (m?.[1] && m?.[2]) {
        if (keyIndent === null) keyIndent = m[1]
        if (m[1] === keyIndent) {
          symbols.push({ kind: 'key', name: m[2], startLine: i + 1, endLine: i + 1, depth: 0, signature: lines[i]!.trim() })
        }
      }
    }
    for (let i = 0; i < symbols.length; i++) {
      const nextStart = i + 1 < symbols.length ? symbols[i + 1]!.startLine - 1 : lines.length - 1
      symbols[i]!.endLine = Math.max(symbols[i]!.startLine, nextStart)
    }
    return symbols
  }

  const re = /^([A-Za-z0-9_.-]+)\s*:/
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]!)
    if (m?.[1]) {
      symbols.push({ kind: 'key', name: m[1], startLine: i + 1, endLine: i + 1, depth: 0, signature: lines[i]!.trim() })
    }
  }
  for (let i = 0; i < symbols.length; i++) {
    let end = i + 1 < symbols.length ? symbols[i + 1]!.startLine - 1 : lines.length
    while (end > symbols[i]!.startLine && !(lines[end - 1] ?? '').trim()) end--
    symbols[i]!.endLine = Math.max(symbols[i]!.startLine, end)
  }
  return symbols
}

function extractCss(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (!trimmed || trimmed.startsWith('/*') || trimmed.startsWith('*')) continue
    if (/^@(?:media|keyframes|layer|supports|container|theme)\b/.test(trimmed) || (/^[.#:\[a-zA-Z]/.test(trimmed) && trimmed.includes('{') && !lines[i]!.startsWith(' '))) {
      const name = trimmed.replace(/\s*\{.*$/, '').slice(0, 64)
      symbols.push({
        kind: trimmed.startsWith('@') ? 'at-rule' : 'rule',
        name,
        startLine: i + 1,
        endLine: findBraceEnd(lines, i),
        depth: 0,
        signature: trimmed,
      })
    }
  }
  return symbols
}

function extractHtmlVue(lines: readonly string[]): OutlineSymbol[] {
  const symbols: OutlineSymbol[] = []
  const tagRe = /^([ \t]{0,4})<(template|script|style|head|body|header|nav|main|section|article|footer|form|dialog)\b([^>]*)>/i
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const m = tagRe.exec(line)
    if (!m?.[2]) continue
    const tag = m[2].toLowerCase()
    const closeRe = new RegExp(`</${tag}\\s*>`, 'i')
    let endLine = i + 1
    if (!closeRe.test(line)) {
      for (let j = i + 1; j < lines.length; j++) {
        if (closeRe.test(lines[j]!)) {
          endLine = j + 1
          break
        }
      }
    }
    symbols.push({
      kind: 'tag',
      name: `<${tag}${m[3]?.trim() ? ' ' + m[3].trim().slice(0, 32) : ''}>`,
      startLine: i + 1,
      endLine,
      depth: (m[1]?.length ?? 0) > 0 ? 1 : 0,
      signature: line.trim(),
    })
  }
  // Also extract script block symbols for .vue files
  const scriptStart = lines.findIndex(l => /<script\b/i.test(l))
  const scriptEnd = scriptStart >= 0 ? lines.findIndex((l, idx) => idx > scriptStart && /<\/script>/i.test(l)) : -1
  if (scriptStart >= 0 && scriptEnd > scriptStart) {
    const inner = lines.slice(scriptStart + 1, scriptEnd).map(l => l.replace(/^[ \t]{1,2}/, ''))
    for (const sym of extractTsJs(inner)) {
      symbols.push({
        ...sym,
        startLine: sym.startLine + scriptStart + 1,
        endLine: sym.endLine + scriptStart + 1,
        depth: sym.depth + 1,
      })
    }
  }
  return symbols.sort((a, b) => a.startLine - b.startLine)
}

function extractSymbolsForFile(filePath: string, content: string): OutlineSymbol[] {
  const ext = path.extname(filePath).toLowerCase()
  const lines = content.split(/\r?\n/)
  switch (ext) {
    case '.ts':
    case '.tsx':
    case '.mts':
    case '.cts':
    case '.js':
    case '.jsx':
    case '.mjs':
    case '.cjs':
      return extractTsJs(lines)
    case '.py':
    case '.pyi':
      return extractPython(lines)
    case '.go':
      return extractGo(lines)
    case '.rs':
      return extractRust(lines)
    case '.java':
    case '.cs':
    case '.kt':
    case '.c':
    case '.cpp':
    case '.h':
    case '.hpp':
      return extractCLike(lines)
    case '.md':
    case '.mdx':
    case '.markdown':
      return extractMarkdown(lines)
    case '.json':
    case '.jsonc':
      return extractJsonYaml(lines, true)
    case '.yml':
    case '.yaml':
      return extractJsonYaml(lines, false)
    case '.css':
    case '.scss':
    case '.less':
      return extractCss(lines)
    case '.vue':
    case '.html':
    case '.htm':
    case '.svelte':
      return extractHtmlVue(lines)
    default:
      return extractTsJs(lines)
  }
}

/**
 * Extracts compact structural outlines or signature skeletons for up to 40 workspace files,
 * enforcing `safeWorkspacePath` and UTF-8 water-fill output budgeting (`<= 8800` bytes).
 */
export async function executeQuickOutline(
  cwd: string,
  args: QuickOutlineArgs,
): Promise<QuickOutlineResult> {
  const paths = parseMaybeJsonArray<string>(args?.paths, 'paths', '["src/index.ts"]')
  if (paths.length === 0 || paths.length > MAX_FILES) {
    throw new Error(`paths must contain 1..${MAX_FILES} entries`)
  }
  const mode = args.mode === 'skeleton' ? 'skeleton' : 'outline'
  const maxChars = typeof args.maxChars === 'number' && Number.isFinite(args.maxChars)
    ? Math.min(MAX_OUTPUT_BYTES, Math.max(500, Math.trunc(args.maxChars)))
    : DEFAULT_MAX_CHARS
  const maxBytes = Math.min(maxChars, MAX_OUTPUT_BYTES)

  const blocks = await Promise.all(
    paths.map(async relPath => {
      if (typeof relPath !== 'string' || !relPath.trim()) {
        return `## (invalid path)`
      }
      const abs = safeWorkspacePath(cwd, relPath)
      const st = await fs.stat(abs).catch(() => null)
      if (!st || !st.isFile()) {
        return `## ${relPath} (not a file)`
      }
      if (st.size > MAX_FILE_BYTES) {
        return `## ${relPath} (skipped: >2MB)`
      }
      const raw = await fs.readFile(abs, 'utf8')
      const totalLines = raw.split(/\r?\n/).length
      const symbols = extractSymbolsForFile(abs, raw)
      if (symbols.length === 0) {
        return `## ${relPath} (${totalLines} lines)\n  (no symbols detected)`
      }
      const rows = symbols.map(s => {
        const indent = '  '.repeat(Math.min(3, s.depth + 1))
        if (mode === 'skeleton' && s.signature) {
          return `${indent}[L${s.startLine}-${s.endLine}] ${s.signature}`
        }
        return `${indent}${s.kind} ${s.name} [L${s.startLine}-${s.endLine}]`
      })
      return `## ${relPath} (${totalLines} lines)\n${rows.join('\n')}`
    }),
  )

  const sep = '\n\n'
  const sepBytes = Buffer.byteLength(sep, 'utf8') * Math.max(0, blocks.length - 1)
  const availBytes = Math.max(128, maxBytes - sepBytes)
  const budgets = computeWaterFillBudgets(blocks.map(b => Buffer.byteLength(b, 'utf8')), availBytes)

  const fitted = blocks.map((b, idx) => {
    const budget = budgets[idx] ?? 0
    if (Buffer.byteLength(b, 'utf8') <= budget) return b
    const suffix = '\n  ... [truncated]'
    const suffixBytes = Buffer.byteLength(suffix, 'utf8')
    if (budget <= suffixBytes + 16) return sliceUtf8Bytes(b, budget)
    const cut = sliceUtf8Bytes(b, budget - suffixBytes)
    const nl = cut.lastIndexOf('\n')
    return `${nl > 0 ? cut.slice(0, nl) : cut}${suffix}`
  })

  let text = fitted.join(sep)
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    text = sliceUtf8Bytes(text, maxBytes)
  }

  return {
    text,
    fileCount: paths.length,
  }
}
