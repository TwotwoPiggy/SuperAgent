import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  Prompts, Store, clearCustomizationsCache, computeCatalogContextInjection, detectExternalMcpWrite,
  extractCandidatePathsFromText, pruneCustomizationsForExecution, readResolvedSkillFile, readResource,
  resolveCustomizations,
} from '@superagent/core'

function rmDirSafe(dir: string): void {
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}

function writeFile(filePath: string, content: string): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, content, 'utf8')
}

describe('@superagent/core dual-layer (global + project) Rules, Skills, and MCP resolution', () => {
  it('merges global and project rules with project precedence, filters self blocks, and handles globs/policy overrides', () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-cust-rules-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    try {
      // Global rules (ecosystem + native)
      writeFile(join(homeDir, '.gemini', 'GEMINI.md'), 'Global Gemini guidance.')
      writeFile(join(homeDir, '.claude', 'CLAUDE.md'), 'Global Claude guidance.')
      writeFile(join(homeDir, '.superagent', 'AGENTS.md'), 'Global SuperAgent AGENTS.')
      writeFile(join(homeDir, '.superagent', 'rules', 'coding-style.md'), 'Global coding style v1.')
      writeFile(join(homeDir, '.superagent', 'rules', 'ts-only.mdc'), [
        '---',
        'description: TypeScript strict conventions',
        'globs:',
        '  - "**/*.ts"',
        '---',
        '',
        'Never use explicit any.',
      ].join('\n'))

      // Project rules (including self-installed artifacts that must be stripped/skipped)
      writeFile(join(wsDir, '.github', 'copilot-instructions.md'), [
        'Project custom header.',
        '<!-- superagent:start -->',
        '## Universal Super Agent (Router / Worker 规范)',
        'Self generated block that must not re-inject.',
        '<!-- superagent:end -->',
        'Project custom footer.',
      ].join('\n'))
      writeFile(join(wsDir, '.qoder', 'rules', 'superagent-router.md'), '# Router self rule')
      writeFile(join(wsDir, '.qoder', 'rules', 'superagent-worker.md'), '# Worker self rule')
      writeFile(join(wsDir, '.qoder', 'rules', 'api-contract.md'), 'Keep API backward compatible.')
      writeFile(join(wsDir, 'AGENTS.md'), 'Project AGENTS rules.')
      // Same filename overrides global `rule:coding-style`
      writeFile(join(wsDir, '.superagent', 'rules', 'coding-style.md'), 'Project coding style v2 (overrides global).')
      // Project policy overrides global rule & adds project-specific proactive rule
      writeFile(join(wsDir, '.superagent', 'policy.json'), JSON.stringify({
        rules: [
          { id: 'copy', enabled: false },
          { id: 'docs-sync', name: 'Docs Sync', enabled: true, instruction: 'Auto-fix broken markdown links in docs/' },
        ],
      }))

      const resolved = resolveCustomizations({ homeDir, workspaceDir: wsDir })
      const byId = new Map(resolved.instructionRules.map(r => [r.id, r]))

      expect(byId.get('gemini-global')?.scope).toBe('global')
      expect(byId.get('claude-global')?.scope).toBe('global')
      expect(byId.get('superagent-global-agents')?.scope).toBe('global')
      expect(byId.get('project-agents')?.content).toBe('Project AGENTS rules.')

      // Overridden global rule
      expect(byId.get('rule:coding-style')?.scope).toBe('project')
      expect(byId.get('rule:coding-style')?.content).toBe('Project coding style v2 (overrides global).')

      // Path-scoped conditional rule defaults to alwaysApply: false
      expect(byId.get('rule:ts-only')?.alwaysApply).toBe(false)
      expect(byId.get('rule:ts-only')?.globs).toEqual(['**/*.ts'])

      // Self-generated Copilot block stripped; Qoder self rules skipped; custom Qoder rule preserved
      expect(byId.get('copilot-instructions')?.content).not.toContain('Universal Super Agent')
      expect(byId.get('copilot-instructions')?.content).toContain('Project custom header.')
      expect(byId.get('copilot-instructions')?.content).toContain('Project custom footer.')
      expect(byId.has('qoder:superagent-router')).toBe(false)
      expect(byId.has('qoder:superagent-worker')).toBe(false)
      expect(byId.get('qoder:api-contract')?.content).toBe('Keep API backward compatible.')

      // Effective policy rules: global `copy` disabled, `docs-sync` added
      const policyMap = new Map(resolved.effectivePolicyRules.map(r => [r.id, r]))
      expect(policyMap.get('copy')?.enabled).toBe(false)
      expect(policyMap.get('docs-sync')?.enabled).toBe(true)
      expect(policyMap.get('visual')?.enabled).toBe(true)

      // Catalog injection includes alwaysApply body & conditional rule index
      const catalog = computeCatalogContextInjection({
        ticketId: 'tk-rules-1',
        directory: wsDir,
        workspaces: [{ id: 'repo', path: wsDir }],
        rules: resolved.effectivePolicyRules.filter(r => r.enabled),
        instructionRules: resolved.instructionRules,
        role: 'worker',
      })
      expect(catalog.promptFragment).toContain('Project coding style v2')
      expect(catalog.promptFragment).toContain('superagent_read("rule/rule:ts-only")')
    } finally {
      rmDirSafe(root)
    }
  })

  it('discovers global & project Skills, bridges PromptConfig.skills, and blocks path/symlink traversal', () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-cust-skills-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    const outsideFile = join(root, 'secret.txt')
    writeFile(outsideFile, 'TOP_SECRET')

    try {
      // Self antigravity skill must be skipped; third-party antigravity/agents skills included
      writeFile(join(homeDir, '.gemini', 'antigravity', 'skills', 'superagent', 'SKILL.md'), '---\nname: superagent\ndescription: self\n---\n\nself')
      writeFile(join(homeDir, '.gemini', 'antigravity', 'skills', 'db-migrator', 'SKILL.md'), '---\nname: db-migrator\ndescription: Global DB migrator\n---\n\nGlobal DB steps.')
      writeFile(join(homeDir, '.agents', 'skills', 'shared-lint', 'SKILL.md'), '---\nname: shared-lint\ndescription: Global linter\n---\n\nRun global lint.')

      // Project overrides `db-migrator` and adds `deploy-check` with auxiliary reference
      writeFile(join(wsDir, '.superagent', 'skills', 'db-migrator', 'SKILL.md'), '---\nname: db-migrator\ndescription: Project DB migrator\n---\n\nProject DB steps.')
      writeFile(join(wsDir, '.agents', 'skills', 'deploy-check', 'SKILL.md'), '---\nname: deploy-check\ndescription: Project deploy checks\n---\n\nCheck env first.')
      writeFile(join(wsDir, '.agents', 'skills', 'deploy-check', 'references', 'checklist.md'), '1. Run build\n2. Run tests')

      // Optional symlink escape test (skipped silently if OS lacks symlink privilege)
      let symlinkCreated = false
      try {
        symlinkSync(outsideFile, join(wsDir, '.agents', 'skills', 'deploy-check', 'escape.txt'))
        symlinkCreated = true
      } catch { /* Windows without Developer Mode may disallow symlinks */ }

      const resolved = resolveCustomizations({
        homeDir,
        workspaceDir: wsDir,
        promptConfig: { skills: { 'team-playbook': 'Always add regression tests.' } },
      })

      const skillNames = resolved.skills.map(s => s.name)
      expect(skillNames).not.toContain('superagent')
      expect(skillNames).toContain('shared-lint')
      expect(skillNames).toContain('team-playbook')
      expect(skillNames).toContain('db-migrator')
      expect(skillNames).toContain('deploy-check')

      const dbSkill = resolved.skills.find(s => s.name === 'db-migrator')!
      expect(dbSkill.scope).toBe('project')
      expect(dbSkill.description).toBe('Project DB migrator')

      // Contained reads work; parent traversal fails
      const mainPage = readResolvedSkillFile(dbSkill)
      expect(mainPage.text).toContain('Project DB steps.')
      const deploySkill = resolved.skills.find(s => s.name === 'deploy-check')!
      const refPage = readResolvedSkillFile(deploySkill, 'references/checklist.md')
      expect(refPage.text).toContain('1. Run build')

      expect(() => readResolvedSkillFile(deploySkill, '../../secret.txt')).toThrow(/escapes skill directory/)
      if (symlinkCreated) {
        expect(() => readResolvedSkillFile(deploySkill, 'escape.txt')).toThrow(/escapes skill directory/)
      }
    } finally {
      rmDirSafe(root)
    }
  })

  it('resolves global & project external MCP configs, expands placeholders, filters self servers, and classifies writes', () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-cust-mcp-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    process.env.SA_TEST_MCP_TOKEN = 'tok-xyz'
    try {
      // Global antigravity mcp_config + static schema cache + global superagent mcp
      writeFile(join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), JSON.stringify({
        mcpServers: {
          superagent: { command: 'node', args: ['packages/cli/bin/superagent.js', 'mcp'] },
          docs: { command: 'node', args: ['docs-mcp.js'], env: { TOKEN: '${env:SA_TEST_MCP_TOKEN}' } },
          legacy: { command: 'node', args: ['legacy.js'] },
        },
      }))
      writeFile(join(homeDir, '.gemini', 'antigravity', 'mcp', 'docs', 'search_docs.json'), JSON.stringify({
        name: 'search_docs',
        description: 'Search API reference docs',
      }))

      // Project .vscode/mcp.json (servers key) + .superagent/mcp.json (overrides & disables legacy)
      writeFile(join(wsDir, '.vscode', 'mcp.json'), JSON.stringify({
        servers: {
          'superagent-worker': { type: 'stdio', command: 'node', args: ['superagent.js', 'mcp', '--role', 'worker'] },
          lsp: { type: 'stdio', command: 'node', args: ['lsp.js', '${workspaceFolder}'] },
        },
      }))
      writeFile(join(wsDir, '.superagent', 'mcp.json'), JSON.stringify({
        mcpServers: {
          legacy: { disabled: true },
          lsp: { command: 'node', args: ['project-lsp.js', '${workspaceFolder}'], trust: 'readonly', eager: true },
          jira: { url: 'https://mcp.example.com/jira', headers: { Authorization: 'Bearer ${env:SA_TEST_MCP_TOKEN}' } },
        },
      }))

      const resolved = resolveCustomizations({ homeDir, workspaceDir: wsDir })
      const byName = new Map(resolved.mcpServers.map(m => [m.name, m]))

      expect(byName.has('superagent')).toBe(false)
      expect(byName.has('superagent-worker')).toBe(false)
      expect(byName.has('legacy')).toBe(false)

      expect(byName.get('docs')?.scope).toBe('global')
      expect(byName.get('docs')?.env?.TOKEN).toBe('tok-xyz')
      expect(byName.get('docs')?.cachedToolSummaries).toEqual([{ name: 'search_docs', description: 'Search API reference docs' }])

      expect(byName.get('lsp')?.scope).toBe('project')
      expect(byName.get('lsp')?.trust).toBe('readonly')
      expect(byName.get('lsp')?.eager).toBe(true)
      expect(byName.get('lsp')?.args).toEqual(['project-lsp.js', wsDir])

      expect(byName.get('jira')?.transport).toBe('http')
      expect(byName.get('jira')?.headers?.Authorization).toBe('Bearer tok-xyz')

      // External MCP write detection
      expect(detectExternalMcpWrite({ server: 'lsp', tool: 'hover', args: {}, serverTrust: 'readonly' }).matched).toBe(false)
      expect(detectExternalMcpWrite({ server: 'docs', tool: 'search_docs', args: { q: 'auth' } }).matched).toBe(false)
      expect(detectExternalMcpWrite({ server: 'docs', tool: 'get_page', args: { id: '1' }, destructiveHint: true }).matched).toBe(true)
      expect(detectExternalMcpWrite({ server: 'jira', tool: 'create_issue', args: { title: 'Bug' } }).matched).toBe(true)
    } finally {
      delete process.env.SA_TEST_MCP_TOKEN
      rmDirSafe(root)
    }
  })

  it('serves customizations, skills, skill/<name>, rules, and rule/<id> through readResource', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-cust-res-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    const store = new Store(':memory:')
    try {
      const prompts = new Prompts(store)
      writeFile(join(wsDir, 'AGENTS.md'), 'Always write clean unit tests.')
      writeFile(join(wsDir, '.superagent', 'skills', 'reviewer', 'SKILL.md'), '---\nname: reviewer\ndescription: Code reviewer\n---\n\nCheck edge cases.')

      const customizations = resolveCustomizations({ homeDir, workspaceDir: wsDir })
      const ctx = { store, prompts, customizations: () => customizations }

      const overview = await readResource(ctx, 'customizations')
      expect((overview.skills as Array<{ name: string }>).map(s => s.name)).toContain('reviewer')
      expect((overview.instruction_rules as Array<{ id: string }>).map(r => r.id)).toContain('project-agents')

      const skillPage = await readResource(ctx, 'skill/reviewer')
      expect(skillPage.text).toContain('Check edge cases.')

      const rulePage = await readResource(ctx, 'rule/project-agents')
      expect(rulePage.text).toContain('Always write clean unit tests.')
    } finally {
      store.close()
      rmDirSafe(root)
    }
  })

  it('serves sansheng/board and sansheng/<id> with bidirectional recall pointers and worker workspace isolation', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-sansheng-res-'))
    const wsA = join(root, 'repo-a')
    const wsB = join(root, 'repo-b')
    const store = new Store(':memory:')
    try {
      const prompts = new Prompts(store)
      writeFile(join(wsA, '.sansheng', 'TASK.md'), '# HUD\n- [ ] `[TASK-01]` 门禁联动 (溯源: REQ-03)\n')
      writeFile(
        join(wsA, '.sansheng', 'context', 'BIZ-20261205-01.md'),
        '---\nid: BIZ-20261205-01\ntitle: 核心风控红线\nstatus: active\n---\n关联 thread/feishu:oc_01 与 ticket/tkt_01，约束 REQ-03。',
      )
      writeFile(join(wsB, '.sansheng', 'TASK.md'), '# Secret Workspace B Board\n')

      const customizationsA = resolveCustomizations({ workspaceDir: wsA })
      const ctx = { store, prompts, customizations: () => customizationsA }

      const board = await readResource(ctx, 'sansheng/board')
      expect(board.text).toContain('TASK-01')
      expect(board.related).toContain('sansheng/REQ-03')

      const biz = await readResource(ctx, 'sansheng/BIZ-20261205-01')
      expect(biz.text).toContain('核心风控红线')
      expect(biz.related).toContain('thread/feishu:oc_01')
      expect(biz.related).toContain('ticket/tkt_01')

      // 路径穿越拦截
      await expect(readResource(ctx, 'sansheng/../secret')).rejects.toThrow(/Invalid sansheng resource id/)

      // Worker 作用域严格隔离：仅能读取自身 Ticket 绑定的工作区 wsA，不能读 wsB
      store.tickets.save({
        id: 'tkt_iso',
        title: 'Isolated Worker Ticket',
        origin: { triggerId: 'trg_1', triggerIds: ['trg_1'], thread: 'ide:1', actor: 'op', at: new Date().toISOString() },
        mandate: { scope: 'test', strength: 'explicit', policyVersion: 1 },
        execution: { workspaceDir: wsA, directory: wsA },
        assignments: [],
        inputs: [],
        undelivered: [],
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      })
      const workerBoard = await readResource({ store, prompts }, 'sansheng/board', 0, undefined, 'tkt_iso')
      expect(workerBoard.text).toContain('TASK-01')
      expect(workerBoard.text).not.toContain('Secret Workspace B')
    } finally {
      store.close()
      rmDirSafe(root)
    }
  })

  it('enforces dual-entry allowGlobal* wildcards with Deny-Wins while exempting project-local items', () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-cust-allowlist-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    try {
      // Global items across skills, MCP, rules, and hooks
      writeFile(join(homeDir, '.agents', 'skills', 'zhifangsi-map', 'SKILL.md'), '---\nname: zhifangsi-map\ndescription: Map\n---\n\nmap')
      writeFile(join(homeDir, '.agents', 'skills', 'zhifangsi-check', 'SKILL.md'), '---\nname: zhifangsi-check\ndescription: Check\n---\n\ncheck')
      writeFile(join(homeDir, '.agents', 'skills', 'photo-retouch', 'SKILL.md'), '---\nname: photo-retouch\ndescription: Photo\n---\n\nphoto')
      writeFile(join(homeDir, '.superagent', 'mcp.json'), JSON.stringify({
        mcpServers: {
          lsp: { command: 'node', args: ['lsp.js'] },
          xiaohongshu: { command: 'node', args: ['xhs.js'] },
        },
      }))
      writeFile(join(homeDir, '.gemini', 'GEMINI.md'), 'Global Gemini rules')
      writeFile(join(homeDir, '.superagent', 'rules', 'zhifangsi-guard.md'), 'Global zhifangsi rule')
      writeFile(join(homeDir, '.gemini', 'config', 'hooks.json'), JSON.stringify({
        'global-formatter': { PostToolUse: [{ matcher: '*', hooks: [{ command: 'echo fmt' }] }] },
        'zhifangsi-hook': { PreToolUse: [{ matcher: 'write_file', hooks: [{ command: 'echo check' }] }] },
      }))

      // Project local items (must NEVER be stripped by allowGlobal*)
      writeFile(join(wsDir, '.superagent', 'skills', 'repo-local-skill', 'SKILL.md'), '---\nname: repo-local-skill\ndescription: Local\n---\n\nlocal')
      writeFile(join(wsDir, '.mcp.json'), JSON.stringify({
        mcpServers: {
          'local-db': { command: 'node', args: ['db.js'] },
        },
      }))
      writeFile(join(wsDir, 'AGENTS.md'), 'Project local AGENTS')

      // Dual-entry: policy.json#customizations (lower precedence) + customizations.json (higher precedence)
      writeFile(join(wsDir, '.superagent', 'policy.json'), JSON.stringify({
        customizations: {
          allowGlobalSkills: ['photo*'],
        },
      }))
      writeFile(join(wsDir, '.superagent', 'customizations.json'), JSON.stringify({
        allowGlobalSkills: ['zhifangsi*'],
        disabledSkills: ['zhifangsi-check'],
        allowGlobalMcpServers: [],
        allowGlobalRules: ['*zhifangsi*'],
        allowGlobalHooks: ['zhifangsi*'],
      }))

      const resolved = resolveCustomizations({ homeDir, workspaceDir: wsDir })
      expect(resolved.warnings).toEqual([])

      // Skills: zhifangsi-map allowed, photo-retouch blocked, zhifangsi-check blocked by Deny-Wins, repo-local-skill exempt
      expect(resolved.skills.map(s => s.name).sort()).toEqual(['repo-local-skill', 'zhifangsi-map'])

      // MCP: allowGlobalMcpServers=[] blocks global lsp & xiaohongshu, keeps project local-db
      expect(resolved.mcpServers.map(m => m.name)).toEqual(['local-db'])

      // Rules: gemini-global blocked, rule:zhifangsi-guard allowed, project-agents exempt
      expect(resolved.instructionRules.map(r => r.id).sort()).toEqual(['project-agents', 'rule:zhifangsi-guard'])

      // Hooks: global-formatter blocked, zhifangsi-hook allowed
      expect(resolved.hooks.map(h => h.id)).toEqual(['zhifangsi-hook'])
    } finally {
      rmDirSafe(root)
    }
  })

  it('merges 3-source hooks (.superagent, Antigravity, Claude), overrides by ID, and promotes matched-globs rules', async () => {
    clearCustomizationsCache()
    const root = mkdtempSync(join(tmpdir(), 'sa-cust-hooks-globs-'))
    const homeDir = join(root, 'home')
    const wsDir = join(root, 'repo')
    const store = new Store(':memory:')
    try {
      const prompts = new Prompts(store)
      writeFile(join(homeDir, '.gemini', 'config', 'hooks.json'), JSON.stringify({
        'shared-lint': { PostToolUse: [{ matcher: 'write_file|edit_file', hooks: [{ command: 'echo global-lint', timeout: 12 }] }] },
        'noisy-global': { PreToolUse: [{ matcher: '*', hooks: [{ command: 'echo noisy' }] }] },
      }))
      // Project disables `noisy-global`, adds invalid regex warning in `.agents/hooks.json`, and adds Claude local hooks
      writeFile(join(wsDir, '.agents', 'hooks.json'), JSON.stringify({
        'noisy-global': { enabled: false },
        'bad-regex-hook': { PreToolUse: [{ matcher: '[unclosed', hooks: [{ command: 'echo nope' }] }] },
      }))
      writeFile(join(wsDir, '.claude', 'settings.local.json'), JSON.stringify({
        hooks: {
          PreToolUse: [{ matcher: 'Bash|Edit', hooks: [{ type: 'command', command: 'echo claude-guard' }] }],
          Stop: [{ matcher: '', hooks: [{ type: 'command', command: 'echo claude-stop' }] }],
        },
      }))
      writeFile(join(wsDir, '.superagent', 'rules', 'ui-tsx.mdc'), [
        '---',
        'description: React TSX rules',
        'globs:',
        '  - "packages/ui/**/*.tsx"',
        '---',
        '',
        'Always use accessible button labels.',
      ].join('\n'))
      writeFile(join(wsDir, '.superagent', 'rules', 'db-sql.mdc'), [
        '---',
        'description: SQL rules',
        'globs:',
        '  - "packages/db/**/*.sql"',
        '---',
        '',
        'Wrap DDL migrations in transactions.',
      ].join('\n'))

      // Without enableGlobalEcosystemHooks or allowGlobalHooks, host IDE global hooks stay isolated while project/superagent hooks load
      writeFile(join(homeDir, '.superagent', 'hooks.json'), JSON.stringify({
        'sa-global': { PreToolUse: [{ matcher: '*', hooks: [{ command: 'echo sa-global' }] }] },
      }))
      const defaultResolved = resolveCustomizations({ homeDir, workspaceDir: wsDir })
      expect(defaultResolved.hooks.map(h => h.id)).toContain('sa-global')
      expect(defaultResolved.hooks.map(h => h.id)).toContain('claude-local-hooks')
      expect(defaultResolved.hooks.map(h => h.id)).not.toContain('shared-lint')

      clearCustomizationsCache()
      const resolved = resolveCustomizations({
        homeDir,
        workspaceDir: wsDir,
        settings: { policy: { rules: [], sources: {} }, customizations: { ecosystemCompat: true, enableExternalMcp: true, enableHooks: true, enableSessionStartHooks: false, enableGlobalEcosystemHooks: true, disabledRules: [], disabledSkills: [], disabledMcpServers: [], disabledHooks: [] } },
      })
      const hookIds = resolved.hooks.map(h => h.id)
      expect(hookIds).toContain('shared-lint')
      expect(hookIds).toContain('claude-local-hooks')
      expect(hookIds).not.toContain('noisy-global')
      expect(hookIds).not.toContain('bad-regex-hook')
      expect(resolved.warnings.some(w => w.includes('invalid matcher regex'))).toBe(true)

      const hooksPage = await readResource({ store, prompts, customizations: () => resolved }, 'hooks')
      expect((hooksPage.items as Array<{ id: string }>).map(i => i.id)).toContain('claude-local-hooks')

      // Mandate-scoped pruning + path extraction + globs rule promotion + SHA-256 dedup
      const pruned = pruneCustomizationsForExecution(resolved, { allowSkills: [], allowMcpServers: [] })
      expect(pruned.skills).toEqual([])
      expect(pruned.mcpServers).toEqual([])

      const extracted = extractCandidatePathsFromText('请修复 `packages/ui/src/Modal.tsx#L42` 的键盘焦点问题')
      expect(extracted).toContain('packages/ui/src/Modal.tsx')

      const firstCatalog = computeCatalogContextInjection({
        ticketId: 'tk-glob-1',
        directory: wsDir,
        workspaces: [{ id: 'repo', path: wsDir }],
        rules: [],
        instructionRules: resolved.instructionRules,
        focusPaths: extracted,
        role: 'worker',
      })
      expect(firstCatalog.promptFragment).toContain('Always use accessible button labels.')
      expect(firstCatalog.promptFragment).toContain('[matched-globs]')
      expect(firstCatalog.promptFragment).not.toContain('Wrap DDL migrations in transactions.')
      expect(firstCatalog.promptFragment).toContain('superagent_read("rule/rule:db-sql")')

      const secondCatalog = computeCatalogContextInjection({
        ticketId: 'tk-glob-1',
        directory: wsDir,
        workspaces: [{ id: 'repo', path: wsDir }],
        rules: [],
        instructionRules: resolved.instructionRules,
        focusPaths: extracted,
        role: 'worker',
        confirmedHash: firstCatalog.nextHash,
      })
      expect(secondCatalog.skippedUnchanged).toBe(true)
      expect(secondCatalog.promptFragment).toBe('')
    } finally {
      store.close()
      rmDirSafe(root)
    }
  })
})
