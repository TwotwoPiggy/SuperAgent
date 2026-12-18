/**
 * Bounded `<50ms` Workspace Startup Snapshot with hardened non-interactive Git flags,
 * SHA-256 content fingerprinting for cross-turn deduplication, and UTF-8 safe byte capping.
 */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { promises as fs, type Dirent } from 'node:fs'
import path from 'node:path'
import { performance } from 'node:perf_hooks'
import { sliceUtf8Bytes } from '@superagent/core'

export interface WorkspaceSnapshotResult {
  text: string
  contentHash: string
  byteLength: number
  durationMs: number
}

export const DEFAULT_SNAPSHOT_MAX_BYTES = 1536
export const DEFAULT_SNAPSHOT_DEADLINE_MS = 250

const HARDENED_GIT_BASE_ARGS = [
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'gpg.program=false',
  '--no-pager',
] as const

const SNAPSHOT_SKIP_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.superagent',
  'coverage',
  '.next',
  '.venv',
  '__pycache__',
  'target',
])

const TIMEOUT_SENTINEL = Symbol('snapshot-timeout')

async function raceWithDeadline<T>(
  promise: Promise<T>,
  deadlineAt: number,
): Promise<{ ok: true; value: T } | { ok: false; timedOut: boolean }> {
  const remaining = deadlineAt - performance.now()
  if (remaining <= 0) {
    void promise.catch(() => {})
    return { ok: false, timedOut: true }
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  const timeoutPromise = new Promise<typeof TIMEOUT_SENTINEL>(resolve => {
    timer = setTimeout(() => resolve(TIMEOUT_SENTINEL), remaining)
    timer.unref?.()
  })
  try {
    const res = await Promise.race([promise, timeoutPromise])
    if (res === TIMEOUT_SENTINEL) {
      void promise.catch(() => {})
      return { ok: false, timedOut: true }
    }
    return { ok: true, value: res }
  } catch {
    return { ok: false, timedOut: false }
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

function runGitReadonly(
  cwd: string,
  gitArgs: readonly string[],
  timeoutMs: number,
): Promise<{ ok: boolean; stdout: string; timedOut: boolean }> {
  if (timeoutMs <= 0) {
    return Promise.resolve({ ok: false, stdout: '', timedOut: true })
  }
  return new Promise(resolve => {
    execFile(
      'git',
      [...HARDENED_GIT_BASE_ARGS, ...gitArgs],
      {
        cwd,
        timeout: Math.max(25, Math.trunc(timeoutMs)),
        maxBuffer: 64 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
      },
      (error, stdout) => {
        if (error) {
          const killed = Boolean((error as { killed?: boolean }).killed)
          resolve({ ok: false, stdout: String(stdout ?? ''), timedOut: killed })
          return
        }
        resolve({ ok: true, stdout: String(stdout ?? ''), timedOut: false })
      },
    )
  })
}

async function readBranchFromGitHead(cwd: string): Promise<string | null> {
  try {
    const raw = (await fs.readFile(path.join(cwd, '.git', 'HEAD'), 'utf8')).trim()
    const m = /^ref:\s*refs\/heads\/(.+)$/.exec(raw)
    return m?.[1]?.trim() || 'HEAD'
  } catch {
    return null
  }
}

async function getGitSummary(cwd: string, deadlineAt: number): Promise<string | null> {
  const remaining = Math.max(0, deadlineAt - performance.now())
  if (remaining <= 5) {
    const headBranch = await readBranchFromGitHead(cwd)
    return headBranch ? `Git: branch \`${headBranch}\` | Working tree: unknown (deadline)` : null
  }

  const [statusRes, logRes] = await Promise.all([
    raceWithDeadline(runGitReadonly(cwd, ['status', '--porcelain=v1', '--branch'], remaining), deadlineAt),
    raceWithDeadline(runGitReadonly(cwd, ['log', '-n', '3', '--format=%h %s'], remaining), deadlineAt),
  ])

  const statusOk = statusRes.ok && statusRes.value.ok
  const logOk = logRes.ok && logRes.value.ok
  if (!statusOk && !logOk) {
    const headBranch = await readBranchFromGitHead(cwd)
    if (statusRes.ok && statusRes.value.timedOut) {
      return headBranch
        ? `Git: branch \`${headBranch}\` | Working tree: unknown (status timed out)`
        : 'Git: status timed out'
    }
    return headBranch ? `Git: branch \`${headBranch}\` | Working tree: unknown` : null
  }

  let branch = 'HEAD'
  let dirtyCount = 0
  let untrackedCount = 0
  if (statusOk) {
    const lines = statusRes.value.stdout.split(/\r?\n/).filter(Boolean)
    for (const line of lines) {
      if (line.startsWith('## ')) {
        const body = line.slice(3).trim()
        const unborn = /^(?:No commits yet|Initial commit) on (.+)$/.exec(body)
        if (unborn?.[1]) {
          branch = unborn[1].split('...')[0]?.trim() || 'HEAD'
        } else {
          branch = body.split('...')[0]?.trim() || 'HEAD'
        }
      } else if (line.startsWith('?? ')) {
        untrackedCount++
      } else {
        dirtyCount++
      }
    }
  } else {
    branch = (await readBranchFromGitHead(cwd)) ?? 'HEAD'
  }

  const totalDirty = dirtyCount + untrackedCount
  const treeLine = statusOk
    ? (totalDirty === 0
      ? 'Working tree: clean'
      : `Working tree: ${totalDirty} dirty (${dirtyCount} modified, ${untrackedCount} untracked)`)
    : 'Working tree: unknown'

  const parts = [`Git: branch \`${branch}\` | ${treeLine}`]
  if (logOk) {
    const commits = logRes.value.stdout.split(/\r?\n/).map(l => l.trim()).filter(Boolean).slice(0, 3)
    if (commits.length > 0) {
      parts.push(`Recent commits:\n${commits.map(c => `  - ${c.slice(0, 80)}`).join('\n')}`)
    }
  }
  return parts.join('\n')
}

async function getManifestSummary(
  cwd: string,
  topEntries: readonly Dirent[] | null,
  deadlineAt: number,
): Promise<string | null> {
  const knownFiles = topEntries
    ? new Set(topEntries.filter(e => !e.isDirectory()).map(e => e.name))
    : null
  const has = (name: string) => !knownFiles || knownFiles.has(name)
  const hints: string[] = []

  await Promise.all([
    (async () => {
      if (!has('package.json')) return
      const res = await raceWithDeadline(fs.readFile(path.join(cwd, 'package.json'), 'utf8'), deadlineAt)
      if (!res.ok) return
      try {
        const pkg = JSON.parse(res.value) as {
          name?: unknown
          packageManager?: unknown
          scripts?: unknown
        }
        const namePart = typeof pkg.name === 'string' && pkg.name.trim() ? ` (${pkg.name.trim()})` : ''
        const pmPart = typeof pkg.packageManager === 'string' && pkg.packageManager.trim()
          ? ` [${pkg.packageManager.trim()}]`
          : ''
        const scriptNames = pkg.scripts && typeof pkg.scripts === 'object' && !Array.isArray(pkg.scripts)
          ? Object.keys(pkg.scripts as Record<string, unknown>).slice(0, 10)
          : []
        const scriptsPart = scriptNames.length > 0 ? ` scripts: ${scriptNames.join(', ')}` : ''
        hints.push(`package.json${namePart}${pmPart}${scriptsPart}`)
      } catch {
        // ignore invalid package.json
      }
    })(),
    (async () => {
      if (!has('Cargo.toml')) return
      const res = await raceWithDeadline(fs.readFile(path.join(cwd, 'Cargo.toml'), 'utf8'), deadlineAt)
      if (res.ok) {
        hints.push(/\[workspace\]/.test(res.value) ? 'Cargo.toml (workspace)' : 'Cargo.toml')
      }
    })(),
    (async () => {
      if (!has('go.mod')) return
      const res = await raceWithDeadline(fs.readFile(path.join(cwd, 'go.mod'), 'utf8'), deadlineAt)
      if (res.ok) {
        const m = /^module\s+(\S+)/m.exec(res.value)
        hints.push(m?.[1] ? `go.mod (${m[1]})` : 'go.mod')
      }
    })(),
    (async () => {
      if (!has('pyproject.toml')) return
      const res = await raceWithDeadline(fs.readFile(path.join(cwd, 'pyproject.toml'), 'utf8'), deadlineAt)
      if (res.ok) {
        const tools: string[] = []
        if (/\[tool\.pytest/.test(res.value)) tools.push('pytest')
        if (/\[tool\.ruff/.test(res.value)) tools.push('ruff')
        if (/\[tool\.uv/.test(res.value)) tools.push('uv')
        if (/\[tool\.poetry/.test(res.value)) tools.push('poetry')
        hints.push(tools.length ? `pyproject.toml (${tools.join(', ')})` : 'pyproject.toml')
      }
    })(),
  ])

  if (hints.length === 0) return null
  hints.sort()
  return `Project:\n${hints.map(h => `  - ${h}`).join('\n')}`
}

async function getTwoLevelLayout(
  cwd: string,
  topEntries: readonly Dirent[] | null,
  timedOutTop: boolean,
  deadlineAt: number,
): Promise<string | null> {
  if (!topEntries) {
    return timedOutTop ? 'Layout (2 levels):\n  ... (scan timed out)' : null
  }

  const filtered = topEntries
    .filter(e => {
      const lower = e.name.toLowerCase()
      if (e.isDirectory() && (SNAPSHOT_SKIP_DIRS.has(lower) || e.name.startsWith('.'))) return false
      if (lower === '.ds_store' || lower === 'thumbs.db') return false
      return true
    })
    .sort((a, b) => {
      if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
      return a.name.localeCompare(b.name)
    })

  if (filtered.length === 0) return null

  const maxTop = 18
  const shown = filtered.slice(0, maxTop)
  const lines: string[] = new Array(shown.length)

  await Promise.all(
    shown.map(async (entry, idx) => {
      if (!entry.isDirectory()) {
        lines[idx] = `  ${entry.name}`
        return
      }
      if (performance.now() >= deadlineAt) {
        lines[idx] = `  ${entry.name}/`
        return
      }
      const subRes = await raceWithDeadline(
        fs.readdir(path.join(cwd, entry.name), { withFileTypes: true }),
        deadlineAt,
      )
      if (!subRes.ok) {
        lines[idx] = `  ${entry.name}/`
        return
      }
      const children = subRes.value
        .filter(c => {
          const lower = c.name.toLowerCase()
          return !(c.isDirectory() && (SNAPSHOT_SKIP_DIRS.has(lower) || c.name.startsWith('.')))
        })
        .sort((a, b) => {
          if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1
          return a.name.localeCompare(b.name)
        })
      const maxSub = 6
      const names = children.slice(0, maxSub).map(c => (c.isDirectory() ? `${c.name}/` : c.name))
      const more = children.length > maxSub ? `, +${children.length - maxSub}` : ''
      lines[idx] = names.length > 0 ? `  ${entry.name}/ (${names.join(', ')}${more})` : `  ${entry.name}/`
    }),
  )

  if (filtered.length > maxTop) {
    lines.push(`  ... (+${filtered.length - maxTop} more)`)
  }
  return `Layout (2 levels):\n${lines.join('\n')}`
}

/** Captures a compact `<50ms` workspace snapshot bounded to `maxBytes` UTF-8 bytes and `deadlineMs`. */
export async function captureWorkspaceSnapshot(
  cwd: string,
  opts: { maxBytes?: number; deadlineMs?: number } = {},
): Promise<WorkspaceSnapshotResult> {
  const start = performance.now()
  const maxBytes = typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
    ? Math.trunc(opts.maxBytes)
    : DEFAULT_SNAPSHOT_MAX_BYTES
  const deadlineMs = typeof opts.deadlineMs === 'number' && Number.isFinite(opts.deadlineMs) && opts.deadlineMs > 0
    ? Math.trunc(opts.deadlineMs)
    : DEFAULT_SNAPSHOT_DEADLINE_MS
  const deadlineAt = start + deadlineMs

  const statRes = await raceWithDeadline(fs.stat(cwd), deadlineAt)
  if (!statRes.ok || !statRes.value.isDirectory()) {
    const fallback = sliceUtf8Bytes(`Workspace: ${cwd}\n(unavailable)`, maxBytes)
    return {
      text: fallback,
      contentHash: createHash('sha256').update(fallback, 'utf8').digest('hex'),
      byteLength: Buffer.byteLength(fallback, 'utf8'),
      durationMs: Math.round(performance.now() - start),
    }
  }

  const gitPromise = getGitSummary(cwd, deadlineAt)
  const topRes = await raceWithDeadline(fs.readdir(cwd, { withFileTypes: true }), deadlineAt)
  const topEntries = topRes.ok ? topRes.value : null

  const [gitSummary, manifestSummary, layoutSummary] = await Promise.all([
    gitPromise,
    getManifestSummary(cwd, topEntries, deadlineAt),
    getTwoLevelLayout(cwd, topEntries, !topRes.ok && topRes.timedOut, deadlineAt),
  ])

  const header = `Workspace: ${cwd}`
  const assembled = [header, gitSummary, manifestSummary, layoutSummary].filter(Boolean).join('\n')

  let text = assembled
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    const suffix = '\n... [snapshot capped]'
    const suffixBytes = Buffer.byteLength(suffix, 'utf8')
    if (maxBytes > suffixBytes + 16) {
      const sliced = sliceUtf8Bytes(text, maxBytes - suffixBytes)
      const lastNl = sliced.lastIndexOf('\n')
      const clean = lastNl > 0 ? sliced.slice(0, lastNl) : sliced
      text = `${clean}${suffix}`
      if (Buffer.byteLength(text, 'utf8') > maxBytes) {
        text = sliceUtf8Bytes(text, maxBytes)
      }
    } else {
      text = sliceUtf8Bytes(text, maxBytes)
    }
  }

  return {
    text,
    contentHash: createHash('sha256').update(text, 'utf8').digest('hex'),
    byteLength: Buffer.byteLength(text, 'utf8'),
    durationMs: Math.round(performance.now() - start),
  }
}
