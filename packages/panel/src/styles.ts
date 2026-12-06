/** Clean stylesheet for the Super Agent Web Management Panel. */
export const PANEL_CSS = `
:root {
  --bg: #0b1020;
  --surface: #131a2e;
  --surface-2: #1b2440;
  --border: #2a3659;
  --text: #e6ecff;
  --muted: #93a1c8;
  --accent: #5b8cff;
  --ok: #2ecc71;
  --warn: #f39c12;
  --err: #ff5c7a;
  --radius: 10px;
}
* { box-sizing: border-box; }
body {
  margin: 0;
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
  background: var(--bg);
  color: var(--text);
  line-height: 1.5;
}
header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 24px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  position: sticky;
  top: 0;
  z-index: 20;
}
.brand { display: flex; align-items: center; gap: 12px; font-weight: 700; font-size: 16px; }
.badge {
  display: inline-block;
  padding: 2px 8px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  background: var(--surface-2);
  border: 1px solid var(--border);
}
.badge.ok { color: var(--ok); border-color: rgba(46, 204, 113, .35); }
.badge.warn { color: var(--warn); border-color: rgba(243, 156, 18, .35); }
.badge.err { color: var(--err); border-color: rgba(255, 92, 122, .35); }
nav.tabs {
  display: flex;
  gap: 8px;
  padding: 12px 24px;
  background: var(--surface);
  border-bottom: 1px solid var(--border);
  overflow-x: auto;
}
nav.tabs button {
  background: transparent;
  border: 1px solid transparent;
  color: var(--muted);
  padding: 7px 14px;
  border-radius: 8px;
  cursor: pointer;
  font-size: 13px;
  font-weight: 600;
}
nav.tabs button.active {
  background: var(--surface-2);
  color: var(--text);
  border-color: var(--accent);
}
main { max-width: 1280px; margin: 0 auto; padding: 20px 24px 60px; }
.grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; margin-bottom: 20px; }
.card {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: var(--radius);
  padding: 16px;
}
.card h3 { margin: 0 0 10px; font-size: 14px; color: var(--muted); font-weight: 600; text-transform: uppercase; letter-spacing: .04em; }
.stat { font-size: 26px; font-weight: 700; }
.row { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
table { width: 100%; border-collapse: collapse; font-size: 13px; }
th, td { text-align: left; padding: 10px 8px; border-bottom: 1px solid var(--border); vertical-align: top; }
th { color: var(--muted); font-weight: 600; }
button.btn {
  background: var(--surface-2);
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 6px 12px;
  cursor: pointer;
  font-size: 12px;
  font-weight: 600;
}
button.btn.primary { background: var(--accent); border-color: var(--accent); color: #fff; }
button.btn.danger { border-color: rgba(255, 92, 122, .45); color: var(--err); }
button.btn:disabled { opacity: .5; cursor: not-allowed; }
input, select, textarea {
  width: 100%;
  background: #0d1426;
  color: var(--text);
  border: 1px solid var(--border);
  border-radius: 7px;
  padding: 8px 10px;
  font-family: inherit;
  font-size: 13px;
}
input[type="checkbox"] { width: auto; }
textarea { min-height: 110px; font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
pre {
  background: #0d1426;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px;
  overflow: auto;
  font-size: 12px;
  max-height: 340px;
}
.muted { color: var(--muted); font-size: 12px; }
.toast {
  position: fixed;
  right: 20px;
  bottom: 20px;
  background: var(--surface-2);
  border: 1px solid var(--accent);
  padding: 10px 16px;
  border-radius: 8px;
  font-size: 13px;
  z-index: 100;
}
`
