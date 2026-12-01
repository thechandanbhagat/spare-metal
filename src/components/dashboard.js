import { fileURLToPath } from 'node:url';
import { dashboardGuard, mountTunnelActions, publicAddress, readTunnel, tunnelSection, escapeHtml as escape } from './tunnel-dashboard.js';

// @group Configuration > Assets : Resolve dashboard files within the installed public directory
const PUBLIC_DIR = fileURLToPath(new URL('../../public/', import.meta.url));
const ASSETS = ['dashboard.css', 'fonts/dm-sans.woff2'];

// @group Utilities > Display : Render untrusted database values as text and format elapsed time consistently
function timestamp(value) {
  return new Intl.DateTimeFormat('en-GB', { dateStyle: 'medium', timeStyle: 'medium', timeZone: 'UTC' })
    .format(new Date(value));
}

function duration(record) {
  if (!record.startedAt && !record.finishedAt) return '—';
  const seconds = Math.max(0, Math.round(((record.finishedAt ? Date.parse(record.finishedAt) : Date.now()) -
    Date.parse(record.startedAt || record.createdAt)) / 1000));
  return seconds < 60 ? seconds + 's' : Math.floor(seconds / 60) + 'm ' + seconds % 60 + 's';
}

// @group Components > History : Show the verified release independently of the latest attempt
function row(record) {
  const reason = record.reason ? '<details class="failure-details"><summary>Deployment details</summary><p class="reason">' +
    escape(record.reason) + '</p></details>' : '';
  return `<li class="record"><div class="revision"><span class="revision-icon" aria-hidden="true"></span><div>
    <strong>${record.kind === 'rollback' ? 'Rollback' : 'Deployment'}</strong>
    <code title="${escape(record.sha)}">${escape(record.sha?.slice(0, 12) || 'Pending')}</code></div></div>
    <span class="record-state"><span class="state ${escape(record.state)}">${escape(record.state)}</span></span>
    <time datetime="${escape(record.createdAt)}">${escape(timestamp(record.createdAt))}</time>
    <span class="duration">${duration(record)}</span>${reason}</li>`;
}

// @group Components > Overview : Put application identity, current release and owner actions ahead of historical attempts
function page({ app, active, recent }, supervised, state, notice) {
  const tunnel = tunnelSection(state, notice);
  const hostname = state?.running && publicAddress(state);
  const origin = new URL(app.publicUrl);
  const route = `<div class="route"><p>Request path</p><ol aria-label="Route to the application">
    <li><i class="route-icon ${hostname ? 'globe-icon' : 'lan-icon'}" aria-hidden="true"></i><b>${hostname ? 'Tunnel' : 'Network'}</b><span>${hostname ? 'Cloudflare' : 'Local Wi-Fi'}</span></li>
    <li><i class="route-icon relay-icon" aria-hidden="true"></i><b>Nginx</b><span>Port ${escape(origin.port || '80')}</span></li>
    <li><i class="route-icon slot-icon" aria-hidden="true"></i><b>Release</b><span>${active ? escape(active.sha.slice(0, 7)) : 'Pending'}</span></li></ol></div>`;
  const release = active ? `<div class="release-id"><span class="commit-icon" aria-hidden="true"></span><code>${escape(active.sha.slice(0, 12))}</code></div>
    <dl class="release-data"><dt>Verified</dt><dd><time datetime="${escape(active.finishedAt)}">${escape(timestamp(active.finishedAt))} UTC</time></dd>
    <dt>Duration</dt><dd>${duration(active)}</dd></dl>
    <details class="hash-details"><summary>Full commit SHA</summary><p class="full-sha"><code>${escape(active.sha)}</code></p></details>`
    : '<p class="release-empty">Awaiting first release</p>';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>${escape(app.id)} · SpareMetal</title>
    <meta name="theme-color" content="#f4f6fb">
    <link rel="stylesheet" href="/dashboard.css"></head><body>
    <a class="skip" href="#overview">Skip to overview</a>
    <header class="topbar"><div class="bar-inner"><a class="brand" href="/" aria-label="SpareMetal home"><i class="brand-mark" aria-hidden="true"><i></i></i>SpareMetal</a>
    <nav aria-label="Dashboard"><a href="#overview">Overview</a>${tunnel ? '<a href="#tunnel">Tunnel</a>' : ''}<a href="#history">Activity</a></nav>
    <a class="refresh" href="/"><span aria-hidden="true">↻</span> Refresh</a></div></header>
    <main class="workspace" id="overview"><div class="page-heading"><h1>Deployment overview</h1><span class="controller-ready"><i aria-hidden="true"></i>Controller ready</span></div>
    <section class="site" aria-labelledby="app-name"><div class="site-copy"><div class="site-meta"><span class="app-icon" aria-hidden="true"></span>Application</div>
    <h2 id="app-name">${escape(app.id)}</h2>
    <div class="site-actions">${hostname ? `<a class="site-button" href="https://${hostname}" rel="noreferrer">Open public site <span aria-hidden="true">↗</span></a>` : ''}
    <a class="${hostname ? 'site-secondary' : 'site-button'}" href="${escape(app.publicUrl)}" rel="noreferrer">Open local site <span aria-hidden="true">↗</span></a></div></div>${route}</section>
    <div class="operations">${tunnel}<section class="panel release" id="release"><div class="panel-heading"><span class="panel-icon release-icon" aria-hidden="true"></span><h2>Last verified release</h2></div>${release}</section></div>
    <section class="panel history" id="history"><div class="section-title"><div class="panel-heading"><span class="panel-icon history-icon" aria-hidden="true"></span><h2>Deployment history</h2></div><span class="timezone">Times in UTC</span></div>
    ${recent.length ? '<div class="columns" aria-hidden="true"><span>Release</span><span>Status</span><span>Requested</span><span>Duration</span></div><ol>' + recent.map(row).join('') + '</ol>' :
      '<p class="empty">Deployments will appear here after the first delivery.</p>'}</section>
    <footer><details><summary>Rollback command</summary><code>${supervised ? 'node termux/setup.js rollback' : 'npm run rollback'}</code></details></footer>
    </main></body></html>`;
}

// @group APIEndpoints > Dashboard : Serve the local release history and owner-operated tunnel controls
export function mountDashboard(app, { config, service, isReady, tunnel }) {
  mountTunnelActions(app, tunnel, isReady);
  for (const filename of ASSETS) {
    app.get('/' + filename, dashboardGuard, (_req, res) => res.sendFile(filename, { root: PUBLIC_DIR }));
  }
  app.get('/', dashboardGuard, async (req, res) => {
    if (!isReady()) return res.status(503).send('Controller is starting. Refresh to check again.');
    res.type('html').send(page(service.status(), config.supervisor === 'runit', await readTunnel(tunnel), req.query.tunnel));
  });
}
