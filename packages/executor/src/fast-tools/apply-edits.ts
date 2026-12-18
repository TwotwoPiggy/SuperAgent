/**
 * Atomic multi-file edit primitive (`apply_edits`) with memory pre-validation,
 * `+-50` line drift auto-recovery, tab/indentation mismatch diagnostics,
 * BOM/CRLF/mode preservation, `.git/` & symlink boundary protection, and inline `verify`.
 */
import { promises as fs } from 'node:fs'
import path from 'node:path'
import {
  normalizeTerminalOutput, parseMaybeJsonArray, sliceUtf8Bytes, truncateHeadTailWithByteNotice,
} from '@superagent/core'
import { safeWorkspacePath } from '../runners/types.js'

export interface ApplyEditHunk {
  target: string
  replacement: string
  startLine?: number
  endLine?: number
  replaceAll?: boolean
}

export interface ApplyEditFileEntry {
  path: string
  hunks?: ApplyEditHunk[]
  create?: string
  overwrite?: boolean
}

export interface ApplyEditsArgs {
  edits: ApplyEditFileEntry[] | string
  dryRun?: boolean
  bestEffort?: boolean
  diff?: boolean
  verify?: string
  verifyTimeoutSec?: number
  maxVerifyChars?: number
}

export interface ApplyEditsVerifyResult {
  command: string
  exitCode: number | null
  output: string
  blocked?: boolean
}

export interface ApplyEditsResult {
  ok: boolean
  appliedFiles: string[]
  failedFiles: Array<{ path: string; error: string }>
  summary: string
  verify?: ApplyEditsVerifyResult
}

export interface ApplyEditsCallbacks {
  runVerify?: (
    command: string,
    timeoutMs: number,
  ) => Promise<{ exitCode: number | null; output: string; blocked?: boolean; status?: string; message?: string }>
}

interface MatchSpan {
  start: number
  end: number
  replacement: string
  hunkIndex: number
}

interface PlannedFileWrite {
  relPath: string
  absPath: string
  existed: boolean
  originalBuffer: Buffer | null
  originalMode: number | null
  finalContent: string
  shiftedHunks: string[]
  created: boolean
  hunkCount: number
}

const MAX_EDITS = 50
const MAX_DRIFT_RECOVERY_LINES = 50
const DEFAULT_VERIFY_MAX_BYTES = 4000

function isLikelyBinary(buf: Buffer): boolean {
  const len = Math.min(buf.length, 8192)
  for (let i = 0; i < len; i++) {
    if (buf[i] === 0) return true
  }
  return false
}

function hasUtf16Bom(buf: Buffer): boolean {
  if (buf.length < 2) return false
  return (buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff)
}

/** Checks whether any segment of `filePath` targets `.git` internal metadata (case-insensitive). */
export function isGitInternalPath(filePath: string): boolean {
  const segments = filePath.split(/[\\/]+/)
  for (const rawSeg of segments) {
    if (!rawSeg) continue
    let seg = rawSeg.toLowerCase()
    if (process.platform === 'win32') {
      seg = seg.replace(/[. ]+$/, '').replace(/:.*$/, '').replace(/[. ]+$/, '')
    }
    if (seg === '.git') return true
  }
  return false
}

function computeLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text[i] === '\n') starts.push(i + 1)
  }
  return starts
}

function offsetToLine(lineStarts: readonly number[], offset: number): number {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >> 1
    if (lineStarts[mid]! <= offset) lo = mid + 1
    else hi = mid - 1
  }
  return Math.max(1, hi + 1)
}

function formatLineRange(lineStarts: readonly number[], offset: number, length: number): string {
  const startLine = offsetToLine(lineStarts, offset)
  const endOffset = length > 0 ? offset + length - 1 : offset
  const endLine = offsetToLine(lineStarts, endOffset)
  return startLine === endLine ? `L${startLine}` : `L${startLine}-L${endLine}`
}

function getLineWindow(
  text: string,
  lineStarts: readonly number[],
  startLine?: number,
  endLine?: number,
): { windowStart: number; windowEnd: number } {
  if (startLine !== undefined && (typeof startLine !== 'number' || !Number.isFinite(startLine) || startLine < 1)) {
    throw new Error(`Invalid startLine: ${String(startLine)}`)
  }
  if (endLine !== undefined && (typeof endLine !== 'number' || !Number.isFinite(endLine) || endLine < 1)) {
    throw new Error(`Invalid endLine: ${String(endLine)}`)
  }
  const totalLines = lineStarts.length
  const sLine = startLine !== undefined ? Math.trunc(startLine) : 1
  const eLineReq = endLine !== undefined ? Math.trunc(endLine) : undefined
  if (eLineReq !== undefined && eLineReq < sLine) {
    throw new Error(`Invalid line range: startLine (${sLine}) > endLine (${eLineReq})`)
  }
  if (startLine !== undefined && sLine > totalLines) {
    return { windowStart: text.length, windowEnd: text.length }
  }
  const eLine = Math.min(totalLines, eLineReq ?? totalLines)
  const windowStart = lineStarts[sLine - 1] ?? text.length
  const windowEnd = eLine < totalLines ? lineStarts[eLine]! : text.length
  return { windowStart, windowEnd }
}

function visualizeTabs(line: string): string {
  return line.replace(/\t/g, '→   ')
}

function diagnoseClosestMismatch(
  fileLines: readonly string[],
  normTarget: string,
  startHint?: number,
  endHint?: number,
): string {
  if (fileLines.length === 0) return ' (file is empty)'
  const targetLines = normTarget.split('\n')
  if (normTarget.endsWith('\n') && targetLines.length > 1) targetLines.pop()
  if (targetLines.length === 0) return ''

  const anchor = targetLines.reduce((best, cur) => (cur.trim().length > best.trim().length ? cur : best), targetLines[0]!).trim()
  const scanFrom = Math.max(0, (startHint ?? 1) - 1)
  const scanTo = Math.min(fileLines.length - 1, (endHint ?? fileLines.length) - 1)

  let bestLineIdx = -1
  let bestScore = -1
  const searchOrder = scanFrom <= scanTo ? [scanFrom, scanTo] : [0, fileLines.length - 1]
  const lo = searchOrder[0]!
  const hi = searchOrder[1]!

  const scoreRegion = (from: number, to: number) => {
    for (let i = from; i <= to; i++) {
      const fTrim = fileLines[i]!.trim()
      if (!fTrim) continue
      let score = 0
      if (fTrim === anchor) score += 100
      else if (anchor.length >= 4 && (fTrim.includes(anchor) || anchor.includes(fTrim))) score += 50
      else {
        const aToks = new Set(anchor.match(/[A-Za-z0-9_$\u4e00-\u9fff]{2,}/g) ?? [])
        const fToks = fTrim.match(/[A-Za-z0-9_$\u4e00-\u9fff]{2,}/g) ?? []
        for (const t of fToks) if (aToks.has(t)) score += 10
      }
      if (score > bestScore) {
        bestScore = score
        bestLineIdx = i
      }
    }
  }

  scoreRegion(lo, hi)
  if (bestScore <= 0 && (lo > 0 || hi < fileLines.length - 1)) {
    scoreRegion(0, fileLines.length - 1)
  }

  if (bestLineIdx < 0 || bestScore <= 0) return ''

  // Locate first differing line around the best region
  const candidateStart = Math.max(0, bestLineIdx - Math.max(0, targetLines.findIndex(l => l.trim() === anchor)))
  let firstDiffLine = bestLineIdx + 1
  let actualDiff = fileLines[bestLineIdx]!
  let expectedDiff = targetLines[0]!
  for (let k = 0; k < targetLines.length && candidateStart + k < fileLines.length; k++) {
    const fLine = fileLines[candidateStart + k]!
    const tLine = targetLines[k]!
    if (fLine !== tLine) {
      firstDiffLine = candidateStart + k + 1
      actualDiff = fLine
      expectedDiff = tLine
      break
    }
  }

  const wsHint = actualDiff.trim() === expectedDiff.trim()
    ? ' (whitespace/indentation differs)'
    : ''
  return ` Closest match near L${bestLineIdx + 1}, first diff at L${firstDiffLine}${wsHint}: expected "${visualizeTabs(expectedDiff.slice(0, 120))}" vs actual "${visualizeTabs(actualDiff.slice(0, 120))}"`
}

function detectDominantEol(raw: string): '\r\n' | '\n' {
  const crlfMatches = raw.match(/\r\n/g)?.length ?? 0
  const allLfMatches = raw.match(/\n/g)?.length ?? 0
  const lfOnly = allLfMatches - crlfMatches
  return crlfMatches > lfOnly ? '\r\n' : '\n'
}

function applySpansWithEol(
  normalized: string,
  spans: readonly MatchSpan[],
  eol: '\r\n' | '\n',
): string {
  const pieces: string[] = []
  let cursor = 0
  for (const span of spans) {
    pieces.push(normalized.slice(cursor, span.start))
    pieces.push(span.replacement)
    cursor = span.end
  }
  pieces.push(normalized.slice(cursor))
  const joined = pieces.join('')
  return eol === '\r\n' ? joined.replace(/\n/g, '\r\n') : joined
}

function planHunks(
  normalizedContent: string,
  hunks: readonly ApplyEditHunk[],
  displayPath: string,
): {
  spans: MatchSpan[]
  shiftedHunks: string[]
  errors: string[]
} {
  const lineStarts = computeLineStarts(normalizedContent)
  if (normalizedContent.length > 0 && lineStarts.at(-1) === normalizedContent.length) {
    lineStarts.pop()
  }
  const fileLines = normalizedContent.length === 0 ? [] : normalizedContent.split('\n')
  if (normalizedContent.endsWith('\n') && fileLines.length > 1) fileLines.pop()

  const spans: MatchSpan[] = []
  const shiftedHunks: string[] = []
  const errors: string[] = []

  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx]
    if (!hunk || typeof hunk !== 'object') {
      errors.push(`${displayPath} hunk #${idx + 1}: must be an object`)
      continue
    }
    if (typeof hunk.target !== 'string' || hunk.target.length === 0) {
      errors.push(`${displayPath} hunk #${idx + 1}: 'target' must be a non-empty string`)
      continue
    }
    if (typeof hunk.replacement !== 'string') {
      errors.push(`${displayPath} hunk #${idx + 1}: 'replacement' must be a string`)
      continue
    }

    const normTarget = hunk.target.replace(/\r\n/g, '\n')
    const normReplacement = hunk.replacement.replace(/\r\n/g, '\n')

    let windowStart = 0
    let windowEnd = normalizedContent.length
    try {
      const win = getLineWindow(normalizedContent, lineStarts, hunk.startLine, hunk.endLine)
      windowStart = win.windowStart
      windowEnd = win.windowEnd
    } catch (err) {
      errors.push(`${displayPath} hunk #${idx + 1}: ${err instanceof Error ? err.message : String(err)}`)
      continue
    }

    const foundOffsets: number[] = []
    let pos = windowStart
    while (pos <= windowEnd - normTarget.length) {
      const found = normalizedContent.indexOf(normTarget, pos)
      if (found === -1 || found + normTarget.length > windowEnd) break
      foundOffsets.push(found)
      pos = found + Math.max(1, normTarget.length)
    }

    if (foundOffsets.length === 0) {
      const hasRange = hunk.startLine !== undefined || hunk.endLine !== undefined
      if (hasRange) {
        const globalOffsets: number[] = []
        let gPos = 0
        while (gPos <= normalizedContent.length - normTarget.length && globalOffsets.length < 3) {
          const found = normalizedContent.indexOf(normTarget, gPos)
          if (found === -1) break
          globalOffsets.push(found)
          gPos = found + Math.max(1, normTarget.length)
        }
        if (!hunk.replaceAll && globalOffsets.length === 1) {
          const uniqueOffset = globalOffsets[0]!
          const matchStartLine = offsetToLine(lineStarts, uniqueOffset)
          const matchEndLine = offsetToLine(lineStarts, normTarget.length > 0 ? uniqueOffset + normTarget.length - 1 : uniqueOffset)
          const reqStart = hunk.startLine !== undefined ? Math.trunc(hunk.startLine) : 1
          const reqEnd = hunk.endLine !== undefined ? Math.trunc(hunk.endLine) : Math.max(reqStart, lineStarts.length)
          const driftLines = matchEndLine < reqStart
            ? reqStart - matchEndLine
            : matchStartLine > reqEnd
              ? matchStartLine - reqEnd
              : 0
          if (driftLines <= MAX_DRIFT_RECOVERY_LINES) {
            shiftedHunks.push(`L${reqStart}-${reqEnd}->${formatLineRange(lineStarts, uniqueOffset, normTarget.length)}`)
            spans.push({
              start: uniqueOffset,
              end: uniqueOffset + normTarget.length,
              replacement: normReplacement,
              hunkIndex: idx,
            })
            continue
          }
        }
      }

      const diag = diagnoseClosestMismatch(fileLines, normTarget, hunk.startLine, hunk.endLine)
      const rangeNote = hasRange ? ` within lines ${hunk.startLine ?? 1}-${hunk.endLine ?? lineStarts.length}` : ''
      errors.push(`${displayPath} hunk #${idx + 1}: target text not found${rangeNote}.${diag}`)
      continue
    }

    if (!hunk.replaceAll && foundOffsets.length > 1) {
      const hitLines = foundOffsets.slice(0, 8).map(o => formatLineRange(lineStarts, o, normTarget.length)).join(', ')
      errors.push(`${displayPath} hunk #${idx + 1}: target matched ${foundOffsets.length} times (${hitLines}); narrow line bounds or set replaceAll=true`)
      continue
    }

    for (const start of foundOffsets) {
      spans.push({
        start,
        end: start + normTarget.length,
        replacement: normReplacement,
        hunkIndex: idx,
      })
    }
  }

  if (errors.length > 0) return { spans: [], shiftedHunks: [], errors }

  spans.sort((a, b) => a.start - b.start || a.end - b.end)
  for (let i = 1; i < spans.length; i++) {
    const prev = spans[i - 1]!
    const curr = spans[i]!
    if (curr.start < prev.end) {
      errors.push(`${displayPath}: hunk #${prev.hunkIndex + 1} and hunk #${curr.hunkIndex + 1} overlap near L${offsetToLine(lineStarts, curr.start)}`)
    }
  }
  return { spans, shiftedHunks, errors }
}

/**
 * Atomically validates and applies multi-file edits (`create` XOR `hunks`) within `cwd`,
 * rejecting `.git/` writes and symlink/path escapes, preserving BOM/CRLF/mode, and optionally
 * running an inline `verify` command via `callbacks.runVerify`.
 */
export async function executeApplyEdits(
  cwd: string,
  args: ApplyEditsArgs,
  callbacks?: ApplyEditsCallbacks,
): Promise<ApplyEditsResult> {
  const edits = parseMaybeJsonArray<ApplyEditFileEntry>(
    args?.edits,
    'edits',
    '[{"path":"src/a.ts","hunks":[{"target":"old","replacement":"new"}]}]',
  )
  if (edits.length === 0 || edits.length > MAX_EDITS) {
    throw new Error(`edits must contain 1..${MAX_EDITS} file entries`)
  }

  const dryRun = args.dryRun === true
  const bestEffort = args.bestEffort === true
  const planned: PlannedFileWrite[] = []
  const failedFiles: Array<{ path: string; error: string }> = []
  const seenAbsPaths = new Set<string>()

  for (let i = 0; i < edits.length; i++) {
    const entry = edits[i]
    const rawPath = typeof entry?.path === 'string' ? entry.path.trim() : ''
    if (!entry || !rawPath) {
      failedFiles.push({ path: `edits[${i}]`, error: 'Missing non-empty path' })
      continue
    }

    try {
      // @biz BIZ-20261208-01 [RULE-01]: 严禁通过 apply_edits 篡改 .git 内部钩子或配置元数据
      if (isGitInternalPath(rawPath)) {
        throw new Error(`Refusing to modify .git internal path: ${rawPath}`)
      }
      const absPath = safeWorkspacePath(cwd, rawPath)
      const normRel = path.relative(path.resolve(cwd), absPath)
      if (isGitInternalPath(normRel) || isGitInternalPath(absPath)) {
        throw new Error(`Refusing to modify .git internal path: ${rawPath}`)
      }
      const dedupKey = process.platform === 'win32' ? absPath.toLowerCase() : absPath
      if (seenAbsPaths.has(dedupKey)) {
        throw new Error(`Duplicate edit entry for path: ${rawPath}`)
      }
      seenAbsPaths.add(dedupKey)

      const hasCreate = entry.create !== undefined
      const hasHunks = entry.hunks !== undefined
      if (hasCreate === hasHunks) {
        throw new Error('Must provide exactly one of "create" or "hunks" (XOR)')
      }

      if (hasCreate) {
        if (typeof entry.create !== 'string') {
          throw new Error('"create" must be a string')
        }
        const existingStat = await fs.lstat(absPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null
          throw err
        })
        if (existingStat && !entry.overwrite) {
          throw new Error(`File already exists (set overwrite=true to replace): ${rawPath}`)
        }
        if (existingStat && !existingStat.isFile()) {
          throw new Error(`Target exists and is not a regular file: ${rawPath}`)
        }
        let originalBuffer: Buffer | null = null
        let originalMode: number | null = null
        let eol: '\r\n' | '\n' = '\n'
        let hadBom = false
        if (existingStat) {
          originalMode = existingStat.mode & 0o777
          originalBuffer = await fs.readFile(absPath)
          if (hasUtf16Bom(originalBuffer) || isLikelyBinary(originalBuffer)) {
            throw new Error(`Cannot overwrite binary or UTF-16 file: ${rawPath}`)
          }
          const rawStr = originalBuffer.toString('utf8')
          hadBom = rawStr.startsWith('\uFEFF')
          eol = detectDominantEol(rawStr)
        }
        const normCreate = entry.create.replace(/\r\n/g, '\n')
        const eolApplied = eol === '\r\n' ? normCreate.replace(/\n/g, '\r\n') : normCreate
        const finalContent = hadBom && !eolApplied.startsWith('\uFEFF') ? `\uFEFF${eolApplied}` : eolApplied
        planned.push({
          relPath: rawPath,
          absPath,
          existed: Boolean(existingStat),
          originalBuffer,
          originalMode,
          finalContent,
          shiftedHunks: [],
          created: !existingStat,
          hunkCount: 1,
        })
      } else {
        if (!Array.isArray(entry.hunks) || entry.hunks.length === 0) {
          throw new Error('"hunks" must be a non-empty array')
        }
        const st = await fs.lstat(absPath).catch((err: NodeJS.ErrnoException) => {
          if (err.code === 'ENOENT') return null
          throw err
        })
        if (!st) {
          throw new Error(`File does not exist: ${rawPath}`)
        }
        if (!st.isFile()) {
          throw new Error(`Target is not a regular file: ${rawPath}`)
        }
        const originalBuffer = await fs.readFile(absPath)
        if (hasUtf16Bom(originalBuffer) || isLikelyBinary(originalBuffer)) {
          throw new Error(`Cannot edit binary or UTF-16 file: ${rawPath}`)
        }
        const rawText = originalBuffer.toString('utf8')
        const hasBom = rawText.startsWith('\uFEFF')
        const withoutBom = hasBom ? rawText.slice(1) : rawText
        const eol = detectDominantEol(withoutBom)
        const normalized = withoutBom.replace(/\r\n/g, '\n')

        const planRes = planHunks(normalized, entry.hunks, rawPath)
        if (planRes.errors.length > 0) {
          throw new Error(planRes.errors.join('; '))
        }
        const appliedBody = applySpansWithEol(normalized, planRes.spans, eol)
        const finalContent = hasBom ? `\uFEFF${appliedBody}` : appliedBody

        planned.push({
          relPath: rawPath,
          absPath,
          existed: true,
          originalBuffer,
          originalMode: st.mode & 0o777,
          finalContent,
          shiftedHunks: planRes.shiftedHunks,
          created: false,
          hunkCount: entry.hunks.length,
        })
      }
    } catch (err) {
      failedFiles.push({
        path: rawPath,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  if (!bestEffort && failedFiles.length > 0) {
    const errDetails = failedFiles.map(f => `- ${f.path}: ${f.error}`).join('\n')
    return {
      ok: false,
      appliedFiles: [],
      failedFiles,
      summary: sliceUtf8Bytes(`Atomic pre-validation failed (0 files modified):\n${errDetails}`, 8500),
    }
  }

  const appliedFiles: string[] = []
  if (!dryRun) {
    const written: PlannedFileWrite[] = []
    try {
      for (const item of planned) {
        await fs.mkdir(path.dirname(item.absPath), { recursive: true })
        await fs.writeFile(item.absPath, item.finalContent, 'utf8')
        if (item.originalMode !== null && process.platform !== 'win32') {
          await fs.chmod(item.absPath, item.originalMode).catch(() => {})
        }
        written.push(item)
        appliedFiles.push(item.relPath)
      }
    } catch (writeErr) {
      // Best-effort rollback on unexpected write failure
      for (let i = written.length - 1; i >= 0; i--) {
        const w = written[i]!
        try {
          if (w.existed && w.originalBuffer !== null) {
            await fs.writeFile(w.absPath, w.originalBuffer)
            if (w.originalMode !== null && process.platform !== 'win32') {
              await fs.chmod(w.absPath, w.originalMode).catch(() => {})
            }
          } else if (!w.existed) {
            await fs.unlink(w.absPath).catch(() => {})
          }
        } catch {
          // ignore rollback errors
        }
      }
      const msg = writeErr instanceof Error ? writeErr.message : String(writeErr)
      return {
        ok: false,
        appliedFiles: [],
        failedFiles: [...failedFiles, { path: '(commit)', error: msg }],
        summary: `Write failed (changes rolled back): ${msg}`,
      }
    }
  } else {
    for (const item of planned) appliedFiles.push(item.relPath)
  }

  const parts: string[] = []
  const prefix = dryRun ? 'Dry run validated' : 'Applied'
  parts.push(`${prefix} ${appliedFiles.length} file(s)${failedFiles.length ? `, ${failedFiles.length} failed` : ''}.`)
  for (const item of planned) {
    const driftNote = item.shiftedHunks.length ? ` [drifted: ${item.shiftedHunks.join(', ')}]` : ''
    parts.push(`- ${item.relPath} (${item.created ? 'created' : `${item.hunkCount} hunk(s)`})${driftNote}`)
  }
  for (const fail of failedFiles) {
    parts.push(`- FAILED ${fail.path}: ${fail.error}`)
  }

  let verifyResult: ApplyEditsVerifyResult | undefined
  if (!dryRun && appliedFiles.length > 0 && typeof args.verify === 'string' && args.verify.trim() && callbacks?.runVerify) {
    const timeoutMs = Math.min(Math.max(1000, Math.round((args.verifyTimeoutSec ?? 45) * 1000)), 60_000)
    const maxVerifyBytes = Math.min(Math.max(300, Math.trunc(args.maxVerifyChars ?? DEFAULT_VERIFY_MAX_BYTES)), 6000)
    const rawVerify = await callbacks.runVerify(args.verify.trim(), timeoutMs)
    const cleanOut = normalizeTerminalOutput(rawVerify.output || rawVerify.message || '')
    const fitted = truncateHeadTailWithByteNotice(cleanOut, maxVerifyBytes)
    verifyResult = {
      command: args.verify.trim(),
      exitCode: rawVerify.exitCode,
      output: fitted.text,
      ...(rawVerify.blocked ? { blocked: true } : {}),
    }
    parts.push(`\nVerify (${verifyResult.command}) -> exit=${verifyResult.exitCode ?? 'null'}${verifyResult.blocked ? ' [BLOCKED]' : ''}:\n${verifyResult.output || '(no output)'}`)
  }

  const ok = failedFiles.length === 0
    && !verifyResult?.blocked
    && (verifyResult === undefined || verifyResult.exitCode === 0)

  return {
    ok,
    appliedFiles,
    failedFiles,
    summary: sliceUtf8Bytes(parts.join('\n'), 8500),
    ...(verifyResult ? { verify: verifyResult } : {}),
  }
}
