/** Resilient tool-argument validation and top-level JSON array coercion with one-line examples. */

/** Formats a concise single-line validation error accompanied by a valid minimal example. */
export function withValidationExample(message: string, minimalExample: string): string {
  return `${message} Example: ${minimalExample}`
}

/**
 * Accepts a native array or a JSON-encoded `[...]` string and returns a typed array;
 * otherwise throws an error with a minimal valid example.
 */
export function parseMaybeJsonArray<T = unknown>(
  raw: unknown,
  fieldName = 'items',
  minimalExample = '["item"]',
): T[] {
  if (Array.isArray(raw)) {
    return raw as T[]
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim()
    if (trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed)
        if (Array.isArray(parsed)) {
          return parsed as T[]
        }
      } catch {
        // Fall through to structured example error
      }
    }
  }
  throw new Error(withValidationExample(`Expected "${fieldName}" to be an array.`, minimalExample))
}

/**
 * Coerces stringified JSON array arguments back into real arrays for top-level schema properties
 * whose type includes `'array'`, returning a shallow copy.
 */
export function coerceTopLevelJsonArrays(
  args: Record<string, unknown>,
  schemaProperties?: Record<string, { type?: unknown }>,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...args }
  if (!schemaProperties) return out

  for (const [key, prop] of Object.entries(schemaProperties)) {
    const isArrayProp = prop?.type === 'array'
      || (Array.isArray(prop?.type) && prop.type.includes('array'))
    if (!isArrayProp || typeof out[key] !== 'string') continue
    out[key] = parseMaybeJsonArray(out[key], key)
  }
  return out
}
