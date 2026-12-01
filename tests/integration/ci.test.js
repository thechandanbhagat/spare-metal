import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runCi } from '../../scripts/ci.js';
import { createFixture } from './fixture.js';

// @group TestSetup : Use the actual CI client and a runner checkout separate from the deployment source
const PROJECT = fileURLToPath(new URL('../../', import.meta.url));
const exec = promisify(execFile);
const SHORT_WAIT = { timeoutMs: 2000, pollMs: 5 };

async function readStatus(fixture) {
  const response = await fetch('http://127.0.0.1:' + fixture.config.controllerPort + '/v1/apps/sample/status', {
    headers: { authorization: 'Bearer ' + fixture.token }, signal: AbortSignal.timeout(2000),
  });
  assert.equal(response.status, 200);
  return response.json();
}

async function runPush(cwd, env) {
  const workflow = await readFile(join(PROJECT, '.github/workflows/sparemetal.yml'), 'utf8');
  const steps = [...workflow.matchAll(/^        run: (.+)$/gm)].map(match => match[1].trim());
  const beforeFirstCommand = workflow.slice(0, workflow.indexOf('        run:'));
  assert.match(beforeFirstCommand, /uses: actions\/setup-node@[0-9a-f]{40}[^\n]*\n\s+with:\s+node-version: '24'\s+package-manager-cache: false/);
  assert.deepEqual(steps, ['node scripts/ci.js test', 'node scripts/ci.js smoke', 'node scripts/ci.js deploy']);
  assert.match(workflow, /SPAREMETAL_APP_DIR: \$\{\{ vars\.SPAREMETAL_APP_DIR \}\}/);
  assert.match(workflow, /if: success\(\) && github.event_name == 'push'\s+env:\s+SPAREMETAL_TOKEN:/);
  const testEnv = { ...env };
  delete testEnv.SPAREMETAL_TOKEN;
  await exec('sh', ['-ec', steps[0]], { cwd, env: testEnv, timeout: 90000 });
  const smoke = await exec('sh', ['-ec', steps[1]], { cwd, env, timeout: 90000 });
  assert.match(smoke.stdout, /Authenticated controller connection/);
  return exec('sh', ['-ec', steps[2]], { cwd, env, timeout: 90000 });
}

// @group IntegrationTests > PhoneCI : A manual smoke creates no deployment and only a passing push reaches Nginx
test('CI authenticates, tests a separate checkout, deploys its SHA and leaves no record for a failed test',
  { timeout: 240000 }, async t => {
    const fixture = await createFixture(t);
    const { repo, controllerPort } = fixture.config;
    await Promise.all([
      mkdir(join(repo, 'scripts'), { recursive: true }), mkdir(join(repo, 'src/utils'), { recursive: true }),
      cp(join(PROJECT, 'sample-app/tests'), join(repo, 'sample-app/tests'), { recursive: true }),
    ]);
    await Promise.all([
      copyFile(join(PROJECT, 'scripts/ci.js'), join(repo, 'scripts/ci.js')),
      copyFile(join(PROJECT, 'src/utils/errors.js'), join(repo, 'src/utils/errors.js')),
      writeFile(join(repo, 'package.json'), JSON.stringify({ private: true, type: 'module' })),
    ]);
    const sha = fixture.commit('Tested release');
    await fixture.start();
    const env = {
      ...process.env, SPAREMETAL_APP_ID: 'sample', SPAREMETAL_CONTROLLER_PORT: String(controllerPort),
      SPAREMETAL_TOKEN: fixture.token, GITHUB_SHA: sha, GITHUB_RUN_ID: '10', GITHUB_RUN_ATTEMPT: '1',
    };
    // An independent runner starts its own test harness. Node otherwise suppresses recursive node --test runs.
    delete env.NODE_TEST_CONTEXT;
    assert.match(await runCi('smoke', env), /Authenticated.*sample/);
    assert.equal((await readStatus(fixture)).recent.length, 0);
    const cwd = join(fixture.root, 'runner');
    await exec('git', ['clone', '--quiet', '--no-local', repo, cwd]);
    await exec('git', ['checkout', '--quiet', '--detach', sha], { cwd });
    const success = await runPush(cwd, env);
    assert.ok(success.stdout.includes(sha));
    assert.equal((await fixture.version()).sha, sha);
    const good = (await readStatus(fixture)).recent;
    assert.equal(good.length, 1);
    assert.equal(good[0].deliveryId, 'run-10.1');
    assert.equal(good[0].sha, sha);

    await writeFile(join(repo, 'sample-app/tests/unit/failing.test.js'), [
      "import { test } from 'node:test';",
      "test('broken change', () => { throw new Error('intentional CI failure'); });",
    ].join('\n'));
    const brokenSha = fixture.commit('Broken application test');
    await exec('git', ['fetch', '--quiet', 'origin', 'main'], { cwd });
    await exec('git', ['checkout', '--quiet', '--detach', brokenSha], { cwd });
    await assert.rejects(runPush(cwd, { ...env, GITHUB_SHA: brokenSha, GITHUB_RUN_ID: '11' }),
      error => error.code === 1 && error.stdout.includes('intentional CI failure'));
    await assert.rejects(runPush(cwd, env), error => error.stderr.includes('Checkout HEAD differs'));
    assert.equal((await fixture.version()).sha, sha);
    assert.deepEqual((await readStatus(fixture)).recent, good);
  });

// @group IntegrationTests > Checkout : Run actual npm commands for root and nested packages with lockfiles
test('CI tests the selected package inside the checkout and rejects external paths and manifests', async t => {
  const temp = await mkdtemp(join(tmpdir(), 'sparemetal-app-dir-'));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const repo = join(temp, 'repo');
  const nested = join(repo, 'packages/api');
  const outside = join(temp, 'repo-other');
  const manifests = { name: 'directory-fixture', version: '1.0.0', scripts: { test: 'node check.cjs' } };
  const lock = { name: manifests.name, version: manifests.version, lockfileVersion: 3,
    packages: { '': { name: manifests.name, version: manifests.version } } };
  for (const dir of [repo, nested, outside]) {
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'package.json'), JSON.stringify(manifests));
    await writeFile(join(dir, 'package-lock.json'), JSON.stringify(lock));
    await writeFile(join(dir, 'check.cjs'), "require('node:fs').writeFileSync('ran-test', process.cwd());");
  }
  await symlink(outside, join(repo, 'linked-app'));
  await exec('git', ['init', '-q', '-b', 'main'], { cwd: repo });
  await exec('git', ['add', '--all'], { cwd: repo });
  await exec('git', ['-c', 'user.name=CI', '-c', 'user.email=ci@localhost', '-c', 'commit.gpgSign=false',
    'commit', '-qm', 'Root and nested apps'], { cwd: repo });
  const { stdout } = await exec('git', ['rev-parse', 'HEAD'], { cwd: repo });
  function testAt(appDir) {
    return exec(process.execPath, [join(PROJECT, 'scripts/ci.js'), 'test'], {
      cwd: nested, env: { ...process.env, GITHUB_SHA: stdout.trim(), SPAREMETAL_APP_DIR: appDir }, timeout: 30000,
    });
  }
  for (const [appDir, dir] of [['.', repo], ['packages/api', nested]]) {
    await testAt(appDir);
    assert.equal(await readFile(join(dir, 'ran-test'), 'utf8'), dir);
  }
  await assert.rejects(testAt(outside), error => error.stderr.includes('relative to the checkout'));
  for (const dir of ['../repo-other', 'linked-app']) {
    await assert.rejects(testAt(dir), error => error.stderr.includes('inside the checkout'));
  }
  await assert.rejects(readFile(join(outside, 'ran-test')), { code: 'ENOENT' });
  await rm(join(nested, 'package-lock.json'));
  await assert.rejects(testAt('packages/api'), error => error.stderr.includes('package-lock.json'));
  await symlink(join(outside, 'package-lock.json'), join(nested, 'package-lock.json'));
  await assert.rejects(testAt('packages/api'), error => error.stderr.includes('inside the checkout'));
});

// @group TestHelpers > HTTP : Exercise wire errors and deadline handling against a live loopback socket
async function openEndpoint(t, handle) {
  const token = randomUUID();
  const requests = [];
  const server = createServer(async (req, res) => {
    if (req.headers.authorization !== 'Bearer ' + token) { res.writeHead(401).end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    const call = { path: req.url, method: req.method, body: body && JSON.parse(body) };
    requests.push(call);
    const reply = handle(call, requests.length);
    if (reply) res.writeHead(reply.code, { 'content-type': 'application/json', ...reply.headers }).end(JSON.stringify(reply.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }));
  const env = { GITHUB_SHA: 'a'.repeat(40), GITHUB_RUN_ID: '5', GITHUB_RUN_ATTEMPT: '2',
    SPAREMETAL_CONTROLLER_PORT: String(server.address().port), SPAREMETAL_TOKEN: token };
  return { env, requests };
}

const RECORD = { id: 'example', deliveryId: 'run-5.2', sha: 'a'.repeat(40), kind: 'deploy', state: 'queued' };

// @group EdgeCases > Delivery : Retry the same delivery, recognize skips and redact terminal failures
test('CI retries a transient submit idempotently and reports superseded as skipped', async t => {
  const { env, requests } = await openEndpoint(t, (call, count) => {
    if (count === 1) return { code: 503 };
    if (call.method === 'POST') return { code: 202, body: RECORD };
    return { code: 200, body: { ...RECORD, state: count === 3 ? 'switching' : 'superseded' } };
  });
  assert.match(await runCi('deploy', env, SHORT_WAIT), /Skipped superseded/);
  assert.deepEqual(requests[0].body, { deliveryId: RECORD.deliveryId, sha: RECORD.sha });
  assert.deepEqual(requests[0], requests[1]);
  assert.equal(requests[3].path, '/v1/apps/sample/deployments/example');
});

test('CI fails an unhealthy release with a short redacted reason', async t => {
  const { env } = await openEndpoint(t, call => call.method === 'POST' ? { code: 202, body: RECORD } :
    { code: 200, body: { ...RECORD, state: 'failed', reason: 'HTTP 503. Bearer ' + env.SPAREMETAL_TOKEN } });
  await assert.rejects(runCi('deploy', env, SHORT_WAIT),
    error => error.message.includes('HTTP 503') && !error.message.includes(env.SPAREMETAL_TOKEN));
});

test('CI rejects mismatched deployment identities and unsupported states', async t => {
  for (const change of [{ id: 'other' }, { sha: 'b'.repeat(40) }, { deliveryId: 'other' },
    { kind: 'rollback' }, { state: 'unknown' }]) {
    const { env } = await openEndpoint(t, call => call.method === 'POST' ? { code: 202, body: RECORD } :
      { code: 200, body: { ...RECORD, state: 'active', ...change } });
    await assert.rejects(runCi('deploy', env, SHORT_WAIT), /mismatched deployment|unknown deployment state/);
  }
});

test('CI enforces a deadline both for an unanswered request and for a pending deployment', async t => {
  for (const hangs of [true, false]) {
    const { env } = await openEndpoint(t, call => {
      if (call.method === 'POST') return { code: 202, body: RECORD };
      return hangs ? null : { code: 200, body: RECORD };
    });
    await assert.rejects(runCi('deploy', env, { timeoutMs: 130, pollMs: 10 }), /Timed out/);
  }
});

test('the authenticated smoke rejects redirects, wrong credentials and a different app ID', async t => {
  const redirect = await openEndpoint(t, () => ({ code: 302, headers: { location: '/unexpected' } }));
  await assert.rejects(runCi('smoke', redirect.env, SHORT_WAIT), /HTTP 302/);
  assert.equal(redirect.requests.length, 1);
  const wrong = await openEndpoint(t, () => ({ code: 200, body: { app: { id: 'another' } } }));
  await assert.rejects(runCi('smoke', wrong.env, SHORT_WAIT), /wrong app/);
  await assert.rejects(runCi('smoke', { ...wrong.env, SPAREMETAL_TOKEN: 'invalid' }, SHORT_WAIT), /HTTP 401/);
});
