/**
 * Deterministic 0-Token Zhifangsi Pre-Gate for StageCoordinator (`implement -> review`).
 * Uses CLI `--json` with strict Fail-Open degradation when zhifangsi is absent, disabled, or times out.
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { detectEcosystemBridges, type GateFinding, type Settings } from '@superagent/core'

const execFileAsync = promisify(execFile)

export interface ZhifangsiCliExecResult {
  readonly stdout: string
  readonly stderr: string
  readonly exitCode: number
}

export type ZhifangsiCliExecutor = (
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
) => Promise<ZhifangsiCliExecResult>

export interface ZhifangsiGateParams {
  readonly worktreeDir: string
  readonly workspaceDir?: string
  readonly changedPaths: readonly string[]
  readonly settings: Pick<Settings, 'bridges'>
  readonly timeoutMs?: number
  readonly execCli?: ZhifangsiCliExecutor
  readonly homeDir?: string
}

export interface ZhifangsiGateReport {
  readonly skipped: boolean
  readonly skipReason?: string
  readonly blockingFindings: GateFinding[]
  readonly blockingReason?: string
  readonly warningLines: string[]
  readonly touchedTopHubs: string[]
  readonly affectedWorkflows: string[]
}

export type ZhifangsiGateRunner = (params: ZhifangsiGateParams) => Promise<ZhifangsiGateReport>

const SKIPPED = (skipReason: string): ZhifangsiGateReport => ({
  skipped: true,
  skipReason,
  blockingFindings: [],
  warningLines: [],
  touchedTopHubs: [],
  affectedWorkflows: [],
})

function normalizeRel(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
}

// @biz BIZ-20261205-01 [RULE-03]: CLI --json 非零退出码在 check 违规时属正常返回，仍须提取 stdout JSON；超时或缺失一律 Fail-Open
const defaultExecZhifangsiCli: ZhifangsiCliExecutor = async (args, cwd, timeoutMs) => {
  const cmd = process.platform === 'win32' ? 'zhifangsi.cmd' : 'zhifangsi'
  try {
    const res = await execFileAsync(cmd, [...args], {
      cwd,
      timeout: timeoutMs,
      maxBuffer: 4 * 1024 * 1024,
      windowsHide: true,
      shell: process.platform === 'win32',
    })
    return { stdout: String(res.stdout ?? ''), stderr: String(res.stderr ?? ''), exitCode: 0 }
  } catch (err) {
    const e = err as { code?: string | number; stdout?: string; stderr?: string; killed?: boolean }
    if (e.code === 'ENOENT' || e.killed) {
      throw err
    }
    return {
      stdout: String(e.stdout ?? ''),
      stderr: String(e.stderr ?? ''),
      exitCode: typeof e.code === 'number' ? e.code : 1,
    }
  }
}

interface RawCheckJson {
  passed?: boolean
  violations?: Array<{
    invariantId?: string
    invariantTitle?: string
    severity?: string
    sourceFile?: string
    targetFile?: string
    line?: number
    message?: string
  }>
  draftViolations?: Array<{
    invariantId?: string
    invariantTitle?: string
    sourceFile?: string
    message?: string
  }>
  circularDependencies?: string[][]
}

interface RawImpactJson {
  affectedWorkflows?: string[]
  touchedTopHubs?: Array<{ filePath?: string; rankIndex?: number; scorePercent?: string }>
}

function parseJsonPayload<T>(raw: string): T | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    return JSON.parse(trimmed) as T
  } catch {
    return undefined
  }
}

export async function runZhifangsiPreGate(params: ZhifangsiGateParams): Promise<ZhifangsiGateReport> {
  if (params.settings.bridges && params.settings.bridges.zhifangsi === false) {
    return SKIPPED('bridge_disabled')
  }
  if (!params.changedPaths.length) {
    return SKIPPED('no_diff')
  }

  const probeDir = params.workspaceDir || params.worktreeDir
  const bridgeStatus = detectEcosystemBridges(probeDir, params.settings, params.homeDir)
  if (!bridgeStatus.zhifangsi.enabled || !bridgeStatus.zhifangsi.detected) {
    return SKIPPED('not_detected')
  }
  // @biz BIZ-20261205-01 [RULE-03]: 仅当目标仓库已接入职方司（存在 wikiDir / CODEBASE_MAP.md / storageMode）时执行子进程预门禁，避免未建档仓库空跑耗时
  const repoOnboarded = Boolean(
    bridgeStatus.zhifangsi.wikiDir ||
    bridgeStatus.zhifangsi.codebaseMapPath ||
    bridgeStatus.zhifangsi.storageMode,
  )
  if (!repoOnboarded) {
    return SKIPPED('repo_not_onboarded')
  }

  const execCli = params.execCli ?? defaultExecZhifangsiCli
  const timeoutMs = params.timeoutMs ?? 8000

  let checkData: RawCheckJson | undefined
  try {
    const checkRes = await execCli(['check', params.worktreeDir, '--json'], params.worktreeDir, timeoutMs)
    checkData = parseJsonPayload<RawCheckJson>(checkRes.stdout)
    if (!checkData) return SKIPPED('invalid_check_json')
  } catch {
    return SKIPPED('cli_unavailable_or_timeout')
  }

  let impactData: RawImpactJson | undefined
  try {
    const fileList = params.changedPaths.slice(0, 20).join(',')
    const impactRes = await execCli(['impact', fileList, params.worktreeDir, '--json'], params.worktreeDir, timeoutMs)
    impactData = parseJsonPayload<RawImpactJson>(impactRes.stdout)
  } catch {
    // Non-fatal: check already succeeded; proceed without impact hints
  }

  const blockingFindings: GateFinding[] = []
  const warningLines: string[] = []
  const changedSet = new Set(params.changedPaths.map(normalizeRel))

  for (const v of checkData.violations ?? []) {
    const sev = String(v.severity ?? 'error').toLowerCase()
    const loc = v.sourceFile ? `${v.sourceFile}${v.line ? `:${v.line}` : ''}` : undefined
    if (sev === 'error') {
      blockingFindings.push({
        title: `[zhifangsi] ${v.invariantTitle || v.invariantId || 'Invariant violation'}`,
        severity: 'high',
        ...(v.sourceFile ? { file: v.sourceFile } : {}),
        evidence: [loc, v.targetFile ? `-> ${v.targetFile}` : '', v.message].filter(Boolean).join(' '),
      })
    } else {
      warningLines.push(`[WARNING] ${v.invariantId || 'rule'}${loc ? ` (${loc})` : ''}: ${v.message || v.invariantTitle || 'violation'}`)
    }
  }

  for (const dv of checkData.draftViolations ?? []) {
    warningLines.push(`[DRAFT] ${dv.invariantId || 'draft'}${dv.sourceFile ? ` (${dv.sourceFile})` : ''}: ${dv.message || dv.invariantTitle || 'draft violation'}`)
  }

  // Block circular dependencies that involve at least one file modified in this ticket
  const alreadyReportedCycles = blockingFindings.some(f => f.title.toLowerCase().includes('circular') || f.evidence?.includes('->'))
  for (const cycle of checkData.circularDependencies ?? []) {
    if (!Array.isArray(cycle) || cycle.length < 2) continue
    const touchesChanged = cycle.some(node => changedSet.has(normalizeRel(node)))
    if (touchesChanged && !alreadyReportedCycles) {
      blockingFindings.push({
        title: '[zhifangsi] Circular dependency introduced/touched',
        severity: 'high',
        file: cycle[0],
        evidence: cycle.join(' -> '),
      })
    }
  }

  const touchedTopHubs = (impactData?.touchedTopHubs ?? [])
    .map(h => h.filePath)
    .filter((f): f is string => typeof f === 'string' && f.length > 0)
  const affectedWorkflows = (impactData?.affectedWorkflows ?? [])
    .filter((w): w is string => typeof w === 'string' && w.length > 0)

  const blockingReason = blockingFindings.length > 0
    ? `Zhifangsi 0-Token architectural gate blocked ${blockingFindings.length} error-level violation(s). Fix the invariant/cycle issues below before submitting pass.`
    : undefined

  return {
    skipped: false,
    blockingFindings,
    ...(blockingReason ? { blockingReason } : {}),
    warningLines,
    touchedTopHubs,
    affectedWorkflows,
  }
}
