/** Secret redaction, URL userinfo masking, structured argument scrubbing, and child-process environment isolation. */

const NON_SECRET_TOKEN_FIELD_RE = /^(?:max[-_]?tokens|prompt[-_]?tokens|completion[-_]?tokens|total[-_]?tokens|cached[-_]?tokens|reasoning[-_]?tokens|input[-_]?tokens|output[-_]?tokens|page[-_]?token|next[-_]?page[-_]?token|cursor[-_]?token|sync[-_]?token)$/i

const SECRET_FIELD_RE = /(?:token|secret|password|passwd|pwd|api[-_]?key|access[-_]?key|private[-_]?key|client[-_]?secret|authorization|cookie|set-cookie|credential|session[-_]?key|webhook[-_]?url)/i

const URL_USERINFO_RE = /\b(https?|git|ssh|git\+ssh|ssh\+git):\/\/([^\s/@"'`<>]+)@/gi

const TOKEN_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g,
  /\b(?:gh[pousr]_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
  /\bglpat-[A-Za-z0-9_-]{16,}\b/g,
  /\bsk-(?:proj-|ant-[a-z0-9-]+-)?[A-Za-z0-9_-]{16,}\b/g,
  /\b(?:xox[baprs]-[A-Za-z0-9-]{16,}|AKIA[0-9A-Z]{16})\b/g,
]

const AUTH_HEADER_RE = /(\b(?:Authorization|Proxy-Authorization)\s*:\s*(?:Bearer|Basic|Token)\s+)[^\s"'`,;]+/gi
const CLI_SECRET_FLAG_RE = /(--(?:token|password|passwd|api-key|apikey|secret|client-secret|auth-token)(?:=|\s+))(?:'[^']*'|"[^"]*"|\S+)/gi

/** Exact environment variable names and prefixes stripped before spawning any Worker/Job child process. */
export const BLOCKED_CHILD_ENV_EXACT: ReadonlySet<string> = new Set([
  'SUPERAGENT_LLM_API_KEY',
  'SUPERAGENT_LLM_BASE_URL',
  'SUPERAGENT_BYOM_TOKEN',
  'SYSTEMONE_API_KEY',
  'SYSTEMONE_ENDPOINT',
  'SYSTEMONE_MODEL',
  'TOKENPLAN_API_KEY',
  'DEEPSEEK_API_KEY',
  'DEEPSEEK_BASE_URL',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'CODEX_API_KEY',
  'CODEX_HOME',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  'CODEBUDDY_API_KEY',
  'CODEBUDDY_BASE_URL',
  'AGENTFLOW_GIT_TOKEN',
  'AGENTFLOW_PROJECT_CREDENTIAL_KEY',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GH_ENTERPRISE_TOKEN',
  'GITHUB_ENTERPRISE_TOKEN',
  'GITLAB_TOKEN',
  'GLAB_TOKEN',
  'TEA_TOKEN',
  'CNB_TOKEN',
  'FEISHU_APP_SECRET',
  'LARK_APP_SECRET',
  'DINGTALK_CLIENT_SECRET',
  'WECOM_SECRET',
  'GIT_CONFIG_COUNT',
  'GIT_CONFIG_PARAMETERS',
  'GIT_ASKPASS',
  'SSH_ASKPASS',
  'SSH_AUTH_SOCK',
  'GIT_SSH',
  'GIT_SSH_COMMAND',
  'GIT_SSH_VARIANT',
])

export const BLOCKED_CHILD_ENV_PREFIXES: readonly string[] = [
  'CLAUDE_CODE_USE_',
  'GIT_CONFIG_KEY_',
  'GIT_CONFIG_VALUE_',
  'AGENTFLOW_GIT_HTTP_',
]

export function isSensitiveFieldName(fieldName: string): boolean {
  const trimmed = fieldName.trim()
  if (!trimmed || NON_SECRET_TOKEN_FIELD_RE.test(trimmed)) return false
  return SECRET_FIELD_RE.test(trimmed)
}

/** Masks credentials embedded in HTTP(S)/Git/SSH URLs while preserving passwordless SSH usernames (e.g. ssh://git@github.com). */
export function redactUrlUserinfo(text: string): string {
  if (!text) return text
  return text.replace(URL_USERINFO_RE, (match, schemeRaw: string, userinfo: string) => {
    const scheme = schemeRaw.toLowerCase()
    if (scheme.startsWith('ssh') || scheme.endsWith('+ssh')) {
      const colon = userinfo.indexOf(':')
      if (colon >= 0) {
        return `${schemeRaw}://${userinfo.slice(0, colon)}:***@`
      }
      return match
    }
    return `${schemeRaw}://***@`
  })
}

/** Collects active host secret values from process.env so accidental prints in stdout/stderr/logs are scrubbed. */
export function collectHostEnvSecrets(env: Record<string, string | undefined> = process.env): string[] {
  const out = new Set<string>()
  for (const [key, raw] of Object.entries(env)) {
    const val = raw?.trim()
    if (!val || val.length < 6) continue
    if (BLOCKED_CHILD_ENV_EXACT.has(key.toUpperCase()) && !key.toUpperCase().endsWith('_URL') && !key.toUpperCase().endsWith('_DIR') && !key.toUpperCase().endsWith('_HOME') && !key.toUpperCase().endsWith('_SOCK')) {
      out.add(val)
      continue
    }
    if (isSensitiveFieldName(key) && !/^https?:\/\//i.test(val)) {
      out.add(val)
    }
  }
  return [...out]
}

function expandSecretVariants(secret: string): string[] {
  const trimmed = secret.trim()
  if (trimmed.length < 6) return []
  const variants = new Set<string>([trimmed])
  try {
    variants.add(encodeURIComponent(trimmed))
  } catch { /* ignore */ }
  for (const user of ['private', 'oauth2', 'x-access-token', 'git']) {
    const b64 = Buffer.from(`${user}:${trimmed}`, 'utf8').toString('base64').replace(/=+$/, '')
    if (b64.length >= 12) variants.add(b64)
  }
  return [...variants]
}

/** Scrubs URL userinfo, known secret values (including URL-encoded and Basic-auth base64 variants), and common token formats. */
export function redactText(text: string, knownSecrets: readonly string[] = []): string {
  if (!text) return text
  let out = redactUrlUserinfo(text)

  for (const secret of knownSecrets) {
    for (const candidate of expandSecretVariants(secret)) {
      if (out.includes(candidate)) {
        out = out.split(candidate).join('[REDACTED]')
      }
    }
  }

  out = out.replace(AUTH_HEADER_RE, '$1[REDACTED]')
  out = out.replace(CLI_SECRET_FLAG_RE, '$1[REDACTED]')
  for (const pattern of TOKEN_PATTERNS) {
    out = out.replace(pattern, '[REDACTED]')
  }
  return out
}

/** Deep-copies structured tool arguments, masking secret-shaped fields and token patterns while preserving non-secret execution args. */
export function redactStructuredArgs<T>(
  value: T,
  knownSecrets: readonly string[] = [],
): { redacted: T; hiddenPaths: string[] } {
  const hiddenPaths: string[] = []

  const visit = (node: unknown, path: string): unknown => {
    if (node === null || node === undefined) return node
    if (typeof node === 'string') {
      const scrubbed = redactText(node, knownSecrets)
      if (scrubbed !== node) hiddenPaths.push(path || '$')
      return scrubbed
    }
    if (typeof node !== 'object') return node
    if (Array.isArray(node)) {
      return node.map((item, idx) => visit(item, `${path}[${idx}]`))
    }
    const out: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      const nextPath = path ? `${path}.${k}` : k
      if (v !== undefined && v !== null && v !== '' && isSensitiveFieldName(k)) {
        hiddenPaths.push(nextPath)
        out[k] = '[REDACTED]'
      } else {
        out[k] = visit(v, nextPath)
      }
    }
    return out
  }

  return {
    redacted: visit(value, '') as T,
    hiddenPaths,
  }
}

function isBlockedEnvKey(key: string, allowSet: ReadonlySet<string>): boolean {
  const upper = key.toUpperCase()
  if (allowSet.has(upper)) return false
  if (BLOCKED_CHILD_ENV_EXACT.has(upper)) return true
  return BLOCKED_CHILD_ENV_PREFIXES.some(prefix => upper.startsWith(prefix))
}

/**
 * Builds a sanitized child-process environment by stripping host LLM/platform/Git/SSH secrets
 * before applying explicit worker overlays, and enforcing non-interactive Git prompts.
 */
export function scrubChildEnvironment(
  baseEnv: Record<string, string | undefined> = process.env,
  overlays: Record<string, string | undefined> = {},
  allowKeys: readonly string[] = [],
): Record<string, string> {
  const allowSet = new Set(allowKeys.map(k => k.toUpperCase()))
  const clean: Record<string, string> = {}

  for (const [key, val] of Object.entries(baseEnv)) {
    if (val === undefined) continue
    if (isBlockedEnvKey(key, allowSet)) continue
    clean[key] = val
  }

  for (const [key, val] of Object.entries(overlays)) {
    if (val === undefined) {
      // Case-insensitive delete on Windows where PATH/Path or GH_TOKEN may vary in case
      for (const existing of Object.keys(clean)) {
        if (existing === key || (process.platform === 'win32' && existing.toUpperCase() === key.toUpperCase())) {
          delete clean[existing]
        }
      }
    } else {
      clean[key] = val
    }
  }

  if (clean.GIT_TERMINAL_PROMPT === undefined) {
    clean.GIT_TERMINAL_PROMPT = '0'
  }
  return clean
}
