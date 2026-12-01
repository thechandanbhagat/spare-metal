import { execFileSync } from 'node:child_process';
import { realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { safeReason } from '../src/utils/errors.js';

// @group Validation : Bind a CI delivery to the commit and run attempt assigned by GitHub
const SHA = /^[a-f0-9]{40}$/;
const DEPLOYMENT_ID = /^[A-Za-z0-9_-]{1,128}$/;
const PENDING = new Set(['queued', 'preparing', 'switching', 'restoring', 'discarding']);

function commitSha(env) {
  if (!SHA.test(env.GITHUB_SHA || '')) throw new Error('Expected a full GITHUB_SHA.');
  return env.GITHUB_SHA;
}

// @group Validation > Checkout : Resolve the registered test directory and npm manifests inside the checked-out repository
function testDirectory(root, appDir) {
  if (isAbsolute(appDir)) throw new Error('SPAREMETAL_APP_DIR must be relative to the checkout.');
  function insideCheckout(path) {
    const target = realpathSync(path);
    const name = relative(root, target);
    if (name === '..' || name.startsWith('..' + sep) || isAbsolute(name)) {
      throw new Error('The CI application and npm manifests must stay inside the checkout.');
    }
    return target;
  }
  const directory = insideCheckout(resolve(root, appDir));
  for (const name of ['package.json', 'package-lock.json']) {
    if (!statSync(insideCheckout(join(directory, name))).isFile()) {
      throw new Error('Expected ' + name + ' in SPAREMETAL_APP_DIR.');
    }
  }
  return directory;
}

// @group BusinessLogic > Tests : Run the selected application's locked install and tests in the runner checkout
function testCommit(env) {
  const sha = commitSha(env);
  const childEnv = { ...env };
  delete childEnv.SPAREMETAL_TOKEN;
  const gitOptions = { env: childEnv, encoding: 'utf8' };
  const head = execFileSync('git', ['rev-parse', '--verify', 'HEAD'], gitOptions).trim();
  if (head !== sha) throw new Error('Checkout HEAD differs from the triggering commit.');
  const root = realpathSync(execFileSync('git', ['rev-parse', '--show-toplevel'], gitOptions).trimEnd());
  const options = { cwd: testDirectory(root, env.SPAREMETAL_APP_DIR || 'sample-app'), env: childEnv, stdio: 'inherit' };
  execFileSync('npm', ['ci', '--no-audit', '--no-fund'], options);
  execFileSync('npm', ['test'], options);
}

// @group APIEndpoints > Controller : Share one deadline across idempotent submission and authenticated polling
export async function runCi(mode, env, { timeoutMs = 10 * 60 * 1000, pollMs = 1500 } = {}) {
  if (mode === 'test') {
    testCommit(env);
    return 'Tests passed for ' + env.GITHUB_SHA;
  }
  if (!['deploy', 'smoke'].includes(mode)) throw new Error('Use test, smoke, or deploy.');
  const appId = env.SPAREMETAL_APP_ID || 'sample';
  const port = env.SPAREMETAL_CONTROLLER_PORT || '7070';
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(appId) || !/^[1-9]\d{0,4}$/.test(port) || Number(port) > 65535) {
    throw new Error('Invalid registered app ID or controller port.');
  }
  if (!env.SPAREMETAL_TOKEN || /[\r\n]/.test(env.SPAREMETAL_TOKEN)) {
    throw new Error('Set a valid repository secret SPAREMETAL_TOKEN.');
  }
  const base = 'http://127.0.0.1:' + port + '/v1/apps/' + appId;
  const headers = { authorization: 'Bearer ' + env.SPAREMETAL_TOKEN };
  const deadline = performance.now() + timeoutMs;
  function remaining() {
    const ms = Math.ceil(deadline - performance.now());
    if (ms <= 0) throw new Error('Timed out waiting for the controller.');
    return ms;
  }
  async function pause() { await sleep(Math.min(pollMs, remaining())); }

  async function request(path, expectedStatus, data) {
    for (;;) {
      const signal = AbortSignal.timeout(Math.min(10000, remaining()));
      try {
        const response = await fetch(base + path, {
          method: data ? 'POST' : 'GET', redirect: 'manual', signal,
          headers: data ? { ...headers, 'content-type': 'application/json' } : headers,
          body: data ? JSON.stringify(data) : undefined,
        });
        if (response.status === expectedStatus) return await response.json();
        await response.body?.cancel();
        if (![429, 502, 503, 504].includes(response.status)) {
          throw new Error('Controller returned HTTP ' + response.status + '.');
        }
      } catch (error) {
        if (error instanceof SyntaxError) throw new Error('Controller returned invalid JSON.');
        if (!signal.aborted && !(error instanceof TypeError)) throw error;
      }
      await pause();
    }
  }

  // @group BusinessLogic > Smoke : Authenticate and verify that the expected app is registered
  if (mode === 'smoke') {
    const status = await request('/status', 200);
    if (status?.app?.id !== appId) throw new Error('Controller returned the wrong app.');
    return 'Authenticated controller connection for ' + appId;
  }

  // @group BusinessLogic > Deployment : Verify the identity of every record before reporting the outcome
  const sha = commitSha(env);
  const { GITHUB_RUN_ID: runId, GITHUB_RUN_ATTEMPT: attempt } = env;
  if (![runId, attempt].every(value => /^[1-9]\d{0,30}$/.test(value || ''))) {
    throw new Error('Expected a GitHub run ID and attempt.');
  }
  const deliveryId = 'run-' + runId + '.' + attempt;
  function verify(record, id) {
    if (!record || typeof record.id !== 'string' || !DEPLOYMENT_ID.test(record.id) || record.id !== id ||
        record.sha !== sha || record.deliveryId !== deliveryId || record.kind !== 'deploy') {
      throw new Error('Controller returned a mismatched deployment record.');
    }
  }
  const accepted = await request('/deployments', 202, { sha, deliveryId });
  verify(accepted, accepted?.id);
  for (;;) {
    const record = await request('/deployments/' + accepted.id, 200);
    verify(record, accepted.id);
    if (record.state === 'active') return 'Active deployment ' + record.id + ' at ' + sha;
    if (record.state === 'superseded') return 'Skipped superseded delivery ' + deliveryId + ' at ' + sha;
    if (record.state === 'failed') {
      throw new Error('Deployment ' + record.id + ' failed. ' + safeReason({ message: record.reason }, env.SPAREMETAL_TOKEN));
    }
    if (!PENDING.has(record.state)) throw new Error('Controller returned an unknown deployment state.');
    await pause();
  }
}

// @group ErrorHandling : Keep credentials and raw HTTP error bodies out of workflow logs
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  runCi(process.argv[2], process.env).then(console.log).catch(error => {
    console.error('SpareMetal CI failed. ' + safeReason(error, process.env.SPAREMETAL_TOKEN));
    process.exitCode = 1;
  });
}
