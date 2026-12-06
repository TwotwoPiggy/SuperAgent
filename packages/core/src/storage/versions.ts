/** Versioned record storage backed by numbered snapshots and a current-revision pointer in the Store KV table. */
import type { Family, Key } from '../infra/kv.js'

export interface KvStorePort {
  atomic<T>(work: () => T): T
  get<V>(name: Key<V>): V | undefined
  set<V>(name: Key<V>, value: V): void
  keys<V>(family: Family<V, never>): Key<V>[]
}

export class Versions<V extends { revision: number }> {
  constructor(
    private readonly store: KvStorePort,
    private readonly pointer: Key<number>,
    private readonly family: Family<V, [revision: number]>,
  ) {}

  revision(): number { return this.store.get(this.pointer) ?? 0 }

  current(): V | undefined {
    const revision = this.store.get(this.pointer)
    return revision === undefined ? undefined : this.get(revision)
  }

  get(revision: number): V | undefined { return this.store.get(this.family(revision)) }

  save(make: (revision: number) => V): V {
    return this.store.atomic(() => {
      const version = make(this.revision() + 1)
      this.store.set(this.family(version.revision), version)
      this.store.set(this.pointer, version.revision)
      return version
    })
  }

  keep(version: V): void { this.store.set(this.family(version.revision), version) }

  list(limit = Infinity): V[] {
    return this.store.keys(this.family)
      .flatMap(name => this.store.get(name) ?? [])
      .sort((a, b) => b.revision - a.revision)
      .slice(0, limit)
  }
}
