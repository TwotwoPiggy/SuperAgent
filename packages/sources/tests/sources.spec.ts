import { describe, expect, it } from 'vitest'
import {
  createBuiltinSources, createIdeTrigger, cronMatches, isIgnoredLocalPath,
  normalizeFeishuTrigger, normalizeGitHubTrigger,
} from '@superagent/sources'

describe('@superagent/sources', () => {
  it('registers all 6 built-in sources (ide-chat, github, feishu, local-git, cron, webhook)', () => {
    const kinds = createBuiltinSources().map(s => s.kind)
    expect(kinds).toEqual(['ide-chat', 'github', 'feishu', 'local-git', 'cron', 'webhook'])
  })

  it('normalizes IDE chat, GitHub, and Feishu triggers uniformly', () => {
    const ide = createIdeTrigger({ harness: 'antigravity', conversationId: 'conv-1', text: 'Implement feature X' })
    expect(ide.source).toBe('ide-chat')
    expect(ide.addressed).toBe('direct')
    expect(ide.channel?.address.harness).toBe('antigravity')

    const gh = normalizeGitHubTrigger({
      id: 'gh-1', repository: 'owner/repo', number: 42, isPr: true,
      actor: 'bob', human: true, addressed: 'mention', at: '2026-11-19T12:00:00Z', text: '@agent fix CI',
    })
    expect(gh.threads[0]).toEqual({ source: 'github', id: '42' })

    const fs = normalizeFeishuTrigger({
      message_id: 'om_123',
      chat_type: 'p2p',
      create_time: '1700000000',
      sender: { id: 'ou_1', sender_type: 'user' },
      body: { content: JSON.stringify({ text: '帮我看下这个问题' }) },
    }, 'oc_chat1')
    expect(fs.addressed).toBe('direct')
    expect(fs.text).toBe('帮我看下这个问题')
  })

  it('applies Fast Path ignore rules and 5-field cron matching deterministically', () => {
    expect(isIgnoredLocalPath('node_modules/pkg/index.js', ['node_modules', '.git'])).toBe(true)
    expect(isIgnoredLocalPath('src\\components\\App.tsx', ['node_modules', '.git'])).toBe(false)

    const d = new Date(2026, 10, 19, 14, 15, 0) // 14:15
    expect(cronMatches('*/5 14 * * *', d)).toBe(true)
    expect(cronMatches('10 14 * * *', d)).toBe(false)
    expect(cronMatches('15 10-16 * * *', d)).toBe(true)
  })
})
