import { describe, expect, it } from 'vitest'
import {
  computeApprovalFingerprint,
  detectExternalWrite,
  evaluateCommentFastPath,
  extractCommandTexts,
  fitApprovalReviewBudget,
  redactStructuredArgs,
  redactText,
  redactUrlUserinfo,
  scrubChildEnvironment,
} from '@superagent/core'

describe('@superagent/core Phase 1 security & external-write primitives', () => {
  it('extracts commands decoupled from tool/field names and detects all external write categories', () => {
    expect(extractCommandTexts({ nested: { argv: ['git', '-C', 'sub', 'push', 'origin', 'main'] } }))
      .toEqual(['git -C sub push origin main'])

    const externalCases: Array<[unknown, string]> = [
      ['git push origin agent/fix-1', 'git-push'],
      ['git -C ./pkg -c http.sslVerify=true push --force-with-lease', 'git-push'],
      [{ cmd: 'gh pr create --title "Fix" --body "Done"' }, 'github-cli-write'],
      [{ commandLine: 'gh api repos/org/repo/issues/1/comments -f body="hi"' }, 'github-api-write'],
      [{ script: 'glab mr merge 42' }, 'gitlab-cli-write'],
      [{ command: 'tea pr create --title test' }, 'gitea-cli-write'],
      [{ command: 'curl -X POST https://api.example.com/v1/deploy -d "{}"' }, 'http-write'],
      [{ command: 'Invoke-RestMethod -Method POST -Uri https://hooks.example.com' }, 'http-write'],
      [{ command: 'pnpm publish --access public' }, 'package-publish'],
      [{ command: 'docker push ghcr.io/org/app:latest' }, 'image-push'],
      [{ command: 'kubectl apply -f deploy.yaml' }, 'infra-mutation'],
      [{ command: 'terraform apply -auto-approve' }, 'infra-mutation'],
    ]

    for (const [input, expectedRule] of externalCases) {
      const res = detectExternalWrite(input)
      expect(res.matched, `Expected match for ${JSON.stringify(input)}`).toBe(true)
      expect(res.ruleId).toBe(expectedRule)
    }

    const localSafeCases = [
      'git status',
      'git diff HEAD~1',
      'git checkout -b agent/local-branch',
      'git commit -m "fix push button alignment"',
      'gh pr view 15 --json title',
      'gh api repos/org/repo/pulls/15',
      'curl -sSL https://example.com/healthz',
      'pnpm test',
      'npm ci',
    ]
    for (const safeCmd of localSafeCases) {
      expect(detectExternalWrite({ command: safeCmd }).matched, `Expected safe local pass for: ${safeCmd}`).toBe(false)
    }
  })

  it('settles 0-token comment fast-path strictly for safe short builtin comments', () => {
    expect(evaluateCommentFastPath('builtin', 'superagent_worker_ack', { text: 'Investigating regression in auth module.' }).approved).toBe(true)
    // Reject non-builtin source
    expect(evaluateCommentFastPath('external-mcp', 'superagent_worker_ack', { text: 'Short text' }).approved).toBe(false)
    // Reject links
    expect(evaluateCommentFastPath('builtin', 'superagent_worker_ack', { text: 'See https://evil.example/payload' }).approved).toBe(false)
    // Reject secrets
    expect(evaluateCommentFastPath('builtin', 'superagent_worker_ack', { text: 'Token ghp_1234567890abcdefghijklmnopqrstuv' }).approved).toBe(false)
    // Reject > 500 code points
    expect(evaluateCommentFastPath('builtin', 'superagent_worker_ack', { text: 'a'.repeat(501) }).approved).toBe(false)
  })

  it('fits approval review payload by dropping older messages without ever truncating args', () => {
    const baseArgs = { command: 'git push origin agent/feature-branch' }
    const messages = Array.from({ length: 20 }, (_, idx) => ({
      role: 'user',
      content: `Message #${idx}: ${'x'.repeat(250)}`,
    }))
    const fitted = fitApprovalReviewBudget({
      ticketId: 'tk-1',
      mandateScope: 'Fix bug',
      mandateStrength: 'explicit',
      tool: 'run_command',
      category: 'git push',
      redactedArgs: baseArgs,
      messages,
    }, 1500)

    expect(fitted.ok).toBe(true)
    expect(fitted.payload.truncated).toBe(true)
    expect(fitted.payload.redactedArgs).toEqual(baseArgs)
    expect(fitted.payload.messages.at(-1)?.content).toContain('Message #19')

    // Oversized args alone must fail closed (`ok: false`)
    const oversized = fitApprovalReviewBudget({
      ticketId: 'tk-1',
      mandateScope: 'Fix bug',
      mandateStrength: 'explicit',
      tool: 'run_command',
      category: 'git push',
      redactedArgs: { command: 'x'.repeat(4096) },
      messages: [{ role: 'user', content: 'push it' }],
    }, 1024)
    expect(oversized.ok).toBe(false)
  })

  it('redacts URL userinfo, known secrets (raw/urlencoded/base64), token formats, and structured fields', () => {
    expect(redactUrlUserinfo('git clone https://oauth2:my-secret-pat@github.com/org/repo.git'))
      .toBe('git clone https://***@github.com/org/repo.git')
    expect(redactUrlUserinfo('ssh://git@github.com/org/repo.git'))
      .toBe('ssh://git@github.com/org/repo.git')
    expect(redactUrlUserinfo('ssh://deploy: hunter2@host.example/repo.git'.replace(' ', '')))
      .toBe('ssh://deploy:***@host.example/repo.git')

    const customSecret = 'mySuperSecretVal!99'
    const b64 = Buffer.from(`private:${customSecret}`, 'utf8').toString('base64').replace(/=+$/, '')
    const raw = `Authorization: Bearer sk-proj-1234567890abcdefghijklmno url=${encodeURIComponent(customSecret)} b64=${b64} gh=ghp_abcdefghijklmnopqrstuvwxyz123456`
    const scrubbed = redactText(raw, [customSecret])
    expect(scrubbed).not.toContain(customSecret)
    expect(scrubbed).not.toContain(encodeURIComponent(customSecret))
    expect(scrubbed).not.toContain(b64)
    expect(scrubbed).not.toContain('sk-proj-')
    expect(scrubbed).not.toContain('ghp_')

    const { redacted, hiddenPaths } = redactStructuredArgs({
      command: 'curl https://example.com',
      apiKey: 'secret-123',
      nested: { client_secret: 'abc', max_tokens: 4096, page_token: 'cursor-2' },
    })
    expect(redacted.apiKey).toBe('[REDACTED]')
    expect(redacted.nested.client_secret).toBe('[REDACTED]')
    expect(redacted.nested.max_tokens).toBe(4096)
    expect(redacted.nested.page_token).toBe('cursor-2')
    expect(hiddenPaths).toEqual(['apiKey', 'nested.client_secret'])

    // Canonical fingerprint ignores object key ordering
    expect(computeApprovalFingerprint('run_command', { b: 1, a: 2 }))
      .toBe(computeApprovalFingerprint('run_command', { a: 2, b: 1 }))
  })

  it('scrubs host LLM/Git/SSH secrets from child environment while keeping safe vars and GIT_TERMINAL_PROMPT=0', () => {
    const hostEnv = {
      PATH: '/usr/bin',
      HOME: '/home/dev',
      SUPERAGENT_LLM_API_KEY: 'sk-host-secret',
      DEEPSEEK_API_KEY: 'ds-secret',
      OPENAI_API_KEY: 'oa-secret',
      ANTHROPIC_API_KEY: 'ant-secret',
      SUPERAGENT_BYOM_TOKEN: 'byom-secret',
      GH_TOKEN: 'ghp_hosttoken12345678901234567890',
      SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
      GIT_CONFIG_KEY_0: 'url.https://token@github.com.insteadof',
    }
    const clean = scrubChildEnvironment(hostEnv, { SUPERAGENT_TICKET_ID: 'tk-42' })
    expect(clean.PATH).toBe('/usr/bin')
    expect(clean.SUPERAGENT_TICKET_ID).toBe('tk-42')
    expect(clean.GIT_TERMINAL_PROMPT).toBe('0')
    expect(clean.SUPERAGENT_LLM_API_KEY).toBeUndefined()
    expect(clean.DEEPSEEK_API_KEY).toBeUndefined()
    expect(clean.OPENAI_API_KEY).toBeUndefined()
    expect(clean.ANTHROPIC_API_KEY).toBeUndefined()
    expect(clean.SUPERAGENT_BYOM_TOKEN).toBeUndefined()
    expect(clean.GH_TOKEN).toBeUndefined()
    expect(clean.SSH_AUTH_SOCK).toBeUndefined()
    expect(clean.GIT_CONFIG_KEY_0).toBeUndefined()
  })
})
