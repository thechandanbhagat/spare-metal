import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import { accessSync, constants } from 'node:fs';
import { access, chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { TunnelConnector } from '../../src/services/tunnel-connector.js';
import { waitFor } from './fixture.js';

// @group TestSetup : Exercise a private runsvdir without opening a Cloudflare connection
const available = process.platform === 'linux' && ['runsvdir', 'runsv', 'sv', 'svlogd', 'chpst'].every(name =>
  process.env.PATH.split(path.delimiter).some(dir => {
    try { accessSync(path.join(dir, name), constants.X_OK); return true; } catch { return false; }
  }));
const empty = { running: false, wanted: false, name: null, hostname: null };
const idA = '57f9a156-196e-404f-bcff-887261bae60c';
const idB = 'd867ae16-33b8-4ee5-a975-b8730cc7ea4a';

async function profile(root, name, id) {
  const credentialsFile = path.join(root, id + '.json');
  await writeFile(credentialsFile, JSON.stringify({ AccountTag: 'fixture', TunnelID: id, TunnelSecret: 'fixture-secret' }),
    { mode: 0o600 });
  return { id, name, hostname: name + '.example.com', credentialsFile };
}

async function createConfig(t) {
  const stateDir = await mkdtemp(path.join(tmpdir(), "sparemetal's tunnels-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const serviceDir = path.join(stateDir, 'services');
  await mkdir(serviceDir, { mode: 0o700 });
  return { stateDir, serviceDir, supervisor: 'runit', listenHost: '0.0.0.0', listenPort: 8080,
    cloudflared: path.join(stateDir, 'cloudflared') };
}

// @group EdgeCases : Reject invalid, foreign and non-private profiles before installing or enabling a service
test('connector rejects missing supervision, invalid routes and mismatched or public credential files', {
  skip: process.platform !== 'linux',
}, async t => {
  const config = await createConfig(t);
  const first = await profile(config.stateDir, 'first', idA);
  const unmanaged = new TunnelConnector({ ...config, supervisor: undefined });
  await unmanaged.stop();
  assert.deepEqual(await unmanaged.status(), empty);
  await assert.rejects(unmanaged.start(first), /require runit/);
  await assert.rejects(new TunnelConnector({ ...config, listenHost: '192.0.2.1' }).start(first), /loopback/);
  const connector = new TunnelConnector(config);
  for (const hostname of ['*.example.com', 'https://example.com', 'a.example.com\ncommand', '127.0.0.1']) {
    await assert.rejects(connector.start({ ...first, hostname }), /Invalid named tunnel/);
  }
  await assert.rejects(connector.start({ ...first, id: idB }), /credentials/);
  await chmod(first.credentialsFile, 0o644);
  await assert.rejects(connector.start(first), /credentials/);
  await chmod(first.credentialsFile, 0o600);
  const link = path.join(config.stateDir, 'link');
  await symlink(first.credentialsFile, link);
  await assert.rejects(connector.start({ ...first, credentialsFile: link }), /credentials/);
  await connector.stop();
  assert.deepEqual(await connector.status(), empty);
  const directory = path.join(config.serviceDir, 'sparemetal-tunnel');
  await mkdir(directory);
  await assert.rejects(connector.start(first), /another owner/);
  await assert.rejects(access(path.join(directory, 'run')), { code: 'ENOENT' });
});

// @group IntegrationTests : Let a real supervisor restart an isolated connector and remember its desired state
test('runit switches named profiles, restricts ingress, and remembers both enabled and disabled states', {
  skip: available ? false : 'Requires Linux and runit on PATH', timeout: 90000,
}, async t => {
  const config = await createConfig(t);
  const directory = path.join(config.serviceDir, 'sparemetal-tunnel');
  const fixtureLog = path.join(config.stateDir, 'events');
  const secrets = { SPAREMETAL_TOKEN: 'ci-secret', TUNNEL_ORIGIN_CERT: '/private/cert.pem', TUNNEL_TOKEN: 'tunnel-token' };
  const previous = Object.fromEntries(Object.keys(secrets).map(key => [key, process.env[key]]));
  Object.assign(process.env, secrets);
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  const fixture = [
    '#!' + process.execPath,
    'const fs = require("node:fs");',
    'const log = event => fs.appendFileSync(' + JSON.stringify(fixtureLog) + ', JSON.stringify(event) + "\\n");',
    'const args = process.argv.slice(2);',
    'const file = args[args.indexOf("--config") + 1];',
    'const content = fs.readFileSync(file, "utf8");',
    'const config = JSON.parse(content.slice(content.indexOf("\\n") + 1));',
    'const event = { args, pid: process.pid, id: config.tunnel, home: process.env.HOME,',
    '  leaked: !!(process.env.SPAREMETAL_TOKEN || process.env.TUNNEL_TOKEN || process.env.TUNNEL_ORIGIN_CERT) };',
    'if (args.at(-1) === "validate") {',
    '  log({ ...event, type: "validate" });',
    '  process.exit(config.ingress[0].hostname === "reject.example.com" ? 1 : 0);',
    '}',
    'if (args.at(-1) !== "run") process.exit(22);',
    'log({ ...event, type: "up" });',
    'process.on("SIGTERM", () => { log({ ...event, type: "down" }); process.exit(0); });',
    'setInterval(() => {}, 60000);',
  ].join('\n');
  await writeFile(config.cloudflared, fixture, { mode: 0o700 });
  await writeFile(fixtureLog, '', { mode: 0o600 });
  const events = async () => (await readFile(fixtureLog, 'utf8')).trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  const sv = (...args) => execFileSync('sv', [...args, directory], { encoding: 'utf8', stdio: 'pipe', timeout: 6000 });
  let scanner;
  function startScanner() { scanner = spawn('runsvdir', [config.serviceDir], { stdio: 'ignore' }); }
  async function stopScanner() {
    const exited = once(scanner, 'exit');
    scanner.kill('SIGTERM');
    await exited;
    scanner = null;
    try { sv('exit'); } catch {}
    await waitFor('supervisor exit', () => {
      try { sv('status'); return false; } catch { return true; }
    }, 10000);
  }
  const connector = new TunnelConnector(config);
  startScanner();
  // Subprocesses must stop before the fixture directory is removed.
  try {
    const first = await profile(config.stateDir, 'first', idA);
    const second = await profile(config.stateDir, 'second', idB);
    assert.deepEqual(await connector.status(), empty);
    await assert.rejects(connector.start({ ...first, hostname: 'reject.example.com' }), /could not validate/);
    await access(path.join(directory, 'down'));
    assert.deepEqual(await connector.status(), empty);
    const invoke = connector.runit.sv.bind(connector.runit);
    let loseReply = false;
    const injected = t.mock.method(connector.runit, 'sv', async (service, ...args) => {
      if (args.at(-1) !== 'start') return invoke(service, ...args);
      if (loseReply) await invoke(service, ...args);
      throw new Error('Simulated start acknowledgement failure');
    });
    // A persisted up marker alone cannot prove that the supervisor accepted a start.
    await assert.rejects(connector.start(first), { status: 503 });
    assert.equal((await events()).filter(e => e.type === 'up').length, 0);
    loseReply = true;
    await connector.start(first);
    injected.mock.restore();
    const firstStart = await waitFor('first connector', async () => (await events()).find(e => e.type === 'up'));
    await connector.start(first);
    await assert.rejects(connector.start({ ...second, hostname: 'reject.example.com' }), /could not validate/);
    assert.deepEqual(await connector.status(), { running: true, wanted: true, name: first.name, hostname: first.hostname });
    assert.equal((await events()).filter(e => e.type === 'up').length, 1);
    await connector.start(second);
    await waitFor('second connector', async () => (await events()).find(e => e.type === 'up' && e.id === idB));
    const history = await events();
    assert.deepEqual(history.filter(e => e.type !== 'validate').map(e => [e.type, e.id]),
      [['up', idA], ['down', idA], ['up', idB]]);
    for (const event of history) {
      assert.equal(event.leaked, false);
      assert.equal(event.home, directory);
      assert(!event.args.join(' ').includes('fixture-secret'));
    }
    const ingress = path.join(directory, 'ingress.yml');
    assert.deepEqual(firstStart.args, ['tunnel', '--no-autoupdate', '--config', ingress, 'run']);
    const installed = await readFile(ingress, 'utf8');
    assert.deepEqual(JSON.parse(installed.slice(installed.indexOf('\n') + 1)), {
      tunnel: idB, 'credentials-file': second.credentialsFile, metrics: '127.0.0.1:0',
      ingress: [{ hostname: second.hostname, service: 'http://127.0.0.1:8080' }, { service: 'http_status:404' }],
    });
    assert.equal((await stat(ingress)).mode & 0o777, 0o600);
    assert(!installed.includes('fixture-secret'));
    const reopened = new TunnelConnector(config);
    await stopScanner();
    assert.deepEqual(await reopened.status(), { running: false, wanted: true, name: second.name, hostname: second.hostname });
    startScanner();
    await waitFor('enabled connector to resume', async () => (await events()).filter(e => e.type === 'up' && e.id === idB).length === 2);
    assert.deepEqual(await reopened.status(), { running: true, wanted: true, name: second.name, hostname: second.hostname });
    sv('kill');
    await waitFor('crashed connector to restart', async () => (await events()).filter(e => e.type === 'up' && e.id === idB).length === 3);
    await reopened.stop();
    const stopped = { running: false, wanted: false, name: second.name, hostname: second.hostname };
    assert.deepEqual(await reopened.status(), stopped);
    await stopScanner();
    startScanner();
    await waitFor('disabled service to register', () => { try { return sv('status').startsWith('down:'); } catch { return false; } });
    assert.deepEqual(await new TunnelConnector(config).status(), stopped);
    assert.equal((await events()).filter(e => e.type === 'up' && e.id === idB).length, 3);
  } finally {
    if (scanner) await stopScanner();
  }
});
