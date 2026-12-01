import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { finished } from 'node:stream/promises';
import { test } from 'node:test';
import { createFixture, waitFor } from './fixture.js';

// @group TestSetup : Use a real isolated runsvdir without changing system services
const available = process.platform === 'linux' && ['runsvdir', 'runsv', 'sv', 'chpst', 'svlogd'].every(file =>
  process.env.PATH.split(path.delimiter).some(directory => {
    try { accessSync(path.join(directory, file), constants.X_OK); return true; } catch { return false; }
  }));

test('runit serves updates and rollback and restarts the live app and Nginx with the controller stopped', {
  skip: available ? false : 'Requires Linux and runit on PATH', timeout: 150000,
}, async t => {
  const fixture = await createFixture(t);
  const serviceDir = await mkdtemp(path.join(tmpdir(), "sparemetal's services-"));
  const stateDir = path.join(fixture.root, "owner's private state");
  await writeFile(path.join(fixture.root, 'registry.json'), JSON.stringify({
    ...fixture.config, stateDir, supervisor: 'runit', serviceDir,
  }));
  const directory = slot => path.join(serviceDir, 'sparemetal-' + slot);
  const sv = (action, slot) => execFileSync('sv', [action, directory(slot)], { encoding: 'utf8', timeout: 6000 });
  const manager = spawn('runsvdir', [serviceDir], { stdio: ['ignore', 'ignore', 'pipe'] });
  manager.stderr.resume();
  t.after(async () => {
    if (manager.exitCode === null && manager.signalCode === null) {
      manager.kill('SIGHUP');
    }
    // runsvdir exits immediately on HUP. Each runsv keeps stderr until its service and logger have exited.
    await finished(manager.stderr, { signal: AbortSignal.timeout(10000) });
    await rm(serviceDir, { recursive: true, force: true });
  });

  async function pid(slot) {
    try { return Number(await readFile(path.join(directory(slot), 'supervise/pid'), 'utf8')); }
    catch (error) { if (error.code === 'ENOENT') return 0; throw error; }
  }
  async function deploy(sha, deliveryId) {
    const submitted = await fixture.submit({ sha, deliveryId });
    const result = await fixture.terminal(submitted.id);
    assert.equal(result.state, 'active', JSON.stringify(result));
  }
  async function siteServes(sha) {
    try { return (await fixture.version()).sha === sha; } catch { return false; }
  }

  // @group IntegrationTests > Deployments : Each update uses the other named service
  await writeFile(fixture.entry, (await readFile(fixture.entry, 'utf8')) +
    '\nif (process.env.SPAREMETAL_TOKEN || process.env.SPAREMETAL_CONFIG) process.exit(42);\n');
  const first = fixture.commit('Healthy on blue');
  await fixture.start();
  for (const slot of ['blue', 'green']) await access(path.join(directory(slot), 'down'));
  await deploy(first, 'runit-first');
  const before = await fixture.version();
  assert.equal(before.sha, first);
  await writeFile(fixture.entry, (await readFile(fixture.entry, 'utf8')) + '\n// Another healthy release\n');
  const next = fixture.commit('Healthy on green');
  await deploy(next, 'runit-next');
  assert.deepEqual(await fixture.version(), { ...before, sha: next });
  await waitFor('blue to retire', async () => !await pid('blue'));
  const rollback = fixture.rollback();
  assert.equal(rollback.sha, first);
  assert.equal(rollback.state, 'active');
  await waitFor('green to retire', async () => !await pid('green'));
  assert.deepEqual(await fixture.version(), before);

  // @group EdgeCases > Supervision : Crash the real release and foreground Nginx master independently of CI
  await fixture.stop('SIGKILL');
  for (const slot of ['blue', 'nginx']) {
    const original = await pid(slot);
    assert.ok(original);
    sv('kill', slot);
    await waitFor(slot + ' to restart', async () => {
      const current = await pid(slot);
      return current && current !== original && await siteServes(first);
    }, 15000);
  }
  // A fresh runsv reads the persisted up/down files and restores the desired slot.
  const originalApp = await pid('blue');
  sv('exit', 'blue');
  await waitFor('fresh runsv to restore the selected release', async () => {
    const current = await pid('blue');
    return current && current !== originalApp && await siteServes(first);
  }, 20000);
  assert.equal(await pid('green'), 0);
  const logs = await readFile(path.join(stateDir, 'logs/sparemetal-blue/current'), 'utf8');
  assert.match(logs, /Starting sparemetal-blue/);
  await fixture.start();
  assert.deepEqual(await fixture.version(), before);
  t.diagnostic('Runit update and rollback preserved instance ' + before.instanceId +
    ', and the site recovered from app and Nginx SIGKILL without the controller.');
});
