/**
 * Zero-Touch Scoped Git Credential Relay & Ephemeral SSH Socket Binding
 * ported from LoopForge `internal/runtime/run_git_credentials.go` & `internal/gitwork/http_credentials.go`.
 *
 * Security invariants:
 * 1. Plaintext tokens remain strictly in Daemon memory — NEVER in child `process.env`, `.gitconfig`, or helper script files.
 * 2. Exact protocol + host matching: ONLY `https` + exact authorized host (e.g. `github.com`) receives credentials;
 *    `http://` downgrade, lookalike domains (`github.com.evil.org`), and cross-host redirects/submodules are rejected.
 * 3. Relay server and optional SSH agent proxy socket are bound per execution lifetime and destroyed immediately on close.
 */
import { randomBytes } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, type Server } from 'node:http'
import { join } from 'node:path'

export interface GitHttpCredential {
  readonly host: string
  readonly username: string
  readonly token: string
  readonly expiresAtUnix?: number
}

export interface CredentialScopeCheck {
  readonly ok: boolean
  readonly normalizedHost?: string
  readonly credential?: GitHttpCredential
  readonly reason?: string
}

const INVALID_HOST_CHARS = /[/?#@\s\\]/

export function normalizeGitHttpsHost(rawHost: string): string | null {
  const trimmed = rawHost.trim().toLowerCase()
  if (!trimmed || INVALID_HOST_CHARS.test(trimmed)) return null
  const withoutDefaultPort = trimmed.endsWith(':443') ? trimmed.slice(0, -4) : trimmed
  if (!withoutDefaultPort || withoutDefaultPort.startsWith('.') || withoutDefaultPort.endsWith('.')) return null
  return withoutDefaultPort
}

/**
 * Validates a Git credential lookup (`protocol` + `host`) against the strictly scoped map of authorized HTTPS hosts.
 * Rejects plaintext HTTP downgrades, lookalike phishing hosts (`github.com.evil.org`), and unauthorized redirects.
 */
export function validateGitCredentialScope(
  protocol: string,
  host: string,
  authorized: ReadonlyMap<string, GitHttpCredential>,
): CredentialScopeCheck {
  const cleanProto = protocol.trim().toLowerCase()
  if (cleanProto !== 'https') {
    return { ok: false, reason: `Refused non-HTTPS protocol "${protocol || 'empty'}" (plaintext downgrade blocked)` }
  }
  const cleanHost = normalizeGitHttpsHost(host)
  if (!cleanHost) {
    return { ok: false, reason: `Malformed Git host "${host}"` }
  }
  const cred = authorized.get(cleanHost)
  if (!cred || !cred.token) {
    return { ok: false, normalizedHost: cleanHost, reason: `Host "${cleanHost}" is not in authorized Git scope` }
  }
  if (cred.expiresAtUnix && Math.floor(Date.now() / 1000) >= cred.expiresAtUnix) {
    return { ok: false, normalizedHost: cleanHost, reason: `Credential for "${cleanHost}" has expired` }
  }
  return { ok: true, normalizedHost: cleanHost, credential: cred }
}

/** Zero-secret Node helper script invoked by Git `GIT_ASKPASS` or `credential.helper`. */
const CREDENTIAL_CLIENT_MJS = `#!/usr/bin/env node
import { request } from 'node:http'

const relayUrl = process.env.SUPERAGENT_GIT_CRED_RELAY || ''
const promptArg = process.argv[2] || ''

function queryRelay(payload) {
  return new Promise((resolve) => {
    if (!relayUrl) return resolve(null)
    let u
    try { u = new URL(relayUrl) } catch { return resolve(null) }
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const req = request({
      hostname: u.hostname,
      port: u.port,
      path: u.pathname,
      method: 'POST',
      headers: { 'content-type': 'application/json', 'content-length': body.length },
      timeout: 3000,
    }, (res) => {
      const chunks = []
      res.on('data', c => chunks.push(c))
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null)
        try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))) } catch { resolve(null) }
      })
    })
    req.on('error', () => resolve(null))
    req.on('timeout', () => { req.destroy(); resolve(null) })
    req.end(body)
  })
}

async function main() {
  // Mode 1: GIT_ASKPASS prompt argument, e.g. "Username for 'https://github.com': "
  if (promptArg && promptArg !== 'get' && promptArg !== 'store' && promptArg !== 'erase') {
    const m = /(Username|Password)\\s+for\\s+['"]?(https?):\\/\\/(?:[^@/'"]+\\@)?([^/'":\\s]+(?::\\d+)?)/i.exec(promptArg)
    if (!m) process.exit(0)
    const kind = m[1].toLowerCase()
    const res = await queryRelay({ protocol: m[2], host: m[3] })
    if (!res || !res.ok) process.exit(0)
    process.stdout.write((kind === 'username' ? res.username : res.password) + '\\n')
    process.exit(0)
  }

  // Mode 2: git credential helper ("get" action reading key=value lines from stdin)
  if (promptArg && promptArg !== 'get') process.exit(0)
  let stdinText = ''
  process.stdin.setEncoding('utf8')
  for await (const chunk of process.stdin) {
    stdinText += chunk
    if (stdinText.includes('\\n\\n') || stdinText.includes('\\r\\n\\r\\n') || stdinText.length > 4096) break
  }
  let protocol = ''
  let host = ''
  for (const line of stdinText.split(/\\r?\\n/)) {
    if (!line.trim()) break
    const eq = line.indexOf('=')
    if (eq > 0) {
      const k = line.slice(0, eq).trim().toLowerCase()
      const v = line.slice(eq + 1).trim()
      if (k === 'protocol') protocol = v
      else if (k === 'host') host = v
    }
  }
  const res = await queryRelay({ protocol, host })
  if (res && res.ok && res.username && res.password) {
    process.stdout.write('username=' + res.username + '\\npassword=' + res.password + '\\n')
    if (res.passwordExpiryUtc) process.stdout.write('password_expiry_utc=' + res.passwordExpiryUtc + '\\n')
  }
}

main().catch(() => process.exit(0))
`

export interface ScopedCredentialSession {
  readonly env: Record<string, string>
  readonly relayEndpoint: string
  readonly authorizedHosts: readonly string[]
  readonly activeSecrets: readonly string[]
  close(): Promise<void>
}

export interface StartCredentialRelayOptions {
  stateDir: string
  credentials: readonly GitHttpCredential[]
  ephemeralSshAuthSock?: string
  cleanupSshSockOnClose?: boolean
}

/**
 * Starts a short-lived loopback-only Git credential relay and writes zero-secret `GIT_ASKPASS` / `credential.helper` wrappers.
 */
export async function startScopedGitCredentialRelay(
  options: StartCredentialRelayOptions,
): Promise<ScopedCredentialSession> {
  const authorized = new Map<string, GitHttpCredential>()
  const secrets: string[] = []

  for (const item of options.credentials) {
    const cleanHost = normalizeGitHttpsHost(item.host)
    const token = item.token.trim()
    if (!cleanHost || !token) continue
    authorized.set(cleanHost, {
      host: cleanHost,
      username: item.username.trim() || 'x-access-token',
      token,
      ...(item.expiresAtUnix ? { expiresAtUnix: item.expiresAtUnix } : {}),
    })
    secrets.push(token)
  }

  const helperDir = join(options.stateDir, 'git-relay')
  mkdirSync(helperDir, { recursive: true, mode: 0o700 })
  const clientMjsPath = join(helperDir, '_git-cred-client.mjs')
  writeFileSync(clientMjsPath, CREDENTIAL_CLIENT_MJS, { encoding: 'utf8', mode: 0o700 })

  let askpassPath: string
  if (process.platform === 'win32') {
    askpassPath = join(helperDir, 'git-askpass.cmd')
    const cmdText = `@echo off\r\n"${process.execPath}" "${clientMjsPath}" %*\r\n`
    writeFileSync(askpassPath, cmdText, { encoding: 'utf8', mode: 0o700 })
  } else {
    askpassPath = join(helperDir, 'git-askpass.sh')
    const shQuote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`
    const shText = `#!/bin/sh\nexec ${shQuote(process.execPath)} ${shQuote(clientMjsPath)} "$@"\n`
    writeFileSync(askpassPath, shText, { encoding: 'utf8', mode: 0o700 })
    try { chmodSync(askpassPath, 0o700) } catch { /* ignore */ }
  }

  const nonce = randomBytes(24).toString('hex')
  const routePath = `/internal/git-cred/${nonce}`
  let closed = false

  const server: Server = createServer((req, res) => {
    if (closed || req.method !== 'POST' || req.url !== routePath) {
      res.writeHead(404).end()
      return
    }
    const chunks: Buffer[] = []
    let bytes = 0
    req.on('data', (chunk: Buffer) => {
      bytes += chunk.length
      if (bytes <= 4096) chunks.push(chunk)
    })
    req.on('end', () => {
      if (bytes > 4096) {
        res.writeHead(400).end()
        return
      }
      let parsed: { protocol?: unknown; host?: unknown } = {}
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')) as typeof parsed
      } catch {
        res.writeHead(400).end()
        return
      }
      const check = validateGitCredentialScope(
        typeof parsed.protocol === 'string' ? parsed.protocol : '',
        typeof parsed.host === 'string' ? parsed.host : '',
        authorized,
      )
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      if (!check.ok || !check.credential) {
        res.end(JSON.stringify({ ok: false }))
        return
      }
      res.end(JSON.stringify({
        ok: true,
        username: check.credential.username,
        password: check.credential.token,
        ...(check.credential.expiresAtUnix ? { passwordExpiryUtc: check.credential.expiresAtUnix } : {}),
      }))
    })
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject)
      resolve()
    })
  })
  server.unref()

  const addr = server.address()
  const port = addr && typeof addr === 'object' ? addr.port : 0
  const relayEndpoint = `http://127.0.0.1:${port}${routePath}`
  const helperCmd = `"${process.execPath.replace(/\\/g, '/')}" "${clientMjsPath.replace(/\\/g, '/')}"`

  const env: Record<string, string> = {
    GIT_TERMINAL_PROMPT: '0',
    GIT_ASKPASS: askpassPath,
    SUPERAGENT_GIT_CRED_RELAY: relayEndpoint,
    SUPERAGENT_GIT_HOSTS: [...authorized.keys()].join(','),
    GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'credential.helper',
    GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: `!${helperCmd}`,
  }
  if (options.ephemeralSshAuthSock) {
    env.SSH_AUTH_SOCK = options.ephemeralSshAuthSock
  }

  return {
    env,
    relayEndpoint,
    authorizedHosts: [...authorized.keys()],
    activeSecrets: secrets,
    async close() {
      if (closed) return
      closed = true
      authorized.clear()
      await new Promise<void>(resolve => server.close(() => resolve()))
      if (options.cleanupSshSockOnClose && options.ephemeralSshAuthSock && existsSync(options.ephemeralSshAuthSock)) {
        try { rmSync(options.ephemeralSshAuthSock, { force: true }) } catch { /* ignore */ }
      }
    },
  }
}

/** Resolves per-speaker Git HTTPS credentials from host environment without exposing host env to child processes. */
export function resolveSpeakerGitCredentials(
  speakerTokenEnv?: string,
  defaultRepository?: string,
  hostEnv: Record<string, string | undefined> = process.env,
): GitHttpCredential[] {
  const token = (speakerTokenEnv ? hostEnv[speakerTokenEnv] : undefined)
    || hostEnv.SUPERAGENT_GIT_TOKEN
    || hostEnv.GH_TOKEN
    || hostEnv.GITHUB_TOKEN
    || ''
  const trimmed = token.trim()
  if (!trimmed) return []

  let host = 'github.com'
  if (defaultRepository && /^https?:\/\//i.test(defaultRepository)) {
    try {
      const u = new URL(defaultRepository)
      host = u.host
    } catch { /* keep github.com */ }
  }
  return [{ host, username: 'x-access-token', token: trimmed }]
}
