/** GitHub SourceKind: repository-scoped Issue/PR/CI trigger ingestion, PR claim/close binding, and comment channel. */
import { z } from 'zod'
import {
  AdmissionRowSchema, AllowedSchema, health, key, liveTicket, sameName,
  type Ticket, type Trigger,
} from '@superagent/core'
import { CliError } from './commands.js'
import type { ContextMessage, ContextPart, SourceContext, SourceKind } from './contract.js'

export const GITHUB_SOURCE = 'github'

export const GitHubConfigSchema = z.object({
  repository: z.string().trim().default(''),
  inheritWorkspaceRepos: z.boolean().default(false),
  agentLogin: z.string().trim().default(''),
  cli: z.string().trim().default('gh'),
  pollIntervalSeconds: z.number().int().min(15).max(3600).default(60),
  observeAll: z.boolean().default(true),
  branchPrefix: z.string().trim().default('agent/'),
}).strict()

export type GitHubConfig = z.infer<typeof GitHubConfigSchema>

export const GitHubPolicySchema = z.object({
  allowed: z.array(AllowedSchema).default([]),
  bots: z.array(AllowedSchema).default([]),
  admission: z.record(z.string(), AdmissionRowSchema).default({}),
}).strict()

const IssueCommentSchema = z.object({
  id: z.number(),
  body: z.string().nullable().default(''),
  created_at: z.string(),
  html_url: z.string().optional(),
  user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
}).passthrough()

const IssueItemSchema = z.object({
  number: z.number().int().positive(),
  title: z.string().default(''),
  body: z.string().nullable().default(''),
  state: z.string(),
  created_at: z.string(),
  updated_at: z.string(),
  closed_at: z.string().nullable().optional(),
  html_url: z.string().optional(),
  pull_request: z.object({ merged_at: z.string().nullable().optional() }).optional(),
  user: z.object({ login: z.string(), type: z.string().optional() }).nullable(),
}).passthrough()

export function pullsOf(ticket: Pick<Ticket, 'follows'>, openOnly = false): number[] {
  return (ticket.follows ?? [])
    .filter(item => !openOnly || !item.closed)
    .flatMap(item => item.thread.startsWith(`${GITHUB_SOURCE}:`) ? [Number(item.thread.slice(GITHUB_SOURCE.length + 1))] : [])
    .filter(n => Number.isFinite(n))
}

export function normalizeGitHubTrigger(params: {
  id: string
  repository: string
  number: number
  isPr: boolean
  actor: string
  human: boolean
  addressed?: 'mention' | 'direct'
  at: string
  text: string
  url?: string
  commentId?: number
}): Trigger {
  return {
    id: params.id,
    source: GITHUB_SOURCE,
    threads: [{ source: GITHUB_SOURCE, id: String(params.number) }],
    actor: { source: GITHUB_SOURCE, id: params.actor },
    human: params.human,
    ...(params.addressed ? { addressed: params.addressed } : {}),
    at: params.at,
    text: params.text,
    channel: {
      source: GITHUB_SOURCE,
      thread: `${GITHUB_SOURCE}:${params.number}`,
      address: { repository: params.repository, number: String(params.number) },
    },
    ...(params.url ? { url: params.url } : {}),
    meta: {
      repository: params.repository,
      number: params.number,
      isPr: params.isPr,
      ...(params.commentId ? { commentId: params.commentId } : {}),
    },
  }
}

export function createGitHubSource(): SourceKind<GitHubConfig> {
  let timer: ReturnType<typeof setInterval> | undefined

  const resolveRepos = (ctx: SourceContext, cfg: GitHubConfig | undefined): string[] => {
    const out = new Set<string>()
    if (cfg?.repository) out.add(cfg.repository)
    if (ctx.deployment.repository) out.add(ctx.deployment.repository)
    if (cfg?.inheritWorkspaceRepos) {
      for (const ws of ctx.workspaces?.() ?? []) {
        if (ws.repository) out.add(ws.repository)
      }
    }
    return [...out]
  }

  const pollOnce = async (ctx: SourceContext): Promise<void> => {
    const cfg = ctx.config<GitHubConfig>(GITHUB_SOURCE)
    const repos = resolveRepos(ctx, cfg)
    if (!repos.length) {
      ctx.report('github', health('paused', 'setupPending'))
      return
    }
    try {
      const agentLogin = cfg?.agentLogin || ctx.deployment.github?.login || ''
      const mentionRe = agentLogin ? new RegExp(`@${agentLogin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i') : undefined

      for (const repo of repos) {
        const sinceKey = `github:since:${repo.toLowerCase()}` as never
        const since = ctx.state.get<string>(sinceKey) ?? ctx.state.get<string>('github:since' as never) ?? new Date(Date.now() - 10 * 60_000).toISOString()
        const issues = z.array(IssueItemSchema).parse(
          await ctx.commands.ghApi(undefined, `repos/${repo}/issues?state=all&sort=updated&direction=desc&per_page=20&since=${encodeURIComponent(since)}`),
        )
        let latestAt = since

        for (const item of issues) {
          if (item.updated_at > latestAt) latestAt = item.updated_at
          if (item.state === 'closed') {
            const outcome = item.pull_request?.merged_at ? 'merged' : 'closed'
            ctx.tickets.threadClosed({ source: GITHUB_SOURCE, id: String(item.number) }, outcome, item.closed_at || item.updated_at)
          }
          const actor = item.user?.login ?? 'unknown'
          if (agentLogin && sameName(actor, agentLogin)) continue
          const human = item.user?.type !== 'Bot'
          const body = `${item.title}\n\n${item.body ?? ''}`.trim()
          const addressed = mentionRe?.test(body) ? 'mention' : undefined
          const triggerId = key('github', 'issue', repo, String(item.number), item.created_at)
          if (!ctx.triggers.get(triggerId)) {
            await ctx.receive(normalizeGitHubTrigger({
              id: triggerId, repository: repo, number: item.number, isPr: !!item.pull_request,
              actor, human, addressed, at: item.created_at, text: body, url: item.html_url,
            }))
          }

          const comments = z.array(IssueCommentSchema).parse(
            await ctx.commands.ghApi(undefined, `repos/${repo}/issues/${item.number}/comments?per_page=30`),
          )
          for (const comment of comments) {
            if (comment.created_at > latestAt) latestAt = comment.created_at
            const cActor = comment.user?.login ?? 'unknown'
            if (agentLogin && sameName(cActor, agentLogin)) continue
            const cBody = (comment.body ?? '').trim()
            const cId = key('github', 'comment', repo, String(item.number), String(comment.id))
            if (!ctx.triggers.get(cId)) {
              await ctx.receive(normalizeGitHubTrigger({
                id: cId, repository: repo, number: item.number, isPr: !!item.pull_request,
                actor: cActor, human: comment.user?.type !== 'Bot',
                addressed: mentionRe?.test(cBody) ? 'mention' : undefined,
                at: comment.created_at, text: cBody, url: comment.html_url, commentId: comment.id,
              }))
            }
          }
        }
        ctx.state.set(sinceKey, latestAt)
      }
      ctx.report('github', { state: 'ready', detail: `Polling ${repos.join(', ')}`, at: new Date().toISOString() })
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const missingCli = error instanceof CliError && msg.includes('not found in PATH')
      ctx.report('github', missingCli ? health('error', 'githubCliMissing') : { state: 'error', detail: msg, at: new Date().toISOString() })
    }
  }

  return {
    kind: GITHUB_SOURCE,
    title: { zh: 'GitHub 仓库事件源', en: 'GitHub Repository' },
    description: { zh: '监听 GitHub Issue / PR / 评论与 CI 状态，并通过 PR 与评论交付结果。', en: 'Polls GitHub Issues/PRs/comments and delivers structured PR comments.' },
    schema: GitHubConfigSchema,
    health: ['github'],
    fields: [
      { key: 'repository', type: 'text', label: { zh: '仓库 (owner/name)', en: 'Repository (owner/name)' } },
      { key: 'agentLogin', type: 'text', label: { zh: 'Agent GitHub 账号', en: 'Agent GitHub Login' } },
      { key: 'cli', type: 'text', label: { zh: 'gh CLI 路径', en: 'gh CLI path' } },
      { key: 'pollIntervalSeconds', type: 'number', min: 15, max: 3600, label: { zh: '轮询间隔 (秒)', en: 'Poll interval (s)' }, advanced: true },
      { key: 'observeAll', type: 'switch', label: { zh: '观察非提及消息', en: 'Observe unmentioned messages' } },
    ],
    scope({ meta }, config) {
      const target = config.repository
      if (target && meta.repository && !sameName(String(meta.repository), target)) {
        return { listened: false, reason: 'repository_mismatch' }
      }
      return { listened: true, observed: config.observeAll, row: 'repository' }
    },
    policy: {
      schema: GitHubPolicySchema,
      fields: [{ key: 'allowed', type: 'rows', label: { zh: '允许提单的 GitHub 用户', en: 'Allowed GitHub logins' }, columns: [{ key: 'id', type: 'text', label: { zh: '登录名', en: 'Login' } }] }],
      explicit: { zh: '提及 Agent GitHub 账号 (@login)', en: 'Mentions the agent GitHub login (@login)' },
      rows: () => [{
        id: 'repository',
        label: { zh: '仓库对话', en: 'Repository' },
        note: { zh: 'Issue 与 Pull Request 评论区', en: 'Issues and pull requests' },
        cells: { listedUnaddressed: true, unlistedAddressed: true, unlistedUnaddressed: true },
      }],
    },
    channel: {
      allowed(address, config) {
        return !config.repository || !address.repository || sameName(address.repository, config.repository)
      },
      async send(host, message) {
        const repo = message.channel.address.repository
        const number = message.channel.address.number
        if (!repo || !number) return 'gone'
        try {
          await host.commands.ghApi(undefined, `repos/${repo}/issues/${number}/comments`, ['-f', `body=${message.text}`])
          return 'sent'
        } catch (error) {
          if (error instanceof CliError && error.code === 404) return 'gone'
          throw error
        }
      },
    },
    threadContext: {
      messageId: trigger => String(trigger.meta.commentId ?? trigger.id),
      async read(commands, trigger, part, cursor): Promise<ContextPart> {
        const repo = String(trigger.meta.repository ?? '')
        const number = String(trigger.meta.number ?? '')
        if (!repo || !number) return { messages: [], body: {} }
        if (part === 'root') {
          const issue = IssueItemSchema.parse(await commands.ghApi(undefined, `repos/${repo}/issues/${number}`))
          return {
            messages: [{
              id: String(issue.number),
              from: issue.user?.login ?? 'unknown',
              at: issue.created_at,
              text: `${issue.title}\n\n${issue.body ?? ''}`,
              url: issue.html_url,
            }],
            body: { title: issue.title, state: issue.state },
          }
        }
        const page = Number(cursor ?? '1')
        const comments = z.array(IssueCommentSchema).parse(
          await commands.ghApi(undefined, `repos/${repo}/issues/${number}/comments?per_page=30&page=${page}`),
        )
        const messages: ContextMessage[] = comments.map(c => ({
          id: String(c.id),
          from: c.user?.login ?? 'unknown',
          at: c.created_at,
          text: c.body ?? '',
          bot: c.user?.type === 'Bot' ? true : undefined,
          url: c.html_url,
        }))
        return { messages, next: comments.length === 30 ? String(page + 1) : undefined, body: {} }
      },
    },
    lifecycle: {
      start(ctx) {
        const cfg = ctx.config<GitHubConfig>(GITHUB_SOURCE)
        const repos = resolveRepos(ctx, cfg)
        if (!repos.length) {
          ctx.report('github', health('paused', 'setupPending'))
          return
        }
        void pollOnce(ctx)
        timer = setInterval(() => { void pollOnce(ctx) }, (cfg?.pollIntervalSeconds ?? 60) * 1000)
        timer.unref?.()
      },
      stop() {
        clearInterval(timer)
        timer = undefined
      },
      pollNow: pollOnce,
    },
  }
}

export function bindTicketPrIfMatched(ctx: SourceContext, ticket: Ticket, prNumber: number): boolean {
  if (!liveTicket(ticket)) return false
  ctx.tickets.bindThread(ticket.id, { source: GITHUB_SOURCE, id: String(prNumber) }, true)
  return true
}
