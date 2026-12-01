import assert from 'node:assert/strict';
import test from 'node:test';
import { History } from '../../src/models/history.js';
import { Deployments } from '../../src/services/deployments.js';

// @group TestSetup : Record runtime effects alongside real in-memory SQLite transactions
const A = 'a'.repeat(40);
const B = 'b'.repeat(40);
class TestRuntime {
  tipSha = A;
  ports = new Map();
  routePort = null;
  events = [];
  async init() {}
  async tip() { return this.tipSha; }
  async isOlder() { return false; }
  async prepare(id, sha) { this.events.push(['prepare', id, sha]); }
  async start(id, sha, port) { this.ports.set(port, { id, sha }); }
  async healthy(port, sha) { assert.equal(this.ports.get(port)?.sha, sha); }
  async route(port) { this.routePort = port; this.events.push(['route', port]); }
  async verify(sha) { assert.equal(this.ports.get(this.routePort)?.sha, sha); }
  async drain() { this.events.push(['drain']); }
  async collect() {}
  async stop(id) {
    this.events.push(['stop', id]);
    for (const [port, process] of this.ports) if (process.id === id) this.ports.delete(port);
  }
}

function setup(t) {
  const db = new History(':memory:');
  const runtime = new TestRuntime();
  const config = { ports: [3001, 3002] };
  const token = 'private-controller-secret';
  const service = new Deployments(db, runtime, config, token, () => {});
  t.after(async () => { await service.close(); db.close(); });
  async function deploy(sha, deliveryId) {
    const { id } = service.submit('deploy', { sha, deliveryId });
    await service.running;
    return service.get(id);
  }
  return { db, runtime, config, token, service, deploy };
}

// @group UnitTests : Exercise release ordering, delivery replay and candidate preparation
test('duplicate delivery replays its existing outcome and a conflicting reuse is rejected', async t => {
  const { service, deploy, runtime } = setup(t);
  const first = await deploy(A, 'delivery-1');
  assert.equal(first.state, 'active');
  assert.equal((await deploy(A, 'delivery-1')).id, first.id);
  assert.equal(runtime.events.filter(([event]) => event === 'prepare').length, 1);
  assert.throws(() => service.submit('deploy', { sha: B, deliveryId: 'delivery-1' }), { status: 409 });
  assert.throws(() => service.submit('rollback', { deliveryId: 'delivery-1' }), { status: 409 });
});

test('if main advances during build the candidate is retired before publication', async t => {
  const { service, deploy, runtime } = setup(t);
  const a = await deploy(A, 'A');
  runtime.tipSha = B;
  runtime.prepare = async () => { runtime.tipSha = 'c'.repeat(40); };
  const b = await deploy(B, 'B');
  assert.equal(b.state, 'superseded');
  assert.match(b.reason, /branch tip/);
  assert.equal(service.get(a.id).state, 'active');
  assert.equal(runtime.ports.size, 1);
  assert.equal(runtime.events.filter(([event]) => event === 'route').length, 1);
});

test('a preparation error records a redacted reason without touching the route', async t => {
  const { token, deploy, runtime } = setup(t);
  await deploy(A, 'A');
  runtime.tipSha = B;
  runtime.prepare = async () => { throw new Error('npm ci failed. ' + token); };
  const b = await deploy(B, 'B');
  assert.equal(b.state, 'failed');
  assert.equal(b.reason, 'npm ci failed. [redacted]');
  await runtime.verify(A);
});

test('rewinding main to an ancestor cannot promote a delayed delivery over a newer release', async t => {
  const { deploy, runtime } = setup(t);
  runtime.tipSha = B;
  const live = await deploy(B, 'B');
  runtime.tipSha = A;
  runtime.isOlder = async (sha, liveId) => sha === A && liveId === live.id;
  assert.equal((await deploy(A, 'delayed-A')).state, 'superseded');
  await runtime.verify(B);
});

// @group EdgeCases > Reconciliation : Force interruptions on both sides of the routing transaction
test('restoration remains pending across a reload failure and retries before processing more work', async t => {
  const { db, service, deploy, runtime } = setup(t);
  const a = await deploy(A, 'A');
  runtime.tipSha = B;
  const route = runtime.route.bind(runtime);
  let failRestore = true;
  runtime.route = async port => {
    if (port === 3001 && failRestore) throw new Error('restore unavailable');
    await route(port);
    if (port === 3002) throw new Error('reload verification failed');
  };
  const b = await deploy(B, 'B');
  assert.equal(b.state, 'restoring');
  assert.equal(db.site().active, a.id);
  assert.equal(runtime.ports.size, 2);
  failRestore = false;
  service.wake(true);
  await service.running;
  assert.equal(service.get(b.id).state, 'failed');
  assert.match(service.get(b.id).reason, /reload verification failed/);
  await runtime.verify(A);
  assert.equal(runtime.ports.size, 1);
});

test('on recovery an interrupted switch restores the verified release and cleans the candidate', async t => {
  const { db, service, deploy, runtime } = setup(t);
  await deploy(A, 'A');
  const b = db.enqueue('deploy', { sha: B, deliveryId: 'B' });
  db.preparing(b.id, B, b.id, 3002);
  db.switching(b.id);
  await runtime.start(b.id, B, 3002);
  await runtime.route(3002);
  await service.init();
  await service.running;
  assert.equal(service.get(b.id).state, 'failed');
  assert.match(service.get(b.id).reason, /restarted during switching/);
  await runtime.verify(A);
  assert.equal(runtime.ports.size, 1);
});

test('after commit a restart finishes draining the retired process and repairs the active process', async t => {
  const { db, service, deploy, runtime } = setup(t);
  const a = await deploy(A, 'A');
  const b = db.enqueue('deploy', { sha: B, deliveryId: 'B' });
  db.preparing(b.id, B, b.id, 3002);
  db.activate(db.get(b.id));
  await service.init();
  await service.running;
  await runtime.verify(B);
  assert.equal(runtime.ports.size, 1);
  assert.equal(db.site().previous, a.id);
  assert.equal(db.site().pendingStop, null);
});

test('rollback without a previous release records a failure', async t => {
  const { service, runtime } = setup(t);
  const { id } = service.submit('rollback', { deliveryId: 'rollback-first' });
  await service.running;
  assert.equal(service.get(id).state, 'failed');
  assert.match(service.get(id).reason, /previous healthy release/);
  assert.equal(runtime.routePort, null);
});
