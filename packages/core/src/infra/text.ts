/** Word counting and string formatting utilities for IM message limits and templates. */
const words = new Intl.Segmenter('zh', { granularity: 'word' })
export const IM_WORDS = 100
export const NOTE_WORDS = 30

export function wordCount(text: string): number {
  let count = 0
  for (const segment of words.segment(text)) if (segment.isWordLike) count++
  return count
}

export function checkedImText(text: string): string {
  const count = wordCount(text)
  if (count > IM_WORDS) {
    throw new Error(`IM message has ${count} words; maximum is ${IM_WORDS}. Rewrite as a short high-level update. Do not split it into multiple messages.`)
  }
  return text
}

/** Safely trims text to at most `maxWords` word-like segments so cross-channel IM mirrors never fail IM caps. */
export function fitImText(text: string, maxWords = IM_WORDS): string {
  const trimmed = text.trim()
  if (wordCount(trimmed) <= maxWords) return trimmed
  const budget = Math.max(1, maxWords)
  let count = 0
  let endIndex = 0
  for (const segment of words.segment(trimmed)) {
    if (segment.isWordLike) {
      if (count + 1 > budget) break
      count++
    }
    endIndex = segment.index + segment.segment.length
  }
  return `${trimmed.slice(0, endIndex).trimEnd()}…`
}

export const fill = (template: string, values: Record<string, string>): string =>
  template.replace(/\{(\w+)\}/g, (_match, name: string) => values[name] ?? '')

export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
export const escapeRegExp = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
