/** Component health registry displayed in the overview, watchdog probes, and source status panels. */
import { fill } from './text.js'

export const HEALTH_TEXT = {
  setupPending: 'Waiting for the deployment check',
  sourceOff: 'Off',
  feishuCliUnset: 'The Source is on, and its bot lark-cli is not set',
  feishuBotMissing: 'Waiting for the Feishu bot',
  githubCliMissing: 'The GitHub Source is on, and gh CLI was not found',
  pollFailures: '{count} consecutive failed polls; last: {error}',
} as const

export type HealthCode = keyof typeof HEALTH_TEXT
export type Health = {
  state: 'starting' | 'ready' | 'paused' | 'error'
  detail: string
  at?: string
  code?: HealthCode
  values?: Record<string, string>
}

export function health(state: Health['state'], code: HealthCode, values: Record<string, string> = {}): Health {
  return { state, detail: fill(HEALTH_TEXT[code], values), code, ...Object.keys(values).length ? { values } : {} }
}

export interface HealthEntry {
  get(): Health | undefined
  set(health: Health): void
  release(): void
}

export class HealthBoard {
  private readonly entries: Record<string, Health> = {}
  private readonly claimed = new Set<string>()

  claim(name: string, initial?: Health): HealthEntry {
    if (this.claimed.has(name)) throw new Error(`The health entry ${name} is reported by another part`)
    this.claimed.add(name)
    if (initial) this.entries[name] = initial
    let held = true
    return {
      get: () => this.entries[name],
      set: value => { if (held) this.entries[name] = value },
      release: () => {
        if (!held) return
        held = false
        this.claimed.delete(name)
        delete this.entries[name]
      },
    }
  }

  get all(): Readonly<Record<string, Health>> { return this.entries }
}
