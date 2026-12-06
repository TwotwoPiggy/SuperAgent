/**
 * Hybrid direct-read + cached-CLI resource provider for `superagent_read("zfs/*")`.
 * Wiki documents (index/module/invariant/workflow) are read directly with 0 subprocesses;
 * live AST resources (map/skeleton) invoke `zhifangsi` CLI with a 30s TTL cache and Fail-Open fallback.
 */
import { execFile } from 'node:child_process'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { detectEcosystemBridges } from '../infra/bridges.js'
import type { Settings } from '../policy/policy.js'
import { textPage } from './cards.js'

const execFileAsync = promisify(execFile)
const CACHE_TTL_MS = 30_000

export type ZhifangsiResourceCli = (args: readonly string[], cwd: string, timeoutMs: number) => Promise<string>

interface CacheEntry {
  readonly expiresAt: number
  readonly value: string
}

const cliCache = new Map<string, CacheEntry>()

export function clearZhifangsiResourceCache(): void {
  cliCache.clear()
}

const defaultCli: ZhifangsiResourceCli = async (args, cwd, timeoutMs) => {
  const cmd = process.platform === 'win32' ? 'zhifangsi.cmd' : 'zhifangsi'
  const res = await execFileAsync(cmd, [...args], {
    cwd,
    timeout: timeoutMs,
    maxBuffer: 4 * 1024 * 1024,
    windowsHide: true,
    shell: process.platform === 'win32',
  })
  return String(res.stdout ?? '')
}

async function runCachedCli(
  cli: ZhifangsiResourceCli,
  cacheKey: string,
  args: readonly string[],
  cwd: string,
  timeoutMs = 8000,
): Promise<string | undefined> {
  const now = Date.now()
  const hit = cliCache.get(cacheKey)
  if (hit && hit.expiresAt > now) {
    return hit.value
  }
  try {
    const out = await cli(args, cwd, timeoutMs)
    if (out.trim()) {
      cliCache.set(cacheKey, { expiresAt: now + CACHE_TTL_MS, value: out })
      return out
    }
    return undefined
  } catch {
    return undefined
  }
}

function listMdSlugs(dir: string): string[] {
  if (!existsSync(dir)) return []
  try {
    return readdirSync(dir)
      .filter(f => f.endsWith('.md'))
      .map(f => f.replace(/\.md$/, ''))
      .sort()
  } catch {
    return []
  }
}

function safeSlug(raw: string): string {
  const clean = raw.trim().replace(/\.md$/i, '')
  if (!clean || clean.includes('..') || clean.includes('/') || clean.includes('\\')) {
    throw new Error(`Invalid zhifangsi resource slug: ${raw}`)
  }
  return clean
}

function safeTargetPath(raw: string): string {
  const clean = raw.trim().replace(/^\/+/, '')
  if (!clean || clean.includes('..') || clean.includes('\0')) {
    throw new Error(`Invalid zhifangsi skeleton target: ${raw}`)
  }
  return clean
}

export async function readZhifangsiResource(params: {
  resource: string
  workspaceDir?: string
  worktreeDir?: string
  settings?: Pick<Settings, 'bridges'>
  offset?: number
  limit?: number
  homeDir?: string
  execCli?: ZhifangsiResourceCli
}): Promise<Record<string, unknown>> {
  const { resource, workspaceDir, worktreeDir, settings, offset = 0, limit = 4000, homeDir } = params
  const rest = resource.slice('zfs/'.length).trim()
  if (!rest) {
    throw new Error('Zhifangsi resource path is required (use zfs/index, zfs/map, zfs/module/<name>, zfs/skeleton/<target>, zfs/invariant/<id>, zfs/workflow/<name>)')
  }

  const probeDir = workspaceDir || worktreeDir
  if (!probeDir) {
    return { resource, available: false, reason: 'no_workspace_configured' }
  }
  if (settings?.bridges?.zhifangsi === false) {
    return { resource, available: false, reason: 'bridge_disabled' }
  }

  const status = detectEcosystemBridges(probeDir, settings, homeDir)
  const wikiDir = status.zhifangsi.wikiDir ?? join(probeDir, 'wiki')
  const liveDir = worktreeDir || probeDir
  const cli = params.execCli ?? defaultCli

  if (rest === 'index') {
    const modules = listMdSlugs(join(wikiDir, 'modules'))
    const workflows = listMdSlugs(join(wikiDir, 'workflows'))
    const invariants = listMdSlugs(join(wikiDir, 'invariants'))
    const mapFile = status.zhifangsi.codebaseMapPath ?? (existsSync(join(probeDir, 'CODEBASE_MAP.md')) ? join(probeDir, 'CODEBASE_MAP.md') : undefined)
    return {
      resource,
      available: status.zhifangsi.detected || modules.length > 0 || workflows.length > 0 || invariants.length > 0 || Boolean(mapFile),
      wiki_dir: wikiDir,
      ...(status.zhifangsi.storageMode ? { storage_mode: status.zhifangsi.storageMode } : {}),
      has_codebase_map: Boolean(mapFile),
      modules: modules.map(m => ({ name: m, read: `zfs/module/${m}` })),
      workflows: workflows.map(w => ({ name: w, read: `zfs/workflow/${w}` })),
      invariants: invariants.map(i => ({ id: i, read: `zfs/invariant/${i}` })),
      quick_pointers: ['zfs/map', 'zfs/skeleton/<path_or_module>'],
    }
  }

  if (rest.startsWith('module/') || rest.startsWith('invariant/') || rest.startsWith('workflow/')) {
    const [kind, ...tail] = rest.split('/')
    const slug = safeSlug(tail.join('/'))
    const folder = kind === 'module' ? 'modules' : kind === 'invariant' ? 'invariants' : 'workflows'
    const filePath = join(wikiDir, folder, `${slug}.md`)
    if (!existsSync(filePath)) {
      return { resource, available: true, found: false, wiki_dir: wikiDir, error: `Not found: ${folder}/${slug}.md` }
    }
    const content = readFileSync(filePath, 'utf8')
    const page = textPage(resource, content, offset, limit)
    return {
      ...page,
      available: true,
      found: true,
      kind,
      slug,
      source_path: filePath,
    }
  }

  if (rest === 'map') {
    const cliOut = await runCachedCli(cli, `map:${liveDir}`, ['map', liveDir, '--json'], liveDir)
    if (cliOut) {
      const page = textPage(resource, cliOut, offset, limit)
      return { ...page, available: true, source: 'cli' }
    }
    const fallbackCandidates = [
      status.zhifangsi.codebaseMapPath,
      join(liveDir, 'CODEBASE_MAP.md'),
      join(probeDir, 'CODEBASE_MAP.md'),
      join(dirname(wikiDir), 'CODEBASE_MAP.md'),
    ].filter((p): p is string => Boolean(p))
    for (const candidate of fallbackCandidates) {
      if (existsSync(candidate)) {
        const content = readFileSync(candidate, 'utf8')
        const page = textPage(resource, content, offset, limit)
        return { ...page, available: true, source: 'file-fallback', source_path: candidate }
      }
    }
    return { resource, available: false, reason: 'zhifangsi_map_unavailable' }
  }

  if (rest.startsWith('skeleton/')) {
    const target = safeTargetPath(rest.slice('skeleton/'.length))
    const cliOut = await runCachedCli(cli, `skeleton:${liveDir}:${target}`, ['skeleton', liveDir, '--target', target], liveDir)
    if (cliOut) {
      const page = textPage(resource, cliOut, offset, limit)
      return { ...page, available: true, target, source: 'cli' }
    }
    return { resource, available: false, target, reason: 'zhifangsi_cli_unavailable' }
  }

  throw new Error(`Unknown zhifangsi resource: ${resource}`)
}
