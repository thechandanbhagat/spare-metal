import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { initialize } from '../../termux/setup.js';
import { paths, verifyStorage } from '../../termux/preflight.js';
import { controllerPath, installController, installServices, startServices, status, stopServices } from '../../termux/services.js';
import { createFixture, request, waitFor } from './fixture.js';

// @group TestSetup : Use Linux runit and a disposable user prefix to exercise the actual installed scripts
const PROJECT = fileURLToPath(new URL('../../', import.meta.url));
const available = process.platform === 'linux' && ['runsv', 'runsvdir', 'sv', 'svlogd', 'chpst'].every(file =>
  !spawnSync(file, ['--help'], { stdio: 'ignore', timeout: 1000 }).error);

test('installed controller starts under nested runit, recovers after SIGKILL, and stops with its Nginx service', {
  skip: available ? false : 'Requires Linux and runit on PATH', timeout: 150000,
}, async t => {
  const fixture = await createFixture(t);
  const layout = paths({ HOME: fixture.root, PREFIX: join(fixture.root, 'prefix') });
  await mkdir(join(layout.prefix, 'bin'), { recursive: true });
  await mkdir(dirname(layout.supervisor), { recursive: true });
  await mkdir(join(layout.prefix, 'tmp'));
  for (const binary of ['sh', 'env', 'runsv', 'runsvdir', 'sv', 'svlogd', 'chpst', 'nginx', 'rm', 'sleep', 'node']) {
    const path = execFileSync('which', [binary], { encoding: 'utf8' }).trim();
    await symlink(path, join(layout.prefix, 'bin', binary));
  }
  const config = await initialize(layout, 'test/sparemetal', 'http://192.168.1.42:' + fixture.config.listenPort);
  Object.assign(config, { ports: fixture.config.ports, controllerPort: fixture.config.controllerPort, listenHost: '127.0.0.1' });
  await writeFile(layout.config, JSON.stringify(config));
  await verifyStorage(layout, config, 1);
  assert.equal(await installController(PROJECT, layout), true);
  assert.equal(await installController(PROJECT, layout), false);
  await installServices(layout, config);
  const manager = spawn('runsvdir', [dirname(layout.supervisor)], { stdio: 'ignore' });
  const children = ['sparemetal-controller', 'sparemetal-nginx', 'sparemetal-blue', 'sparemetal-green'];
  // An outer runsvdir receiving TERM leaves its child runsv processes alive. Exit each privately owned supervisor.
  try {
    await waitFor('isolated outer supervision', () => Boolean(status(layout.supervisor)), 15000);
    await startServices(layout, config, false);
    const health = 'http://127.0.0.1:' + config.controllerPort + '/healthz';
    const pidFile = join(controllerPath(config), 'supervise/pid');
    const initialPid = Number(await readFile(pidFile, 'utf8'));
    assert.ok(initialPid > 1);
    const before = await request(health);
    assert.equal((await before.json()).status, 'ok');
    const nginx = await request(fixture.site);
    assert.equal(nginx.status, 503);
    await nginx.text();
    process.kill(initialPid, 'SIGKILL');
    await waitFor('runit to replace the controller', async () => {
      try {
        const pid = Number(await readFile(pidFile, 'utf8'));
        const result = await request(health);
        return result.ok && (await result.json()).status === 'ok' && pid > 1 && pid !== initialPid;
      } catch { return false; }
    }, 15000);
    await installServices(layout, config);
    await startServices(layout, config, false);
    await stopServices(layout, config);
    assert.match(status(controllerPath(config)), /^down:/);
    await assert.rejects(request(fixture.site), error => error.cause?.code === 'ECONNREFUSED');
    const logs = await readFile(join(layout.logs, 'controller/current'), 'utf8');
    assert.match(logs, /controller listening/);
    const secret = (await readFile(layout.secret, 'utf8')).trim().split('=')[1];
    assert.ok(!logs.includes(secret));
  } finally {
    spawnSync('sv', ['-w', '5', 'stop', layout.supervisor], { stdio: 'ignore', timeout: 6000 });
    for (const service of children) {
      spawnSync('sv', ['-w', '4', 'shutdown', join(config.serviceDir, service)], { stdio: 'ignore', timeout: 5000 });
    }
    if (manager.exitCode === null && !manager.signalCode) {
      const exited = once(manager, 'exit', { signal: AbortSignal.timeout(5000) });
      manager.kill('SIGHUP');
      await exited;
    }
  }
});
