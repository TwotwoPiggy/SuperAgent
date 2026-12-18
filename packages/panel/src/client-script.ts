/** Self-contained, XSS-safe browser SPA controller for the Management Panel. */
export function buildPanelClientScript(apiBase = ''): string {
  return `
(() => {
  const API = ${JSON.stringify(apiBase)};
  const state = {
    lang: localStorage.getItem('superagent.lang') || 'zh',
    tab: 'overview',
    ticketFilter: 'all',
    selectedTicketId: null,
    selectedCustomizationsWs: '',
    autoRefresh: false,
    byomOutput: '',
    data: {},
  };
  let refreshTimer = null;

  const I18N = {
    zh: {
      title: 'Universal Super Agent 管控台',
      tabs: {
        overview: '运行概览',
        tickets: '工单与执行',
        threads: '事件与线程',
        policy: '策略与准入',
        prompts: '提示词热更新',
        sources: '事件源与节点',
        watchdog: 'Watchdog 巡检',
      },
      pause: '暂停调度',
      resume: '恢复调度',
      paused: '已暂停',
      running: '运行中',
      refresh: '刷新',
      autoRefresh: '自动刷新',
      save: '保存配置',
      retry: '重试',
      stop: '停止',
      inspect: '详情',
      accept: '接单',
      ignore: '忽略',
      dismiss: '忽略告警',
      reevaluate: '重评',
      kill: '终止',
      pollNow: '立即轮询',
      restore: '回滚此版',
      runAudit: '立即执行巡检',
    },
    en: {
      title: 'Universal Super Agent Panel',
      tabs: {
        overview: 'Overview',
        tickets: 'Tickets',
        threads: 'Triggers & Threads',
        policy: 'Policy & Admission',
        prompts: 'Prompts',
        sources: 'Sources & BYOM',
        watchdog: 'Watchdog',
      },
      pause: 'Pause',
      resume: 'Resume',
      paused: 'Paused',
      running: 'Running',
      refresh: 'Refresh',
      autoRefresh: 'Auto-refresh',
      save: 'Save',
      retry: 'Retry',
      stop: 'Stop',
      inspect: 'Inspect',
      accept: 'Accept',
      ignore: 'Ignore',
      dismiss: 'Dismiss',
      reevaluate: 'Reevaluate',
      kill: 'Kill',
      pollNow: 'Poll Now',
      restore: 'Restore',
      runAudit: 'Run Probe Now',
    },
  };

  const t = () => I18N[state.lang] || I18N.zh;
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  async function api(method, path, body) {
    const res = await fetch(API + path, {
      method,
      headers: {
        'x-orchestrator-request': '1',
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json.error || ('HTTP ' + res.status));
    return json;
  }

  function toast(msg) {
    const el = document.createElement('div');
    el.className = 'toast';
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), 3400);
  }

  function healthBadge(s) {
    const cls = s === 'ready' || s === 'online' || s === 'sent' || s === 'completed' ? 'ok'
      : s === 'error' || s === 'offline' || s === 'failed' || s === 'killed' ? 'err'
      : 'warn';
    return '<span class="badge ' + cls + '">' + esc(s) + '</span>';
  }

  async function loadAll() {
    const custQuery = state.selectedCustomizationsWs ? '?workspace=' + encodeURIComponent(state.selectedCustomizationsWs) : '';
    const [st, ov, tk, th, tr, dc, set, pr, src, wd, ev, byom, jobs, outbox, cust, yDrafts, bm] = await Promise.all([
      api('GET', '/api/state'),
      api('GET', '/api/overview'),
      api('GET', '/api/tickets'),
      api('GET', '/api/threads'),
      api('GET', '/api/triggers'),
      api('GET', '/api/decisions'),
      api('GET', '/api/settings'),
      api('GET', '/api/prompts'),
      api('GET', '/api/sources'),
      api('GET', '/api/watchdog'),
      api('GET', '/api/evals'),
      api('GET', '/api/byom/nodes'),
      api('GET', '/api/jobs'),
      api('GET', '/api/outbox'),
      api('GET', '/api/customizations' + custQuery).catch(() => ({})),
      api('GET', '/api/yongle/drafts' + custQuery).catch(() => ({ drafts: [] })),
      api('GET', '/api/benchmark?recent=20').catch(() => null),
    ]);
    state.data = {
      state: st, overview: ov, tickets: tk, threads: th, triggers: tr, decisions: dc,
      settings: set, prompts: pr, sources: src, watchdog: wd, evals: ev, byom, jobs, outbox, customizations: cust,
      yongleDrafts: yDrafts?.drafts || [],
      benchmark: bm,
    };
    if (state.selectedTicketId) {
      try {
        const [detail, transcript] = await Promise.all([
          api('GET', '/api/tickets/' + encodeURIComponent(state.selectedTicketId)),
          api('GET', '/api/tickets/' + encodeURIComponent(state.selectedTicketId) + '/transcript?limit=40'),
        ]);
        state.data.ticketDetail = detail;
        state.data.ticketTranscript = transcript;
      } catch {
        state.selectedTicketId = null;
      }
    }
    render();
  }

  function syncAutoRefresh() {
    if (refreshTimer) { clearInterval(refreshTimer); refreshTimer = null; }
    if (state.autoRefresh) {
      refreshTimer = setInterval(() => { loadAll().catch(() => {}); }, 5000);
    }
  }

  function renderHeader() {
    const st = state.data.state || {};
    const paused = !!st.paused;
    document.getElementById('app-header').innerHTML =
      '<div class="brand"><span>⚡ ' + esc(t().title) + '</span>' +
      '<span class="badge ' + (paused ? 'warn' : 'ok') + '">' + esc(paused ? t().paused : t().running) + '</span>' +
      '<span class="muted">workers: ' + esc(st.load?.activeWorkers ?? 0) + '/' + esc(st.load?.maxWorkers ?? 0) + '</span></div>' +
      '<div class="row">' +
      '<label class="row muted" style="gap:4px"><input type="checkbox" id="chk-auto-refresh"' + (state.autoRefresh ? ' checked' : '') + '>' + esc(t().autoRefresh) + '</label>' +
      '<button class="btn" id="btn-lang">' + (state.lang === 'zh' ? 'EN' : '中文') + '</button>' +
      '<button class="btn" id="btn-pause">' + esc(paused ? t().resume : t().pause) + '</button>' +
      '<button class="btn primary" id="btn-refresh">' + esc(t().refresh) + '</button>' +
      '</div>';
    document.getElementById('chk-auto-refresh').onchange = (e) => {
      state.autoRefresh = !!e.target.checked;
      syncAutoRefresh();
    };
    document.getElementById('btn-lang').onclick = () => {
      state.lang = state.lang === 'zh' ? 'en' : 'zh';
      localStorage.setItem('superagent.lang', state.lang);
      render();
    };
    document.getElementById('btn-pause').onclick = async () => {
      await api('POST', '/api/executor/pause', { paused: !paused });
      await loadAll();
    };
    document.getElementById('btn-refresh').onclick = () => { loadAll().catch(e => toast(e.message)); };
  }

  function renderTabs() {
    const tabs = t().tabs;
    document.getElementById('app-tabs').innerHTML = Object.entries(tabs).map(([k, label]) =>
      '<button class="' + (state.tab === k ? 'active' : '') + '" data-tab="' + k + '">' + esc(label) + '</button>'
    ).join('');
    for (const btn of document.querySelectorAll('#app-tabs button')) {
      btn.onclick = () => { state.tab = btn.dataset.tab; render(); };
    }
  }

  function renderOverview() {
    const ov = state.data.overview || {};
    const st = state.data.state || {};
    const bm = state.data.benchmark || {};
    const evals = state.data.evals?.items || [];
    const cachePct = ((Number(bm.cacheHitRate ?? 0)) * 100).toFixed(1) + '%';
    const bmRecs = Array.isArray(bm.recommendations) && bm.recommendations.length
      ? '<ul style="margin:8px 0 0 18px">' + bm.recommendations.slice(0, 3).map(r => '<li class="muted">' + esc(r) + '</li>').join('') + '</ul>'
      : '';
    const benchmarkCard = '<div class="card" style="margin-bottom:16px"><h3>Execution Efficiency &amp; Prompt Cache (recent ' + esc(bm.ticketCount ?? 0) + ' tickets)</h3>' +
      '<div class="grid" style="margin-bottom:8px">' +
      '<div><div class="muted">Packing Ratio</div><div class="stat">' + esc(bm.packingRatio ?? 0) + ' <span class="muted" style="font-size:13px">ops/call</span></div><div class="muted">Turns / 10 Ops: ' + esc(bm.turnsPer10LogicalOps ?? 0) + '</div></div>' +
      '<div><div class="muted">Prompt Cache Hit Rate</div><div class="stat">' + esc(cachePct) + '</div><div class="muted">' + esc(bm.cacheReadTokens ?? 0) + ' / ' + esc(bm.inputTokens ?? 0) + ' input tokens</div></div>' +
      '<div><div class="muted">Equivalent Tokens (eq_tokens)</div><div class="stat">' + esc(bm.totalEqTokens ?? 0) + '</div><div class="muted">Avg / ticket: ' + esc(bm.avgEqTokensPerTicket ?? 0) + '</div></div>' +
      '</div>' + bmRecs + '</div>';
    const healthRows = Object.entries(st.health || {}).map(([k, v]) =>
      '<tr><td><code>' + esc(k) + '</code></td><td>' + healthBadge(v.state) + '</td><td>' + esc(v.detail) + '</td></tr>'
    ).join('');
    const attention = (ov.attentionTickets || []).map(tk =>
      '<tr><td><code>' + esc(tk.ticket_id.slice(0, 10)) + '</code></td><td>' + esc(tk.title) +
      (tk.attention?.question ? '<div class="muted" style="margin-top:4px">' + esc(tk.attention.question) + '</div>' : '') +
      '</td><td><span class="badge">' + esc(tk.state) + '</span></td>' +
      '<td><div class="row" style="gap:6px">' +
      '<input data-attn-input="' + esc(tk.ticket_id) + '" placeholder="Reply to resume worker..." style="min-width:160px;flex:1">' +
      '<button class="btn primary" data-attn-reply="' + esc(tk.ticket_id) + '">Reply</button>' +
      '</div></td></tr>'
    ).join('') || '<tr><td colspan="4" class="muted">暂无待关注工单 / No attention tickets</td></tr>';

    const evalRows = evals.map(ev => {
      const trig = ev.card?.trigger || {};
      const strength = ev.card?.strength || 'inferred';
      return '<tr><td><code>' + esc(String(ev.triggerId).slice(0, 10)) + '</code></td>' +
        '<td><span class="badge">' + esc(strength) + '</span></td>' +
        '<td>' + esc(trig.preview || '') + '</td>' +
        '<td class="row">' +
        (strength === 'explicit'
          ? '<button class="btn primary" data-eval-act="accept" data-tid="' + esc(ev.triggerId) + '" data-title="' + esc(String(trig.preview || 'Task').slice(0, 80)) + '">' + esc(t().accept) + '</button>'
          : '') +
        '<button class="btn" data-eval-act="ignore" data-tid="' + esc(ev.triggerId) + '">' + esc(t().ignore) + '</button>' +
        '</td></tr>';
    }).join('') || '<tr><td colspan="4" class="muted">暂无待审批候选 / No pending evaluations</td></tr>';

    return '<div class="grid">' +
      '<div class="card"><h3>Open Tickets</h3><div class="stat">' + esc(ov.counts?.openTickets ?? 0) + '</div><div class="muted">Need attention: ' + esc(ov.counts?.attention ?? 0) + '</div></div>' +
      '<div class="card"><h3>Active Evals</h3><div class="stat">' + esc(ov.counts?.evaluating ?? 0) + '</div><div class="muted">Pending triggers: ' + esc(ov.counts?.pendingTriggers ?? 0) + '</div></div>' +
      '<div class="card"><h3>24h Flow & Jobs</h3><div class="stat">' + esc(ov.flow?.accepted ?? 0) + ' / ' + esc(ov.flow?.judged ?? 0) + '</div><div class="muted">Running jobs: ' + esc(ov.counts?.runningJobs ?? 0) + ' | Outbox: ' + esc(ov.counts?.pendingOutbox ?? 0) + '</div></div>' +
      '<div class="card"><h3>Native & BYOM</h3><div class="stat">' + esc(ov.nativePending ?? 0) + ' / ' + esc(ov.byomOnline ?? 0) + '</div><div class="muted">Native Claims / Online BYOM Nodes</div></div>' +
      '</div>' +
      benchmarkCard +
      '<div class="card" style="margin-bottom:16px"><h3>Pending Evaluations (' + evals.length + ')</h3><table><thead><tr><th>Trigger</th><th>Strength</th><th>Preview</th><th>Actions</th></tr></thead><tbody>' + evalRows + '</tbody></table></div>' +
      '<div class="grid">' +
      '<div class="card"><h3>Health Board</h3><table><thead><tr><th>Component</th><th>State</th><th>Detail</th></tr></thead><tbody>' + healthRows + '</tbody></table></div>' +
      '<div class="card"><h3>Attention Queue</h3><table><thead><tr><th>Ticket</th><th>Title &amp; Question</th><th>State</th><th>Reply</th></tr></thead><tbody>' + attention + '</tbody></table></div>' +
      '</div>';
  }

  function renderTickets() {
    const items = (state.data.tickets?.items || []).filter(tk => state.ticketFilter === 'all' || String(tk.state).startsWith(state.ticketFilter));
    const workspaces = state.data.settings?.settings?.workspaces || [];
    const nodes = (state.data.byom?.nodes || []).filter(n => n.status === 'online');
    const jobs = state.data.jobs?.items || [];

    const intakeCard = '<div class="card" style="margin-bottom:16px"><h3>Quick Task Intake</h3>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      '<input id="intake-text" placeholder="Describe task to dispatch..." style="flex:1;min-width:260px">' +
      '<select id="intake-ws" style="width:170px"><option value="">Default workspace</option>' +
      workspaces.map(w => '<option value="' + esc(w.id) + '">' + esc(w.id) + '</option>').join('') +
      '</select>' +
      '<select id="intake-mode" style="width:140px"><option value="native-ide">native-ide</option><option value="headless">headless</option><option value="remote-byom">remote-byom</option></select>' +
      '<select id="intake-node" style="width:160px"><option value="">Auto BYOM node</option>' +
      nodes.map(n => '<option value="' + esc(n.nodeId) + '">' + esc(n.nodeId) + '</option>').join('') +
      '</select>' +
      '<button class="btn primary" id="btn-quick-intake">Create & Route</button>' +
      '</div></div>';

    const rows = items.map(tk =>
      '<tr><td><code>' + esc(tk.ticket_id.slice(0, 12)) + '</code></td>' +
      '<td>' + esc(tk.title) + '</td>' +
      '<td><code>' + esc(tk.workspace_dir || '-') + '</code></td>' +
      '<td><span class="badge">' + esc(tk.state) + '</span></td>' +
      '<td>' + esc(tk.strength) + '</td>' +
      '<td class="row">' +
      '<button class="btn" data-act="inspect" data-id="' + esc(tk.ticket_id) + '">' + esc(t().inspect) + '</button>' +
      '<button class="btn" data-act="retry" data-id="' + esc(tk.ticket_id) + '" data-state="' + esc(tk.state) + '">' + esc(t().retry) + '</button>' +
      '<button class="btn danger" data-act="stop" data-id="' + esc(tk.ticket_id) + '">' + esc(t().stop) + '</button>' +
      '</td></tr>'
    ).join('') || '<tr><td colspan="6" class="muted">No tickets</td></tr>';

    const jobRows = jobs.slice(-15).reverse().map(j =>
      '<tr><td><code>' + esc(j.id) + '</code></td><td><code>' + esc(String(j.ownerId).slice(0, 10)) + '</code></td><td><code>' + esc(j.command.slice(0, 70)) + '</code></td><td>' + healthBadge(j.status) + '</td>' +
      '<td>' + (j.status === 'running' ? '<button class="btn danger" data-kill-job="' + esc(j.id) + '">' + esc(t().kill) + '</button>' : esc(j.exitCode ?? '-')) + '</td></tr>'
    ).join('') || '<tr><td colspan="5" class="muted">No background jobs</td></tr>';

    let detail = '';
    if (state.data.ticketDetail) {
      const trEntries = state.data.ticketTranscript?.entries || [];
      detail = '<div class="grid" style="margin-top:16px">' +
        '<div class="card"><h3>Ticket Detail & Note</h3>' +
        '<div class="row" style="margin-bottom:10px"><input id="ticket-note-text" placeholder="Send corrective note to this ticket..." style="flex:1"><button class="btn primary" id="btn-send-note">Send Note</button></div>' +
        '<pre>' + esc(JSON.stringify(state.data.ticketDetail, null, 2)) + '</pre></div>' +
        '<div class="card"><h3>Execution Transcript (' + trEntries.length + ')</h3><pre>' + esc(JSON.stringify(trEntries, null, 2)) + '</pre></div>' +
        '</div>';
    }

    return intakeCard +
      '<div class="card"><div class="row" style="margin-bottom:12px"><h3>Tickets</h3>' +
      '<select id="ticket-filter" style="width:180px">' +
      ['all', 'working', 'person', 'idle', 'completed', 'dropped', 'stopped'].map(f => '<option value="' + f + '"' + (state.ticketFilter === f ? ' selected' : '') + '>' + f + '</option>').join('') +
      '</select></div>' +
      '<table><thead><tr><th>ID</th><th>Title</th><th>Workspace</th><th>State</th><th>Strength</th><th>Actions</th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
      detail +
      '<div class="card" style="margin-top:16px"><h3>Async Background Jobs</h3><table><thead><tr><th>Job ID</th><th>Owner</th><th>Command</th><th>Status</th><th>Action</th></tr></thead><tbody>' + jobRows + '</tbody></table></div>';
  }

  function renderThreads() {
    const triggers = (state.data.triggers?.items || []).slice(0, 20).map(tr =>
      '<tr><td><code>' + esc(tr.trigger_id.slice(0, 10)) + '</code></td><td>' + esc(tr.source) + '</td><td>' + esc(tr.actor) + '</td><td>' + esc(tr.preview) + '</td>' +
      '<td><button class="btn" data-reeval="' + esc(tr.trigger_id) + '">' + esc(t().reevaluate) + '</button></td></tr>'
    ).join('');
    const threads = (state.data.threads?.items || []).slice(0, 20).map(th =>
      '<tr><td><code>' + esc(th.thread) + '</code></td><td>' + esc(th.tickets.join(', ')) + '</td><td>' + esc(th.pending) + '</td><td>' + (th.evaluating ? '<span class="badge warn">evaluating</span>' : '-') + '</td></tr>'
    ).join('');
    const decisions = (state.data.decisions?.items || []).slice(0, 20).map(d =>
      '<tr><td><code>' + esc(d.decision_id.slice(0, 10)) + '</code></td><td>' + esc(d.kind) + '</td><td>' + esc(d.reason) + '</td><td>' + esc(d.at) + '</td>' +
      '<td>' + (d.kind === 'unavailable' && !d.dismissed ? '<button class="btn" data-dismiss="' + esc(d.decision_id) + '">' + esc(t().dismiss) + '</button>' : '-') + '</td></tr>'
    ).join('');
    const outboxItems = (state.data.outbox?.items || []).slice(0, 20).map(o =>
      '<tr><td><code>' + esc(String(o.id).slice(0, 10)) + '</code> <span class="muted">g' + esc(o.deliveryGeneration ?? 1) + '</span></td><td>' + esc(o.channel?.source || '-') + '</td><td>' + healthBadge(o.status) + '</td><td>' + esc(String(o.text || '').slice(0, 80)) + '</td>' +
      '<td class="row">' +
      ((o.status === 'reply_unknown' || o.status === 'reply_failed')
        ? '<button class="btn" data-outbox-act="confirm" data-outbox-id="' + esc(o.id) + '">确认已达</button>' +
          '<button class="btn primary" data-outbox-act="resend" data-outbox-id="' + esc(o.id) + '">新键重发</button>'
        : '-') +
      '</td></tr>'
    ).join('') || '<tr><td colspan="5" class="muted">No outbox entries</td></tr>';

    return '<div class="grid">' +
      '<div class="card"><h3>Recent Triggers</h3><table><thead><tr><th>ID</th><th>Source</th><th>Actor</th><th>Preview</th><th>Action</th></tr></thead><tbody>' + triggers + '</tbody></table></div>' +
      '<div class="card"><h3>Threads</h3><table><thead><tr><th>Thread</th><th>Tickets</th><th>Pending</th><th>Eval</th></tr></thead><tbody>' + threads + '</tbody></table></div>' +
      '</div><div class="grid">' +
      '<div class="card"><h3>Decisions</h3><table><thead><tr><th>ID</th><th>Kind</th><th>Reason</th><th>At</th><th>Action</th></tr></thead><tbody>' + decisions + '</tbody></table></div>' +
      '<div class="card"><h3>Outbound Outbox</h3><table><thead><tr><th>ID / Gen</th><th>Channel</th><th>Status</th><th>Text</th><th>Action</th></tr></thead><tbody>' + outboxItems + '</tbody></table></div>' +
      '</div>';
  }

  function renderPolicy() {
    const s = state.data.settings?.settings || {};
    const rev = state.data.settings?.revisions || {};
    const b = s.bridges || { zhifangsi: true, yongle: true, sansheng: true, agyFast: true };
    const c = s.customizations || { ecosystemCompat: true, enableExternalMcp: true, disabledRules: [], disabledSkills: [], disabledMcpServers: [] };
    const cust = state.data.customizations || {};
    const workspaces = s.workspaces || state.data.state?.workspaces || [];

    const custWsOpts = ['<option value="">(Default Workspace)</option>']
      .concat(workspaces.map(w => '<option value="' + esc(w.id) + '"' + (state.selectedCustomizationsWs === w.id ? ' selected' : '') + '>' + esc(w.id + ' — ' + w.path) + '</option>'))
      .join('');

    const ruleRows = (cust.instructionRules || []).map(r =>
      '<tr><td><code>' + esc(r.id) + '</code></td><td><span class="badge ' + (r.scope === 'project' ? 'ok' : '') + '">' + esc(r.scope) + '</span></td><td>' + esc(r.alwaysApply ? 'always' : (r.globs || []).join(', ') || 'conditional') + '</td><td><code>' + esc(r.sourcePath) + '</code></td></tr>'
    ).join('') || '<tr><td colspan="4" class="muted">No instruction rules resolved</td></tr>';

    const skillRows = (cust.skills || []).map(sk =>
      '<tr><td><code>' + esc(sk.name) + '</code></td><td><span class="badge ' + (sk.scope === 'project' ? 'ok' : '') + '">' + esc(sk.scope) + '</span></td><td>' + esc(sk.description) + '</td><td><code>' + esc(sk.sourcePath) + '</code></td></tr>'
    ).join('') || '<tr><td colspan="4" class="muted">No skills resolved</td></tr>';

    const mcpRows = (cust.mcpServers || []).map(m =>
      '<tr><td><code>' + esc(m.name) + '</code></td><td><span class="badge ' + (m.scope === 'project' ? 'ok' : '') + '">' + esc(m.scope) + '</span></td><td><code>' + esc(m.transport) + '</code></td><td>' + esc(m.trust || 'default') + (m.eager ? ' <span class="badge warn">eager</span>' : '') + '</td><td><code>' + esc(m.sourcePath) + '</code></td></tr>'
    ).join('') || '<tr><td colspan="5" class="muted">No external MCP servers configured</td></tr>';

    const hookRows = (cust.hooks || []).map(h => {
      const evts = Array.from(new Set((h.handlers || []).map(item => item.event))).join(', ');
      return '<tr><td><code>' + esc(h.id) + '</code></td><td><span class="badge ' + (h.scope === 'project' ? 'ok' : '') + '">' + esc(h.scope) + '</span></td><td><code>' + esc(h.format) + '</code></td><td>' + esc(evts || '-') + ' (' + esc((h.handlers || []).length) + ')</td><td><code>' + esc(h.sourcePath) + '</code></td></tr>';
    }).join('') || '<tr><td colspan="5" class="muted">No lifecycle hooks resolved</td></tr>';

    const fmtAllowInput = (arr) => Array.isArray(arr) ? (arr.length === 0 ? '[]' : arr.join(',')) : '';

    return '<div class="grid">' +
      '<div class="card"><h3>Eval Settings (rev ' + esc(rev.eval ?? 0) + ')</h3>' +
      '<label class="muted">Mode</label><select id="eval-mode">' +
      ['off', 'observe', 'auto'].map(m => '<option value="' + m + '"' + (s.eval?.mode === m ? ' selected' : '') + '>' + m + '</option>').join('') +
      '</select>' +
      '<label class="muted" style="display:block;margin-top:8px">Timeout (s)</label><input id="eval-timeout" type="number" value="' + esc(s.eval?.timeoutSeconds ?? 120) + '">' +
      '<label class="row muted" style="margin-top:10px;justify-content:flex-start"><input id="eval-auto-headless" type="checkbox"' + (s.eval?.autoAssessHeadless ? ' checked' : '') + '> Auto-assess unattended proactive triggers via LLM</label>' +
      '<div style="margin-top:12px"><button class="btn primary" id="save-eval">' + esc(t().save) + '</button></div></div>' +

      '<div class="card"><h3>Executor Settings (rev ' + esc(rev.executor ?? 0) + ')</h3>' +
      '<label class="muted">Mode</label><select id="exec-mode">' +
      ['hybrid', 'headless', 'native', 'byom'].map(m => '<option value="' + m + '"' + (s.executor?.mode === m ? ' selected' : '') + '>' + m + '</option>').join('') +
      '</select>' +
      '<label class="muted" style="display:block;margin-top:8px">Runner</label><select id="exec-runner">' +
      ['auto', 'dsh-cli', 'openai-compat'].map(r => '<option value="' + r + '"' + (s.executor?.runner === r ? ' selected' : '') + '>' + r + '</option>').join('') +
      '</select>' +
      '<label class="muted" style="display:block;margin-top:8px">Max Workers</label><input id="exec-max" type="number" value="' + esc(s.executor?.maxWorkers ?? 3) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">External Write Guardrail</label><select id="exec-ext-write">' +
      ['assisted', 'confirm', 'allow'].map(m => '<option value="' + m + '"' + ((s.executor?.externalWriteMode || 'assisted') === m ? ' selected' : '') + '>' + m + '</option>').join('') +
      '</select>' +
      '<label class="muted" style="display:block;margin-top:8px">Stage Gate Pipeline</label><select id="exec-gate-pipe">' +
      ['auto-headless', 'always', 'off'].map(m => '<option value="' + m + '"' + ((s.executor?.gatePipeline || 'auto-headless') === m ? ' selected' : '') + '>' + m + '</option>').join('') +
      '</select>' +
      '<label class="muted" style="display:block;margin-top:8px">ProcWatch Stall Timeout (s)</label><input id="exec-stall-sec" type="number" value="' + esc(s.executor?.stallTimeoutSeconds ?? 180) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Blocked Commands (comma-separated)</label><input id="exec-blocked" value="' + esc((s.executor?.blockedCommands || []).join(',')) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Default BYOM Node ID</label><input id="exec-byom-node" value="' + esc(s.executor?.byomDefaultNode || '') + '">' +
      '<label class="row muted" style="margin-top:8px;justify-content:flex-start"><input id="exec-byom-fallback" type="checkbox"' + (s.executor?.byomFallbackLocal ? ' checked' : '') + '> Fallback to local headless if BYOM node offline</label>' +
      '<div style="margin-top:12px"><button class="btn primary" id="save-exec">' + esc(t().save) + '</button></div></div>' +

      '<div class="card"><h3>Ecosystem Bridges (rev ' + esc(rev.bridges ?? 0) + ')</h3>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="br-zhifangsi" type="checkbox"' + (b.zhifangsi ? ' checked' : '') + '> 职方司 (zhifangsi)</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="br-yongle" type="checkbox"' + (b.yongle ? ' checked' : '') + '> 永乐大典 (yongle-dadian)</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="br-sansheng" type="checkbox"' + (b.sansheng ? ' checked' : '') + '> 三省六部 (sansheng-liubu)</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="br-agy-fast" type="checkbox"' + (b.agyFast !== false ? ' checked' : '') + '> AGY-Fast 批处理加速 (agy-fast)</label>' +
      '<div style="margin-top:12px"><button class="btn primary" id="save-bridges">' + esc(t().save) + '</button></div>' +
      '<div style="margin-top:12px"><h4>永乐大典待确认草稿 (' + (state.data.yongleDrafts || []).length + ')</h4>' +
      ((state.data.yongleDrafts || []).length
        ? (state.data.yongleDrafts || []).slice(0, 8).map(d =>
            '<div style="padding:8px;margin:6px 0;border:1px solid #2b3240;border-radius:6px">' +
            '<div><b>' + esc(d.title) + '</b> <span class="badge">' + esc(d.level) + '</span>' + (d.sourceTicketId ? ' <code>' + esc(d.sourceTicketId.slice(0, 10)) + '</code>' : '') + '</div>' +
            '<div class="muted" style="font-size:12px;margin:4px 0">' + esc(d.summary || '(no summary)') + '</div>' +
            '<div class="row" style="justify-content:flex-start;gap:6px">' +
            '<button class="btn" data-confirm-yongle-draft="' + esc(d.id) + '" data-target-level="project">确认入项目库 (project)</button>' +
            '<button class="btn" data-confirm-yongle-draft="' + esc(d.id) + '" data-target-level="user">确认入个人库 (user)</button>' +
            '</div></div>'
          ).join('')
        : '<div class="muted" style="font-size:12px">暂无待确认复盘草稿</div>') +
      '</div>' +
      '<hr style="margin:16px 0;border:none;border-top:1px solid #2b3240">' +
      '<h3>Global & Project Customizations (rev ' + esc(rev.customizations ?? 0) + ')</h3>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="cust-compat" type="checkbox"' + (c.ecosystemCompat !== false ? ' checked' : '') + '> Ecosystem Compat (AGENTS.md / CLAUDE.md / .agents / .mcp.json)</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="cust-mcp" type="checkbox"' + (c.enableExternalMcp !== false ? ' checked' : '') + '> Enable External MCP Client Hub</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="cust-hooks" type="checkbox"' + (c.enableHooks !== false ? ' checked' : '') + '> Enable Lifecycle Hooks (0-Token PreToolUse / PostToolUse / Stop)</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="cust-sess-hooks" type="checkbox"' + (c.enableSessionStartHooks === true ? ' checked' : '') + '> Enable SessionStart Hooks (2 KiB cap)</label>' +
      '<label class="row" style="justify-content:flex-start;margin:8px 0"><input id="cust-global-eco-hooks" type="checkbox"' + (c.enableGlobalEcosystemHooks === true ? ' checked' : '') + '> Inherit Global Host IDE Hooks (~/.gemini / ~/.claude)</label>' +
      '<label class="muted" style="display:block;margin-top:8px">Disabled Rules (comma-separated)</label><input id="cust-dis-rules" value="' + esc((c.disabledRules || []).join(',')) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Disabled Skills (comma-separated)</label><input id="cust-dis-skills" value="' + esc((c.disabledSkills || []).join(',')) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Disabled MCP Servers (comma-separated)</label><input id="cust-dis-mcp" value="' + esc((c.disabledMcpServers || []).join(',')) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Disabled Hooks (comma-separated)</label><input id="cust-dis-hooks" value="' + esc((c.disabledHooks || []).join(',')) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Allow Global Skills (blank=all, []=none, * wildcard)</label><input id="cust-allow-skills" value="' + esc(fmtAllowInput(c.allowGlobalSkills)) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Allow Global MCP Servers (blank=all, []=none, * wildcard)</label><input id="cust-allow-mcp" value="' + esc(fmtAllowInput(c.allowGlobalMcpServers)) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Allow Global Rules (blank=all, []=none, * wildcard)</label><input id="cust-allow-rules" value="' + esc(fmtAllowInput(c.allowGlobalRules)) + '">' +
      '<label class="muted" style="display:block;margin-top:8px">Allow Global Hooks (blank=all, []=none, * wildcard)</label><input id="cust-allow-hooks" value="' + esc(fmtAllowInput(c.allowGlobalHooks)) + '">' +
      '<div style="margin-top:12px"><button class="btn primary" id="save-customizations">' + esc(t().save) + '</button></div></div>' +
      '</div>' +

      '<div class="card" style="margin-bottom:16px"><div class="row" style="margin-bottom:12px"><h3>Resolved Customizations Inspector</h3>' +
      '<select id="cust-ws-select" style="width:320px">' + custWsOpts + '</select></div>' +
      '<div class="muted" style="margin-bottom:10px">Workspace: <code>' + esc(cust.workspaceDir || '(global only)') + '</code> | Policy Rules: <code>' + esc((cust.effectivePolicyRules || []).length) + '</code> | Hooks: <code>' + esc((cust.hooks || []).length) + '</code></div>' +
      '<h4>Instruction Rules (' + (cust.instructionRules || []).length + ')</h4>' +
      '<table style="margin-bottom:14px"><thead><tr><th>ID</th><th>Scope</th><th>Mode</th><th>Source</th></tr></thead><tbody>' + ruleRows + '</tbody></table>' +
      '<h4>Skills (' + (cust.skills || []).length + ')</h4>' +
      '<table style="margin-bottom:14px"><thead><tr><th>Name</th><th>Scope</th><th>Description</th><th>Source</th></tr></thead><tbody>' + skillRows + '</tbody></table>' +
      '<h4>External MCP Servers (' + (cust.mcpServers || []).length + ')</h4>' +
      '<table style="margin-bottom:14px"><thead><tr><th>Name</th><th>Scope</th><th>Transport</th><th>Trust</th><th>Source</th></tr></thead><tbody>' + mcpRows + '</tbody></table>' +
      '<h4>Lifecycle Hooks (' + (cust.hooks || []).length + ')</h4>' +
      '<table><thead><tr><th>ID</th><th>Scope</th><th>Format</th><th>Events</th><th>Source</th></tr></thead><tbody>' + hookRows + '</tbody></table>' +
      '</div>' +

      '<div class="card"><h3>Policy JSON (rev ' + esc(rev.policy ?? 0) + ')</h3>' +
      '<textarea id="policy-json" style="min-height:220px">' + esc(JSON.stringify(s.policy || {}, null, 2)) + '</textarea>' +
      '<div style="margin-top:10px"><button class="btn primary" id="save-policy">' + esc(t().save) + '</button></div></div>';
  }

  function renderPrompts() {
    const pr = state.data.prompts?.current || { revision: 0, config: {} };
    const history = state.data.prompts?.history || [];
    const canary = state.data.prompts?.canary || null;
    const canaryEval = state.data.prompts?.canaryEvaluation || null;
    const cfg = pr.config || {};
    const histRows = history.map(h =>
      '<tr><td><code>#' + esc(h.revision) + '</code></td><td>' + esc(h.source) + '</td><td>' + esc(h.savedAt) + '</td>' +
      '<td>' + (h.revision !== pr.revision ? '<button class="btn" data-restore-prompt="' + esc(h.revision) + '">' + esc(t().restore) + '</button>' : '<span class="badge ok">current</span>') + '</td></tr>'
    ).join('') || '<tr><td colspan="4" class="muted">No saved revisions yet</td></tr>';

    const recCls = canaryEval?.recommendation === 'promote' ? 'ok' : canaryEval?.recommendation === 'rollback' ? 'err' : 'warn';
    const baselineAvgEqTokens = Number(canaryEval?.baseline?.avgEqTokens ?? 0).toFixed(1);
    const candidateAvgEqTokens = Number(canaryEval?.candidate?.avgEqTokens ?? 0).toFixed(1);
    const baselineAvgTurns = Number(canaryEval?.baseline?.avgTurns ?? 0).toFixed(1);
    const candidateAvgTurns = Number(canaryEval?.candidate?.avgTurns ?? 0).toFixed(1);
    const canaryBanner = canary
      ? '<div class="card" style="margin-bottom:16px"><h3>RSI Canary Greyscale Active (' + esc(canary.trafficPercent) + '% traffic)' +
        (canaryEval ? ' <span class="badge ' + recCls + '">' + esc(canaryEval.recommendation) + '</span>' : '') + '</h3>' +
        '<div class="muted" style="margin-bottom:6px">Baseline <code>#' + esc(canary.baselineRevision) + '</code> (' + esc(canary.stats?.baselineCompleted ?? 0) + '/' + esc(canary.stats?.baselineTickets ?? 0) + ') vs Candidate <code>#' + esc(canary.candidateRevision) + '</code> (' + esc(canary.stats?.candidateCompleted ?? 0) + '/' + esc(canary.stats?.candidateTickets ?? 0) + ')</div>' +
        (canaryEval
          ? '<div class="muted" style="margin-bottom:6px">Avg eq_tokens: Baseline <code>' + esc(baselineAvgEqTokens) + '</code> vs Candidate <code>' + esc(candidateAvgEqTokens) + '</code> | Avg Turns: Baseline <code>' + esc(baselineAvgTurns) + '</code> vs Candidate <code>' + esc(candidateAvgTurns) + '</code></div>' +
            '<div class="muted" style="margin-bottom:8px">' + esc(canaryEval.reason || '') + '</div>'
          : '') +
        '<div class="row"><button class="btn primary" id="btn-canary-promote">Promote Candidate (100%)</button><button class="btn danger" id="btn-canary-rollback">Rollback to Baseline</button></div></div>'
      : '';

    return canaryBanner + '<div class="grid">' +
      '<div class="card"><h3>Prompts Revision #' + esc(pr.revision) + '</h3>' +
      '<label class="muted">Communication</label><textarea id="pr-comm">' + esc(cfg.communication || '') + '</textarea>' +
      '<label class="muted" style="display:block;margin-top:8px">Ticket Scope</label><textarea id="pr-scope">' + esc(cfg.scope || '') + '</textarea>' +
      '<label class="muted" style="display:block;margin-top:8px">Delivery Requirements</label><textarea id="pr-delivery">' + esc(cfg.delivery || '') + '</textarea>' +
      '<div style="margin-top:12px" class="row"><button class="btn primary" id="save-prompts">' + esc(t().save) + '</button>' +
      '<button class="btn" id="start-canary-prompts">Start 50% Canary</button></div>' +
      '</div>' +
      '<div class="card"><h3>Revision History</h3><table><thead><tr><th>Rev</th><th>Source</th><th>Saved At</th><th>Action</th></tr></thead><tbody>' + histRows + '</tbody></table></div>' +
      '</div>';
  }

  function renderSources() {
    const workspaces = state.data.settings?.settings?.workspaces || state.data.state?.workspaces || [];
    const wsRows = workspaces.map(w =>
      '<tr><td><code>' + esc(w.id) + '</code></td>' +
      '<td><code>' + esc(w.path) + '</code></td>' +
      '<td>' + esc(w.repository || '-') + '</td>' +
      '<td>' + (w.default ? '<span class="badge ok">default</span>' : '-') + '</td>' +
      '<td class="row">' +
      (w.default ? '' : '<button class="btn" data-ws-act="default" data-ws-id="' + esc(w.id) + '">Set Default</button>') +
      '<button class="btn danger" data-ws-act="remove" data-ws-id="' + esc(w.id) + '">Remove</button>' +
      '</td></tr>'
    ).join('') || '<tr><td colspan="5" class="muted">No registered workspaces</td></tr>';

    const wsCard = '<div class="card" style="margin-bottom:16px"><h3>Registered Workspaces</h3>' +
      '<table style="margin-bottom:12px"><thead><tr><th>ID</th><th>Path</th><th>Repository</th><th>Default</th><th>Actions</th></tr></thead><tbody>' + wsRows + '</tbody></table>' +
      '<div class="row" style="gap:8px;flex-wrap:wrap">' +
      '<input id="ws-id" placeholder="Alias (optional)" style="width:150px">' +
      '<input id="ws-path" placeholder="Absolute project path (e.g. D:/Repos/my-app)" style="flex:1;min-width:260px">' +
      '<input id="ws-repo" placeholder="GitHub owner/repo (optional)" style="width:200px">' +
      '<label class="row" style="gap:4px"><input id="ws-default" type="checkbox"> Default</label>' +
      '<button class="btn primary" id="ws-add-btn">Add Workspace</button>' +
      '</div></div>';

    const nodes = state.data.byom?.nodes || [];
    const nodeRows = nodes.map(n =>
      '<tr><td><code>' + esc(n.nodeId) + '</code></td><td>' + esc(n.hostname) + ' (' + esc(n.platform) + ')</td><td><code>' + esc((n.workspaces || []).join(', ')) + '</code></td><td>' + healthBadge(n.status) + '</td><td>' + esc(n.lastHeartbeatAt) + '</td></tr>'
    ).join('') || '<tr><td colspan="5" class="muted">No BYOM nodes connected. Run: superagent node --server http://127.0.0.1:3088</td></tr>';

    const byomCard = '<div class="card" style="margin-bottom:16px"><h3>BYOM Remote Nodes (' + nodes.length + ')</h3>' +
      '<table style="margin-bottom:12px"><thead><tr><th>Node ID</th><th>Host</th><th>Workspaces</th><th>Status</th><th>Last Heartbeat</th></tr></thead><tbody>' + nodeRows + '</tbody></table>' +
      '<div class="row" style="gap:8px">' +
      '<select id="byom-target" style="width:200px">' +
      (nodes.length ? nodes.map(n => '<option value="' + esc(n.nodeId) + '">' + esc(n.nodeId) + '</option>').join('') : '<option value="">No node</option>') +
      '</select>' +
      '<input id="byom-cmd" placeholder="Diagnostic command (e.g. git status)" style="flex:1">' +
      '<button class="btn primary" id="btn-byom-run">Run on Node</button></div>' +
      (state.byomOutput ? '<pre style="margin-top:10px">' + esc(state.byomOutput) + '</pre>' : '') +
      '</div>';

    const sources = (state.data.sources || []).map(src =>
      '<tr><td><code>' + esc(src.kind) + '</code><div class="muted">' + esc(state.lang === 'zh' ? src.title.zh : src.title.en) + '</div></td>' +
      '<td><label class="row" style="justify-content:flex-start"><input type="checkbox" data-src-enabled="' + esc(src.kind) + '"' + (src.enabled ? ' checked' : '') + '> ' + (src.enabled ? 'enabled' : 'off') + '</label></td>' +
      '<td><textarea style="min-height:80px" data-src-cfg="' + esc(src.kind) + '">' + esc(JSON.stringify(src.config, null, 2)) + '</textarea></td>' +
      '<td class="row">' +
      '<button class="btn primary" data-src-save="' + esc(src.kind) + '" data-src-rev="' + esc(src.revision ?? 0) + '">' + esc(t().save) + '</button>' +
      (src.canPoll ? '<button class="btn" data-src-poll="' + esc(src.kind) + '">' + esc(t().pollNow) + '</button>' : '') +
      '</td></tr>'
    ).join('');

    return wsCard + byomCard +
      '<div class="card"><h3>Event Sources (Hot-Reloadable)</h3><table><thead><tr><th>Source</th><th>Status</th><th>Config JSON</th><th>Actions</th></tr></thead><tbody>' + sources + '</tbody></table></div>';
  }

  function renderWatchdog() {
    const wd = state.data.watchdog || {};
    const findings = (wd.findings || []).map(f =>
      '<tr><td>' + healthBadge(f.severity === 'error' ? 'error' : f.severity === 'warn' ? 'warn' : 'ready') + '</td><td><code>' + esc(f.kind) + '</code></td><td>' + esc(f.detail) + '</td><td>' + esc(f.recommendedAction) + '</td></tr>'
    ).join('') || '<tr><td colspan="4" class="muted">No anomalies detected</td></tr>';
    const actions = (wd.actionsTaken || []).map(a => '<li>' + esc(a) + '</li>').join('') || '<li class="muted">None</li>';

    return '<div class="card" style="margin-bottom:16px"><div class="row" style="margin-bottom:12px"><h3>Watchdog Control Loop</h3>' +
      '<div class="row"><select id="wd-heal" style="width:150px"><option value="off">heal: off</option><option value="safe" selected>heal: safe</option><option value="full">heal: full</option></select>' +
      '<button class="btn primary" id="btn-wd-run">' + esc(t().runAudit) + '</button></div></div>' +
      '<div class="muted" style="margin-bottom:10px">Last checked: ' + esc(wd.checkedAt || '-') + ' | Exit code: <code>' + esc(wd.exitCode ?? '-') + '</code> | Healthy: <code>' + esc(String(wd.healthy ?? '-')) + '</code></div>' +
      '<table><thead><tr><th>Severity</th><th>Kind</th><th>Detail</th><th>Recommendation</th></tr></thead><tbody>' + findings + '</tbody></table>' +
      '<h3 style="margin-top:16px">Actions Taken</h3><ul>' + actions + '</ul>' +
      (wd.semanticAnalysis ? '<h3>Semantic Analysis</h3><pre>' + esc(wd.semanticAnalysis) + '</pre>' : '') +
      '</div>';
  }

  function bindTabActions() {
    if (state.tab === 'overview') {
      for (const b of document.querySelectorAll('button[data-eval-act]')) {
        b.onclick = async () => {
          try {
            const act = b.dataset.evalAct;
            const triggerId = b.dataset.tid;
            if (act === 'accept') {
              await api('POST', '/api/rpc', {
                method: 'route',
                params: { decisions: [{ kind: 'accept', trigger_id: triggerId, title: b.dataset.title || 'Task' }] },
              });
              toast('Accepted & routed');
            } else {
              await api('POST', '/api/rpc', {
                method: 'route',
                params: { decisions: [{ kind: 'ignore', trigger_id: triggerId, reason: 'Ignored from panel' }] },
              });
              toast('Ignored');
            }
            await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
      for (const b of document.querySelectorAll('button[data-attn-reply]')) {
        b.onclick = async () => {
          try {
            const ticketId = b.dataset.attnReply;
            const inp = document.querySelector('input[data-attn-input="' + ticketId + '"]');
            const text = inp ? inp.value.trim() : '';
            if (!text) { toast('Reply text is required'); return; }
            await api('POST', '/api/tickets/' + encodeURIComponent(ticketId) + '/reply', { text });
            toast('Reply delivered to worker');
            await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
    }
    if (state.tab === 'tickets') {
      const f = document.getElementById('ticket-filter');
      if (f) f.onchange = () => { state.ticketFilter = f.value; render(); };
      const intakeBtn = document.getElementById('btn-quick-intake');
      if (intakeBtn) intakeBtn.onclick = async () => {
        try {
          const text = document.getElementById('intake-text').value.trim();
          if (!text) { toast('Enter task text'); return; }
          const ws = document.getElementById('intake-ws').value || undefined;
          const mode = document.getElementById('intake-mode').value;
          const nodeId = document.getElementById('intake-node').value || undefined;
          const res = await api('POST', '/api/intake', { harness: 'antigravity', conversation_id: 'panel', text, ...(ws ? { workspace: ws } : {}) });
          const tid = res.trigger?.trigger_id;
          if (tid) {
            await api('POST', '/api/rpc', {
              method: 'route',
              params: {
                decisions: [{
                  kind: 'accept',
                  trigger_id: tid,
                  title: text.slice(0, 80),
                  runner_mode: mode,
                  harness: mode === 'remote-byom' ? 'byom' : mode === 'native-ide' ? 'antigravity' : 'headless',
                  ...(nodeId ? { node_id: nodeId } : {}),
                  ...(ws ? { workspace: ws } : {}),
                }],
              },
            });
          }
          toast('Task created & routed');
          await loadAll();
        } catch (e) { toast(e.message); }
      };
      for (const b of document.querySelectorAll('button[data-act]')) {
        b.onclick = async () => {
          const id = b.dataset.id, act = b.dataset.act;
          try {
            if (act === 'inspect') { state.selectedTicketId = id; await loadAll(); }
            else if (act === 'retry') {
              const stVal = String(b.dataset.state || '');
              const force = stVal.startsWith('working') || stVal === 'idle';
              await api('POST', '/api/tickets/' + encodeURIComponent(id) + '/retry', force ? { force: true, reason: 'Manual force retry from panel' } : {});
              toast(force ? 'Force retried' : 'Retried'); await loadAll();
            }
            else if (act === 'stop') { await api('POST', '/api/tickets/' + encodeURIComponent(id) + '/stop', { reason: 'Stopped from panel' }); toast('Stopped'); await loadAll(); }
          } catch (e) { toast(e.message); }
        };
      }
      const noteBtn = document.getElementById('btn-send-note');
      if (noteBtn && state.selectedTicketId) noteBtn.onclick = async () => {
        try {
          const text = document.getElementById('ticket-note-text').value.trim();
          if (!text) return;
          await api('POST', '/api/tickets/' + encodeURIComponent(state.selectedTicketId) + '/note', { text });
          toast('Note delivered'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      for (const b of document.querySelectorAll('button[data-kill-job]')) {
        b.onclick = async () => {
          try {
            await api('POST', '/api/jobs/' + encodeURIComponent(b.dataset.killJob) + '/kill');
            toast('Job killed'); await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
    }
    if (state.tab === 'threads') {
      for (const b of document.querySelectorAll('button[data-reeval]')) {
        b.onclick = async () => {
          try { await api('POST', '/api/triggers/' + encodeURIComponent(b.dataset.reeval) + '/reevaluate'); toast('Requeued for evaluation'); await loadAll(); }
          catch (e) { toast(e.message); }
        };
      }
      for (const b of document.querySelectorAll('button[data-dismiss]')) {
        b.onclick = async () => {
          try { await api('POST', '/api/decisions/' + encodeURIComponent(b.dataset.dismiss) + '/dismiss'); toast('Dismissed'); await loadAll(); }
          catch (e) { toast(e.message); }
        };
      }
      for (const b of document.querySelectorAll('button[data-outbox-act]')) {
        b.onclick = async () => {
          try {
            const act = b.dataset.outboxAct;
            const id = b.dataset.outboxId;
            await api('POST', '/api/outbox/' + encodeURIComponent(id) + '/' + act, {});
            toast(act === 'resend' ? 'Requeued with new generation & sendKey' : 'Marked as delivered');
            await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
    }
    if (state.tab === 'policy') {
      const rev = state.data.settings?.revisions || {};
      const s = state.data.settings?.settings || {};
      document.getElementById('save-eval').onclick = async () => {
        try {
          await api('PUT', '/api/settings/eval', {
            revision: rev.eval ?? 0,
            value: {
              ...s.eval,
              mode: document.getElementById('eval-mode').value,
              timeoutSeconds: Number(document.getElementById('eval-timeout').value),
              autoAssessHeadless: document.getElementById('eval-auto-headless').checked,
            },
          });
          toast('Saved eval settings'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      document.getElementById('save-exec').onclick = async () => {
        try {
          const blockedRaw = document.getElementById('exec-blocked').value.trim();
          const blockedCommands = blockedRaw ? blockedRaw.split(',').map(x => x.trim()).filter(Boolean) : [];
          const defaultNode = document.getElementById('exec-byom-node').value.trim();
          const nextExec = {
            ...s.executor,
            mode: document.getElementById('exec-mode').value,
            runner: document.getElementById('exec-runner').value,
            maxWorkers: Number(document.getElementById('exec-max').value),
            externalWriteMode: document.getElementById('exec-ext-write').value,
            gatePipeline: document.getElementById('exec-gate-pipe').value,
            stallTimeoutSeconds: Number(document.getElementById('exec-stall-sec').value),
            blockedCommands,
            byomFallbackLocal: document.getElementById('exec-byom-fallback').checked,
          };
          if (defaultNode) nextExec.byomDefaultNode = defaultNode;
          else delete nextExec.byomDefaultNode;
          await api('PUT', '/api/settings/executor', { revision: rev.executor ?? 0, value: nextExec });
          toast('Saved executor settings'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      document.getElementById('save-bridges').onclick = async () => {
        try {
          await api('PUT', '/api/settings/bridges', {
            revision: rev.bridges ?? 0,
            value: {
              zhifangsi: document.getElementById('br-zhifangsi').checked,
              yongle: document.getElementById('br-yongle').checked,
              sansheng: document.getElementById('br-sansheng').checked,
              agyFast: document.getElementById('br-agy-fast').checked,
            },
          });
          toast('Saved bridge settings'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      document.querySelectorAll('[data-confirm-yongle-draft]').forEach(btn => {
        btn.onclick = async () => {
          try {
            const draftId = btn.getAttribute('data-confirm-yongle-draft');
            const targetLevel = btn.getAttribute('data-target-level') || 'project';
            await api('POST', '/api/yongle/drafts/confirm', {
              draftId,
              targetLevel,
              ...(state.selectedCustomizationsWs ? { workspace: state.selectedCustomizationsWs } : {}),
            });
            toast('已确认入库 (' + targetLevel + '): ' + draftId);
            await loadAll();
          } catch (e) { toast(e.message); }
        };
      });
      const saveCustBtn = document.getElementById('save-customizations');
      if (saveCustBtn) saveCustBtn.onclick = async () => {
        try {
          const splitCsv = (id) => document.getElementById(id).value.split(',').map(x => x.trim()).filter(Boolean);
          const parseAllowCsv = (id) => {
            const raw = document.getElementById(id).value.trim();
            if (!raw) return undefined;
            if (raw === '[]' || raw.toLowerCase() === 'none') return [];
            return raw.split(',').map(x => x.trim()).filter(Boolean);
          };
          const allowSkills = parseAllowCsv('cust-allow-skills');
          const allowMcp = parseAllowCsv('cust-allow-mcp');
          const allowRules = parseAllowCsv('cust-allow-rules');
          const allowHooks = parseAllowCsv('cust-allow-hooks');
          await api('PUT', '/api/settings/customizations', {
            revision: rev.customizations ?? 0,
            value: {
              ecosystemCompat: document.getElementById('cust-compat').checked,
              enableExternalMcp: document.getElementById('cust-mcp').checked,
              enableHooks: document.getElementById('cust-hooks').checked,
              enableSessionStartHooks: document.getElementById('cust-sess-hooks').checked,
              enableGlobalEcosystemHooks: document.getElementById('cust-global-eco-hooks').checked,
              disabledRules: splitCsv('cust-dis-rules'),
              disabledSkills: splitCsv('cust-dis-skills'),
              disabledMcpServers: splitCsv('cust-dis-mcp'),
              disabledHooks: splitCsv('cust-dis-hooks'),
              ...(allowRules !== undefined ? { allowGlobalRules: allowRules } : {}),
              ...(allowSkills !== undefined ? { allowGlobalSkills: allowSkills } : {}),
              ...(allowMcp !== undefined ? { allowGlobalMcpServers: allowMcp } : {}),
              ...(allowHooks !== undefined ? { allowGlobalHooks: allowHooks } : {}),
            },
          });
          toast('Saved customizations settings'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      const custWsSelect = document.getElementById('cust-ws-select');
      if (custWsSelect) custWsSelect.onchange = async () => {
        state.selectedCustomizationsWs = custWsSelect.value;
        await loadAll();
      };
      document.getElementById('save-policy').onclick = async () => {
        try {
          await api('PUT', '/api/settings/policy', {
            revision: rev.policy ?? 0,
            value: JSON.parse(document.getElementById('policy-json').value),
          });
          toast('Saved policy'); await loadAll();
        } catch (e) { toast(e.message); }
      };
    }
    if (state.tab === 'prompts') {
      const pr = state.data.prompts?.current || { revision: 0, config: {} };
      const history = state.data.prompts?.history || [];
      document.getElementById('save-prompts').onclick = async () => {
        try {
          await api('PUT', '/api/prompts', {
            baseRevision: pr.revision,
            config: {
              ...pr.config,
              communication: document.getElementById('pr-comm').value,
              scope: document.getElementById('pr-scope').value,
              delivery: document.getElementById('pr-delivery').value,
            },
          });
          toast('Saved prompts'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      const canaryStartBtn = document.getElementById('start-canary-prompts');
      if (canaryStartBtn) canaryStartBtn.onclick = async () => {
        try {
          await api('POST', '/api/prompts/canary', {
            action: 'start',
            trafficPercent: 50,
            config: {
              ...pr.config,
              communication: document.getElementById('pr-comm').value,
              scope: document.getElementById('pr-scope').value,
              delivery: document.getElementById('pr-delivery').value,
            },
          });
          toast('Started 50% RSI Canary'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      const promoteBtn = document.getElementById('btn-canary-promote');
      if (promoteBtn) promoteBtn.onclick = async () => {
        try { await api('POST', '/api/prompts/canary', { action: 'promote' }); toast('Promoted canary to 100%'); await loadAll(); }
        catch (e) { toast(e.message); }
      };
      const rollbackBtn = document.getElementById('btn-canary-rollback');
      if (rollbackBtn) rollbackBtn.onclick = async () => {
        try { await api('POST', '/api/prompts/canary', { action: 'rollback' }); toast('Rolled back canary to baseline'); await loadAll(); }
        catch (e) { toast(e.message); }
      };
      for (const b of document.querySelectorAll('button[data-restore-prompt]')) {
        b.onclick = async () => {
          try {
            const targetRev = Number(b.dataset.restorePrompt);
            const found = history.find(h => h.revision === targetRev);
            if (!found) return;
            await api('PUT', '/api/prompts', { baseRevision: pr.revision, config: found.config });
            toast('Restored prompts revision #' + targetRev); await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
    }
    if (state.tab === 'sources') {
      const addBtn = document.getElementById('ws-add-btn');
      if (addBtn) addBtn.onclick = async () => {
        try {
          const pathVal = document.getElementById('ws-path').value.trim();
          if (!pathVal) { toast('Path is required'); return; }
          const idVal = document.getElementById('ws-id').value.trim();
          const repoVal = document.getElementById('ws-repo').value.trim();
          const isDef = document.getElementById('ws-default').checked;
          await api('POST', '/api/workspaces', {
            action: 'add',
            ...(idVal ? { id: idVal } : {}),
            path: pathVal,
            ...(repoVal ? { repository: repoVal } : {}),
            ...(isDef ? { default: true } : {}),
          });
          toast('Workspace registered'); await loadAll();
        } catch (e) { toast(e.message); }
      };
      for (const b of document.querySelectorAll('button[data-ws-act]')) {
        b.onclick = async () => {
          try {
            await api('POST', '/api/workspaces', { action: b.dataset.wsAct, id: b.dataset.wsId });
            toast('Updated workspaces'); await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
      const byomBtn = document.getElementById('btn-byom-run');
      if (byomBtn) byomBtn.onclick = async () => {
        try {
          const nodeId = document.getElementById('byom-target').value;
          const command = document.getElementById('byom-cmd').value.trim();
          if (!nodeId || !command) { toast('Select a node and enter a command'); return; }
          const res = await api('POST', '/api/byom/dispatch', { nodeId, command });
          state.byomOutput = JSON.stringify(res, null, 2);
          render();
        } catch (e) { toast(e.message); }
      };
      for (const b of document.querySelectorAll('button[data-src-save]')) {
        b.onclick = async () => {
          try {
            const kind = b.dataset.srcSave;
            const rev = Number(b.dataset.srcRev || 0);
            const enabled = document.querySelector('input[data-src-enabled="' + kind + '"]').checked;
            const cfg = JSON.parse(document.querySelector('textarea[data-src-cfg="' + kind + '"]').value);
            await api('PUT', '/api/settings/source:' + encodeURIComponent(kind), { revision: rev, value: { enabled, config: cfg } });
            toast('Saved & reloaded source: ' + kind); await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
      for (const b of document.querySelectorAll('button[data-src-poll]')) {
        b.onclick = async () => {
          try {
            await api('POST', '/api/sources/' + encodeURIComponent(b.dataset.srcPoll) + '/poll');
            toast('Polled ' + b.dataset.srcPoll); await loadAll();
          } catch (e) { toast(e.message); }
        };
      }
    }
    if (state.tab === 'watchdog') {
      const b = document.getElementById('btn-wd-run');
      if (b) b.onclick = async () => {
        try {
          const autoHeal = document.getElementById('wd-heal').value;
          await api('POST', '/api/watchdog/probe', { autoHeal });
          toast('Watchdog probe complete'); await loadAll();
        } catch (e) { toast(e.message); }
      };
    }
  }

  function render() {
    renderHeader();
    renderTabs();
    const content = document.getElementById('app-main');
    if (state.tab === 'overview') content.innerHTML = renderOverview();
    else if (state.tab === 'tickets') content.innerHTML = renderTickets();
    else if (state.tab === 'threads') content.innerHTML = renderThreads();
    else if (state.tab === 'policy') content.innerHTML = renderPolicy();
    else if (state.tab === 'prompts') content.innerHTML = renderPrompts();
    else if (state.tab === 'sources') content.innerHTML = renderSources();
    else if (state.tab === 'watchdog') content.innerHTML = renderWatchdog();
    bindTabActions();
  }

  loadAll().catch(err => {
    document.getElementById('app-main').innerHTML = '<div class="card"><h3>Error</h3><pre>' + esc(err.message) + '</pre></div>';
  });
})();
`
}
