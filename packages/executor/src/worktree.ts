/** Isolated ticket worktree and execution environment provisioning. */
import { execFile } from 'node:child_process'
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { promisify } from 'node:util'
import { z } from 'zod'
import { scrubChildEnvironment, type Settings, type Ticket } from '@superagent/core'
import { agentVariables, workerBin } from './shim.js'

const exec = promisify(execFile)

export const WorktreeNameSchema = z.string()
  .max(32)
  .regex(/^[a-z]+(?:-[a-z0-9]+){0,3}$/, 'Use 1-4 short English words in lowercase kebab-case, at most 32 characters')

export function executionRoot(settings: Pick<Settings, 'executor'>, stateDir: string): string {
  return settings.executor.directory || join(stateDir, 'work')
}

export function ticketWorktreeName(requestedName: string | undefined, ticketId: string): string {
  const safeBase = requestedName && WorktreeNameSchema.safeParse(requestedName).success ? requestedName : 'ticket'
  return `${safeBase}-${ticketId.slice(0, 12)}`
}

export function ticketEnvVariables(ticket: Ticket, stateDir: string, settings: Settings): Record<string, string | undefined> {
  const binDir = workerBin(stateDir)
  const basePath = process.env.PATH || ''
  const pathVal = basePath.includes(binDir) ? basePath : `${binDir}${delimiter}${basePath}`
  return {
    ...agentVariables(stateDir),
    PATH: pathVal,
    SUPERAGENT_TICKET_ID: ticket.id,
    SUPERAGENT_NAME: ticket.execution?.name ?? '',
    SUPERAGENT_DIRECTORY: ticket.execution?.directory ?? '',
    SUPERAGENT_WORKSPACE: ticket.execution?.workspaceDir ?? '',
    SUPERAGENT_WORKSPACE_DIR: ticket.execution?.workspaceDir ?? '',
    SUPERAGENT_BRANCH_PREFIX: settings.executor.worktreePrefix,
  }
}

const UNTRACKED_CUSTOMIZATION_FILES = [
  '.mcp.json',
  '.vscode/mcp.json',
  'CLAUDE.local.md',
  '.superagent/customizations.json',
  '.superagent/hooks.json',
  '.agents/hooks.json',
  '.agent/hooks.json',
  '.claude/settings.json',
  '.claude/settings.local.json',
] as const
const UNTRACKED_CUSTOMIZATION_DIRS = ['.superagent', '.agents', '.agent', '.qoder/rules', '.cursor/rules', '.claude/skills'] as const
const SKIP_SUPERAGENT_SUBDIRS = new Set(['state', 'work', 'logs', 'context', 'job-logs', 'transcripts', 'cache'])

function resolveRealSafeLocal(p: string): string {
  try {
    return realpathSync.native ? realpathSync.native(p) : realpathSync(p)
  } catch {
    return resolve(p)
  }
}

function isContainedInBase(baseDir: string, candidatePath: string): boolean {
  const realBase = resolveRealSafeLocal(resolve(baseDir))
  const realCand = resolveRealSafeLocal(resolve(candidatePath))
  const normBase = process.platform === 'win32' ? realBase.toLowerCase() : realBase
  const normCand = process.platform === 'win32' ? realCand.toLowerCase() : realCand
  const rel = relative(normBase, normCand)
  return !rel.startsWith('..') && !isAbsolute(rel)
}

function copyMissingRelativeFile(baseDir: string, targetDir: string, relPosix: string, copied: string[]): void {
  const src = join(baseDir, relPosix)
  const dst = join(targetDir, relPosix)
  if (!existsSync(src) || existsSync(dst)) return
  try {
    const st = lstatSync(src)
    if (st.isSymbolicLink() && !isContainedInBase(baseDir, src)) return
    if (!st.isFile() && !st.isSymbolicLink()) return
    if (!isContainedInBase(baseDir, src)) return
  } catch {
    return
  }
  mkdirSync(dirname(dst), { recursive: true })
  copyFileSync(src, dst)
  copied.push(relPosix)
}

function copyMissingDirFiles(baseDir: string, targetDir: string, relDirPosix: string, copied: string[]): void {
  const srcRoot = join(baseDir, relDirPosix)
  if (!existsSync(srcRoot)) return
  try {
    const rootSt = lstatSync(srcRoot)
    if (rootSt.isSymbolicLink() && !isContainedInBase(baseDir, srcRoot)) return
  } catch {
    return
  }

  const walk = (curRel: string) => {
    const absCur = join(baseDir, curRel)
    if (!isContainedInBase(baseDir, absCur)) return
    let entries
    try { entries = readdirSync(absCur, { withFileTypes: true }) } catch { return }
    for (const entry of entries) {
      if (curRel === '.superagent' && entry.isDirectory() && SKIP_SUPERAGENT_SUBDIRS.has(entry.name)) {
        continue
      }
      const nextRel = `${curRel}/${entry.name}`
      const absNext = join(baseDir, nextRel)
      if (entry.isSymbolicLink() && !isContainedInBase(baseDir, absNext)) {
        continue
      }
      if (entry.isDirectory()) {
        walk(nextRel)
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        copyMissingRelativeFile(baseDir, targetDir, nextRel, copied)
      }
    }
  }
  walk(relDirPosix)
}

/**
 * Copies untracked local customization files (`.mcp.json`, `.vscode/mcp.json`, `.superagent/`, `.agents/`, etc.)
 * from `baseRepoDir` into an isolated worktree when absent there, and registers non-gitignored copies in Git `info/exclude`.
 */
export async function syncUntrackedProjectCustomizations(baseRepoDir: string, worktreeDir: string): Promise<string[]> {
  const absBase = resolve(baseRepoDir)
  const absWork = resolve(worktreeDir)
  const samePath = process.platform === 'win32'
    ? absBase.toLowerCase() === absWork.toLowerCase()
    : absBase === absWork
  if (samePath || !existsSync(absBase) || !existsSync(absWork)) return []

  const copied: string[] = []
  for (const relFile of UNTRACKED_CUSTOMIZATION_FILES) {
    copyMissingRelativeFile(absBase, absWork, relFile, copied)
  }
  for (const relDir of UNTRACKED_CUSTOMIZATION_DIRS) {
    copyMissingDirFiles(absBase, absWork, relDir, copied)
  }
  if (!copied.length) return []

  if (existsSync(join(absWork, '.git'))) {
    try {
      const toExclude: string[] = []
      for (const rel of copied) {
        try {
          await exec('git', ['check-ignore', '-q', rel], { cwd: absWork, windowsHide: true })
        } catch {
          toExclude.push(rel)
        }
      }
      if (toExclude.length) {
        const { stdout } = await exec('git', ['rev-parse', '--git-path', 'info/exclude'], { cwd: absWork, windowsHide: true })
        const excludePath = resolve(absWork, stdout.trim())
        mkdirSync(dirname(excludePath), { recursive: true })
        const existing = existsSync(excludePath) ? readFileSync(excludePath, 'utf8') : ''
        const existingLines = new Set(existing.split(/\r?\n/).map(l => l.trim()).filter(Boolean))
        const missing = toExclude.filter(p => !existingLines.has(p))
        if (missing.length) {
          const prefix = existing && !existing.endsWith('\n') ? '\n' : ''
          const header = existing.includes('# superagent synced customizations') ? '' : '# superagent synced customizations\n'
          writeFileSync(excludePath, `${existing}${prefix}${header}${missing.join('\n')}\n`, 'utf8')
        }
      }
    } catch { /* non-fatal if not a standard git repo */ }
  }

  return copied
}

export async function prepareTicketWorkspace(
  ticket: Ticket,
  settings: Settings,
  stateDir: string,
  baseRepoDir?: string,
): Promise<string> {
  const dir = ticket.execution?.directory || join(executionRoot(settings, stateDir), ticketWorktreeName(undefined, ticket.id))
  if (existsSync(dir)) {
    if (baseRepoDir) await syncUntrackedProjectCustomizations(baseRepoDir, dir)
    return dir
  }

  const prepareCmd = settings.executor.prepare.trim()
  if (prepareCmd) {
    await mkdir(executionRoot(settings, stateDir), { recursive: true })
    const cleanEnv = scrubChildEnvironment(process.env, ticketEnvVariables(ticket, stateDir, settings))
    const shell = process.platform === 'win32' ? 'cmd.exe' : '/bin/sh'
    const args = process.platform === 'win32' ? ['/d', '/s', '/c', prepareCmd] : ['-c', prepareCmd]
    await exec(shell, args, { cwd: baseRepoDir && existsSync(baseRepoDir) ? baseRepoDir : stateDir, env: cleanEnv, timeout: 10 * 60_000, windowsHide: true })
    if (!existsSync(dir)) await mkdir(dir, { recursive: true })
    if (baseRepoDir) await syncUntrackedProjectCustomizations(baseRepoDir, dir)
    return dir
  }

  if (baseRepoDir && existsSync(join(baseRepoDir, '.git'))) {
    await mkdir(executionRoot(settings, stateDir), { recursive: true })
    const branch = `${settings.executor.worktreePrefix}${ticket.execution?.name ?? ticket.id.slice(0, 12)}`
    try {
      await exec('git', ['worktree', 'add', '-b', branch, dir], { cwd: baseRepoDir, windowsHide: true })
      await syncUntrackedProjectCustomizations(baseRepoDir, dir)
      return dir
    } catch {
      /* fallback to dedicated directory if branch exists or repo has no commits */
    }
  }

  await mkdir(dir, { recursive: true })
  if (baseRepoDir) await syncUntrackedProjectCustomizations(baseRepoDir, dir)
  return dir
}
