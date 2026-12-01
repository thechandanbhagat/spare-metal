import assert from 'node:assert/strict';
import { once } from 'node:events';
import { get as request } from 'node:http';
import test from 'node:test';
import { History } from '../../src/models/history.js';
import { Deployments } from '../../src/services/deployments.js';
import { createApp } from '../../src/components/http.js';

// @group TestSetup : Render the actual phone dashboard over HTTP with a real SQLite history
async function fixture(t) {
  const history = new History(':memory:');
  const token = 'dashboard-test-owner';
  const config = { id: 'portfolio', publicUrl: 'http://192.168.1.15:8080', supervisor: 'runit' };
  const service = new Deployments(history, {}, config, token);
  const server = createApp({ config, service, token }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise(resolve => server.close(resolve));
    history.close();
  });
  const url = 'http://127.0.0.1:' + server.address().port;
  return { history, token, url, get: (path, headers = {}) => fetch(url + path, { headers }) };
}

// @group UnitTests > Status : Protect the management API and present the last verified release during a failure
test('dashboard history keeps the active commit and redacts sensitive failure text', async t => {
  const { history, token, get, url } = await fixture(t);
  const sha = '1'.repeat(40);
  const a = history.enqueue('deploy', { deliveryId: 'first', sha });
  history.preparing(a.id, sha, a.id, 7181);
  history.activate(history.get(a.id));
  const b = history.enqueue('deploy', { deliveryId: 'second', sha: '2'.repeat(40) });
  history.finish(b.id, 'failed', 'HTTP 503 <unhealthy> ' + token + ' Bearer private-value');
  const path = '/v1/apps/portfolio/status';
  assert.equal((await get(path)).status, 401);
  const status = await (await get(path, { authorization: 'Bearer ' + token })).json();
  assert.equal(status.active.sha, sha);
  assert.equal(status.app.id, 'portfolio');
  assert.deepEqual(status.recent.map(record => record.state), ['failed', 'active']);
  const response = await get('/');
  const page = await response.text();
  assert.match(page, /http:\/\/192\.168\.1\.15:8080/);
  assert.ok(page.includes(sha));
  assert.match(page, /HTTP 503 &lt;unhealthy&gt;/);
  assert.match(page, /node termux\/setup.js rollback/);
  assert.doesNotMatch(page, /dashboard-test-owner|private-value|<unhealthy>/);
  assert.match(response.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal((await get('/dashboard.css')).status, 200);
  const foreignHostStatus = await new Promise((resolve, reject) => {
    request(url, { headers: { host: 'remote.example' } }, res => {
      res.resume();
      resolve(res.statusCode);
    }).on('error', reject);
  });
  assert.equal(foreignHostStatus, 403);
});

test('a fresh phone shows the empty state and history stays bounded after repeated deliveries', async t => {
  const { history, get, token } = await fixture(t);
  assert.match(await (await get('/')).text(), /Awaiting first release/);
  for (let i = 1; i <= 23; i++) history.enqueue('deploy', { sha: 'a'.repeat(40), deliveryId: String(i) });
  const status = await (await get('/v1/apps/portfolio/status', { authorization: 'Bearer ' + token })).json();
  assert.equal(status.active, null);
  assert.equal(status.recent.length, 20);
  assert.equal(status.recent[0].deliveryId, '23');
});
