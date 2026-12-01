import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { createApp } from '../../src/components/http.js';
import { RequestError } from '../../src/utils/errors.js';

// @group TestSetup : Fixed app registration and sample API inputs
const TOKEN = 'test-owner-token';
const SHA = 'abcde0123456789abcde0123456789abcde01234';
const RECORD_ID = '75bdaeb9-a651-4d63-b54a-03162342b2a4';
const DEPLOYMENTS = '/v1/apps/sample/deployments';
const ROLLBACK = '/v1/apps/sample/rollback';
const DELIVERY = { sha: SHA, deliveryId: 'actions:12.attempt_1-a' };

// @group TestHelpers : Serve the real router on a fresh loopback port for each test
async function openController(t, options = {}) {
  const submissions = [];
  const reads = [];
  const records = new Map();
  const service = {
    submit(kind, body) {
      const record = { id: RECORD_ID, ...body, state: 'queued', reason: null };
      submissions.push({ kind, body });
      records.set(record.id, record);
      return record;
    },
    get(id) {
      reads.push(id);
      return records.get(id);
    },
  };
  const server = createServer(createApp({ config: { id: 'sample' }, token: TOKEN, service, ...options }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise((resolve, reject) => {
    server.close(error => error ? reject(error) : resolve());
  }));
  const origin = `http://127.0.0.1:${server.address().port}`;
  function get(path, authorization = `Bearer ${TOKEN}`) {
    return fetch(origin + path, { headers: authorization ? { authorization } : {} });
  }
  function post(path, body, authorization = `Bearer ${TOKEN}`) {
    return fetch(origin + path, {
      method: 'POST',
      headers: { ...(authorization && { authorization }), 'content-type': 'application/json' },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });
  }
  return { get, post, submissions, reads };
}

// @group UnitTests > Management : Submit and inspect registered app operations
test('an authenticated deploy accepts a full SHA and delivery ID, and its record can be polled', async t => {
  const { get, post, submissions, reads } = await openController(t);
  const response = await post(DEPLOYMENTS, DELIVERY);
  assert.equal(response.status, 202);
  const { id } = await response.json();
  assert.equal(id, RECORD_ID);
  assert.deepEqual(submissions[0].body, DELIVERY);

  const result = await get(`${DEPLOYMENTS}/${id}`);
  assert.equal(result.status, 200);
  const record = await result.json();
  assert.equal(record.sha, SHA);
  assert.equal(record.state, 'queued');
  assert.equal(record.reason, null);
  assert.deepEqual(reads, [id]);
});

test('rollback accepts its own delivery ID and is distinct from an automatic deploy', async t => {
  const { post, submissions } = await openController(t);
  await post(DEPLOYMENTS, DELIVERY);
  const body = { deliveryId: 'rollback:1' };
  const response = await post(ROLLBACK, body);
  assert.equal(response.status, 202);
  assert.equal((await response.json()).id, RECORD_ID);
  assert.deepEqual(submissions[1].body, body);
  assert.notEqual(submissions[1].kind, submissions[0].kind);
});

test('management operations require the app bearer credential', async t => {
  const { get, post, submissions, reads } = await openController(t);
  for (const header of ['', `Basic ${TOKEN}`, 'Bearer wrong-token']) {
    assert.equal((await post(DEPLOYMENTS, DELIVERY, header)).status, 401);
    assert.equal((await post(ROLLBACK, { deliveryId: 'rollback:2' }, header)).status, 401);
    assert.equal((await get(`${DEPLOYMENTS}/${RECORD_ID}`, header)).status, 401);
  }
  assert.deepEqual(submissions, []);
  assert.deepEqual(reads, []);
});

test('unknown registrations and missing records return 404', async t => {
  const { get, post, submissions, reads } = await openController(t);
  assert.equal((await post('/v1/apps/other/deployments', DELIVERY)).status, 404);
  assert.equal((await get(`/v1/apps/other/deployments/${RECORD_ID}`)).status, 404);
  assert.equal((await post('/v1/apps/other/rollback', { deliveryId: 'rollback:2' })).status, 404);
  assert.deepEqual(submissions, []);
  assert.deepEqual(reads, []);
  assert.equal((await get(`${DEPLOYMENTS}/${RECORD_ID}`)).status, 404);
  assert.deepEqual(reads, [RECORD_ID]);
});

test('delivery conflicts reach the caller and internal error details stay private', async t => {
  const privateDetail = '/private/db/controller.sqlite';
  const { get, post } = await openController(t, {
    service: {
      submit() { throw new RequestError(409, 'Delivery ID already used for another commit'); },
      get() { throw new Error(privateDetail); },
    },
  });
  assert.equal((await post(DEPLOYMENTS, DELIVERY)).status, 409);
  const response = await get(`${DEPLOYMENTS}/${RECORD_ID}`);
  assert.equal(response.status, 500);
  assert.equal((await response.text()).includes(privateDetail), false);
});

// @group EdgeCases > Validation : Reject invalid and unregistered deployment inputs
test('deploy rejects invalid SHAs, malformed delivery IDs and app registration overrides', async t => {
  const { post, submissions } = await openController(t);
  const invalidBodies = [
    { deliveryId: DELIVERY.deliveryId },
    { ...DELIVERY, sha: SHA.slice(0, 7) },
    { ...DELIVERY, sha: SHA.toUpperCase() },
    { ...DELIVERY, sha: 'g'.repeat(40) },
    { sha: SHA },
    { ...DELIVERY, deliveryId: '' },
    { ...DELIVERY, deliveryId: 'run/1' },
    { ...DELIVERY, deliveryId: 'run 1' },
    { ...DELIVERY, deliveryId: 10 },
    { ...DELIVERY, repo: '/other' },
    { ...DELIVERY, port: 9999 },
    { ...DELIVERY, command: 'npm test' },
    [DELIVERY],
  ];
  for (const body of invalidBodies) {
    assert.equal((await post(DEPLOYMENTS, body)).status, 400, JSON.stringify(body));
  }
  assert.deepEqual(submissions, []);
});

test('malformed JSON and rollback target overrides cannot enqueue an operation', async t => {
  const { post, submissions } = await openController(t);
  assert.equal((await post(DEPLOYMENTS, '{"sha":')).status, 400);
  assert.equal((await post(ROLLBACK, DELIVERY)).status, 400);
  assert.equal((await post(ROLLBACK, {})).status, 400);
  assert.deepEqual(submissions, []);
});

// @group UnitTests > Readiness : Health reports whether the controller can serve requests
test('controller health is accessible before authentication and changes with readiness', async t => {
  const readyController = await openController(t);
  const recoveringController = await openController(t, { isReady: () => false });
  assert.equal((await readyController.get('/healthz', '')).status, 200);
  assert.equal((await recoveringController.get('/healthz', '')).status, 503);
});
