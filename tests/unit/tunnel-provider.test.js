import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import test from 'node:test';
import { provisionTunnel } from '../../src/services/tunnel-provider.js';
import { RequestError } from '../../src/utils/errors.js';

// @group TestSetup : Run a simulated executable and a read-only zone API inside a disposable profile
const POSIX = { skip: process.platform === 'win32' };
const ID = 'a1b2c3d4-0000-4000-8000-a1b2c3d4e5f6';
const ACCOUNT = 'a'.repeat(32);
const ZONE = 'b'.repeat(32);
const CANARY = 'simulated-private-provider-output';
const NAME = 'website';
const HOST = NAME + '.example.com';

async function fakeCloudflared() {
  const fs = await import('node:fs');
  const args = process.argv.slice(2);
  const state = JSON.parse(fs.readFileSync('provider-fixture.json'));
  const save = () => fs.writeFileSync('provider-fixture.json', JSON.stringify(state));
  const actions = args.slice(4);
  state.calls.push(actions);
  save();
  console.error(state.canary);
  if (args[0] !== 'tunnel' || args[1] !== '--config=' || args[2] !== '--origincert' ||
      args[3] !== state.certificate || process.env.TUNNEL_FORCE_PROVISIONING_DNS || process.env.SPAREMETAL_TOKEN) {
    throw Error('Unexpected invocation');
  }
  if (actions[0] === 'list') {
    if (actions.join(' ') !== 'list --output json --name website') throw Error('Unexpected lookup');
    console.log(state.invalidLookup ? 'unexpected' : JSON.stringify(state.remote));
  } else if (actions[0] === 'create') {
    if (actions[1] !== '--credentials-file' || actions[2] !== state.credentialsFile || actions[3] !== 'website' ||
        actions.length !== 4 || state.remote?.length) throw Error('Unexpected create');
    fs.writeFileSync(actions[2], JSON.stringify(state.generated), { flag: 'wx', mode: 0o400 });
    state.remote = [{ id: state.id, name: 'website' }];
    save();
    if (state.failAfterCreate) process.exitCode = 1;
  } else if (actions[0] === 'route') {
    if (actions.join(' ') !== 'route dns --overwrite-dns=false ' + state.id + ' website.example.com') throw Error('Unexpected route');
    if (state.route === 'failure' || state.route === 'conflict') {
      if (state.route === 'conflict') console.error('code: 81053, record with that host already exists');
      process.exitCode = 1;
    } else if (state.route === 'silent') {
      console.error('Provider completed the operation');
    } else {
      const hostname = state.route === 'wrong' ? 'website.example.com.wrong.example' : 'website.example.com';
      const message = state.route === 'existing' ? hostname + ' is already configured to route to your tunnel' :
        state.route === 'updated' ? hostname.toUpperCase() + '. updated to route to your tunnel' :
          'Added CNAME ' + hostname + ' which will route to this tunnel';
      console.error(JSON.stringify({ level: 'info', message }));
      state.route = 'existing';
      save();
    }
  } else throw Error('Unexpected operation');
}

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sparemetal-provider-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const directory = join(root, 'profile');
  await mkdir(directory, { mode: 0o700 });
  const certPath = join(root, 'cert.pem');
  const pem = Buffer.from(JSON.stringify({ accountID: ACCOUNT, zoneID: ZONE, apiToken: CANARY })).toString('base64');
  await writeFile(certPath, '-----BEGIN ARGO TUNNEL TOKEN-----\n' + pem + '\n-----END ARGO TUNNEL TOKEN-----\n', { mode: 0o600 });
  await writeFile(join(root, 'cloudflared'), '#!' + process.execPath + '\n(' + fakeCloudflared.toString() + ')();\n', { mode: 0o700 });
  const savedPath = process.env.PATH;
  process.env.PATH = root + delimiter + savedPath;
  t.after(() => { process.env.PATH = savedPath; });
  const credentialsFile = join(directory, 'credentials.json');
  const stateFile = join(directory, 'provider-fixture.json');
  const state = () => readFile(stateFile, 'utf8').then(JSON.parse);
  const update = async fields => writeFile(stateFile, JSON.stringify({ ...await state(), ...fields }));
  const generated = { AccountTag: ACCOUNT, TunnelSecret: Buffer.alloc(32, 1).toString('base64'), TunnelID: ID };
  await writeFile(stateFile, JSON.stringify({
    certificate: certPath, credentialsFile, id: ID, generated, calls: [], canary: CANARY, remote: null,
  }));
  const zone = { id: ZONE, account: { id: ACCOUNT }, name: 'example.com' };
  const dns = { records: [] };
  const verify = t.mock.method(globalThis, 'fetch', async (url, options) => {
    const base = 'https://api.cloudflare.com/client/v4/zones/' + ZONE;
    assert.equal(options.headers.Authorization, 'Bearer ' + CANARY);
    assert.equal(options.redirect, 'error');
    assert.equal(options.method ?? 'GET', 'GET');
    assert.ok(options.signal instanceof AbortSignal);
    if (url !== base) {
      assert.equal(url, base + '/dns_records?type=CNAME&name=' + HOST);
      return Response.json({ success: true, result: dns.records });
    }
    return Response.json({ success: true, result: zone });
  });
  const request = { name: NAME, hostname: HOST, directory, certPath };
  return { root, request, credentialsFile, state, update, generated, zone, dns, verify,
    run: () => provisionTunnel(request) };
}

function failure(status, pattern) {
  return error => error instanceof RequestError && error.status === status &&
    !error.message.includes(CANARY) && pattern.test(error.message);
}

// @group UnitTests > Provisioning : Use the supported CLI contract and resume partial requests safely
test('creates and reuses one owned tunnel and recognizes an existing matching DNS route', POSIX, async t => {
  const f = await fixture(t);
  const oldFlag = process.env.TUNNEL_FORCE_PROVISIONING_DNS;
  process.env.TUNNEL_FORCE_PROVISIONING_DNS = 'true';
  t.after(() => {
    if (oldFlag === undefined) delete process.env.TUNNEL_FORCE_PROVISIONING_DNS;
    else process.env.TUNNEL_FORCE_PROVISIONING_DNS = oldFlag;
  });
  const expected = { name: NAME, hostname: HOST, id: ID, credentialsFile: f.credentialsFile };
  assert.deepEqual(await f.run(), expected);
  assert.deepEqual(await f.run(), expected);
  assert.equal(f.verify.mock.callCount(), 2);
  assert.deepEqual((await f.state()).calls.map(args => args[0]), ['list', 'create', 'list', 'route', 'list', 'route']);
});

test('resumes from credentials created before DNS failed and preserves conflicting records', POSIX, async t => {
  const f = await fixture(t);
  await f.update({ route: 'conflict' });
  await assert.rejects(f.run(), failure(409, /DNS record/));
  await f.update({ route: 'failure' });
  await assert.rejects(f.run(), failure(502, /DNS route failed/));
  await f.update({ route: 'new' });
  assert.equal((await f.run()).id, ID);
  assert.equal((await f.state()).calls.filter(args => args[0] === 'create').length, 1);
});

test('recovers when the create command reported failure after saving the remote and local identity', POSIX, async t => {
  const f = await fixture(t);
  await f.update({ failAfterCreate: true });
  assert.equal((await f.run()).id, ID);
  assert.deepEqual((await f.state()).calls.map(args => args[0]), ['list', 'create', 'list', 'route']);
});

test('recognizes canonical updated hostnames and accepts an omitted account ID from the zone API', POSIX, async t => {
  const f = await fixture(t);
  delete f.zone.account.id;
  await f.update({ route: 'updated' });
  assert.equal((await f.run()).id, ID);
  assert.equal(f.verify.mock.callCount(), 1);
});

test('unacknowledged DNS writes require an exact proxied CNAME for the selected tunnel', POSIX, async t => {
  const f = await fixture(t);
  const exact = { type: 'CNAME', name: HOST.toUpperCase() + '.', content: ID + '.cfargotunnel.com.', proxied: true };
  await f.update({ route: 'silent' });
  for (const records of [[], [exact, exact], [{ ...exact, type: 'A' }], [{ ...exact, name: 'other.example.com' }],
    [{ ...exact, content: 'different.cfargotunnel.com' }], [{ ...exact, proxied: false }]]) {
    f.dns.records = records;
    await assert.rejects(f.run(), failure(502, /confirm the requested DNS hostname/));
  }
  f.dns.records = [exact];
  assert.equal((await f.run()).id, ID);
  await f.update({ route: 'conflict' });
  assert.equal((await f.run()).id, ID);
  assert.equal((await f.state()).calls.filter(args => args[0] === 'create').length, 1);
});

// @group EdgeCases > Ownership : Reject foreign zones, remote name collisions and unsafe local credentials
test('refuses a mismatched zone, certificate account or blocked zone API before CLI activity', POSIX, async t => {
  const f = await fixture(t);
  f.zone.name = 'ample.com';
  await assert.rejects(f.run(), failure(409, /outside the zone/));
  f.zone.account.id = 'c'.repeat(32);
  await assert.rejects(f.run(), failure(502, /verify the login zone/));
  f.verify.mock.mockImplementation(() => new Response(CANARY, { status: 403 }));
  await assert.rejects(f.run(), failure(502, /verify the login zone/));
  assert.deepEqual((await f.state()).calls, []);
});

test('requires a matching remote name plus UUID and locally held private credentials', POSIX, async t => {
  const f = await fixture(t);
  await f.update({ remote: [{ name: NAME, id: ID }] });
  await assert.rejects(f.run(), failure(409, /do not match/));
  await writeFile(f.credentialsFile, JSON.stringify(f.generated), { mode: 0o600 });
  await f.update({ remote: [{ name: NAME, id: ID.replace('a1b2', '1000') }] });
  await assert.rejects(f.run(), failure(409, /do not match/));
  await f.update({ remote: [] });
  await assert.rejects(f.run(), failure(409, /do not match/));
  await f.update({ invalidLookup: true });
  await assert.rejects(f.run(), failure(502, /lookup result/));
  assert.ok((await f.state()).calls.every(args => args[0] === 'list'));
});

test('rejects public credentials, symlinks, corrupt files and a non-private directory', POSIX, async t => {
  const f = await fixture(t);
  await chmod(f.request.certPath, 0o644);
  await assert.rejects(f.run(), failure(409, /cert.pem/));
  await chmod(f.request.certPath, 0o600);
  await symlink(f.request.certPath, f.credentialsFile);
  await assert.rejects(f.run(), failure(409, /saved tunnel credentials/));
  await rm(f.credentialsFile);
  await writeFile(f.credentialsFile, JSON.stringify({ ...f.generated, TunnelSecret: 'invalid' }), { mode: 0o600 });
  await assert.rejects(f.run(), failure(409, /saved tunnel credentials/));
  await chmod(f.request.directory, 0o755);
  await assert.rejects(f.run(), failure(409, /profile directory/));
  assert.equal(f.verify.mock.callCount(), 0);
  assert.deepEqual((await f.state()).calls, []);
});

test('rejects CLI success for another DNS hostname', POSIX, async t => {
  const f = await fixture(t);
  await f.update({ route: 'wrong' });
  await assert.rejects(f.run(), failure(502, /requested DNS hostname/));
});

test('rejects more than one name, options, paths or origins before opening any files', async () => {
  for (const name of ['a/b', '--help', 'a b', 'a.b', '*', 'https://evil.example']) {
    await assert.rejects(provisionTunnel({ name, hostname: HOST }), failure(400, /Invalid tunnel/));
  }
  for (const hostname of ['a.example.com', '-flag', NAME + '.example.com:8080', NAME + '.example.com/']) {
    await assert.rejects(provisionTunnel({ name: NAME, hostname }), failure(400, /Invalid tunnel/));
  }
});
