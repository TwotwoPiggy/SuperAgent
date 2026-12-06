/** Bounded in-memory LRU cache by UTF-16 code units. */
export class TextCache {
  private readonly texts = new Map<string, string>()
  private size = 0

  constructor(private readonly limit: number) {}

  get(key: string): string | undefined {
    const text = this.texts.get(key)
    if (text !== undefined) { this.texts.delete(key); this.texts.set(key, text) }
    return text
  }

  set(key: string, text: string): void {
    this.size -= this.texts.get(key)?.length ?? 0
    this.texts.delete(key)
    this.texts.set(key, text)
    this.size += text.length
    for (const [oldest, value] of this.texts) {
      if (this.size <= this.limit || oldest === key) break
      this.texts.delete(oldest)
      this.size -= value.length
    }
  }

  entries(): IterableIterator<[string, string]> { return this.texts.entries() }
}
