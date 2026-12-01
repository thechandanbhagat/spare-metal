import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { createFixture, request } from './fixture.js';

// @group TestHelpers : Invoke the public CLI from a second configuration on an unused management port
const runFile = promisify(execFile);
const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));

async function alternatePort(config) {
  const registered = new Set([config.controllerPort, config.listenPort, ...config.ports]);
  let port;
  do {
    const reservation = createServer().listen(0, '127.0.0.1');
    await once(reservation, 'listening');
    port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
  } while (registered.has(port));
  return port;
}

// @group IntegrationTests > Ownership : Only one controller can change a state directory, including during stop
test('serve and stop respect a live owner after the management port changes', { timeout: 90000 }, async t => {
  const fixture = await createFixture(t);
  await fixture.start();
  const secondConfig = join(fixture.root, 'alternate.json');
  await writeFile(secondConfig, JSON.stringify({
    ...fixture.config, controllerPort: await alternatePort(fixture.config),
  }));
  function alternateCommand(command) {
    return runFile(process.execPath, [ENTRY, command], {
      env: { ...process.env, SPAREMETAL_CONFIG: secondConfig, SPAREMETAL_TOKEN: 'test-alternate-owner' },
      timeout: 12000, killSignal: 'SIGKILL',
    });
  }
  const ready = 'http://127.0.0.1:' + fixture.config.controllerPort + '/healthz';
  const initialSite = await request(fixture.site);
  assert.equal(initialSite.status, 503); // Nginx is listening before the first deployment.
  const initialGeneration = initialSite.headers.get('x-sparemetal-route');
  await initialSite.text();
  assert.ok(initialGeneration);
  for (const command of ['serve', 'stop']) {
    await assert.rejects(alternateCommand(command), error => {
      assert.equal(error.code, 1, 'Competing command must exit before the timeout');
      assert.match(error.stderr, /owns this state directory/i);
      return true;
    });
    const health = await request(ready);
    assert.equal(health.status, 200);
    assert.equal((await health.json()).status, 'ok');
    const site = await request(fixture.site);
    assert.equal(site.status, 503);
    assert.equal(site.headers.get('x-sparemetal-route'), initialGeneration);
    await site.text();
  }

  await fixture.stop('SIGKILL');
  await alternateCommand('stop');
  await assert.rejects(request(fixture.site), error => error.cause?.code === 'ECONNREFUSED');
  await fixture.start();
  const restartedSite = await request(fixture.site);
  assert.equal(restartedSite.status, 503);
  await restartedSite.text();
});
