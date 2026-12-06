/** Typed key-value store keys and key families. */
export type Key<V> = string & { readonly __value?: V }
export type Family<V, A extends unknown[]> = ((...name: A) => Key<V>) & { readonly prefix: string }

export const record = <V>(key: string) => key as Key<V>
export function family<V, A extends unknown[] = [string]>(prefix: string, format = (...name: A) => name.join(':')): Family<V, A> {
  return Object.assign((...name: A) => `${prefix}${format(...name)}` as Key<V>, { prefix })
}

export const KV = {
  store: { schema: record<number>('schema') },
  settings: {
    revision: record<number>('settings-revision'),
    block: family<number, [block: string]>('settings-block-revision:'),
    version: family<Record<string, unknown>, [revision: number]>('settings-version:'),
  },
  prompts: {
    revision: record<number>('prompt-revision'),
    version: family<Record<string, unknown>, [revision: number]>('prompt-version:'),
    builtIn: family<string, [base: string]>('prompt-built-in:'),
  },
  runtime: { masterId: record<string>('master-id') },
  sessions: { prompts: family<number[], [session: string]>('session-prompts:') },
  sources: { labels: family<Record<string, string>, [source: string]>('source-labels:') },
  github: {
    since: record<string>('github-since'),
    retries: record<Record<string, unknown>>('github-retry'),
    cursor: family<string, [number: number]>('github-cursor:'),
    stream: family<{ since: string; started: Record<string, string>; etag?: string }, [stream: string]>('github-stream:'),
    branchCi: record<{ branch?: string; failures?: string[]; revision: number }>('github-branch-ci'),
    ci: family<{ fingerprint: string; revision: number }, [number: number]>('github-ci:'),
  },
  feishu: {
    chats: record<Record<string, boolean>>('feishu-chats'),
    history: family<string, [chat: string]>('feishu-history:'),
    topics: family<Record<string, string>, [chat: string]>('feishu-history-threads:'),
    seen: family<string[], [thread: string]>('thread-seen:'),
    initialized: family<boolean, [thread: string]>('thread-initialized:'),
  },
  local: {
    gitHead: family<string, [repo: string]>('local-git-head:'),
    watchCursor: family<string, [scope: string]>('local-watch-cursor:'),
    cronLast: family<string, [job: string]>('local-cron-last:'),
  },
  watchdog: {
    lastAudit: record<Record<string, unknown>>('watchdog-last-audit'),
  },
  guardrail: {
    pending: family<import('../security/external-write.js').PendingWriteApproval, [ticketId: string]>('guardrail-pending:'),
    approved: family<string[], [ticketId: string]>('guardrail-approved:'),
    denies: family<number, [ticketId: string]>('guardrail-denies:'),
  },
  stages: {
    state: family<import('../domain/gates.js').TicketStageState, [ticketId: string]>('ticket-stage-state:'),
    contextHash: family<string, [ticketId: string]>('ticket-context-hash:'),
  },
  im: {
    drafts: family<Record<string, unknown>, [draftId: string]>('im-frozen-draft:'),
    clarify: family<Record<string, unknown>, [threadKey: string]>('im-clarify-session:'),
  },
  evolution: {
    canary: record<Record<string, unknown>>('prompt-canary'),
    ticketPin: family<number, [ticketId: string]>('ticket-prompt-pin:'),
  },
}
