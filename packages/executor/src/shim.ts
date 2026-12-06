/** Cross-platform (Windows + POSIX) worker CLI shims and git environment isolation. */
import { lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { realpathSync } from 'node:fs'
import { delimiter, join, resolve } from 'node:path'
import { SetupError, WORKER_COMMANDS } from '@superagent/core'

const SH_MARKER = '# Written by universal-superagent on every start; edits are lost.'
const CMD_MARKER = 'REM Written by universal-superagent on every start; edits are lost.'

export const workerBin = (stateDir: string): string => join(stateDir, 'worker-bin')
export const workerGitConfig = (stateDir: string): string => join(stateDir, 'worker-gitconfig')

const shellQuote = (value: string): string => `'${value.replaceAll("'", "'\\''")}'`
const gitQuote = (value: string): string => `"${value.replace(/[\\"]/g, char => `\\${char}`)}"`

export const GIT_LOCATION: readonly string[] = [
  'GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX', 'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_NAMESPACE',
]

export function sameDirectory(a: string, b: string): boolean {
  const real = (p: string): string => { try { return realpathSync(p) } catch { return resolve(p) } }
  const ra = real(a), rb = real(b)
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb
}

export function withoutDirectory(pathValue: string, dir: string): string {
  return pathValue.split(delimiter).filter(entry => entry && !sameDirectory(entry, dir)).join(delimiter)
}

export function agentVariables(stateDir: string): Record<string, string | undefined> {
  return {
    GH_TOKEN: undefined,
    GITHUB_TOKEN: undefined,
    ...Object.fromEntries(GIT_LOCATION.map(name => [name, undefined])),
    GIT_CONFIG_GLOBAL: workerGitConfig(stateDir),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_COUNT: undefined,
    GIT_CONFIG_PARAMETERS: undefined,
    GIT_ASKPASS: '',
    SSH_ASKPASS: undefined,
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: undefined,
    GIT_COMMITTER_NAME: undefined,
    GIT_AUTHOR_EMAIL: undefined,
    GIT_COMMITTER_EMAIL: undefined,
  }
}

async function writtenByUs(file: string): Promise<boolean> {
  if (!(await lstat(file)).isFile()) return false
  const lines = (await readFile(file, 'utf8')).split(/\r?\n/, 3)
  return lines.some(line => line === SH_MARKER || line === CMD_MARKER)
}

async function writeOwned(file: string, text: string, mode = 0o644): Promise<void> {
  let foreign = false
  try { foreign = !(await writtenByUs(file)) } catch { /* does not exist */ }
  if (foreign) throw new SetupError('foreignFile', { file })
  const tmp = `${file}.${process.pid}.tmp`
  await writeFile(tmp, text, { mode })
  await rename(tmp, file)
}

export interface ShimOptions {
  stateDir: string
  blockedCommands?: readonly string[]
  cliOverrides?: Partial<Record<'gh' | 'lark-cli' | 'dsh', string>>
}

const HELPER_RUNNER = `${SH_MARKER}
import { spawnSync } from 'node:child_process'
import { delimiter } from 'node:path'
const [,, selfDir, blockedMsg, targetProgram, ...args] = process.argv
if (blockedMsg !== '-') {
  process.stderr.write(blockedMsg + '\\n')
  process.exit(1)
}
const cleanPath = (process.env.PATH || '')
  .split(delimiter)
  .filter(p => p && p.toLowerCase() !== selfDir.toLowerCase())
  .join(delimiter)
const res = spawnSync(targetProgram, args, {
  stdio: 'inherit',
  env: { ...process.env, PATH: cleanPath },
  shell: process.platform === 'win32' && !targetProgram.toLowerCase().endsWith('.exe'),
})
process.exit(res.status ?? 1)
`

export async function writeWorkerEnvironment(options: ShimOptions): Promise<string> {
  const { stateDir, blockedCommands = [], cliOverrides = {} } = options
  const dir = workerBin(stateDir)
  await mkdir(dir, { recursive: true })

  for (const name of await readdir(dir)) {
    const file = join(dir, name)
    if (!(await writtenByUs(file))) throw new SetupError('foreignFile', { file })
  }

  const kept = new Set<string>()
  const runnerPath = join(dir, '_shim-exec.mjs')
  await writeOwned(runnerPath, HELPER_RUNNER)
  kept.add('_shim-exec.mjs')

  const writeShim = async (name: string, targetProgram: string, blockedReason?: string) => {
    const msgArg = blockedReason ?? '-'
    if (process.platform === 'win32') {
      const cmdBody = [
        '@echo off',
        CMD_MARKER,
        `"${process.execPath}" "${runnerPath}" "${dir}" "${msgArg}" "${targetProgram}" %*`,
      ].join('\r\n') + '\r\n'
      const ps1Body = [
        SH_MARKER,
        `& "${process.execPath}" "${runnerPath}" "${dir}" "${msgArg}" "${targetProgram}" @args`,
        'exit $LASTEXITCODE',
      ].join('\r\n') + '\r\n'
      await writeOwned(join(dir, `${name}.cmd`), cmdBody, 0o755)
      await writeOwned(join(dir, `${name}.ps1`), ps1Body, 0o755)
      kept.add(`${name}.cmd`)
      kept.add(`${name}.ps1`)
    } else {
      const shBody = [
        '#!/bin/sh',
        SH_MARKER,
        `exec ${shellQuote(process.execPath)} ${shellQuote(runnerPath)} ${shellQuote(dir)} ${shellQuote(msgArg)} ${shellQuote(targetProgram)} "$@"`,
      ].join('\n') + '\n'
      await writeOwned(join(dir, name), shBody, 0o755)
      kept.add(name)
    }
  }

  await writeShim('gh', cliOverrides.gh || 'gh')
  await writeShim('lark-cli', cliOverrides['lark-cli'] || 'lark-cli')
  await writeShim('dsh', cliOverrides.dsh || 'dsh')

  for (const blocked of blockedCommands) {
    if (WORKER_COMMANDS.includes(blocked)) continue
    await writeShim(blocked, blocked, `${blocked} is blocked by universal-superagent policy`)
  }

  for (const existing of await readdir(dir)) {
    if (!kept.has(existing)) {
      await unlink(join(dir, existing))
    }
  }

  const gitConfig = [
    SH_MARKER,
    '[credential "https://github.com"]',
    `\thelper = !${gitQuote(cliOverrides.gh || 'gh')} auth git-credential`,
  ].join('\n') + '\n'
  await writeOwned(workerGitConfig(stateDir), gitConfig)

  return dir
}
