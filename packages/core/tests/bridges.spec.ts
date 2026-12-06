import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildWorkerBridgeGuidance, detectEcosystemBridges, enrichWorkspacesWithZhifangsi } from '../src/infra/bridges.js'

describe('detectEcosystemBridges (zhifangsi multi-storage & multi-harness detection)', () => {
  let root: string
  let home: string
  let ws: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'superagent-bridges-'))
    home = join(root, 'home')
    ws = join(root, 'workspace')
    mkdirSync(home, { recursive: true })
    mkdirSync(ws, { recursive: true })
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('returns detected=false when no zhifangsi markers exist', () => {
    const res = detectEcosystemBridges(ws, undefined, home)
    expect(res.zhifangsi.detected).toBe(false)
    expect(buildWorkerBridgeGuidance(res)).toBe('')
  })

  it('detects zhifangsi from centralized vault registry.json', () => {
    const vaultDir = join(home, '.zhifangsi', 'vault')
    mkdirSync(vaultDir, { recursive: true })
    const wikiDir = join(vaultDir, 'repos', 'workspace', 'wiki')
    writeFileSync(join(vaultDir, 'registry.json'), JSON.stringify({
      version: 1,
      repos: [{ slug: 'workspace', repoPath: ws, wikiDir, storageMode: 'centralized' }],
    }), 'utf8')

    const res = detectEcosystemBridges(ws, undefined, home)
    expect(res.zhifangsi.detected).toBe(true)
    expect(res.zhifangsi.storageMode).toBe('centralized')
    expect(res.zhifangsi.wikiDir).toBe(wikiDir)
    expect(buildWorkerBridgeGuidance(res)).toContain(wikiDir)
  })

  it('detects zhifangsi from .zhifangsi.json or ~/.superagent/skills/zhifangsi', () => {
    mkdirSync(join(home, '.superagent', 'skills', 'zhifangsi'), { recursive: true })
    writeFileSync(join(home, '.superagent', 'skills', 'zhifangsi', 'SKILL.md'), '# zhifangsi', 'utf8')
    expect(detectEcosystemBridges(ws, undefined, home).zhifangsi.detected).toBe(true)

    const emptyHome = join(root, 'empty-home')
    mkdirSync(emptyHome, { recursive: true })
    writeFileSync(join(ws, '.zhifangsi.json'), JSON.stringify({ storageMode: 'local' }), 'utf8')
    const projRes = detectEcosystemBridges(ws, undefined, emptyHome)
    expect(projRes.zhifangsi.detected).toBe(true)
    expect(projRes.zhifangsi.storageMode).toBe('local')
  })

  it('enriches registered workspaces with L1 zhifangsi repo cards and skips cleanly when disabled or absent', () => {
    const vaultDir = join(home, '.zhifangsi', 'vault')
    mkdirSync(vaultDir, { recursive: true })
    writeFileSync(join(vaultDir, 'registry.json'), JSON.stringify({
      version: 1,
      repos: [{
        slug: 'billing-core',
        name: 'billing-core',
        repoPath: ws,
        wikiDir: join(vaultDir, 'repos', 'billing-core', 'wiki'),
        storageMode: 'centralized',
        summary: '计费与清结算核心服务',
        modules: ['ledger', 'invoice'],
        workflows: ['settle-flow'],
        keywords: ['billing', 'payment'],
      }],
    }), 'utf8')

    const enriched = enrichWorkspacesWithZhifangsi([{ id: 'ws1', path: ws }], undefined, home)
    expect(enriched[0].zhifangsi?.slug).toBe('billing-core')
    expect(enriched[0].zhifangsi?.modules).toEqual(['ledger', 'invoice'])
    expect(enriched[0].zhifangsi?.summary).toContain('计费')

    const disabled = enrichWorkspacesWithZhifangsi(
      [{ id: 'ws1', path: ws }],
      { bridges: { zhifangsi: false, yongle: true, sansheng: true } },
      home,
    )
    expect(disabled[0].zhifangsi).toBeUndefined()
  })
})
