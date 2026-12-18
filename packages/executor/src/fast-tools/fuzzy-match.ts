/**
 * Zero-dependency case-insensitive subsequence path matcher and ranker
 * with Unicode code-point support (ASCII & CJK paths), contiguous bonus,
 * delimiter-boundary bonus (`/`, `-`, `_`, `.`), and filename boost.
 */

function isDelimiter(ch: string | undefined): boolean {
  return ch === '/' || ch === '\\' || ch === '-' || ch === '_' || ch === '.' || ch === ' '
}

function scoreTokenAgainstText(query: string, target: string): number | null {
  if (!query) return null
  const qChars = [...query.toLowerCase()]
  const tChars = [...target.toLowerCase()]
  if (qChars.length > tChars.length) return null

  // Exact full match
  if (qChars.length === tChars.length && qChars.every((c, i) => c === tChars[i])) {
    return 1200 + qChars.length * 10
  }

  // Contiguous substring fast check (picks best delimiter-aligned occurrence)
  const qLen = qChars.length
  const tLen = tChars.length
  let bestContiguous = -1
  for (let start = 0; start <= tLen - qLen; start++) {
    let ok = true
    for (let k = 0; k < qLen; k++) {
      if (tChars[start + k] !== qChars[k]) {
        ok = false
        break
      }
    }
    if (ok) {
      let bonus = 1000 - Math.min(80, start * 2)
      if (start === 0 || isDelimiter(tChars[start - 1])) {
        bonus += 60
      }
      if (bonus > bestContiguous) bestContiguous = bonus
    }
  }
  if (bestContiguous >= 0) {
    return bestContiguous + qLen * 6
  }

  // Subsequence match with greedy boundary-aware scoring
  let cursor = 0
  let first = -1
  let last = -1
  let prevMatched = -2
  let contiguousPairs = 0
  let boundaryHits = 0

  for (let qi = 0; qi < qLen; qi++) {
    const targetCh = qChars[qi]!
    let foundIdx = -1
    // Prefer a delimiter-boundary match if available before falling back to earliest match
    let fallbackIdx = -1
    for (let ti = cursor; ti < tLen; ti++) {
      if (tChars[ti] === targetCh) {
        if (fallbackIdx < 0) fallbackIdx = ti
        if (ti === 0 || ti === prevMatched + 1 || isDelimiter(tChars[ti - 1])) {
          foundIdx = ti
          break
        }
      }
    }
    if (foundIdx < 0) foundIdx = fallbackIdx
    if (foundIdx < 0) return null

    if (first < 0) first = foundIdx
    if (foundIdx === prevMatched + 1) contiguousPairs++
    if (foundIdx === 0 || isDelimiter(tChars[foundIdx - 1])) boundaryHits++
    prevMatched = foundIdx
    last = foundIdx
    cursor = foundIdx + 1
  }

  const spanGap = Math.max(0, last - first + 1 - qLen)
  const rawScore = 600 - Math.min(450, spanGap * 3) + contiguousPairs * 25 + boundaryHits * 35 + qLen * 4
  return Math.max(1, rawScore)
}

/**
 * Computes a fuzzy match score for `query` against `candidatePath`.
 * Returns `null` if any whitespace-separated token fails to match.
 */
export function fuzzyScorePath(query: string, candidatePath: string): number | null {
  const trimmed = query.trim().replace(/\\/g, '/')
  if (!trimmed) return null

  const normalizedCandidate = candidatePath.replace(/\\/g, '/')
  const tokens = trimmed.split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return null

  const slashIdx = normalizedCandidate.lastIndexOf('/')
  const basename = slashIdx === -1 ? normalizedCandidate : normalizedCandidate.slice(slashIdx + 1)

  let totalScore = 0
  for (const token of tokens) {
    const fullScore = scoreTokenAgainstText(token, normalizedCandidate)
    if (fullScore === null) return null
    const baseScore = !token.includes('/') ? scoreTokenAgainstText(token, basename) : null
    if (baseScore !== null) {
      totalScore += Math.max(fullScore, baseScore + 80)
      if (basename.toLowerCase() === token.toLowerCase()) {
        totalScore += 120
      }
    } else {
      totalScore += fullScore
    }
  }

  return totalScore
}

/** Ranks `paths` by descending fuzzy score and returns up to `limit` matching paths. */
export function rankFuzzyPaths(
  query: string,
  paths: readonly string[],
  limit?: number,
): string[] {
  const cap = typeof limit === 'number' && Number.isFinite(limit) ? Math.max(0, Math.trunc(limit)) : paths.length
  if (cap === 0) return []

  const scored: Array<{ path: string; score: number }> = []
  for (const candidate of paths) {
    const score = fuzzyScorePath(query, candidate)
    if (score !== null) {
      scored.push({ path: candidate, score })
    }
  }

  scored.sort(
    (a, b) =>
      b.score - a.score
      || a.path.length - b.path.length
      || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  )

  return scored.slice(0, cap).map(item => item.path)
}
