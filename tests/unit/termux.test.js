import assert from 'node:assert/strict';
import { once } from 'node:events';
import { chmod, mkdtemp, mkdir, readFile, rm, stat, symlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { inPrivateHome, paths, validatePlatform, verifyPorts, verifyStorage } from '../../termux/preflight.js';
import { serviceScripts } from '../../termux/services.js';
import { initialize, registry } from '../../termux/setup.js';

// @group TestSetup : Keep keys, state and runit files in a fresh home
async function temporaryHome(t) {
  const root = await mkdtemp(join(tmpdir(), 'sparemetal-provision-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return paths({ HOME: root, PREFIX: join(root, 'prefix') });
}

// @group UnitTests > Platform : Reject unsupported runtimes before installing a controller
test('platform checks enforce the handset ABI, Android floor, SQLite-capable Node and LTS support window', () => {
  const base = { arch: 'arm64', sdk: 28, version: '22.13.0', lts: 'Jod', date: new Date('2026-11-30') };
  validatePlatform(base);
  for (const value of [{ arch: 'arm' }, { sdk: 27 }, { sdk: NaN }, { version: '22.12.0' },
    { version: '20.19.0' }, { lts: undefined }, { date: new Date('2027-05-01') }]) {
    assert.throws(() => validatePlatform({ ...base, ...value }));
  }
});

test('registry fixes the source, native process entry and LAN listener outside runner control', async t => {
  const layout = await temporaryHome(t);
  const config = registry(layout, 'owner/sparemetal', 'http://192.168.1.42:8080');
  assert.equal(config.repo, 'git@github.com:owner/sparemetal.git');
  assert.equal(config.supervisor, 'runit');
  assert.equal(config.listenPort, 8080);
  for (const address of ['https://192.168.1.42', 'http://127.0.0.1:8080', 'http://user@192.168.1.42:8080']) {
    assert.throws(() => registry(layout, 'owner/sparemetal', address));
  }
  assert.throws(() => registry(layout, 'git@github.com:foo/bar', config.publicUrl));
  const scripts = serviceScripts(layout, config);
  assert.match(scripts.supervisor, /-i /);
  assert.ok(!scripts.supervisor.includes('SPAREMETAL_TOKEN'));
  assert.ok(scripts.controller.includes(layout.secret));
  assert.ok(!scripts.logger.includes(layout.secret));
});

// @group EdgeCases > Credentials : Preserve existing secrets and refuse unsafe storage
test('initialization is repeatable and verifies real SSH credentials with owner-only permissions',
  { skip: process.platform === 'win32' }, async t => {
    const layout = await temporaryHome(t);
    const config = await initialize(layout, 'owner/sparemetal', 'http://192.168.1.42:8080');
    const secret = await readFile(layout.secret, 'utf8');
    const key = await readFile(config.sshKeyPath, 'utf8');
    assert.match(secret, /^SPAREMETAL_TOKEN=[0-9a-f]{64}\n$/);
    assert.equal((await stat(layout.secret)).mode & 0o777, 0o600);
    await initialize(layout, 'owner/sparemetal', config.publicUrl);
    assert.equal(await readFile(layout.secret, 'utf8'), secret);
    assert.equal(await readFile(config.sshKeyPath, 'utf8'), key);
    await verifyStorage(layout, config, 1);
    await assert.rejects(initialize(layout, 'owner/other', config.publicUrl), /already has a different/);
    await chmod(config.sshKeyPath, 0o644);
    await assert.rejects(verifyStorage(layout, config, 1), /owner-private file/);
    await chmod(config.sshKeyPath, 0o600);
    await assert.rejects(verifyStorage(layout, config, Number.MAX_SAFE_INTEGER), /MiB free/);
  });

test('private paths cannot escape through symlinks or a dangling parent', { skip: process.platform === 'win32' }, async t => {
  const layout = await temporaryHome(t);
  await mkdir(layout.home, { recursive: true, mode: 0o700 });
  const linked = join(layout.home, 'outside');
  await symlink(tmpdir(), linked);
  await assert.rejects(inPrivateHome(join(linked, 'new', 'file'), layout.userHome), /private Termux home/);
  const dangling = join(layout.home, 'dangling');
  await symlink(join(layout.home, 'absent'), dangling);
  await assert.rejects(inPrivateHome(dangling, layout.userHome), /Dangling symlink/);
});

test('two concurrent initializations retain one usable registry and deploy key', {
  skip: process.platform !== 'linux' && process.platform !== 'android',
}, async t => {
  const layout = await temporaryHome(t);
  const init = () => initialize(layout, 'owner/sparemetal', 'http://192.168.1.42:8080');
  const attempts = await Promise.allSettled([init(), init()]);
  assert.ok(attempts.some(result => result.status === 'fulfilled'));
  for (const attempt of attempts) {
    if (attempt.status === 'rejected') assert.match(attempt.reason.message, /initializing this installation/);
  }
  const secret = await readFile(layout.secret);
  const config = await init();
  assert.deepEqual(await readFile(layout.secret), secret);
  await verifyStorage(layout, config, 1);
});

test('preflight rejects an occupied listener unless its named service owns it', async t => {
  const servers = [];
  for (let index = 0; index < 4; index++) {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    servers.push(server);
  }
  t.after(() => Promise.all(servers.filter(server => server.listening).map(server =>
    new Promise(resolve => server.close(resolve)))));
  const [controllerPort, listenPort, ...ports] = servers.map(server => server.address().port);
  await Promise.all(servers.slice(1).map(server => new Promise(resolve => server.close(resolve))));
  const config = { controllerPort, listenPort, listenHost: '127.0.0.1', ports };
  await assert.rejects(verifyPorts(config, () => false), /EADDRINUSE/);
  await verifyPorts(config, (name, host, port) => name === 'sparemetal-controller' && port === controllerPort);
  await assert.rejects(verifyPorts({ ...config, listenPort: controllerPort }, () => true), /distinct/);
});
