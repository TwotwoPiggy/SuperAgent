/** High-signal terminal output normalization, log filtering, UTF-8 boundary slicing, and water-filling budget allocation. */

// Matches standard ANSI CSI / OSC / single-char escape sequences
// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\)|[@-Z\\-_])/g

// eslint-disable-next-line no-control-regex
const LINE_ERASE_CSI_RE = /\x1B\[(?:2K|0?K)/
// eslint-disable-next-line no-control-regex
const LEADING_CLEAR_TO_EOL_RE = /^(?:\x1B\[(?:[0-9;]*m|[01]?G|\?[0-9;]*[hl]))*(?:\x1B\[0?K)+/

const JSON_INFO_LEVEL_RE = /^\s*\{.*"level"\s*:\s*(?:10|20|30)\b/
const JSON_INFO_LEVEL_STR_RE = /^\s*\{.*"level"\s*:\s*"(?:trace|debug|info)"/i

const DOWNLOAD_PROGRESS_PATTERNS: readonly RegExp[] = [
  /^(?:\[INFO\]\s*)?(?:Downloading(?:\s+from\s+\S+)?|Downloaded(?:\s+from\s+\S+)?)\s*:\s*https?:\/\//i,
  /^Progress\s+\(\d+\):\s+/i,
  /^>\s*(?:Downloading|Starting a Gradle Daemon)\b/i,
  /^(?:Download|Downloading)\s+https?:\/\//i,
  /^(?:npm\s+(?:http|timing|notice)\b|Progress:\s+resolved\s+\d+|Packages:\s+\+\d+|go:\s+downloading\s+\S+)/i,
  /^(?:\[#+[-.\s]*\]|\d+%\|[█▓▒░#\s-]+\|)/,
  /^\s*\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|KiB|MiB)\s*\/\s*\d+(?:\.\d+)?\s*(?:B|KB|MB|GB|KiB|MiB)\b/i,
]

/** Strips ANSI CSI, OSC, and single-character escape sequences from terminal output. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '')
}

/**
 * Normalizes `\r\n` -> `\n`, resolves `\x1b[2K`/`\x1b[0K` line-erase sequences and
 * same-line `\r` progress bar overwrites, then strips all remaining ANSI codes.
 */
export function normalizeTerminalOutput(text: string): string {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n')
  const normalizedLines: string[] = []

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      normalizedLines.push('')
      continue
    }

    const hadLineErase = LINE_ERASE_CSI_RE.test(rawLine)
    let working = rawLine
    const lastFullErase = working.lastIndexOf('\x1B[2K')
    if (lastFullErase !== -1) {
      working = working.slice(lastFullErase + 4)
    }

    if (!working.includes('\r') && !hadLineErase) {
      normalizedLines.push(stripAnsi(working))
      continue
    }

    let currentFrame = ''
    const crFrames = working.split('\r')
    for (let idx = 0; idx < crFrames.length; idx++) {
      let seg = crFrames[idx]!
      if (idx > 0 && LEADING_CLEAR_TO_EOL_RE.test(seg)) {
        seg = seg.replace(LEADING_CLEAR_TO_EOL_RE, '')
        currentFrame = stripAnsi(seg)
        continue
      }
      const cleanSeg = stripAnsi(seg)
      if (cleanSeg.length > 0) {
        currentFrame = cleanSeg
      } else if (idx > 0 && hadLineErase && !seg.trim()) {
        currentFrame = ''
      }
    }

    if (hadLineErase && currentFrame.length === 0) {
      continue
    }
    normalizedLines.push(currentFrame)
  }

  return normalizedLines.join('\n').trimEnd()
}

function isPinoOrBunyanInfoLine(line: string): boolean {
  const trimmed = line.trim()
  if (!trimmed.startsWith('{')) return false
  if (trimmed.endsWith('}')) {
    try {
      const parsed = JSON.parse(trimmed) as { level?: unknown }
      if (parsed && typeof parsed === 'object') {
        if (parsed.level === 10 || parsed.level === 20 || parsed.level === 30) return true
        if (typeof parsed.level === 'string' && /^(?:trace|debug|info)$/i.test(parsed.level)) return true
        if (parsed.level !== undefined) return false
      }
    } catch {
      // Fallback to regex for partial/non-strict JSON log lines
    }
  }
  return JSON_INFO_LEVEL_RE.test(trimmed) || JSON_INFO_LEVEL_STR_RE.test(trimmed)
}

/**
 * Drops Pino/Bunyan trace/debug/info JSON lines (preserving warn/error/fatal),
 * removes Maven/Gradle/npm download progress noise, and collapses 3+ blank lines to at most 2.
 */
export function filterHighSignalLogLines(
  text: string,
  opts: { dropJsonInfo?: boolean; dropDownloadProgress?: boolean } = {},
): string {
  const dropJsonInfo = opts.dropJsonInfo ?? true
  const dropDownloadProgress = opts.dropDownloadProgress ?? true
  const lines = text.replace(/\r\n/g, '\n').split('\n')

  const kept: string[] = []
  let consecutiveBlanks = 0

  for (const line of lines) {
    if (line.trim() === '') {
      consecutiveBlanks++
      if (consecutiveBlanks <= 2) kept.push('')
      continue
    }
    if (dropJsonInfo && isPinoOrBunyanInfoLine(line)) continue
    if (dropDownloadProgress && DOWNLOAD_PROGRESS_PATTERNS.some(re => re.test(line.trim()))) continue
    consecutiveBlanks = 0
    kept.push(line)
  }

  return kept.join('\n')
}

function distributeWaterFill(demands: readonly number[], budget: number): number[] {
  const budgets = new Array<number>(demands.length).fill(0)
  if (demands.length === 0 || !Number.isFinite(budget) || budget <= 0) return budgets

  let remaining = Math.trunc(budget)
  const order = demands
    .map((raw, idx) => ({ idx, size: Number.isFinite(raw) && raw > 0 ? Math.trunc(raw) : 0 }))
    .sort((a, b) => a.size - b.size || a.idx - b.idx)

  for (let i = 0; i < order.length; i++) {
    const share = Math.floor(remaining / (order.length - i))
    const item = order[i]!
    if (item.size <= share) {
      budgets[item.idx] = item.size
      remaining -= item.size
    } else {
      for (let j = i; j < order.length; j++) {
        const alloc = Math.floor(remaining / (order.length - j))
        budgets[order[j]!.idx] = alloc
        remaining -= alloc
      }
      break
    }
  }
  return budgets
}

/**
 * Water-filling byte budget allocator: smaller slots receive their full actual size,
 * and unused quota is redistributed evenly across larger slots.
 */
export function computeWaterFillBudgets(
  actualSizes: readonly number[],
  totalBudget: number,
  minFloor = 0,
): number[] {
  if (actualSizes.length === 0) return []
  const sizes = actualSizes.map(s => (Number.isFinite(s) && s > 0 ? Math.trunc(s) : 0))
  if (!Number.isFinite(totalBudget) || totalBudget <= 0) {
    return new Array<number>(sizes.length).fill(0)
  }
  const budget = Math.trunc(totalBudget)
  const floor = Number.isFinite(minFloor) && minFloor > 0 ? Math.trunc(minFloor) : 0
  if (floor <= 0) {
    return distributeWaterFill(sizes, budget)
  }

  const floorTargets = sizes.map(s => Math.min(s, floor))
  const floorSum = floorTargets.reduce((sum, n) => sum + n, 0)
  if (floorSum >= budget) {
    return distributeWaterFill(floorTargets, budget)
  }
  const remDemands = sizes.map((s, idx) => Math.max(0, s - floorTargets[idx]!))
  const extra = distributeWaterFill(remDemands, budget - floorSum)
  return floorTargets.map((base, idx) => base + extra[idx]!)
}

// @biz BIZ-20261208-01 [RULE-02]: 按 UTF-8 码点首字节与续字节边界裁剪，杜绝切碎中文或 Emoji 产生 U+FFFD
export function sliceUtf8Bytes(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  const limit = Math.trunc(maxBytes)
  if (limit <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= limit) return text

  let bytes = 0
  let endIndex = 0
  for (let i = 0; i < text.length;) {
    const cp = text.codePointAt(i)!
    const unitLen = cp > 0xffff ? 2 : 1
    const chBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + chBytes > limit) break
    bytes += chBytes
    i += unitLen
    endIndex = i
  }
  return text.slice(0, endIndex)
}

// @biz BIZ-20261208-01 [RULE-02]: 按 UTF-8 码点首字节与续字节边界裁剪，杜绝切碎中文或 Emoji 产生 U+FFFD
export function sliceUtf8BytesTail(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) return ''
  const limit = Math.trunc(maxBytes)
  if (limit <= 0) return ''
  if (Buffer.byteLength(text, 'utf8') <= limit) return text

  let bytes = 0
  let startIndex = text.length
  for (let i = text.length; i > 0;) {
    let unitLen = 1
    let cp: number
    const code = text.charCodeAt(i - 1)
    if (
      i >= 2
      && code >= 0xdc00
      && code <= 0xdfff
      && text.charCodeAt(i - 2) >= 0xd800
      && text.charCodeAt(i - 2) <= 0xdbff
    ) {
      unitLen = 2
      cp = text.codePointAt(i - 2)!
    } else {
      cp = code
    }
    const chBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (bytes + chBytes > limit) break
    bytes += chBytes
    i -= unitLen
    startIndex = i
  }
  return text.slice(startIndex)
}

/**
 * Preserves head and tail slices within `maxBytes` UTF-8 budget, inserting a byte/line omission notice
 * when truncated without ever splitting multi-byte UTF-8 code points.
 */
export function truncateHeadTailWithByteNotice(
  text: string,
  maxBytes: number,
  headRatio = 0.6,
): { text: string; truncated: boolean; originalBytes: number } {
  const originalBytes = Buffer.byteLength(text, 'utf8')
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: '', truncated: originalBytes > 0, originalBytes }
  }
  const limit = Math.trunc(maxBytes)
  if (originalBytes <= limit) {
    return { text, truncated: false, originalBytes }
  }

  const totalLines = text.split('\n').length
  const maxMarkerBytes = Buffer.byteLength(
    `\n... [truncated ${originalBytes} bytes / ${totalLines} lines] ...\n`,
    'utf8',
  )
  const contentBudget = limit - maxMarkerBytes
  if (contentBudget < 8) {
    return { text: sliceUtf8Bytes(text, limit), truncated: true, originalBytes }
  }

  const ratio = Number.isFinite(headRatio) ? Math.min(0.95, Math.max(0.05, headRatio)) : 0.6
  const headBudget = Math.max(1, Math.floor(contentBudget * ratio))
  const tailBudget = Math.max(1, contentBudget - headBudget)

  let head = sliceUtf8Bytes(text, headBudget)
  const lastNewline = head.lastIndexOf('\n')
  if (lastNewline > 0 && Buffer.byteLength(head.slice(0, lastNewline), 'utf8') > headBudget * 0.5) {
    head = head.slice(0, lastNewline)
  }

  let tail = sliceUtf8BytesTail(text, tailBudget)
  const firstNewline = tail.indexOf('\n')
  if (firstNewline !== -1 && Buffer.byteLength(tail.slice(firstNewline + 1), 'utf8') > tailBudget * 0.5) {
    tail = tail.slice(firstNewline + 1)
  }

  const headBytes = Buffer.byteLength(head, 'utf8')
  const tailBytes = Buffer.byteLength(tail, 'utf8')
  const omittedBytes = Math.max(1, originalBytes - headBytes - tailBytes)
  const headLines = head ? head.split('\n').length : 0
  const tailLines = tail ? tail.split('\n').length : 0
  const omittedLines = Math.max(0, totalLines - headLines - tailLines)
  const marker = `\n... [truncated ${omittedBytes} bytes / ${omittedLines} lines] ...\n`

  const combined = `${head}${marker}${tail}`
  const safeText = Buffer.byteLength(combined, 'utf8') <= limit
    ? combined
    : sliceUtf8Bytes(combined, limit)
  return { text: safeText, truncated: true, originalBytes }
}

/** Formats a single-line pass summary with rounded millisecond timing. */
export function formatCompactPassLine(label: string, durationMs: number): string {
  return `PASS ${label} (${Math.round(durationMs)}ms)`
}
