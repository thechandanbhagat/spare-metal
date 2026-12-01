import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { createFixture, request, waitFor } from './fixture.js';

// @group TestHelpers : Commit a real candidate whose direct or proxied health behaviour can fail
function candidateWithHealth(healthBody, imports = []) {
  return [
    ...imports,
    "import express from 'express';",
    'const app = express();',
    'const sha = process.env.RELEASE_SHA;',
    "app.get('/healthz', (request, response) => {",
    healthBody,
    '});',
    "app.get('/api/version', (request, response) => response.json({ sha }));",
    'const server = app.listen(Number(process.env.PORT), process.env.HOST);',
    "process.once('SIGTERM', () => server.close(() => process.exit(0)));",
  ].join('\n');
}

async function portHealth(port) {
  const response = await request('http://127.0.0.1:' + port + '/healthz').catch(() => null);
  return response && { code: response.status, ...await response.json() };
}

async function assertSingleRelease(ports, sha) {
  await waitFor('only ' + sha + ' listening on the app ports', async () => {
    const live = (await Promise.all(ports.map(portHealth))).filter(Boolean);
    return live.length === 1 && live[0].code === 200 && live[0].sha === sha;
  }, 10000);
}

async function assertRetainedCheckouts(stateDir, releaseIds) {
  await waitFor('only retained checkouts ' + releaseIds.join(', '), async () => {
    const names = await readdir(join(stateDir, 'releases'));
    return names.length === releaseIds.length && releaseIds.every(id => names.includes(id));
  }, 10000);
}

// @group IntegrationTests > Deployment : Exercise real Git, npm, SQLite, Node and Nginx on Linux
test('a broken candidate leaves the live URL serving A, and releases recover across rollback and restart',
  { timeout: 360000 }, async t => {
    const fixture = await createFixture(t);
    const { config, entry, site, commit, submit, terminal, version } = fixture;
    const healthySource = await readFile(entry, 'utf8');
    const shaA = commit('Healthy API A');
    await fixture.start();
    const initial = await submit({ sha: shaA, deliveryId: 'job-a' });
    const active = await terminal(initial.id);
    assert.equal(active.state, 'active', JSON.stringify(active));
    const before = await version();
    assert.equal(before.sha, shaA);
    assert.match(before.instanceId, /^[0-9a-f-]{36}$/);
    t.diagnostic('Before B: GET ' + site + '/api/version -> 200 sha=' + before.sha);

    // @group IntegrationTests > HealthFailure : Observe both real application processes simultaneously
    await writeFile(entry, candidateWithHealth("  response.status(503).json({ status: 'unhealthy', sha });"));
    const shaB = commit('Candidate B starts but is unhealthy');
    const deliveryB = { sha: shaB, deliveryId: 'job-b' };
    const submittedB = await submit(deliveryB);
    assert.equal((await submit(deliveryB)).id, submittedB.id);
    await waitFor('candidate B to return HTTP 503 on an idle app port', async () => {
      const probes = await Promise.all(config.ports.map(portHealth));
      return probes.some(result => result?.code === 503 && result.sha === shaB) &&
        probes.some(result => result?.code === 200 && result.sha === shaA);
    });
    assert.deepEqual(await version(), before);
    const failed = await terminal(submittedB.id);
    assert.equal(failed.sha, shaB);
    assert.equal(failed.state, 'failed', JSON.stringify(failed));
    assert.match(failed.reason, /503/);
    const dashboard = await request('http://127.0.0.1:' + config.controllerPort + '/');
    const html = await dashboard.text();
    assert.equal(dashboard.status, 200);
    assert.ok(html.includes(shaA));
    assert.ok(html.includes(shaB));
    assert.match(html, /HTTP 503/);
    const after = await version();
    assert.deepEqual(after, before);
    await assertSingleRelease(config.ports, shaA);
    t.diagnostic('After B:  GET ' + site + '/api/version -> 200 sha=' + after.sha);
    t.diagnostic('Deployment ' + failed.id + ': sha=' + failed.sha + ' state=' + failed.state +
      ' reason=' + JSON.stringify(failed.reason));

    // @group EdgeCases > Startup : Confirm the entry point ran and exited before opening a listener
    const startupMarker = join(fixture.root, 'candidate-entered-startup');
    await writeFile(entry, [
      "import { writeFileSync } from 'node:fs';",
      'writeFileSync(' + JSON.stringify(startupMarker) + ', process.env.RELEASE_SHA);',
      'process.exit(23);',
    ].join('\n'));
    const startupSha = commit('Candidate exits before listening');
    const startup = await submit({ sha: startupSha, deliveryId: 'job-startup' });
    const failedStartup = await terminal(startup.id);
    assert.equal(await readFile(startupMarker, 'utf8'), startupSha);
    assert.equal(failedStartup.sha, startupSha);
    assert.equal(failedStartup.state, 'failed', JSON.stringify(failedStartup));
    assert.match(failedStartup.reason, /exited|ECONNREFUSED|startup/i);
    assert.deepEqual(await version(), before);
    await assertSingleRelease(config.ports, shaA);
    await assertRetainedCheckouts(config.stateDir, [initial.id]);

    // @group IntegrationTests > DeliveryOrdering : Accept a healthy successor and reject stale deliveries
    await writeFile(entry, healthySource);
    const shaC = commit('Healthy API C');
    const submittedC = await submit({ sha: shaC, deliveryId: 'job-c' });
    const activeC = await terminal(submittedC.id);
    assert.equal(activeC.state, 'active', JSON.stringify(activeC));
    assert.deepEqual(await version(), { ...before, sha: shaC });
    await assertRetainedCheckouts(config.stateDir, [initial.id, submittedC.id]);
    assert.equal((await submit(deliveryB)).id, submittedB.id);
    await submit({ ...deliveryB, sha: shaC }, 'deployments', 409);
    const stale = await submit({ sha: shaA, deliveryId: 'late-job-a' });
    assert.equal((await terminal(stale.id)).state, 'superseded');
    assert.equal((await version()).sha, shaC);

    // @group IntegrationTests > Rollback : Restore the retained release and its persistent application data
    const restored = fixture.rollback();
    assert.equal(restored.state, 'active', JSON.stringify(restored));
    assert.equal(restored.sha, shaA);
    assert.deepEqual(await fixture.record(restored.id), restored);
    assert.deepEqual(await version(), before);
    t.diagnostic('Healthy C, delayed A delivery, explicit rollback to A: instance=' + before.instanceId);

    // @group EdgeCases > Verification : Pass direct probing, then fail only behind the real proxy
    await writeFile(entry, candidateWithHealth([
      "  if (request.headers['x-forwarded-for']) {",
      "    return response.status(503).json({ status: 'unhealthy', sha });",
      '  }',
      "  response.json({ status: 'ok', sha });",
    ].join('\n')));
    const shaD = commit('D fails verification through Nginx');
    const submittedD = await submit({ sha: shaD, deliveryId: 'job-d' });
    const failedSwitch = await terminal(submittedD.id);
    assert.equal(failedSwitch.state, 'failed', JSON.stringify(failedSwitch));
    assert.match(failedSwitch.reason, /503/);
    assert.deepEqual(await version(), before);
    await assertSingleRelease(config.ports, shaA);

    // @group EdgeCases > Restart : Kill the controller after a real reload while public verification is pending
    const marker = join(fixture.root, 'candidate-received-proxied-health');
    await writeFile(entry, candidateWithHealth([
      "  if (request.headers['x-forwarded-for']) {",
      "    writeFileSync(" + JSON.stringify(marker) + ", 'pending');",
      '    return;',
      '  }',
      "  response.json({ status: 'ok', sha });",
    ].join('\n'), ["import { writeFileSync } from 'node:fs';"]));
    const shaE = commit('E holds its proxied health response open');
    const submittedE = await submit({ sha: shaE, deliveryId: 'job-e' });
    await waitFor('Nginx to forward the verification request to E', () => existsSync(marker));
    await fixture.stop('SIGKILL');
    await waitFor('the reloaded Nginx worker to serve E while the controller is down',
      async () => (await version()).sha === shaE, 5000);
    await fixture.start();
    const interrupted = await terminal(submittedE.id);
    assert.equal(interrupted.state, 'failed', JSON.stringify(interrupted));
    assert.equal(interrupted.sha, shaE);
    assert.deepEqual(await version(), before);
    assert.deepEqual(await fixture.record(submittedB.id), failed);
    await assertSingleRelease(config.ports, shaA);
    await assertRetainedCheckouts(config.stateDir, [initial.id, submittedC.id]);
    assert.equal(existsSync(join(config.stateDir, 'processes', submittedE.id + '.json')), false);
    t.diagnostic('Public verification failure and SIGKILL during a switch both restored sha=' + shaA);
  });
