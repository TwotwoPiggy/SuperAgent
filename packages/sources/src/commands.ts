/** Cross-platform subprocess runner for gh, lark-cli, git, and local workspace probes. */
import { execFile } from 'node:child_process'
import { basename } from 'node:path'
import { promisify } from 'node:util'
import type { z } from 'zod'

const exec = promisify(execFile)
const TIMEOUT_MS = 90_000

export class CliError extends Error {
  constructor(message: string, readonly code?: number, readonly exitCode?: number) { super(message) }
}

export function commandError(error: unknown, program = 'command'): Error {
  if (error instanceof Error && error.name === 'AbortError') return error
  const exitCode = error && typeof error === 'object' && 'code' in error && typeof error.code === 'number' ? error.code : undefined
  if (error && typeof error === 'object' && 'stderr' in error && typeof error.stderr === 'string') {
    const stderr = error.stderr.trim()
    let parsed: { error?: { code?: number; message?: string } } | undefined
    const jsonStart = stderr.indexOf('{')
    if (jsonStart >= 0) {
      try { parsed = JSON.parse(stderr.slice(jsonStart)) as typeof parsed } catch { /* ignore */ }
    }
    const code = parsed?.error?.code
    if (parsed?.error?.message) return new CliError(`${parsed.error.message}${code ? ` (${code})` : ''}`, code, exitCode)
    if (stderr) return new CliError(stderr.slice(0, 2000), Number(/\bHTTP (\d{3})\b/.exec(stderr)?.[1]) || undefined, exitCode)
  }
  const errCode = (error as { code?: unknown } | undefined)?.code
  if (errCode === 'ENOENT') return new CliError(`${basename(program)} was not found in PATH`, undefined, exitCode)
  return new CliError(`${basename(program)} failed (${String(errCode ?? 'unknown')})`, undefined, exitCode)
}

export interface DeploymentAccounts {
  repository?: string
  github?: { cli: string; login: string; name?: string; email?: string }
  feishu?: { cli: string; appId?: string; botId?: string; name?: string }
}

export class Commands {
  constructor(
    private readonly resolved: () => DeploymentAccounts,
    private readonly environment: Record<string, string | undefined> = {},
    private readonly signal: AbortSignal = new AbortController().signal,
  ) {}

  get deployment(): DeploymentAccounts { return this.resolved() }
  withSignal(signal?: AbortSignal): Commands {
    return signal ? new Commands(this.resolved, this.environment, AbortSignal.any([this.signal, signal])) : this
  }

  async run(program: string, args: string[], cwd?: string): Promise<string> {
    const cleanEnv: Record<string, string> = {}
    for (const [k, v] of Object.entries({ ...process.env, ...this.environment })) {
      if (v !== undefined) cleanEnv[k] = v
    }
    cleanEnv.GH_PROMPT_DISABLED = '1'
    cleanEnv.LARKSUITE_CLI_NO_UPDATE_NOTIFIER = '1'
    cleanEnv.LARKSUITE_CLI_NO_SKILLS_NOTIFIER = '1'
    try {
      const { stdout } = await exec(program, args, {
        cwd,
        signal: this.signal,
        timeout: TIMEOUT_MS,
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        env: cleanEnv,
      })
      return stdout
    } catch (error) {
      throw commandError(error, program)
    }
  }

  async ghJson<T>(args: string[]): Promise<T> {
    const cli = this.deployment.github?.cli || 'gh'
    return JSON.parse(await this.run(cli, args)) as T
  }

  async ghApi<T>(schema: z.ZodType<T> | undefined, path: string, args: string[] = []): Promise<T> {
    const cli = this.deployment.github?.cli || 'gh'
    const repo = this.deployment.repository
    const resolvedPath = path.startsWith('repos/') || path.startsWith('/') || !repo ? path : `repos/${repo}/${path}`
    const raw = await this.run(cli, ['api', resolvedPath, ...args])
    const parsed = JSON.parse(raw) as unknown
    return schema ? schema.parse(parsed) : parsed as T
  }

  async larkJson<T>(args: string[]): Promise<T> {
    const cli = this.deployment.feishu?.cli || 'lark-cli'
    return JSON.parse(await this.run(cli, args)) as T
  }
}
