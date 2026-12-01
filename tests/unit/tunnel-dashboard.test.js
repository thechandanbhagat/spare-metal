import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { request } from 'node:http';
import test from 'node:test';
import { createApp } from '../../src/components/http.js';
import { RequestError } from '../../src/utils/errors.js';

// @group TestSetup : Exercise a real loopback browser interface with an isolated tunnel owner
async function fixture(t, { enabled = true, configured = true, ready = true } = {}) {
  const ownerKey = randomBytes(16).toString('hex');
  const state = { enabled, domain: 'example.test', name: null, hostname: null, running: false };
  const calls = [];
  const tunnel = {
    async view() { return state; },
    async authorized(value) { calls.push('authorize'); return enabled && value === ownerKey; },
    async start(name) {
      calls.push('start ' + name);
      Object.assign(state, { running: true, name, hostname: name + '.' + state.domain });
    },
    async stop() { calls.push('stop'); Object.assign(state, { running: false, wanted: false }); }
  };
  const app = createApp({
    config: {}, token: randomBytes(32).toString('hex'),
    service: { status: () => ({ app: { id: 'demo', publicUrl: 'http://127.0.0.1:8080' }, recent: [] }) },
    isReady: () => ready, tunnel: configured ? tunnel : undefined
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const host = '127.0.0.1:' + server.address().port;
  const origin = 'http://' + host;
  function send(path, { method = 'GET', body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(origin + path, { method, headers, agent: false }, res => {
        res.setEncoding('utf8');
        let text = '';
        res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
        res.on('error', reject);
      });
      req.on('error', reject);
      req.end(body);
    });
  }
  function post(action, fields, headers = {}) {
    return send('/dashboard/tunnel/' + action, { method: 'POST', body: new URLSearchParams(fields).toString(),
      headers: { origin, 'content-type': 'application/x-www-form-urlencoded', ...headers } });
  }
  return { ownerKey, state, calls, tunnel, send, post, host, origin };
}

// @group UnitTests > Controls : Show setup guidance or a single action matching the local connector
test('before setup the dashboard explains the Termux commands and continues to show releases', async t => {
  for (const configured of [true, false]) {
    const { send, calls, post, ownerKey } = await fixture(t, { enabled: false, configured });
    const { status, text, headers } = await send('/');
    assert.equal(status, 200);
    assert.match(text, /Deployment history/);
    if (configured) {
      assert.match(text, /Setup required/);
      assert.match(text, /cd ~\/\.local\/share\/sparemetal\/controller\npkg install cloudflared\ncloudflared tunnel login\nnode termux\/setup.js tunnel-setup DOMAIN/);
    } else {
      assert.doesNotMatch(text, /Public tunnel|cloudflared/);
    }
    assert.doesNotMatch(text, /<form/);
    assert.match(headers['content-security-policy'], /form-action 'self'/);
    // Native form posts need a same-origin referrer policy to retain their browser-generated Origin.
    assert.equal(headers['referrer-policy'], 'same-origin');
    assert.equal(headers['cache-control'], 'no-store');
    assert.deepEqual(calls, []);
    assert.equal((await post('start', { name: 'demo', ownerKey })).status, configured ? 403 : 503);
    assert.ok(!calls.some(call => call.startsWith('start')));
  }
});

test('the owner creates a named connector and stops it through form POST and redirect', async t => {
  const { send, post, ownerKey, calls } = await fixture(t);
  const page = await send('/');
  assert.match(page.text, /Create and start/);
  assert.match(page.text, /name="ownerKey" type="password"/);
  assert.match(page.text, /node termux\/setup.js tunnel-key/);
  assert.doesNotMatch(page.text, /href="https:\/\//);
  assert.deepEqual(calls, []);

  const start = await post('start', { name: 'my-app', ownerKey }, { 'sec-fetch-site': 'same-origin' });
  assert.equal(start.status, 303);
  assert.equal(start.headers.location, '/?tunnel=started#tunnel');
  const running = await send(start.headers.location.split('#')[0]);
  assert.match(running.text, /Connector running/);
  assert.match(running.text, /href="https:\/\/my-app.example.test"/);
  assert.match(running.text, /role="status">Start request completed/);
  assert.match(running.text, /action="\/dashboard\/tunnel\/stop"/);
  assert.match(running.text, />Stop<\/button>/);
  assert.doesNotMatch(running.text, /name="name"/);
  const stop = await post('stop', { ownerKey });
  assert.equal(stop.status, 303);
  assert.equal(stop.headers.location, '/?tunnel=stopped#tunnel');
  const stopped = await send(stop.headers.location.split('#')[0]);
  assert.match(stopped.text, /Connector stopped/);
  assert.match(stopped.text, /Stop request completed/);
  assert.match(stopped.text, /value="my-app"/);
  assert.ok(![page, start, running, stop, stopped].some(response => response.text.includes(ownerKey)));
  assert.deepEqual(calls, ['authorize', 'start my-app', 'authorize', 'stop']);
});

test('the owner can stop a supervised connector while it is awaiting restart', async t => {
  const { send, post, state, ownerKey, calls } = await fixture(t);
  Object.assign(state, { wanted: true, running: false, name: 'web', hostname: 'web.example.test' });
  const waiting = await send('/?tunnel=stopped');
  assert.match(waiting.text, /Waiting for connector/);
  assert.match(waiting.text, /web\.example\.test/);
  assert.match(waiting.text, /action="\/dashboard\/tunnel\/stop"/);
  assert.match(waiting.text, />Stop<\/button>/);
  assert.doesNotMatch(waiting.text, /Create and start|Stop request completed|Connector running/);
  const stop = await post('stop', { ownerKey });
  assert.equal(stop.status, 303);
  const stopped = await send(stop.headers.location.split('#')[0]);
  assert.match(stopped.text, /Connector stopped/);
  assert.match(stopped.text, /Stop request completed/);
  assert.match(stopped.text, /Create and start/);
  assert.deepEqual(calls, ['authorize', 'stop']);
});

// @group EdgeCases > Feedback : An unsuccessful change and a currently serving tunnel are different observations
test('a rejected start reports the request error and the verified current hostname separately', async t => {
  const { state, tunnel, post, ownerKey, send } = await fixture(t);
  Object.assign(state, { name: 'live', hostname: 'live.example.test', running: true, wanted: true });
  tunnel.start = async () => { throw new RequestError(409, 'Stop the current tunnel before starting a different name.'); };
  const response = await post('start', { name: 'different', ownerKey });
  assert.equal(response.status, 409);
  assert.match(response.text, /different name/);
  assert.match(response.text, /href="https:\/\/live\.example\.test"/);
  assert.doesNotMatch(response.text, /https:\/\/different|Tunnel request failed/);
  const page = await send('/');
  assert.match(page.text, /Open public site/);
  assert.match(page.text, /Open local site/);
  assert.match(page.headers['content-security-policy'], /font-src 'self'/);
  assert.equal((await send('/fonts/dm-sans.woff2')).status, 200);
});

// @group EdgeCases > Origin : Bind each mutation to its exact HTTP loopback browser origin
test('foreign host, alternate port or scheme, missing origin and cross-site form submissions are denied', async t => {
  const { send, post, ownerKey, calls, host, origin } = await fixture(t);
  const fields = { ownerKey, name: 'test' };
  for (const headers of [
    { host: 'foreign.example', origin: 'http://foreign.example' },
    { host: '127.0.0.1:81', origin: 'http://127.0.0.1:81' },
    { host: 'localhost.invalid:' + host.split(':')[1] },
    { origin: 'null' }, { origin: 'http://127.0.0.1:81' }, { origin: origin.replace('http:', 'https:') },
    { origin: 'http://foreign.example', 'x-forwarded-host': host },
    { origin: origin.replace('127.0.0.1', 'localhost') },
    { 'sec-fetch-site': 'cross-site' }, { 'sec-fetch-site': 'same-site' }
  ]) assert.equal((await post('start', fields, headers)).status, 403, JSON.stringify(headers));
  const noOrigin = await send('/dashboard/tunnel/start', { method: 'POST', body: new URLSearchParams(fields).toString(),
    headers: { 'content-type': 'application/x-www-form-urlencoded' } });
  assert.equal(noOrigin.status, 403);
  assert.equal((await post('stop', { ownerKey }, { origin: 'http://foreign.example' })).status, 403);
  assert.equal((await send('/', { headers: { host: 'external.example' } })).status, 403);
  for (const path of ['/', '/dashboard.css']) {
    assert.equal((await send(path, { headers: { host: 'localhost:81' } })).status, 200);
    assert.equal((await send(path, { headers: { host: 'localhost:99999' } })).status, 403);
  }
  assert.deepEqual(calls, []);
  const localHost = host.replace('127.0.0.1', 'localhost');
  assert.equal((await post('start', fields, { host: localHost, origin: 'http://' + localHost })).status, 303);
});

// @group EdgeCases > Requests : Reject invalid input, credentials and unsafe methods before changing the tunnel
test('only bounded, valid form fields and a separate tunnel owner key can change the connector', async t => {
  const { send, post, ownerKey, calls, origin } = await fixture(t);
  for (const name of ['', '-first', 'last-', 'dot.name', 'CAPS', 'a'.repeat(64), 'a b'])
    assert.equal((await post('start', { ownerKey, name })).status, 400);
  for (const fields of [{}, { ownerKey: '', name: 'a' }, { ownerKey }, { ownerKey: 'a'.repeat(257), name: 'a' },
    { ownerKey, other: 'a' }, [['ownerKey', ownerKey], ['ownerKey', ownerKey]]])
    assert.equal((await post('start', fields)).status, 400);
  assert.equal((await post('start', { name: 'a', ownerKey, extra: 'a' })).status, 413);
  assert.equal((await post('start', { name: 'a', ownerKey: 'x'.repeat(2200) })).status, 413);
  assert.equal((await post('stop', { ownerKey, extra: 'a' })).status, 400);
  assert.equal((await post('start', { name: 'a', ownerKey }, { 'content-type': 'application/json' })).status, 415);
  for (const method of ['GET', 'HEAD', 'PUT', 'DELETE'])
    assert.equal((await send('/dashboard/tunnel/start?name=a', { method, headers: { origin } })).status, 404);
  assert.deepEqual(calls, []);
  assert.equal((await post('stop', { ownerKey: 'wrong-key' }, { authorization: 'Bearer ' + ownerKey })).status, 403);
  const sameKey = await post('start', { ownerKey, name: ownerKey });
  assert.equal(sameKey.status, 400);
  assert.ok(!sameKey.text.includes(ownerKey));
  assert.deepEqual(calls, ['authorize', 'authorize']);
  assert.equal((await post('start', { ownerKey, name: 'a'.repeat(63) })).status, 303);
});

test('display and action errors keep release history accessible and hide private diagnostic output', async t => {
  const { send, post, state, tunnel, ownerKey } = await fixture(t);
  state.name = 'invalid"><img>';
  state.hostname = 'javascript:alert(1)';
  state.error = ownerKey;
  const invalid = await send('/');
  assert.match(invalid.text, /invalid&quot;&gt;&lt;img&gt;/);
  assert.doesNotMatch(invalid.text, /javascript:|<img>/);
  assert.ok(!invalid.text.includes(ownerKey));
  tunnel.view = async () => { throw new Error(ownerKey); };
  const unavailable = await send('/');
  assert.match(unavailable.text, /Deployment history/);
  assert.match(unavailable.text, /Tunnel status is unavailable/);
  assert.ok(!unavailable.text.includes(ownerKey));
  tunnel.start = async () => { throw new RequestError(409, 'Stop <other> first. ' + ownerKey); };
  const conflict = await post('start', { name: 'next', ownerKey });
  assert.equal(conflict.status, 409);
  assert.match(conflict.text, /Stop &lt;other&gt; first/);
  assert.ok(!conflict.text.includes(ownerKey));
  tunnel.stop = async () => { throw new Error('private diagnostic ' + ownerKey); };
  const internal = await post('stop', { ownerKey });
  assert.equal(internal.status, 500);
  assert.doesNotMatch(internal.text, /private diagnostic/);
  assert.ok(!internal.text.includes(ownerKey));
  const starting = await fixture(t, { ready: false });
  assert.equal((await starting.post('stop', { ownerKey: starting.ownerKey })).status, 503);
  assert.deepEqual(starting.calls, []);
});
