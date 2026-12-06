/** Local Git / Filesystem Watch & Cron Sources: deterministic Fast Path filtering + speculative proactive triggers. */
import { execFile } from 'node:child_process'
import { watch, existsSync, type FSWatcher } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { AdmissionRowSchema, AllowedSchema, detectEcosystemBridges, key, type Trigger } from '@superagent/core'
import type { SourceContext, SourceKind } from './contract.js'

const execFileAsync = promisify(execFile)

export const LOCAL_GIT_SOURCE = 'local-git'
export const CRON_SOURCE = 'cron'

const DEFAULT_EXCLUDES = ['node_modules', '.git', 'dist', 'build', 'logs', '.sansheng', '.superagent']

export const LocalGitConfigSchema = z.object({
  workspaces: z.array(z.string().trim().min(1)).default([]),
  inheritRegisteredWorkspaces: z.boolean().default(false),
  excludeDirs: z.array(z.string()).default(DEFAULT_EXCLUDES),
  debounceMs: z.number().int().min(200).max(60_000).default(1500),
  watchFiles: z.boolean().default(true),
  pollGitSeconds: z.number().int().min(10).max(3600).default(30),
  zhifangsiDiffCheck: z.boolean().default(true),
  zhifangsiOnlyOnDrift: z.boolean().default(false),
}).strict()

export interface ZhifangsiDiffSignal {
  readonly hasDrift: boolean
  readonly needsAttention: boolean
  readonly dirtyModules: string[]
  readonly driftSummary: string[]
  readonly blockingCount: number
  readonly cycleCount: number
}

export type ZhifangsiDiffProber = (workspace: string, baseSha: string) => Promise<ZhifangsiDiffSignal | undefined>

export async function probeZhifangsiDiffDrift(
  workspace: string,
  baseSha: string,
  opts?: { homeDir?: string; timeoutMs?: number },
): Promise<ZhifangsiDiffSignal | undefined> {
  const status = detectEcosystemBridges(workspace, undefined, opts?.homeDir)
  const onboarded = Boolean(status.zhifangsi.wikiDir || status.zhifangsi.codebaseMapPath || status.zhifangsi.storageMode)
  if (!onboarded) return undefined

  const cmd = process.platform === 'win32' ? 'zhifangsi.cmd' : 'zhifangsi'
  let stdout = ''
  try {
    const res = await execFileAsync(cmd, ['diff-check', baseSha, workspace, '--json'], {
      cwd: workspace,
      timeout: opts?.timeoutMs ?? 6000,
      maxBuffer: 2 * 1024 * 1024,
      windowsHide: true,
      shell: process.platform === 'win32',
    })
    stdout = String(res.stdout ?? '')
  } catch (err) {
    const e = err as { code?: string | number; stdout?: string; killed?: boolean }
    if (e.code === 'ENOENT' || e.killed || !e.stdout) return undefined
    stdout = String(e.stdout)
  }

  try {
    const parsed = JSON.parse(stdout.trim()) as {
      hasDrift?: boolean
      needsAttention?: boolean
      dirtyModules?: string[]
      driftItems?: Array<{ module?: string; undocumentedExports?: string[] }>
      blockingViolations?: unknown[]
      touchedCycles?: unknown[]
    }
    const driftSummary = (parsed.driftItems ?? [])
      .filter(d => d.module && Array.isArray(d.undocumentedExports) && d.undocumentedExports.length > 0)
      .map(d => `${d.module}: +${d.undocumentedExports!.join(', ')}`)
    return {
      hasDrift: Boolean(parsed.hasDrift),
      needsAttention: Boolean(parsed.needsAttention),
      dirtyModules: Array.isArray(parsed.dirtyModules) ? parsed.dirtyModules : [],
      driftSummary,
      blockingCount: Array.isArray(parsed.blockingViolations) ? parsed.blockingViolations.length : 0,
      cycleCount: Array.isArray(parsed.touchedCycles) ? parsed.touchedCycles.length : 0,
    }
  } catch {
    return undefined
  }
}

export type LocalGitConfig = z.infer<typeof LocalGitConfigSchema>

export const LocalPolicySchema = z.object({
  allowed: z.array(AllowedSchema).default([]),
  admission: z.record(z.string(), AdmissionRowSchema).default({
    workspace: { unlistedUnaddressed: 'inferred' },
  }),
}).strict()

export function isIgnoredLocalPath(relPath: string, excludeDirs: readonly string[]): boolean {
  const norm = relPath.replace(/\\/g, '/').replace(/^\/+/, '')
  const segments = norm.split('/')
  return segments.some(seg => excludeDirs.includes(seg))
}

export function createLocalGitSource(options?: { probeDiffDrift?: ZhifangsiDiffProber }): SourceKind<LocalGitConfig> {
  const probeDiffDrift = options?.probeDiffDrift ?? probeZhifangsiDiffDrift
  const watchers: FSWatcher[] = []
  let pollTimer: ReturnType<typeof setInterval> | undefined
  const pendingChanges = new Map<string, { files: Set<string>; timer?: ReturnType<typeof setTimeout> }>()
  const inFlight = new Set<Promise<void>>()

  const track = (p: Promise<void>): Promise<void> => {
    inFlight.add(p)
    void p.finally(() => inFlight.delete(p))
    return p
  }

  const flushChanges = async (ctx: SourceContext, workspace: string) => {
    const entry = pendingChanges.get(workspace)
    if (!entry || !entry.files.size) return
    const files = [...entry.files].slice(0, 30)
    entry.files.clear()
    const bucket = new Date().toISOString().slice(0, 16)
    const id = key('local-fs', workspace, bucket, ...files)
    const trigger: Trigger = {
      id,
      source: LOCAL_GIT_SOURCE,
      threads: [{ source: LOCAL_GIT_SOURCE, id: `fs:${workspace}` }],
      actor: { source: LOCAL_GIT_SOURCE, id: '' },
      human: false,
      at: new Date().toISOString(),
      text: `Workspace file updates detected in ${workspace}: ${files.join(', ')}`,
      meta: { workspace, kind: 'fs-change', files },
    }
    await ctx.receive(trigger)
  }

  const pollGit = async (ctx: SourceContext, workspace: string, cfg?: LocalGitConfig) => {
    if (!existsSync(workspace) || !existsSync(join(workspace, '.git'))) return
    try {
      const head = (await ctx.commands.run('git', ['rev-parse', '--abbrev-ref', 'HEAD'], workspace)).trim()
      const sha = (await ctx.commands.run('git', ['rev-parse', 'HEAD'], workspace)).trim()
      const prevKey = `local:git:${workspace}` as never
      const prev = ctx.state.get<{ head: string; sha: string }>(prevKey)
      if (!prev || prev.sha !== sha || prev.head !== head) {
        ctx.state.set(prevKey, { head, sha })
        if (prev) {
          const drift = cfg?.zhifangsiDiffCheck !== false
            ? await probeDiffDrift(workspace, prev.sha)
            : undefined

          if (drift?.needsAttention) {
            const detailParts: string[] = []
            if (drift.driftSummary.length) detailParts.push(`Wiki Drift (${drift.driftSummary.join('; ')})`)
            if (drift.blockingCount > 0) detailParts.push(`${drift.blockingCount} error invariant violation(s)`)
            if (drift.cycleCount > 0) detailParts.push(`${drift.cycleCount} circular dependency(ies)`)
            const trigger: Trigger = {
              id: key('local-arch-drift', workspace, head, sha),
              source: LOCAL_GIT_SOURCE,
              threads: [{ source: LOCAL_GIT_SOURCE, id: `arch-drift:${workspace}` }],
              actor: { source: LOCAL_GIT_SOURCE, id: '' },
              human: false,
              at: new Date().toISOString(),
              text: `[zhifangsi] Architecture drift detected in ${workspace} (${head}@${sha.slice(0, 8)}): ${detailParts.join(' | ')}. Dirty modules: ${drift.dirtyModules.join(', ') || 'none'}. Speculatively update affected wiki/modules/*.md or report dropped if trivial.`,
              meta: {
                workspace,
                kind: 'architecture-drift',
                head,
                sha,
                prevSha: prev.sha,
                dirtyModules: drift.dirtyModules,
                hasDrift: drift.hasDrift,
                blockingCount: drift.blockingCount,
                cycleCount: drift.cycleCount,
              },
            }
            await ctx.receive(trigger)
          } else if (drift && !drift.needsAttention && cfg?.zhifangsiOnlyOnDrift) {
            // 0-Token Fast Path: no contract drift or invariant regression, stay silent
          } else {
            const trigger: Trigger = {
              id: key('local-git', workspace, head, sha),
              source: LOCAL_GIT_SOURCE,
              threads: [{ source: LOCAL_GIT_SOURCE, id: `git:${workspace}` }],
              actor: { source: LOCAL_GIT_SOURCE, id: '' },
              human: false,
              at: new Date().toISOString(),
              text: `Git HEAD updated in ${workspace}: branch ${head} moved to ${sha.slice(0, 8)}`,
              meta: { workspace, kind: 'git-head', head, sha },
            }
            await ctx.receive(trigger)
          }
        }
      }
      ctx.report('local-git', { state: 'ready', detail: `Watching ${workspace} (${head})`, at: new Date().toISOString() })
    } catch (error) {
      ctx.report('local-git', { state: 'error', detail: error instanceof Error ? error.message : String(error), at: new Date().toISOString() })
    }
  }

  return {
    kind: LOCAL_GIT_SOURCE,
    title: { zh: '本地 Git 与文件监听源', en: 'Local Git & Workspace Watch' },
    description: { zh: '监听本地工作区 Git 变更、文件修改与测试信号，驱动投机复现与主动维护。', en: 'Watches local git branches and workspace files with deterministic Fast Path ignore rules.' },
    schema: LocalGitConfigSchema,
    health: ['local-git'],
    fields: [
      { key: 'watchFiles', type: 'switch', label: { zh: '监听文件变更', en: 'Watch filesystem changes' } },
      { key: 'debounceMs', type: 'number', min: 200, max: 60_000, label: { zh: '防抖窗口 (ms)', en: 'Debounce (ms)' } },
    ],
    scope({ meta }, config) {
      const ws = String(meta.workspace ?? '')
      if (config.workspaces.length && ws && !config.workspaces.includes(ws)) {
        return { listened: false, reason: 'workspace_unlisted' }
      }
      if (Array.isArray(meta.files) && meta.files.every(f => isIgnoredLocalPath(String(f), config.excludeDirs))) {
        return { listened: false, reason: 'ignored_path' }
      }
      return { listened: true, observed: true, row: 'workspace' }
    },
    policy: {
      schema: LocalPolicySchema,
      fields: [],
      explicit: { zh: '本地事件仅作为主动观察/投机信号（非显式指令）', en: 'Local machine events are proactive signals only' },
      rows: () => [{
        id: 'workspace',
        label: { zh: '本地工作区', en: 'Local Workspace' },
        note: { zh: 'Git 变更与文件事件', en: 'Git & filesystem events' },
        cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: true },
      }],
    },
    lifecycle: {
      start(ctx) {
        const cfg = ctx.config<LocalGitConfig>(LOCAL_GIT_SOURCE)
        if (!cfg) {
          ctx.report('local-git', { state: 'paused', detail: 'Local watch source disabled', at: new Date().toISOString() })
          return
        }
        const targets = cfg.workspaces.length
          ? cfg.workspaces
          : (cfg.inheritRegisteredWorkspaces ? (ctx.workspaces?.().map(w => w.path) ?? []) : [])
        if (!targets.length) {
          ctx.report('local-git', { state: 'paused', detail: 'No workspace configured for local watch', at: new Date().toISOString() })
          return
        }
        for (const ws of targets) {
          if (!existsSync(ws)) continue
          void track(pollGit(ctx, ws, cfg))
          if (cfg.watchFiles) {
            try {
              const watcher = watch(ws, { recursive: true }, (_event, filename) => {
                if (!filename || isIgnoredLocalPath(String(filename), cfg.excludeDirs)) return
                let bucket = pendingChanges.get(ws)
                if (!bucket) { bucket = { files: new Set() }; pendingChanges.set(ws, bucket) }
                bucket.files.add(String(filename).replace(/\\/g, '/'))
                clearTimeout(bucket.timer)
                bucket.timer = setTimeout(() => { void track(flushChanges(ctx, ws)) }, cfg.debounceMs)
              })
              watchers.push(watcher)
            } catch { /* fallback to polling if recursive watch unsupported */ }
          }
        }
        pollTimer = setInterval(() => {
          for (const ws of targets) void track(pollGit(ctx, ws, cfg))
        }, (cfg.pollGitSeconds ?? 30) * 1000)
        pollTimer.unref?.()
      },
      async stop() {
        for (const w of watchers.splice(0)) w.close()
        for (const entry of pendingChanges.values()) clearTimeout(entry.timer)
        pendingChanges.clear()
        clearInterval(pollTimer)
        pollTimer = undefined
        if (inFlight.size) await Promise.allSettled([...inFlight])
      },
      async pollNow(ctx) {
        const cfg = ctx.config<LocalGitConfig>(LOCAL_GIT_SOURCE)
        const targets = cfg?.workspaces.length
          ? cfg.workspaces
          : (ctx.workspaces?.().map(w => w.path) ?? [])
        for (const ws of targets) await track(pollGit(ctx, ws, cfg ?? undefined))
      },
    },
  }
}

export const CronJobSchema = z.object({
  id: z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/),
  expression: z.string().trim().min(5),
  prompt: z.string().trim().min(1).max(2000),
  enabled: z.boolean().default(true),
}).strict()

export const CronConfigSchema = z.object({
  jobs: z.array(CronJobSchema).default([]),
}).strict()

export type CronConfig = z.infer<typeof CronConfigSchema>

function matchField(expr: string, value: number, min: number, max: number): boolean {
  if (expr === '*') return true
  return expr.split(',').some(part => {
    const [rangePart, stepPart] = part.split('/')
    const step = stepPart ? Number(stepPart) : 1
    if (!Number.isInteger(step) || step <= 0) return false
    if (rangePart === '*') return (value - min) % step === 0
    const [aStr, bStr] = (rangePart ?? '').split('-')
    const a = Number(aStr)
    const b = bStr !== undefined ? Number(bStr) : a
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < min || b > max) return false
    return value >= a && value <= b && (value - a) % step === 0
  })
}

export function cronMatches(expression: string, date: Date): boolean {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return false
  const [min, hour, dom, month, dow] = parts as [string, string, string, string, string]
  return matchField(min, date.getMinutes(), 0, 59)
    && matchField(hour, date.getHours(), 0, 23)
    && matchField(dom, date.getDate(), 1, 31)
    && matchField(month, date.getMonth() + 1, 1, 12)
    && matchField(dow, date.getDay(), 0, 6)
}

export function createCronSource(): SourceKind<CronConfig> {
  let timer: ReturnType<typeof setInterval> | undefined

  const tick = async (ctx: SourceContext) => {
    const cfg = ctx.config<CronConfig>(CRON_SOURCE)
    if (!cfg || !cfg.jobs.length) return
    const now = new Date()
    const minuteKey = now.toISOString().slice(0, 16)
    for (const job of cfg.jobs) {
      if (!job.enabled || !cronMatches(job.expression, now)) continue
      const lastKey = `cron:last:${job.id}` as never
      if (ctx.state.get<string>(lastKey) === minuteKey) continue
      ctx.state.set(lastKey, minuteKey)
      await ctx.receive({
        id: key('cron', job.id, minuteKey),
        source: CRON_SOURCE,
        threads: [{ source: CRON_SOURCE, id: job.id }],
        actor: { source: CRON_SOURCE, id: '' },
        human: false,
        at: now.toISOString(),
        text: job.prompt,
        meta: { jobId: job.id, expression: job.expression, minuteKey },
      })
    }
  }

  return {
    kind: CRON_SOURCE,
    title: { zh: '定时巡检源 (Cron)', en: 'Cron Schedule' },
    description: { zh: '按 5 段式 Cron 定时发送巡检与主动维护触发器。', en: 'Fires periodic proactive triggers based on 5-field cron expressions.' },
    schema: CronConfigSchema,
    health: ['cron'],
    fields: [],
    scope: () => ({ listened: true, observed: true, row: 'schedule' }),
    policy: {
      schema: LocalPolicySchema,
      fields: [],
      explicit: { zh: 'Cron 任务作为主动定时信号进入评估', en: 'Cron triggers enter proactive evaluation' },
      rows: () => [{
        id: 'schedule',
        label: { zh: '定时规则', en: 'Cron Schedules' },
        note: { zh: '定时主动任务', en: 'Periodic scheduled triggers' },
        cells: { listedUnaddressed: false, unlistedAddressed: false, unlistedUnaddressed: true },
      }],
    },
    lifecycle: {
      start(ctx) {
        const cfg = ctx.config<CronConfig>(CRON_SOURCE)
        ctx.report('cron', { state: 'ready', detail: `${cfg?.jobs.filter(j => j.enabled).length ?? 0} active cron job(s)`, at: new Date().toISOString() })
        timer = setInterval(() => { void tick(ctx) }, 20_000)
        timer.unref?.()
      },
      stop() {
        clearInterval(timer)
        timer = undefined
      },
      pollNow: tick,
    },
  }
}
