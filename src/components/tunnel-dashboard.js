import express from 'express';
import { RequestError, safeReason } from '../utils/errors.js';

// @group Validation > Browser : Restrict dashboard requests to the controller's loopback listener
const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::([1-9][0-9]{0,4}))?$/;
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const BASE = '/dashboard/tunnel/';
const ENTITIES = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };

export function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, character => ENTITIES[character]);
}

export function dashboardGuard(req, res, next) {
  res.set({ 'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'self'; font-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
    'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'same-origin', 'Cross-Origin-Resource-Policy': 'same-origin' });
  const host = req.headers.host;
  const match = LOOPBACK_HOST.exec(host || '');
  if (!match || Number(match[1] || 80) > 65535 || req.headersDistinct.host?.length !== 1 ||
      !LOOPBACK_PEERS.has(req.socket.remoteAddress)) return res.sendStatus(403);
  if (req.method === 'POST') {
    const origin = new URL('http://' + host).origin;
    const site = req.get('sec-fetch-site');
    if (Number(match[1] || 80) !== req.socket.localPort || req.headersDistinct.origin?.length !== 1 || req.get('origin') !== origin ||
        (site !== undefined && site !== 'same-origin')) return res.sendStatus(403);
  }
  next();
}

// @group Components > Tunnel : Display the configured hostname and the action available for its connector
export function publicAddress({ hostname, name, domain }) {
  if (typeof hostname !== 'string' || hostname.length > 253 || hostname !== name + '.' + domain ||
      typeof name !== 'string' || !LABEL.test(name) || !hostname.split('.').every(label => LABEL.test(label))) return '';
  return hostname;
}

function form({ name, domain }, canStop) {
  const nameField = canStop ? '' : `<div class="tunnel-field"><label for="tunnel-name">Tunnel name</label>
    <input id="tunnel-name" name="name" required maxlength="63" pattern="[a-z0-9]([a-z0-9\\-]{0,61}[a-z0-9])?"
      value="${escapeHtml(name)}" autocomplete="off" autocapitalize="none" spellcheck="false" aria-describedby="tunnel-name-hint">
    <small id="tunnel-name-hint">Subdomain of <code>${escapeHtml(domain)}</code></small></div>`;
  return `<form class="tunnel-form" action="${BASE}${canStop ? 'stop' : 'start'}" method="post">
    ${nameField}<div class="tunnel-field"><label for="tunnel-key">Tunnel owner key</label>
    <input id="tunnel-key" name="ownerKey" type="password" required maxlength="256" autocomplete="off" aria-describedby="tunnel-key-hint">
    <details id="tunnel-key-hint"><summary>Where to find your key</summary><small>From the controller directory in Termux, run <code>node termux/setup.js tunnel-key</code>.</small></details></div>
    <button type="submit">${canStop ? 'Stop' : 'Create and start'}</button></form>`;
}

export async function readTunnel(tunnel) {
  if (!tunnel) return null;
  try { return await tunnel.view(); }
  catch { return { unavailable: true }; }
}

export function tunnelSection(state, notice) {
  if (!state) return '';
  let content;
  let badge = '';
  if (state.unavailable) {
    content = '<p class="reason">Tunnel status is unavailable. Check the controller in Termux, then refresh.</p>';
  } else if (!state.enabled) {
    content = '<p>Setup required. In Termux, sign in to Cloudflare, then enter your domain in place of <code>DOMAIN</code>.</p>' +
      '<pre><code>cd ~/.local/share/sparemetal/controller\npkg install cloudflared\ncloudflared tunnel login\nnode termux/setup.js tunnel-setup DOMAIN</code></pre>';
  } else {
    const canStop = state.running || state.wanted;
    const status = state.running ? 'Connector running' : state.wanted ? 'Waiting for connector' : 'Connector stopped';
    const hostname = publicAddress(state);
    badge = `<span class="connector-state ${state.running ? 'up' : state.wanted ? 'pending' : ''}">${status}</span>`;
    const confirmation = notice === 'started' && canStop ? 'Start request completed.' :
      notice === 'stopped' && !canStop ? 'Stop request completed.' : '';
    content = (hostname ? `<a class="tunnel-address" href="https://${hostname}" rel="noreferrer">${hostname} <span aria-hidden="true">↗</span></a>` : '') +
      (confirmation ? '<p role="status">' + confirmation + '</p>' : '') +
      (state.error ? '<p class="reason">Check the tunnel configuration and connector service in Termux, then refresh.</p>' : '') +
      (canStop ? '<details class="manage-tunnel"><summary>Manage connection</summary>' + form(state, canStop) + '</details>' : form(state, canStop));
  }
  return `<section class="panel tunnel" id="tunnel" aria-labelledby="tunnel-title"><div class="section-title"><div class="panel-heading"><span class="panel-icon tunnel-icon" aria-hidden="true"></span><h2 id="tunnel-title">Public tunnel</h2></div>${badge}</div>${content}</section>`;
}

// @group APIEndpoints > Tunnel : Admit only bounded, authenticated same-origin form submissions
function problem(res, status, message, state) {
  const hostname = state?.running && publicAddress(state);
  const observed = hostname ? `<p>Current connector: <a class="tunnel-address" href="https://${hostname}" rel="noreferrer">${hostname}</a> is running.</p>` : '';
  return res.status(status).type('html').send(`<!doctype html><html lang="en"><head><meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1"><title>Tunnel request · SpareMetal</title>
    <link rel="stylesheet" href="/dashboard.css"></head><body><main class="workspace request-result"><section class="panel">
    <h1>Check your tunnel request</h1><p>${escapeHtml(message)}</p>${observed}<a class="back-link" href="/#tunnel">View current tunnel status</a>
    </section></main></body></html>`);
}

const parseForm = express.urlencoded({ extended: false, limit: '2kb', parameterLimit: 2, inflate: false });
function readForm(req, res, next) {
  if (!req.is('application/x-www-form-urlencoded')) return problem(res, 415, 'Submit the form from the dashboard.');
  parseForm(req, res, error => {
    if (!error) return next();
    const status = [413, 415].includes(error.status) ? error.status : 400;
    problem(res, status, 'This form could not be read. Open the dashboard and try again.');
  });
}

export function mountTunnelActions(app, tunnel, isReady) {
  for (const action of ['start', 'stop']) {
    app.post(BASE + action, dashboardGuard, readForm, async (req, res) => {
      const { ownerKey, name } = req.body || {};
      if (typeof ownerKey !== 'string' || !ownerKey.length || ownerKey.length > 256 || /[\x00-\x1f\x7f]/.test(ownerKey))
        return problem(res, 400, 'Enter the tunnel owner key shown in Termux.');
      if (Object.keys(req.body).length !== (action === 'start' ? 2 : 1))
        return problem(res, 400, 'Submit only the fields shown on the dashboard.');
      if (action === 'start' && (typeof name !== 'string' || !LABEL.test(name)))
        return problem(res, 400, 'Choose a public name of 1–63 lowercase letters, digits or internal hyphens.');
      if (!isReady() || !tunnel) return problem(res, 503, 'Check the controller and complete tunnel setup in Termux.');
      let authorized = false;
      try {
        authorized = await tunnel.authorized(ownerKey);
        if (!authorized) return problem(res, 403, 'Check your tunnel owner key in Termux and try again.');
        if (action === 'start' && name.includes(ownerKey)) return problem(res, 400, 'Choose a public name that does not contain your owner key.');
        if (action === 'start') await tunnel.start(name);
        else await tunnel.stop();
      } catch (error) {
        const state = authorized ? await readTunnel(tunnel) : null;
        if (error instanceof RequestError && Number.isInteger(error.status) && error.status >= 400 && error.status <= 599)
          return problem(res, error.status, safeReason(error, ownerKey), state);
        return problem(res, 500, 'Check the tunnel configuration and connector service in Termux, then refresh.', state);
      }
      res.redirect(303, '/?tunnel=' + (action === 'start' ? 'started' : 'stopped') + '#tunnel');
    });
  }
}
