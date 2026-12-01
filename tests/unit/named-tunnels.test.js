import assert from 'node:assert/strict';
import { EventEmitter, once } from 'node:events';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { NamedTunnels } from '../../src/services/named-tunnels.js';

// @group TestSetup : Use a private temporary home with local substitutes for the remote account and connector
async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'sparemetal-named-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = { stateDir: join(home, 'state'), listenHost: '0.0.0.0', listenPort: 8080 };
  await mkdir(config.stateDir, { mode: 0o700 });
  await mkdir(join(home, '.cloudflared'), { mode: 0o700 });
  const certPath = join(home, '.cloudflared', 'cert.pem');
  await writeFile(certPath, 'test certificate', { mode: 0o600 });
  let state = { running: false, wanted: false, name: null, hostname: null };
  const provisions = [];
  const connector = {
    async start({ name, hostname }) { state = { running: true, wanted: true, name, hostname }; },
    async stop() { state.running = false; state.wanted = false; },
    async status() { return { ...state }; },
  };
  const provision = async input => {
    provisions.push(input);
    return { ...input, id: '11111111-2222-4333-8444-555555555555', credentialsFile: join(input.directory, 'credentials.json') };
  };
  const manager = overrides => new NamedTunnels(config, { home, provision, connector, ...overrides });
  return { manager, provisions, config, certPath };
}

// @group UnitTests : The owner opts in without publishing, and the dashboard exposes only non-secret status
test('setup is opt-in, idempotent and stores an independent private key', async t => {
  const { manager, provisions } = await fixture(t);
  const first = manager();
  assert.deepEqual(await first.view(), { enabled: false });
  assert.equal(await first.authorized('0'.repeat(32)), false);
  await assert.rejects(first.start('demo'), { status: 409 });
  await first.configure(' Example.COM ');
  const key = await first.ownerKey();
  assert.match(key, /^[a-f0-9]{32}$/);
  assert.equal((await stat(first.settingsPath)).mode & 0o777, 0o600);
  assert.equal(await first.authorized(key), true);
  assert.equal(await first.authorized('0'.repeat(64)), false);
  await manager().configure('example.com');
  assert.equal(await manager().ownerKey(), key);
  assert.deepEqual(await manager().view(), { enabled: true, domain: 'example.com', running: false, wanted: false, name: null, hostname: null });
  assert.equal(provisions.length, 0);
});

test('start fixes the site and domain, supports same-name retries and stops before changing selection', async t => {
  const { manager, config, certPath, provisions } = await fixture(t);
  const first = manager();
  await first.configure('example.com');
  await first.start('demo');
  await manager().start('demo');
  assert.equal(provisions.length, 1);
  assert.deepEqual(provisions[0], { name: 'demo', hostname: 'demo.example.com', certPath,
    directory: join(config.stateDir, 'tunnels', 'profiles', 'example.com', 'demo') });
  assert.equal((await stat(provisions[0].directory)).mode & 0o777, 0o700);
  assert.deepEqual(await first.view(), { enabled: true, domain: 'example.com', running: true, wanted: true, name: 'demo', hostname: 'demo.example.com' });
  await assert.rejects(first.start('other'), { status: 409 });
  await assert.rejects(first.configure('another.com'), { status: 409 });
  const key = await first.ownerKey();
  await manager().stop();
  await manager().configure('another.com');
  assert.equal(await first.ownerKey(), key);
  assert.equal((await first.view()).name, null);
  await first.start('other');
  assert.equal((await first.view()).hostname, 'other.another.com');
});

// @group EdgeCases : Refuse unsafe names, invalid zones and changes which cannot safely reach the public site
test('invalid values and a LAN-only bind never reach the provider', async t => {
  const { manager, config, certPath, provisions } = await fixture(t);
  const tunnels = manager();
  for (const domain of ['localhost', '127.0.0.1', 'https://example.com', 'www..example.com', '*.example.com', 'example.com:7070']) {
    await assert.rejects(tunnels.configure(domain), { status: 400 });
  }
  await chmod(certPath, 0o644);
  await assert.rejects(tunnels.configure('example.com'), { status: 400 });
  await chmod(certPath, 0o600);
  await tunnels.configure('example.com');
  for (const name of ['example.net', '/', '--all', 'space name', 'bad-', 'a'.repeat(64), {}, null]) {
    await assert.rejects(tunnels.start(name), { status: 400 });
  }
  config.listenHost = '192.168.1.40';
  await assert.rejects(tunnels.start('demo'), { status: 409 });
  assert.equal(provisions.length, 0);
  assert.equal(JSON.stringify(await tunnels.view()).includes(await tunnels.ownerKey()), false);
});

test('overlapping changes conflict and a failed provisioning attempt releases the lock for retry', async t => {
  const { manager } = await fixture(t);
  const events = new EventEmitter();
  const entered = once(events, 'entered');
  const finish = once(events, 'finish');
  const tunnels = manager({ provision: async () => {
    events.emit('entered');
    await finish;
    throw new Error('DNS request failed');
  } });
  await tunnels.configure('example.com');
  const attempt = tunnels.start('demo');
  await entered;
  const duplicate = tunnels.start('demo');
  await assert.rejects(tunnels.start('other'), { status: 409 });
  await assert.rejects(manager().stop(), { status: 409 });
  const failures = Promise.all([assert.rejects(attempt, /DNS request failed/), assert.rejects(duplicate, /DNS request failed/)]);
  events.emit('finish');
  await failures;
  await manager().start('demo');
  assert.equal((await tunnels.view()).running, true);
});

test('concurrent identical starts share one successful provisioning result', async t => {
  const { manager, provisions } = await fixture(t);
  const tunnels = manager();
  await tunnels.configure('example.com');
  await Promise.all([tunnels.start('demo'), tunnels.start('demo')]);
  assert.equal(provisions.length, 1);
  assert.deepEqual(await tunnels.view(), {
    enabled: true, domain: 'example.com', running: true, wanted: true, name: 'demo', hostname: 'demo.example.com',
  });
});
