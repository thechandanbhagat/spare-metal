import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// @group TestSetup : Resolve the project and allocate a distinct port for each listener
const PROJECT = fileURLToPath(new URL('../../', import.meta.url));
const CONTROLLER = join(PROJECT, 'src/index.js');
const LOOPBACK = '127.0.0.1';
const TERMINAL = new Set(['active', 'failed', 'superseded']);

async function allocatePorts() {
  const reservations = [];
  try {
    for (let index = 0; index < 4; index++) {
      const server = createServer();
      server.listen(0, LOOPBACK);
      await once(server, 'listening');
      reservations.push(server);
    }
    return reservations.map(server => server.address().port);
  } finally {
    await Promise.all(reservations.map(server => new Promise(resolve => server.close(resolve))));
  }
}

// @group TestHelpers : Make fresh, bounded HTTP requests and wait for observable conditions
export async function request(url, options = {}) {
  return fetch(url, {
    ...options,
    headers: { connection: 'close', ...options.headers },
    signal: AbortSignal.timeout(2000),
  });
}

export async function waitFor(description, read, timeout = 90000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (result) return result;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

// @group TestSetup > Repository : Build a private local Git source with the sample's actual lockfile
export async function createFixture(t) {
  assert.equal(process.platform, 'linux', 'Run this integration test on Linux with Nginx installed.');
  const root = await mkdtemp(join(tmpdir(), 'sparemetal-'));
  const repo = join(root, 'repo');
  const appDir = join(repo, 'sample-app');
  const entry = join(appDir, 'src/index.js');
  const configPath = join(root, 'registry.json');
  const token = randomUUID();
  const env = { ...process.env, SPAREMETAL_CONFIG: configPath, SPAREMETAL_TOKEN: token };
  const [blue, green, listenPort, controllerPort] = await allocatePorts();
  const site = 'http://' + LOOPBACK + ':' + listenPort;
  const base = 'http://' + LOOPBACK + ':' + controllerPort;
  const api = base + '/v1/apps/sample/';
  let controller;
  let output = '';

  function git(...args) {
    return execFileSync('git', ['-c', 'user.name=SpareMetal Test', '-c', 'user.email=test@localhost',
      '-c', 'commit.gpgSign=false', ...args], { cwd: repo, encoding: 'utf8', timeout: 10000 }).trim();
  }

  function commit(message) {
    git('add', '--all');
    git('commit', '-qm', message);
    return git('rev-parse', 'HEAD');
  }

  // @group TestHelpers > Lifecycle : Start, restart and tear down only services owned by this fixture
  async function start() {
    output = '';
    controller = spawn(process.execPath, [CONTROLLER], { env, cwd: PROJECT, stdio: ['ignore', 'pipe', 'pipe'] });
    const capture = chunk => { output = (output + chunk).slice(-6000); };
    controller.stdout.on('data', capture);
    controller.stderr.on('data', capture);
    await waitFor('controller readiness', async () => {
      if (controller.exitCode !== null || controller.signalCode !== null) {
        assert.fail('Controller exited during startup. ' + output);
      }
      const response = await request(base + '/healthz').catch(() => null);
      if (response) await response.text();
      return response?.ok;
    }, 20000);
  }

  async function stop(signal = 'SIGTERM') {
    if (!controller || controller.exitCode !== null || controller.signalCode !== null) return;
    const exited = once(controller, 'exit', { signal: AbortSignal.timeout(10000) });
    controller.kill(signal);
    await exited;
  }

  t.after(async () => {
    try {
      await stop('SIGKILL');
      if (controller) {
        execFileSync(process.execPath, [CONTROLLER, 'stop'], { env, cwd: PROJECT, timeout: 20000 });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  await mkdir(appDir, { recursive: true });
  const sample = join(PROJECT, 'sample-app');
  await Promise.all([
    cp(join(sample, 'src'), join(appDir, 'src'), { recursive: true }),
    copyFile(join(sample, 'package.json'), join(appDir, 'package.json')),
    copyFile(join(sample, 'package-lock.json'), join(appDir, 'package-lock.json')),
  ]);
  git('init', '-q', '-b', 'main');
  const config = {
    id: 'sample', repo, branch: 'main', appDir: 'sample-app', entry: 'src/index.js',
    ports: [blue, green], listenHost: LOOPBACK, listenPort, controllerPort,
    stateDir: join(root, 'state'), build: false, buildTimeoutMs: 60000,
    healthTimeoutMs: 3500, drainMs: 125, nginx: 'nginx',
  };
  await writeFile(configPath, JSON.stringify(config));

  // @group TestHelpers > Deployments : Submit through the external API and poll durable records
  async function submit(body, path = 'deployments', expectedStatus = 202) {
    const result = await request(api + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const record = await result.json();
    assert.equal(result.status, expectedStatus, JSON.stringify(record));
    return record;
  }

  async function record(id) {
    const result = await request(api + 'deployments/' + id, { headers: { authorization: 'Bearer ' + token } });
    assert.equal(result.status, 200);
    return result.json();
  }

  async function terminal(id) {
    return waitFor('deployment ' + id + ' to finish', async () => {
      const current = await record(id);
      return TERMINAL.has(current.state) && current;
    });
  }

  async function version() {
    const result = await request(site + '/api/version');
    assert.equal(result.status, 200);
    return result.json();
  }

  function rollback() {
    const output = execFileSync(process.execPath, [CONTROLLER, 'rollback'], {
      env, cwd: PROJECT, encoding: 'utf8', timeout: 30000,
    });
    return JSON.parse(output.trim().split('\n').at(-1));
  }

  return { commit, entry, config, root, site, token, start, stop, submit, record, terminal, version, rollback };
}
