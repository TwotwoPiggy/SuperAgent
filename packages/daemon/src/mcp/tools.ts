/** Role-partitioned MCP tool definitions shared across Antigravity, VS Code Copilot, Qoder, and DSH. */
export interface McpToolDefinition {
  name: string
  role: 'router' | 'worker' | 'shared'
  /** `'ops'` marks low-frequency diagnostic/edge tools that can be excluded in minimal `--no-ops` / `core` sessions. */
  tier?: 'core' | 'ops'
  rpcMethod: string
  description: string
  inputSchema: Record<string, unknown>
}

/**
 * Low-frequency administrative, evolution, and manual-recovery RPCs that MUST stay in Web Panel / HTTP / CLI
 * and NEVER bloat daily LLM MCP tool schemas.
 */
export const ADMIN_ONLY_RPC_METHODS = [
  'prompts_canary',
  'evolution_replay',
  'outbox_resolve',
  'guardrail_resolve',
  'guardrail_check',
] as const

export const SUPERAGENT_MCP_TOOLS: readonly McpToolDefinition[] = [
  {
    name: 'superagent_workspaces',
    role: 'router',
    rpcMethod: 'workspaces',
    description: 'List, register, or remove target project workspaces managed by the shared Super Agent Daemon.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'default'], default: 'list' },
        id: { type: 'string', description: 'Short workspace alias (defaults to folder basename)' },
        path: { type: 'string', description: 'Absolute path to the project repository (required for add)' },
        repository: { type: 'string', description: 'Optional GitHub owner/name mapped to this workspace' },
        default: { type: 'boolean', description: 'Whether this workspace is the default fallback' },
      },
    },
  },
  {
    name: 'superagent_status',
    role: 'router',
    rpcMethod: 'status',
    description: 'Get Super Agent daemon health, overview metrics, pending proactive evaluations, native IDE claim queue, and Router inbox notices/relays.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'superagent_intake',
    role: 'router',
    rpcMethod: 'intake',
    description: 'Ingest a user request or follow-up message from an IDE conversation (antigravity, dsh, copilot, qoder) into the shared Super Agent Engine.',
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', enum: ['antigravity', 'dsh', 'copilot', 'qoder'] },
        conversation_id: { type: 'string', description: 'Stable conversation or workspace session ID' },
        text: { type: 'string', description: 'Original human request text' },
        actor_id: { type: 'string', description: 'Optional sender identifier (defaults to local-operator)' },
        workspace: { type: 'string', description: 'Absolute path or registered workspace ID of the target project (essential for multi-project setups)' },
      },
      required: ['harness', 'conversation_id', 'text'],
    },
  },
  {
    name: 'superagent_route',
    role: 'router',
    rpcMethod: 'route',
    description: 'Route explicit candidates in batch: accept (creating a Ticket + Mandate + Worktree), attach (to existing ticket), stop (human cancellation), or ignore.',
    inputSchema: {
      type: 'object',
      properties: {
        decisions: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              kind: { type: 'string', enum: ['accept', 'attach', 'stop', 'ignore'] },
              trigger_id: { type: 'string' },
              ticket_id: { type: 'string' },
              title: { type: 'string' },
              worktree_name: { type: 'string' },
              acknowledgement: { type: 'string' },
              note: { type: 'string' },
              reason: { type: 'string' },
              runner_mode: { type: 'string', enum: ['headless', 'native-ide', 'remote-byom'] },
              harness: { type: 'string', enum: ['antigravity', 'copilot', 'qoder', 'dsh', 'headless', 'byom'] },
              node_id: { type: 'string', description: 'Optional target BYOM edge node ID when runner_mode is remote-byom' },
              workspace: { type: 'string', description: 'Optional target project workspace path or registered ID' },
              focus_paths: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional relative paths or globs to pre-expand matching conditional instruction rules',
              },
              allow_skills: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional skill names/wildcards to expose to this Worker (pass [] to expose none and omit activate_skill tool)',
              },
              allow_mcp: {
                type: 'array',
                items: { type: 'string' },
                description: 'Optional external MCP server names/wildcards to expose to this Worker (pass [] to expose none and omit mcp_* tools)',
              },
            },
            required: ['kind', 'trigger_id'],
          },
        },
      },
      required: ['decisions'],
    },
  },
  {
    name: 'superagent_eval_list',
    role: 'router',
    rpcMethod: 'eval_list',
    description: 'List pending proactive candidate cards waiting for semantic Router evaluation.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'superagent_eval_read',
    role: 'router',
    rpcMethod: 'eval_read',
    description: 'Read bounded thread messages, root post, or repository files/directories during an active proactive candidate assessment.',
    inputSchema: {
      type: 'object',
      properties: {
        trigger_id: { type: 'string' },
        resource: { type: 'string', enum: ['message', 'root', 'parent', 'thread', 'file', 'directory'] },
        path: { type: 'string' },
        message_id: { type: 'string' },
        cursor: { type: 'string' },
        offset: { type: 'number' },
      },
      required: ['trigger_id', 'resource'],
    },
  },
  {
    name: 'superagent_eval_decide',
    role: 'router',
    rpcMethod: 'eval_decide',
    description: 'Record semantic assessment outcome (accept, ignore, unavailable) with rule_assessments, direction, and intent_evidence.',
    inputSchema: {
      type: 'object',
      properties: {
        trigger_id: { type: 'string' },
        assessment: { type: 'object' },
      },
      required: ['trigger_id', 'assessment'],
    },
  },
  {
    name: 'superagent_reply',
    role: 'router',
    rpcMethod: 'reply',
    description: 'Queue a validated outbound channel reply (acknowledgement, answer, result, or attention) respecting the 100-word IM cap.',
    inputSchema: {
      type: 'object',
      properties: {
        purpose: { type: 'string', enum: ['acknowledgement', 'answer', 'result', 'attention'] },
        ticket_id: { type: 'string' },
        trigger_id: { type: 'string' },
        question: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['purpose', 'text'],
    },
  },
  {
    name: 'superagent_ticket_status',
    role: 'router',
    rpcMethod: 'requestStatus',
    description: 'Request a status report from an open ticket whose worker is currently idle/waiting.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' } },
      required: ['ticket_id'],
    },
  },
  {
    name: 'superagent_note',
    role: 'router',
    rpcMethod: 'note',
    description: 'Deliver a context-only note from related work to an open ticket without granting new authority.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' }, text: { type: 'string' } },
      required: ['ticket_id', 'text'],
    },
  },
  {
    name: 'superagent_read',
    role: 'shared',
    rpcMethod: 'read',
    description: 'Paginated Chain-of-Recall reader (tickets, triggers, threads, ticket/<id>, ticket/<id>/jobs, job/<id>, trigger/<id>, settings, prompts, customizations, skills, skill/<name>, rules, rule/<id>). Supports optional fields/ids projection. Workers pass ticket_id to scope access.',
    inputSchema: {
      type: 'object',
      properties: {
        resource: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
        fields: { type: 'string', description: 'Optional comma-separated field names to project on list/object results' },
        ids: { type: 'string', description: 'Optional comma-separated item IDs to fetch complete definitions' },
        ticket_id: { type: 'string', description: 'Required when called by a Worker to enforce ticket scope isolation.' },
      },
      required: ['resource'],
    },
  },
  {
    name: 'superagent_worker_claim',
    role: 'worker',
    rpcMethod: 'worker_claim',
    description: 'Claim a native-ide Ticket Assignment as an IDE Subagent (Antigravity/Copilot/Qoder/DSH), transitioning it to running and returning worktree & context.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string' },
        assignment_id: { type: 'string' },
        harness: { type: 'string', enum: ['antigravity', 'copilot', 'qoder', 'dsh'] },
        external_id: { type: 'string' },
      },
      required: ['ticket_id', 'harness'],
    },
  },
  {
    name: 'superagent_worker_inputs',
    role: 'worker',
    rpcMethod: 'worker_inputs',
    description: 'Consume newly arrived follow-up inputs or human messages for a running native-ide Worker.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' } },
      required: ['ticket_id'],
    },
  },
  {
    name: 'superagent_worker_ack',
    role: 'worker',
    rpcMethod: 'worker_ack',
    description: 'Acknowledge a human request or follow-up on this ticket before substantial work.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' }, trigger_id: { type: 'string' }, text: { type: 'string' } },
      required: ['ticket_id', 'trigger_id', 'text'],
    },
  },
  {
    name: 'submit_gate_result',
    role: 'worker',
    rpcMethod: 'worker_gate',
    description: 'Submit the structured terminal gate decision (pass, rework, human, or fail) for a Ticket stage with mandatory factual reason.',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string' },
        decision: { type: 'string', enum: ['pass', 'rework', 'human', 'fail'] },
        reason: { type: 'string' },
        summary: { type: 'string' },
        actionRequired: { type: 'string', description: 'Required when decision="human"' },
        findings: { type: 'array', items: { type: 'object' } },
        prNumber: { type: 'number' },
      },
      required: ['ticket_id', 'decision', 'reason'],
    },
  },
  {
    name: 'superagent_worker_report',
    role: 'worker',
    rpcMethod: 'worker_report',
    description: 'Report worker progress, waiting, ready, blocked, failed, or dropped status (including optional PR number or human_action).',
    inputSchema: {
      type: 'object',
      properties: {
        ticket_id: { type: 'string' },
        state: { type: 'string', enum: ['progress', 'waiting', 'ready', 'blocked', 'failed', 'dropped'] },
        summary: { type: 'string' },
        human_action: { type: 'string' },
        question_for_trigger_id: { type: 'string' },
        reply_to_trigger_id: { type: 'string' },
        pr_number: { type: 'number' },
      },
      required: ['ticket_id', 'state', 'summary'],
    },
  },
  {
    name: 'superagent_worker_handback',
    role: 'worker',
    rpcMethod: 'worker_handback',
    description: 'Hand back an out-of-scope human follow-up trigger to the Router for fresh assessment.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' }, trigger_id: { type: 'string' }, reason: { type: 'string' } },
      required: ['ticket_id', 'trigger_id', 'reason'],
    },
  },
  {
    name: 'superagent_thread_unrelated',
    role: 'worker',
    rpcMethod: 'thread_unrelated',
    description: 'Detach an unrelated subscribed thread from this ticket.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' }, thread: { type: 'string' }, reason: { type: 'string' } },
      required: ['ticket_id', 'thread', 'reason'],
    },
  },
  {
    name: 'superagent_thread_follow',
    role: 'worker',
    rpcMethod: 'thread_follow',
    description: 'Follow a related thread for read-only context.',
    inputSchema: {
      type: 'object',
      properties: { ticket_id: { type: 'string' }, thread: { type: 'string' } },
      required: ['ticket_id', 'thread'],
    },
  },
  {
    name: 'superagent_job_start',
    role: 'worker',
    rpcMethod: 'job_start',
    description: 'Execute a shell command in the isolated ticket workspace; moves to background automatically after 5s (Async ReAct Loop).',
    inputSchema: {
      type: 'object',
      properties: {
        owner_id: { type: 'string' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'number' },
        background: { type: 'boolean' },
      },
      required: ['command'],
    },
  },
  {
    name: 'superagent_job_output',
    role: 'worker',
    rpcMethod: 'job_output',
    description: 'Inspect background job status and log tail, paginate spilled command logs (offset/limit), or list active jobs.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string' },
        owner_id: { type: 'string' },
        offset: { type: 'number' },
        limit: { type: 'number' },
      },
    },
  },
  {
    name: 'superagent_job_kill',
    role: 'worker',
    rpcMethod: 'job_kill',
    description: 'Terminate a long-running background job by ID.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string' } },
      required: ['job_id'],
    },
  },
  {
    name: 'superagent_byom_nodes',
    role: 'router',
    tier: 'ops',
    rpcMethod: 'byom_nodes',
    description: 'List BYOM edge nodes or dispatch a quick diagnostic command.',
    inputSchema: {
      type: 'object',
      properties: {
        node_id: { type: 'string' },
        command: { type: 'string' },
        cwd: { type: 'string' },
        timeout_ms: { type: 'number' },
      },
    },
  },
  {
    name: 'superagent_ide_outbox',
    role: 'shared',
    rpcMethod: 'ide_outbox',
    description: 'Read and optionally consume queued outbound replies for an IDE conversation.',
    inputSchema: {
      type: 'object',
      properties: {
        harness: { type: 'string', enum: ['antigravity', 'dsh', 'copilot', 'qoder'] },
        conversation_id: { type: 'string' },
        consume: { type: 'boolean', default: true },
      },
      required: ['harness', 'conversation_id'],
    },
  },
  {
    name: 'superagent_watchdog',
    role: 'router',
    tier: 'ops',
    rpcMethod: 'watchdog',
    description: 'Run Watchdog health audit (optional safe/full self-healing).',
    inputSchema: {
      type: 'object',
      properties: {
        auto_heal: { type: 'string', enum: ['off', 'safe', 'full'], default: 'off' },
        stalled_minutes: { type: 'number' },
      },
    },
  },
  {
    name: 'superagent_benchmark',
    role: 'router',
    tier: 'ops',
    rpcMethod: 'benchmark',
    description: 'Aggregate recent ticket transcripts into token-cost, prompt-cache hit rate, and batch-packing benchmark metrics.',
    inputSchema: {
      type: 'object',
      properties: {
        recent: { type: 'number', description: 'Number of recent ticket transcripts to aggregate (default 20, max 200)' },
      },
    },
  },
]
