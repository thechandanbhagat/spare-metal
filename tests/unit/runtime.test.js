import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { once } from 'node:events';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { childEnvironment, command, redactDiagnostic } from '../../src/services/runtime-command.js';
import { checkHealth, Nginx } from '../../src/services/runtime-nginx.js';
import { ReleaseProcess } from '../../src/services/runtime-process.js';
import { Runtime } from '../../src/services/runtime.js';

// @group UnitTests > Commands : Limit process permissions and diagnostic exposure
test('child processes receive only the explicitly selected environment', () => {
  assert.equal(childEnvironment().PATH, process.env.PATH);
  assert.equal(Object.hasOwn(childEnvironment(), 'SPAREMETAL_TOKEN'), false);
  assert.equal(Object.hasOwn(childEnvironment(), 'NODE_OPTIONS'), false);
  const detail = redactDiagnostic('https://owner:alpha@example.com Bearer bravo password=charlie npm_abcdef0123');
  assert.doesNotMatch(detail, /owner|alpha|bravo|charlie|abcdef0123/);
});

test('a hung subprocess is terminated at its deadline', { skip: process.platform !== 'linux' }, async () => {
  await assert.rejects(command(process.execPath, ['-e', 'setInterval(() => {}, 500)'], {
    cwd: tmpdir(), label: 'example build', timeout: 150,
  }), /example build timed out/);
});

// @group EdgeCases > Recovery : An interrupted controller cancels its outstanding preparation group
test('a running build exits after its owner is killed', { skip: process.platform !== 'linux' }, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sparemetal-build-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const marker = path.join(root, 'build.pid');
  const build = "require('node:fs').writeFileSync(process.argv[1], String(process.pid));setInterval(() => {}, 1000)";
  const commandUrl = new URL('../../src/services/runtime-command.js', import.meta.url).href;
  const program = [
    `import { command } from ${JSON.stringify(commandUrl)};`,
    `await command(process.execPath, ['-e', ${JSON.stringify(build)}, ${JSON.stringify(marker)}],`,
    `{ cwd: ${JSON.stringify(root)}, timeout: 10000, trackOwner: true });`,
  ].join('\n');
  const owner = spawn(process.execPath, ['--input-type=module', '-e', program], { stdio: 'ignore' });
  t.after(() => { if (owner.exitCode === null && owner.signalCode === null) owner.kill('SIGKILL'); });
  const deadline = Date.now() + 5000;
  let pid;
  while (!pid && Date.now() < deadline) {
    try { pid = Number(await readFile(marker)); } catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (!pid) await delay(30);
  }
  assert.ok(pid, 'build started');
  const exited = once(owner, 'exit');
  owner.kill('SIGKILL');
  await exited;
  do {
    try {
      const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
      if (stat.slice(stat.lastIndexOf(')') + 2)[0] === 'Z') return;
    } catch (error) { if (error.code === 'ENOENT') return; throw error; }
    await delay(30);
  } while (Date.now() < deadline);
  assert.fail('Build survived its controller');
});

// @group UnitTests > Source : Build a commit, distinguish older objects and collect only unretained checkouts
test('preparation installs a locked release, runs its configured build and classifies ancestry', {
  skip: process.platform !== 'linux',
}, async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'sparemetal-source-'));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const repo = path.join(stateDir, 'source');
  await mkdir(repo);
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@localhost',
    '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8' }).trim();
  git('init', '-q', '-b', 'main');
  const pkg = { name: 'fixture', version: '1.0.0', scripts: { build: 'node build.cjs' } };
  const lock = { name: pkg.name, version: pkg.version, lockfileVersion: 3, packages: { '': {
    name: pkg.name, version: pkg.version,
  } } };
  await writeFile(path.join(repo, 'package.json'), JSON.stringify(pkg));
  await writeFile(path.join(repo, 'package-lock.json'), JSON.stringify(lock));
  await writeFile(path.join(repo, 'build.cjs'), "require('node:fs').writeFileSync('index.js', 'built');");
  git('add', '.');
  git('commit', '-qm', 'First');
  const older = git('rev-parse', 'HEAD');
  git('commit', '--allow-empty', '-qm', 'Second');
  const current = git('rev-parse', 'HEAD');
  const runtime = new Runtime({ stateDir, repo, branch: 'main', appDir: '.', entry: 'index.js',
    build: true, buildTimeoutMs: 20000 });
  await mkdir(runtime.releases);
  assert.equal(await runtime.tip(), current);
  await runtime.prepare('kept', current);
  assert.equal(await readFile(path.join(runtime.releases, 'kept', 'index.js'), 'utf8'), 'built');
  assert.equal(await runtime.isOlder(older, 'kept'), true);
  assert.equal(await runtime.isOlder(current, 'kept'), false);
  assert.equal(await runtime.isOlder('a'.repeat(40), 'kept'), false);
  await assert.rejects(runtime.isOlder(older, 'missing'), /could not start/);
  const obsolete = randomUUID();
  const staging = '.preparing-' + obsolete + '-Ab12Cd';
  await mkdir(path.join(runtime.releases, staging));
  await mkdir(path.join(runtime.releases, obsolete));
  await mkdir(path.join(runtime.releases, 'operator'));
  await runtime.collect(['kept']);
  await assert.rejects(readFile(path.join(runtime.releases, staging)), /ENOENT/);
  await assert.rejects(readFile(path.join(runtime.releases, obsolete)), /ENOENT/);
  assert.equal(await readFile(path.join(runtime.releases, 'kept', 'index.js'), 'utf8'), 'built');
  await assert.rejects(readFile(path.join(runtime.releases, 'operator')), /EISDIR/);
});

// @group EdgeCases > Health : Require the exact SHA and bounded valid JSON from a fresh connection
test('health validation requires a bounded response, OK status and the expected SHA', async t => {
  let body;
  let code = 200;
  const server = createServer((request, response) => {
    assert.equal(request.headers.connection, 'close');
    response.writeHead(code).end(body);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const health = () => checkHealth('127.0.0.1', server.address().port, 'abc', 150, 'Candidate');
  body = JSON.stringify({ status: 'ok', sha: 'abc' });
  await health();
  for (const [value, reason] of [
    ['not json', /invalid health JSON/],
    [JSON.stringify({ status: 'ok', sha: 'def' }), /SHA mismatch/],
    [JSON.stringify({ status: 'unhealthy', sha: 'abc' }), /unhealthy status/],
    ['a'.repeat(9000), /exceeds 8 KiB/],
  ]) {
    body = value;
    await assert.rejects(health(), reason);
  }
  code = 503;
  await assert.rejects(health(), /HTTP 503/);
});

test('only registered loopback upstreams can appear in the generated route', () => {
  const nginx = new Nginx({ stateDir: tmpdir(), ports: [7001, 7002], listenHost: '0.0.0.0', listenPort: 8080 });
  assert.match(nginx.render(7001), /server 127\.0\.0\.1:7001;/);
  assert.match(nginx.render(null), /return 503/);
  assert.throws(() => nginx.render(22), /Unregistered/);
});

// @group UnitTests > Recovery : Detect a detached release across crash windows and reject recycled PIDs
test('a release can be rediscovered after a lost PID record and stopped safely', {
  skip: process.platform !== 'linux',
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sparemetal-process-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  await mkdir(path.join(root, 'processes'));
  const entry = path.join(root, 'server.cjs');
  await writeFile(entry, 'setInterval(() => {}, 500);');
  const owned = new ReleaseProcess({ stateDir: root }, 'r1');
  t.after(() => owned.stop());
  const options = { entry, directory: root, sha: 'abc', port: 7099 };
  await owned.start(options);
  const first = JSON.parse(await readFile(owned.file));
  await rm(owned.file);
  assert.equal((await owned.find()).pid, first.pid);
  await owned.start(options);
  assert.equal((await owned.find()).pid, first.pid);
  await owned.stop();
  assert.equal(await owned.find(), null);
  await writeFile(owned.file, JSON.stringify({ ...first, pid: process.pid, started: '0' }));
  await owned.stop();
  process.kill(process.pid, 0);
});
