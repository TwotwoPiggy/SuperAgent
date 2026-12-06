/** Block-scoped settings validation, optimistic concurrency saves, and pause control. */
import { z } from 'zod'
import {
  BridgesConfigSchema, CustomizationsConfigSchema, EvalConfigSchema, ExecutorConfigSchema, PolicyConfigSchema, SettingsSchema,
  UserError, WorkspaceEntrySchema, changedPaths, policyEffects, policyVersion, settingsNotice,
  type EngineForSettings, type Notice, type Settings, type SettingsBlock, type SettingsOrigin, type SettingsSave, type Store,
} from '@superagent/core'
import type { SourceRegistry } from '@superagent/sources'

export class SettingsConflict extends Error {}

interface BlockHandler {
  parse(value: unknown, sources: SourceRegistry, id: string): unknown
  merge(settings: Settings, value: unknown, id: string): Settings
}

const BLOCKS: Record<'policy' | 'eval' | 'executor' | 'bridges' | 'workspaces' | 'customizations' | 'source', BlockHandler> = {
  policy: {
    parse: (value, sources) => {
      const policy = PolicyConfigSchema.parse(value)
      return { ...policy, sources: sources.validatePolicy(policy.sources) }
    },
    merge: (settings, value) => ({ ...settings, policy: value as Settings['policy'] }),
  },
  eval: {
    parse: value => EvalConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, eval: value as Settings['eval'] }),
  },
  executor: {
    parse: value => ExecutorConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, executor: value as Settings['executor'] }),
  },
  bridges: {
    parse: value => BridgesConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, bridges: value as Settings['bridges'] }),
  },
  workspaces: {
    parse: value => z.array(WorkspaceEntrySchema).parse(value),
    merge: (settings, value) => ({ ...settings, workspaces: value as Settings['workspaces'] }),
  },
  customizations: {
    parse: value => CustomizationsConfigSchema.parse(value),
    merge: (settings, value) => ({ ...settings, customizations: value as Settings['customizations'] }),
  },
  source: {
    parse: (value, sources, id) => {
      const validated = sources.validate(id, z.object({ enabled: z.boolean(), config: z.unknown() }).parse(value))
      return { enabled: validated.enabled, config: validated.config }
    },
    merge: (settings, value, id) => ({ ...settings, sources: { ...settings.sources, [id]: value as Settings['sources'][string] } }),
  },
}

export interface SettingsServiceHost {
  readonly store: Store
  readonly sources: SourceRegistry
  readonly engine: EngineForSettings
  readonly onNotice: (notice: Notice) => void
  readonly requestPass: () => void
  readonly onEnvironmentChanged?: (settings: Settings) => Promise<void>
  readonly onSourceChanged?: (sourceKind: string) => Promise<void>
}

export class SettingsService {
  constructor(private readonly host: SettingsServiceHost) {}

  current(): Settings { return this.host.store.settings() }

  view() {
    const s = this.current()
    const rev = (b: SettingsSave) => this.host.store.blockRevision(b)
    const revisions: Record<string, number> = {
      policy: rev('policy'),
      eval: rev('eval'),
      executor: rev('executor'),
      bridges: rev('bridges'),
      workspaces: rev('workspaces'),
      customizations: rev('customizations'),
      pause: rev('pause'),
    }
    for (const kind of this.host.sources.list()) {
      const b = `source:${kind.kind}` as SettingsBlock
      revisions[b] = rev(b)
    }
    return { settings: s, revisions }
  }

  async save(block: SettingsBlock, value: unknown, expectedRevision: number, origin: SettingsOrigin = 'panel') {
    const { store, sources } = this.host
    const currentRevision = store.blockRevision(block)
    if (expectedRevision !== currentRevision) {
      throw new SettingsConflict(`Settings conflict for ${block}: expected revision ${currentRevision}, got ${expectedRevision}`)
    }
    const oldSettings = store.settings()
    let kindKey: keyof typeof BLOCKS
    let subId = ''
    if (block.startsWith('source:')) {
      kindKey = 'source'
      subId = block.slice('source:'.length)
      if (!sources.get(subId)) throw new UserError('sourceNotInstalled', { source: subId })
    } else if (block in BLOCKS) {
      kindKey = block as Exclude<keyof typeof BLOCKS, 'source'>
    } else {
      throw new UserError('unknownBlock', { block })
    }

    const parsed = BLOCKS[kindKey].parse(value, sources, subId)
    const nextSettings = SettingsSchema.parse(BLOCKS[kindKey].merge(oldSettings, parsed, subId))
    const oldPolicyVer = policyVersion(oldSettings)
    const nextPolicyVer = policyVersion(nextSettings)
    const policyChanged = oldPolicyVer !== nextPolicyVer
    const effects = policyChanged ? policyEffects(store.tickets.open(), oldSettings, nextSettings, () => sources) : new Map()

    store.saveSettings(nextSettings, {
      source: origin,
      block,
      policyVersion: nextPolicyVer,
      policyChanged,
      notified: [...effects.keys()],
    })

    if (policyChanged) this.host.engine.policyChanged(oldPolicyVer, nextPolicyVer, effects)
    if (block === 'executor' && this.host.onEnvironmentChanged) await this.host.onEnvironmentChanged(nextSettings)
    if (block.startsWith('source:') && this.host.onSourceChanged) {
      await this.host.onSourceChanged(block.slice('source:'.length))
    } else if (block === 'workspaces' && this.host.onSourceChanged) {
      await this.host.onSourceChanged('local-git')
      await this.host.onSourceChanged('github')
    }
    const changed = changedPaths(oldSettings, nextSettings)
    this.host.onNotice(settingsNotice(block, changed))
    this.host.requestPass()
    return { revision: store.blockRevision(block), policyChanged, changed }
  }

  pause(paused: boolean, origin: SettingsOrigin = 'panel'): { paused: boolean; revision: number } {
    const { store } = this.host
    const current = store.settings()
    const next = { ...current, paused }
    store.saveSettings(next, {
      source: origin,
      block: 'pause',
      policyVersion: policyVersion(next),
      policyChanged: false,
      notified: [],
    })
    if (!paused) this.host.requestPass()
    return { paused, revision: store.blockRevision('pause') }
  }
}
