/** Panel HTML renderer exported to Daemon HTTP server and DSH iframe wrapper. */
import { buildPanelClientScript } from './client-script.js'
import { PANEL_CSS } from './styles.js'

export { PANEL_CSS, buildPanelClientScript }

export function renderPanelHtml(options: { apiBase?: string; title?: string } = {}): string {
  const title = options.title ?? 'Universal Super Agent'
  const apiBase = options.apiBase ?? ''
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${title.replace(/[<>&"]/g, '')}</title>
  <style>${PANEL_CSS}</style>
</head>
<body>
  <header id="app-header"></header>
  <nav class="tabs" id="app-tabs"></nav>
  <main id="app-main"><div class="card">Loading…</div></main>
  <script>${buildPanelClientScript(apiBase)}</script>
</body>
</html>`
}
