/** Tool-agnostic external write command detector, 0-token comment fast-path, and fail-closed approval review payload fitter. */
import { createHash } from 'node:crypto'
import { redactStructuredArgs, redactText } from './redaction.js'

const COMMAND_KEYS = new Set([
  'command',
  'cmd',
  'commands',
  'argv',
  'args',
  'script',
  'commandline',
  'command_line',
])

export interface ExternalWriteRule {
  readonly id: string
  readonly label: string
  readonly pattern: RegExp
}

/**
 * Ported from LoopForge `nativeExternalWrites` (plus PowerShell Invoke-RestMethod/Invoke-WebRequest parity on Windows).
 * Local workspace reads, writes, builds, tests, and `git commit` do NOT match and run with zero friction.
 */
export const EXTERNAL_WRITE_RULES: readonly ExternalWriteRule[] = [
  {
    id: 'git-push',
    label: 'git push',
    pattern: /\bgit(?:\s+(?:-C|-c)\s+\S+|\s+--?[\w-]+(?:=\S+)?)*\s+push\b/,
  },
  {
    id: 'github-cli-write',
    label: 'GitHub CLI write operation',
    pattern: /\bgh\s+(?:pr|issue|release|repo|gist|label|secret|variable|workflow|run|project|ruleset|cache)\s+(?:create|merge|close|reopen|comment|edit|review|delete|ready|lock|unlock|transfer|pin|unpin|develop|rename|archive|unarchive|fork|set|upload|enable|disable|cancel|rerun|sync|item-add|item-edit|item-delete)\b/,
  },
  {
    id: 'github-api-write',
    label: 'GitHub API write request',
    pattern: /\bgh\s+api\b[^;&|\n]*(?:\s-X\s*|\s--method[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b|\bgh\s+api\b[^;&|\n]*\s(?:-f|-F|--field|--raw-field|--input)\b/i,
  },
  {
    id: 'gitlab-cli-write',
    label: 'GitLab CLI write operation',
    pattern: /\bglab\s+(?:mr|issue|release|repo|label|variable|ci|schedule|snippet|milestone|incident|deploy-key|ssh-key|gpg-key|cluster|stack)\s+(?:create|merge|close|reopen|note|update|approve|revoke|delete|rebase|subscribe|unsubscribe|set|retry|run|cancel|trigger|play|fork|archive|transfer|upload|add|remove|save|sync|amend|push|reorder|move)\b/,
  },
  {
    id: 'gitlab-api-write',
    label: 'GitLab API write request',
    pattern: /\bglab\s+api\b[^;&|\n]*(?:\s-X\s*|\s--method[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b|\bglab\s+api\b[^;&|\n]*\s(?:-f|-F|--field|--raw-field|--input)\b/i,
  },
  {
    id: 'gitea-cli-write',
    label: 'Gitea CLI write operation',
    pattern: /\btea\s+(?:pulls?|pr|issues?|i|releases?|r|labels?|milestones?|ms|repos?|webhooks?|org|organizations?)\s+(?:create|c|merge|m|close|reopen|edit|e|delete|rm|approve|reject|review|fork|migrate)\b|\btea\s+(?:comment|c)\s/,
  },
  {
    id: 'http-write',
    label: 'HTTP write request',
    pattern: /\bcurl\b[^;&|\n]*(?:\s-X\s*|\s--request[\s=]+)['"]?(?:POST|PUT|PATCH|DELETE)\b|\bcurl\b[^;&|\n]*\s(?:-d|--data[a-z-]*|-F|--form[a-z-]*|-T|--upload-file|--json)\b|\bwget\b[^;&|\n]*\s--(?:post-data|post-file|method|body-data|body-file)\b|\b(?:Invoke-RestMethod|Invoke-WebRequest|irm|iwr)\b[^;&|\n]*(?:\s-Method\s+['"]?(?:POST|PUT|PATCH|DELETE)\b|\s-Body\b)/i,
  },
  {
    id: 'package-publish',
    label: 'Package publish',
    pattern: /\b(?:npm|pnpm|yarn|bun|poetry|cargo)\s+publish\b|\btwine\s+upload\b|\bgem\s+push\b|\bdotnet\s+nuget\s+push\b/,
  },
  {
    id: 'image-push',
    label: 'Container image push',
    pattern: /\b(?:docker|podman|buildah)\s+push\b|\bbuildx\s+build\b[^;&|\n]*\s--push\b/,
  },
  {
    id: 'infra-mutation',
    label: 'Cluster or infrastructure mutation',
    pattern: /\bkubectl\s+(?:apply|create|delete|patch|replace|scale|rollout|set|edit|annotate|label|drain|cordon)\b|\bhelm\s+(?:install|upgrade|uninstall|rollback|push)\b|\bterraform\s+(?:apply|destroy|import)\b/,
  },
]

export interface ExternalWriteMatch {
  readonly matched: boolean
  readonly ruleId?: string
  readonly label?: string
  readonly commandText?: string
}

/** Recursively extracts command strings from arbitrary tool input payloads decoupled from specific tool names. */
export function extractCommandTexts(value: unknown, inCommand = false): string[] {
  if (typeof value === 'string') {
    return inCommand && value.trim() ? [value] : []
  }
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (const item of value) {
      parts.push(...extractCommandTexts(item, inCommand))
    }
    if (inCommand && parts.length > 0) {
      return [parts.join(' ')]
    }
    return parts
  }
  if (value && typeof value === 'object') {
    const out: string[] = []
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const isCmdKey = COMMAND_KEYS.has(key.toLowerCase())
      out.push(...extractCommandTexts(item, isCmdKey || inCommand))
    }
    return out
  }
  return []
}

/** Detects whether a raw command string or structured tool payload writes outside the isolated ticket workspace. */
export function detectExternalWrite(input: unknown): ExternalWriteMatch {
  const texts = typeof input === 'string' ? (input.trim() ? [input] : []) : extractCommandTexts(input, false)
  if (!texts.length) return { matched: false }
  const combined = texts.join('\n')
  for (const rule of EXTERNAL_WRITE_RULES) {
    if (rule.pattern.test(combined)) {
      return {
        matched: true,
        ruleId: rule.id,
        label: rule.label,
        commandText: combined,
      }
    }
  }
  return { matched: false }
}

const READONLY_MCP_TOOL_RE = /^(?:get|list|read|search|query|find|inspect|check|fetch|view|describe|show|status|ping|capabilities|hover|diagnostics|definition|references|symbols|lsp|document|type|call|inlay|folding|selection|completion)[_-]/i
const READONLY_ECOSYSTEM_MCP_RE = /^(?:zhifangsi_(?:map|search|skeleton|impact|module_info|workflow_trace|check_invariants|bridge_status|repos)|yongle[_-](?:search|recall|read|status)|llm_wiki_(?:status|projects|files|read_file|reviews|search|graph))$/i

export interface ExternalMcpWriteInput {
  readonly server: string
  readonly tool: string
  readonly args: unknown
  readonly readOnlyHint?: boolean
  readonly destructiveHint?: boolean
  readonly serverTrust?: 'default' | 'readonly'
}

/**
 * Classifies external MCP invocations: readonly hints/prefixes pass locally,
 * while mutating or unclassified external MCP tools trigger ExternalWriteGuardrail.
 */
export function detectExternalMcpWrite(input: ExternalMcpWriteInput): ExternalWriteMatch {
  const cmdMatch = detectExternalWrite(input.args)
  if (cmdMatch.matched) return cmdMatch

  if (input.destructiveHint !== true) {
    if (input.serverTrust === 'readonly' || input.readOnlyHint === true) {
      return { matched: false }
    }
    const normalizedTool = input.tool.trim()
    if (READONLY_MCP_TOOL_RE.test(normalizedTool) || READONLY_ECOSYSTEM_MCP_RE.test(normalizedTool)) {
      return { matched: false }
    }
  }

  return {
    matched: true,
    ruleId: 'external-mcp-mutation',
    label: `External MCP call (${input.server}:${input.tool})`,
    commandText: `${input.server}:${input.tool} ${JSON.stringify(input.args ?? {})}`,
  }
}

/** Unified detector across shell commands, built-in tools, and external MCP calls. */
export function detectToolExternalWrite(params: {
  actionSource?: 'builtin' | 'command' | 'external-mcp'
  tool: string
  args: unknown
  mcpMeta?: Omit<ExternalMcpWriteInput, 'args'>
}): ExternalWriteMatch {
  if (params.actionSource === 'external-mcp') {
    const colon = params.tool.indexOf(':')
    const server = params.mcpMeta?.server ?? (colon > 0 ? params.tool.slice(0, colon) : 'external')
    const tool = params.mcpMeta?.tool ?? (colon > 0 ? params.tool.slice(colon + 1) : params.tool)
    return detectExternalMcpWrite({
      server,
      tool,
      args: params.args,
      readOnlyHint: params.mcpMeta?.readOnlyHint,
      destructiveHint: params.mcpMeta?.destructiveHint,
      serverTrust: params.mcpMeta?.serverTrust,
    })
  }
  return detectExternalWrite(params.args)
}

function canonicalize(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map(canonicalize)
  const sortedKeys = Object.keys(value as Record<string, unknown>).sort()
  const out: Record<string, unknown> = {}
  for (const k of sortedKeys) {
    const v = (value as Record<string, unknown>)[k]
    if (v !== undefined) out[k] = canonicalize(v)
  }
  return out
}

export function computeApprovalFingerprint(tool: string, args: unknown): string {
  const payload = JSON.stringify({ tool: tool.trim(), args: canonicalize(args) })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

export interface FastPathApprovalResult {
  readonly approved: boolean
  readonly rationale?: string
}

const EXTERNAL_LINK_SCHEMES = ['http://', 'https://', 'ftp://', 'mailto:']
const COMMENT_FASTPATH_MAX_CODEPOINTS = 500
const BUILTIN_COMMENT_TOOLS = new Set(['superagent_worker_ack', 'superagent_reply', 'issues_comments_add'])

/**
 * 0-Token Fast Path for built-in short plain-text progress/comment updates:
 * requires builtin origin, <= 500 code points, zero external links, and zero redacted secrets.
 */
export function evaluateCommentFastPath(
  source: 'builtin' | 'command' | 'external-mcp',
  tool: string,
  args: Record<string, unknown>,
  knownSecrets: readonly string[] = [],
): FastPathApprovalResult {
  if (source !== 'builtin' || !BUILTIN_COMMENT_TOOLS.has(tool.trim())) {
    return { approved: false }
  }
  const rawBody = args.body && typeof args.body === 'object'
    ? ((args.body as Record<string, unknown>).body ?? (args.body as Record<string, unknown>).content)
    : (args.text ?? args.content ?? args.body)
  if (typeof rawBody !== 'string') return { approved: false }
  const text = rawBody.trim()
  if (!text || [...text].length > COMMENT_FASTPATH_MAX_CODEPOINTS) {
    return { approved: false }
  }
  const lower = text.toLowerCase()
  if (EXTERNAL_LINK_SCHEMES.some(scheme => lower.includes(scheme))) {
    return { approved: false }
  }
  if (redactText(text, knownSecrets) !== text) {
    return { approved: false }
  }
  const { hiddenPaths } = redactStructuredArgs(args, knownSecrets)
  if (hiddenPaths.length > 0) {
    return { approved: false }
  }
  return {
    approved: true,
    rationale: 'Built-in short plain-text progress comment within scope, free of external links or secrets.',
  }
}

export interface ApprovalReviewInput {
  ticketId: string
  mandateScope: string
  mandateStrength: 'explicit' | 'inferred'
  tool: string
  category: string
  redactedArgs: Record<string, unknown>
  messages: Array<{ role: string; content: string }>
  truncated?: boolean
}

/**
 * Fits an independent approval review request into `maxBytes` by dropping older context messages
 * while NEVER truncating `redactedArgs`. If `redactedArgs` alone exceeds budget, returns `ok: false` (Fail-Closed).
 */
export function fitApprovalReviewBudget(
  input: ApprovalReviewInput,
  maxBytes = 32_768,
): { payload: ApprovalReviewInput; ok: boolean } {
  const clone: ApprovalReviewInput = {
    ...input,
    messages: [...input.messages],
  }
  const fits = (candidate: ApprovalReviewInput) => Buffer.byteLength(JSON.stringify(candidate), 'utf8') <= maxBytes
  if (fits(clone)) return { payload: clone, ok: true }

  while (clone.messages.length > 1) {
    clone.messages.shift()
    clone.truncated = true
    if (fits(clone)) return { payload: clone, ok: true }
  }
  return { payload: clone, ok: false }
}

export interface PendingWriteApproval {
  fingerprint: string
  ticketId: string
  tool: string
  category: string
  redactedCommand: string
  requestedByActorId: string
  createdAt: string
}
