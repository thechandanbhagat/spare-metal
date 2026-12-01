import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Agent, createServer, get } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Nginx } from '../../src/services/runtime-nginx.js';

// @group TestHelpers : Start independent upstreams and open real client connections through Nginx
async function backend(sha) {
  let finish;
  const server = createServer((req, res) => {
    if (req.url === '/slow') {
      res.writeHead(200, { 'X-Accel-Buffering': 'no' });
      res.write(sha);
      finish = () => res.end('-finished');
    } else res.end(JSON.stringify({ status: 'ok', sha }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { port: server.address().port, finish: () => finish?.(), close: () => server.close() };
}

function open(url, agent = false) {
  return new Promise((resolve, reject) => { get(url, { agent }, resolve).on('error', reject); });
}

async function unusedPort() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  return port;
}

// @group TestHelpers > Android : Simulate ARM64's 32-byte default before delegating to real Linux Nginx
class SmallBucketNginx extends Nginx {
  async run(args) {
    const candidate = await readFile(args[args.indexOf('-c') + 1], 'utf8');
    const bucket = Number(candidate.match(/^\s*server_names_hash_bucket_size\s+(\d+);/m)?.[1] || 32);
    for (const [, name] of candidate.matchAll(/^\s*server_name\s+([^;\s]+);/gm)) {
      // ngx_hash_init reserves a pointer for the entry and the bucket terminator; the name has a two-byte length.
      const bytes = 8 + Math.ceil((Buffer.byteLength(name) + 2) / 8) * 8 + 8;
      if (bytes > bucket) throw new Error(`server_names_hash_bucket_size: ${bucket}`);
    }
    return super.run(args);
  }
}

// @group IntegrationTests > Android : Both legacy layouts can recover the offline listener with the handset's hash limit
test('a 32-byte hash bucket accepts fresh config, cold-start migration and blank-site recovery', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'sparemetal-small-bucket-'));
  const listenPort = await unusedPort();
  const nginx = new SmallBucketNginx({ stateDir: root, listenHost: '127.0.0.1', listenPort,
    ports: [], healthTimeoutMs: 3500, nginx: 'nginx' });
  try {
    const offline = nginx.render(null);
    const longName = offline.replace(/server_name [^;]+;/, 'server_name sparemetal-reload.invalid;');
    await mkdir(nginx.prefix);
    await writeFile(nginx.file, longName);
    await assert.rejects(nginx.run(['-t', '-c', nginx.file]), /server_names_hash_bucket_size: 32/);
    for (const config of [longName, offline.replace(nginx.handoffServer(), ''), offline]) {
      await writeFile(nginx.file, config);
      await nginx.init();
      await nginx.route(null);
      const result = await fetch('http://127.0.0.1:' + listenPort + '/healthz', { headers: { Connection: 'close' } });
      assert.equal(result.status, 503);
      assert.ok(result.headers.get('x-sparemetal-route'));
      await result.arrayBuffer();
      assert.equal((await readFile(nginx.file, 'utf8')).match(/^\s*server_name /gm)?.length, 1);
      await nginx.shutdown();
    }
  } finally {
    await nginx.shutdown();
    await rm(root, { recursive: true, force: true });
  }
});

// @group IntegrationTests > Recovery : Upgrade an old config in place and observe listener retirement separately from active requests
test('Nginx hands off fresh connections before publishing while a preexisting request finishes on its old worker',
  { timeout: 25000 }, async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'sparemetal-handoff-'));
    const first = await backend('A');
    const second = await backend('B');
    const listenPort = await unusedPort();
    const nginx = new SmallBucketNginx({ stateDir: root, listenHost: '127.0.0.1', listenPort,
      ports: [first.port, second.port], healthTimeoutMs: 3500, nginx: 'nginx' });
    const site = 'http://127.0.0.1:' + listenPort;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    try {
      await mkdir(nginx.prefix);
      const legacy = nginx.render(first.port).replace(nginx.handoffServer(), '');
      await writeFile(nginx.file, legacy);
      await nginx.init();
      await nginx.verify('A');
      await nginx.route(second.port);
      await nginx.verify('B');
      const slow = await open(site + '/slow');
      const content = [];
      slow.on('data', chunk => content.push(chunk));
      const finished = once(slow, 'end');
      const idle = await open(site + '/healthz', agent);
      const oldSocket = idle.socket;
      idle.resume();
      await once(idle, 'end');
      assert.equal(oldSocket.destroyed, false);
      await nginx.route(first.port);
      assert.equal(oldSocket.destroyed, true, 'the old worker still held an idle client when publication finished');
      assert.equal(slow.complete, false, 'in-flight request should keep draining independently');
      await Promise.all(Array.from({ length: 12 }, () => nginx.verify('A')));
      second.finish();
      await finished;
      assert.equal(Buffer.concat(content).toString(), 'B-finished');

      // Simulate a crash after updating the previous configuration on disk but before signalling the live master.
      await nginx.shutdown();
      const upgraded = nginx.render(first.port);
      await writeFile(nginx.file, upgraded.replace(nginx.handoffServer(), ''));
      await nginx.init();
      await nginx.verify('A');
      await writeFile(nginx.file, upgraded);
      await nginx.route(second.port);
      await nginx.verify('B');
    } finally {
      first.finish();
      second.finish();
      agent.destroy();
      await nginx.shutdown();
      first.close();
      second.close();
      await rm(root, { recursive: true, force: true });
    }
  });
