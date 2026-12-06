/** Optional ecosystem bridge detector for zhifangsi, yongle-dadian, and sansheng-liubu. */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import type { Settings } from '../policy/policy.js'

export interface EcosystemBridgeStatus {
  zhifangsi: {
    enabled: boolean
    detected: boolean
    codebaseMapPath?: string
    wikiDir?: string
    storageMode?: 'local' | 'centralized' | 'custom'
  }
  yongle: { enabled: boolean; detected: boolean }
  sansheng: { enabled: boolean; detected: boolean; taskBoardPath?: string }
}

function normalizePathKey(p: string): string {
  const norm = resolve(p).replace(/\\/g, '/').replace(/\/+$/, '')
  return process.platform === 'win32' ? norm.toLowerCase() : norm
}

function readJsonSilent(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

function probeZhifangsiStorage(
  workspaceDir: string,
  home: string,
): { detected: boolean; wikiDir?: string; storageMode?: 'local' | 'centralized' | 'custom' } {
  const wsKey = normalizePathKey(workspaceDir)
  const localConfig = readJsonSilent(join(workspaceDir, '.zhifangsi.json'))
  if (localConfig) {
    const wikiDir = typeof localConfig.wikiDir === 'string' && localConfig.wikiDir.trim()
      ? resolve(workspaceDir, localConfig.wikiDir.trim())
      : undefined
    const mode = localConfig.storageMode === 'centralized'
      ? 'centralized'
      : localConfig.storageMode === 'local'
        ? 'local'
        : wikiDir
          ? 'custom'
          : undefined
    return { detected: true, ...(wikiDir ? { wikiDir } : {}), ...(mode ? { storageMode: mode } : {}) }
  }

  const localInvariants = join(workspaceDir, 'wiki', 'invariants')
  if (existsSync(localInvariants)) {
    return { detected: true, wikiDir: join(workspaceDir, 'wiki'), storageMode: 'local' }
  }

  const zfsHome = join(home, '.zhifangsi')
  const globalCfg = readJsonSilent(join(zfsHome, 'config.json'))
  const vaultDir = typeof globalCfg?.vaultDir === 'string' && globalCfg.vaultDir.trim()
    ? resolve(globalCfg.vaultDir.trim())
    : join(zfsHome, 'vault')

  if (globalCfg?.repoOverrides && typeof globalCfg.repoOverrides === 'object') {
    for (const [repoKey, targetWiki] of Object.entries(globalCfg.repoOverrides as Record<string, unknown>)) {
      if (typeof targetWiki === 'string' && targetWiki.trim() && normalizePathKey(repoKey) === wsKey) {
        return { detected: true, wikiDir: resolve(targetWiki.trim()), storageMode: 'custom' }
      }
    }
  }

  const registry = readJsonSilent(join(vaultDir, 'registry.json'))
  if (registry && Array.isArray(registry.repos)) {
    for (const rawEntry of registry.repos) {
      if (!rawEntry || typeof rawEntry !== 'object') continue
      const entry = rawEntry as Record<string, unknown>
      if (typeof entry.repoPath === 'string' && normalizePathKey(entry.repoPath) === wsKey) {
        const wikiDir = typeof entry.wikiDir === 'string' ? entry.wikiDir : undefined
        const mode = entry.storageMode === 'centralized' || entry.storageMode === 'local' || entry.storageMode === 'custom'
          ? entry.storageMode
          : undefined
        return { detected: true, ...(wikiDir ? { wikiDir } : {}), ...(mode ? { storageMode: mode } : {}) }
      }
    }
  }

  return { detected: false }
}

export function detectEcosystemBridges(
  workspaceDir: string,
  settings?: Pick<Settings, 'bridges'>,
  home = process.env.USERPROFILE || process.env.HOME || homedir(),
): EcosystemBridgeStatus {
  const cfg = settings?.bridges ?? { zhifangsi: true, yongle: true, sansheng: true }
  const skillsRoot = join(home, '.gemini', 'antigravity', 'skills')
  const pluginsRoot = join(home, '.gemini', 'config', 'plugins')

  const mapPath = join(workspaceDir, 'CODEBASE_MAP.md')
  const storageProbe = probeZhifangsiStorage(workspaceDir, home)
  const zfsMarkers = [
    mapPath,
    join(skillsRoot, 'zhifangsi', 'SKILL.md'),
    join(home, '.superagent', 'skills', 'zhifangsi', 'SKILL.md'),
    join(home, '.superagent', 'mcp-schemas', 'zhifangsi'),
    join(home, '.copilot', 'skills', 'zhifangsi', 'SKILL.md'),
    join(home, '.dsh', 'skills', 'zhifangsi', 'SKILL.md'),
    join(home, '.zhifangsi', 'install-manifest.json'),
  ]
  const zfsDetected = storageProbe.detected || zfsMarkers.some(p => existsSync(p))

  const yongleSkill = join(skillsRoot, 'yongle-search', 'SKILL.md')
  const yonglePluginSkill = join(pluginsRoot, 'yongle-plugin', 'skills', 'yongle-search', 'SKILL.md')
  const yongleDetected = existsSync(yongleSkill) || existsSync(yonglePluginSkill)

  const sanshengTask = join(workspaceDir, '.sansheng', 'TASK.md')
  const sanshengSkill = join(skillsRoot, 'sansheng-liubu', 'SKILL.md')
  const sanshengDetected = existsSync(sanshengTask) || existsSync(sanshengSkill)

  return {
    zhifangsi: {
      enabled: cfg.zhifangsi,
      detected: zfsDetected,
      ...(existsSync(mapPath) ? { codebaseMapPath: mapPath } : {}),
      ...(storageProbe.wikiDir ? { wikiDir: storageProbe.wikiDir } : {}),
      ...(storageProbe.storageMode ? { storageMode: storageProbe.storageMode } : {}),
    },
    yongle: { enabled: cfg.yongle, detected: yongleDetected },
    sansheng: { enabled: cfg.sansheng, detected: sanshengDetected, ...(existsSync(sanshengTask) ? { taskBoardPath: sanshengTask } : {}) },
  }
}

export function buildWorkerBridgeGuidance(status: EcosystemBridgeStatus): string {
  const hints: string[] = []
  if (status.zhifangsi.enabled && status.zhifangsi.detected) {
    const target = status.zhifangsi.codebaseMapPath ?? status.zhifangsi.wikiDir ?? 'CODEBASE_MAP.md'
    hints.push(`- [zhifangsi] Before cross-module edits, inspect ${target} or call \`zhifangsi_map\` / \`zhifangsi_check_invariants\` to preserve architecture boundaries.`)
  }
  if (status.yongle.enabled && status.yongle.detected) {
    hints.push('- [yongle-dadian] Recall prior pitfalls via `yongle-search` before complex debugging, and consider `yongle-postmortem` after fixing subtle defects.')
  }
  if (status.sansheng.enabled && status.sansheng.detected) {
    const board = status.sansheng.taskBoardPath ?? '`.sansheng/TASK.md`'
    hints.push(`- [sansheng-liubu] For large multi-task tickets, align subtasks with ${board} quality gates while reporting outer Ticket progress via \`superagent_worker_report\`.`)
  }
  return hints.join('\n')
}
