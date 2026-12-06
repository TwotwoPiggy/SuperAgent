import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Prompts, Store, clearZhifangsiResourceCache, readResource } from '../src/index.js'

describe('superagent_read("zfs/*") unified Chain-of-Recall provider', () => {
  let root: string
  let ws: string
  let store: Store
  let prompts: Prompts

  beforeEach(() => {
    clearZhifangsiResourceCache()
    root = mkdtempSync(join(tmpdir(), 'sa-zfs-res-'))
    ws = join(root, 'repo')
    mkdirSync(join(ws, 'wiki', 'modules'), { recursive: true })
    mkdirSync(join(ws, 'wiki', 'invariants'), { recursive: true })
    mkdirSync(join(ws, 'wiki', 'workflows'), { recursive: true })
    writeFileSync(join(ws, 'CODEBASE_MAP.md'), '# Strategic Map\n- core.ts\n', 'utf8')
    writeFileSync(join(ws, 'wiki', 'modules', 'auth.md'), '# Auth Module\nExports login()\n', 'utf8')
    writeFileSync(join(ws, 'wiki', 'invariants', 'no-ui-db.md'), '# No UI->DB\nRule body\n', 'utf8')
    writeFileSync(join(ws, 'wiki', 'workflows', 'login-flow.md'), '# Login Flow\nStep 1 -> Step 2\n', 'utf8')

    store = new Store(join(root, 'state.sqlite'))
    prompts = new Prompts(store)
  })

  const makeCtx = (zhifangsiCli: (args: readonly string[], cwd: string, timeoutMs: number) => Promise<string>) => ({
    store,
    prompts,
    zhifangsiCli,
    customizations: () => ({ workspaceDir: ws } as any),
  })

  afterEach(() => {
    store.close()
    rmSync(root, { recursive: true, force: true })
  })

  it('reads zfs/index, zfs/module/*, zfs/invariant/*, and zfs/workflow/* directly with 0 subprocesses', async () => {
    let cliCalls = 0
    const zhifangsiCli = async () => { cliCalls++; return '' }

    const idx = await readResource(makeCtx(zhifangsiCli), 'zfs/index')
    expect(idx.available).toBe(true)
    expect(idx.modules).toEqual([{ name: 'auth', read: 'zfs/module/auth' }])
    expect(idx.invariants).toEqual([{ id: 'no-ui-db', read: 'zfs/invariant/no-ui-db' }])
    expect(idx.workflows).toEqual([{ name: 'login-flow', read: 'zfs/workflow/login-flow' }])

    const mod = await readResource(makeCtx(zhifangsiCli), 'zfs/module/auth')
    expect(mod.found).toBe(true)
    expect(String(mod.text)).toContain('Exports login()')

    const inv = await readResource(makeCtx(zhifangsiCli), 'zfs/invariant/no-ui-db')
    expect(String(inv.text)).toContain('No UI->DB')
    expect(cliCalls).toBe(0)
  })

  it('caches CLI calls for zfs/skeleton/* and falls back gracefully to CODEBASE_MAP.md when CLI is unavailable', async () => {
    let calls = 0
    const mockCli = async (args: readonly string[]) => {
      calls++
      if (args[0] === 'skeleton') return '# Skeleton for auth\nexport function login(): void'
      throw new Error('ENOENT')
    }

    const skel1 = await readResource(makeCtx(mockCli), 'zfs/skeleton/src/auth.ts')
    const skel2 = await readResource(makeCtx(mockCli), 'zfs/skeleton/src/auth.ts')
    expect(skel1.available).toBe(true)
    expect(String(skel1.text)).toContain('export function login')
    expect(String(skel2.text)).toContain('export function login')
    expect(calls).toBe(1) // second read served from 30s TTL cache

    // zfs/map falls back to CODEBASE_MAP.md when CLI throws ENOENT
    const mapRes = await readResource(makeCtx(mockCli), 'zfs/map')
    expect(mapRes.available).toBe(true)
    expect(mapRes.source).toBe('file-fallback')
    expect(String(mapRes.text)).toContain('# Strategic Map')

    // Path traversal is rejected
    await expect(readResource(makeCtx(mockCli), 'zfs/module/../../etc/passwd')).rejects.toThrow()
  })
})
