import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

// @group TestSetup : Reserve an available loopback port and isolate each sample installation
const ENTRY = fileURLToPath(new URL('../../src/index.js', import.meta.url));
async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}

// @group UnitTests > APIEndpoints : Verify the release contract using the installed app's Node entry point
test('the sample reports its injected release and the same persistent installation identity on restart',
  { timeout: 20000 }, async t => {
    const data = await mkdtemp(join(tmpdir(), 'sparemetal-sample-'));
    t.after(() => rm(data, { recursive: true, force: true }));
    let instanceId;
    for (const sha of ['a'.repeat(40), 'b'.repeat(40)]) {
      const port = await freePort();
      const child = spawn(process.execPath, [ENTRY], {
        env: { ...process.env, HOST: '127.0.0.1', PORT: String(port), DATA_DIR: data, RELEASE_SHA: sha },
        stdio: ['ignore', 'ignore', 'inherit'],
      });
      const exited = once(child, 'exit');
      const base = 'http://127.0.0.1:' + port;
      try {
        let health;
        const deadline = performance.now() + 6500;
        do {
          assert.equal(child.exitCode, null, 'App exited before listening');
          const response = await fetch(base + '/healthz', {
            headers: { connection: 'close' }, signal: AbortSignal.timeout(500),
          }).catch(() => null);
          if (response) {
            assert.equal(response.status, 200);
            health = await response.json();
            break;
          }
          await delay(30);
        } while (performance.now() < deadline);
        assert.deepEqual(health, { status: 'ok', sha });
        const response = await fetch(base + '/api/version', {
          headers: { connection: 'close' }, signal: AbortSignal.timeout(1000),
        });
        assert.equal(response.status, 200);
        const version = await response.json();
        assert.equal(version.sha, sha);
        assert.match(version.instanceId, /^[a-f0-9-]{36}$/);
        instanceId ??= version.instanceId;
        assert.equal(version.instanceId, instanceId);
        child.kill('SIGTERM');
        assert.deepEqual(await exited, [0, null]);
      } finally {
        child.kill('SIGKILL');
        await exited;
      }
    }
  });
