import { createServer } from 'node:http';
import { createServer as createSocketServer } from 'node:net';
import { mkdir, realpath } from 'node:fs/promises';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from './components/http.js';
import { loadConfig } from './config/load-config.js';
import { History } from './models/history.js';
import { Deployments } from './services/deployments.js';
import { Runtime } from './services/runtime.js';
import { NamedTunnels } from './services/named-tunnels.js';
import { safeReason } from './utils/errors.js';

// @group Configuration > Management : Reserve the loopback listener before managing durable processes or SQLite
function listen(server, address) {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(address, () => {
      server.off('error', reject);
      resolve();
    });
  });
}

// @group BusinessLogic > Rollback : Request an authenticated rollback and wait for the recorded outcome
async function rollback(config, token) {
  const base = 'http://127.0.0.1:' + config.controllerPort + '/v1/apps/' + config.id;
  const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
  async function request(path, options = {}) {
    const response = await fetch(base + path, { ...options, headers, signal: AbortSignal.timeout(10000) });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error || 'Controller returned ' + response.status);
    return body;
  }
  const { id } = await request('/rollback', {
    method: 'POST', body: JSON.stringify({ deliveryId: 'rollback-' + randomUUID() })
  });
  console.log('Rollback deployment ' + id);
  const deadline = Date.now() + config.buildTimeoutMs + 8 * config.healthTimeoutMs + config.drainMs + 30000;
  while (Date.now() < deadline) {
    const record = await request('/deployments/' + id);
    if (['active', 'failed', 'superseded'].includes(record.state)) {
      console.log(JSON.stringify(record));
      if (record.state !== 'active') process.exitCode = 1;
      return;
    }
    await delay(500);
  }
  throw new Error('Timed out waiting for rollback ' + id + '. Poll the deployment for its current outcome.');
}

// @group Configuration > Startup : Initialize the controller or explicitly stop the dedicated services
async function main() {
  process.umask(0o077);
  const config = await loadConfig(process.env.SPAREMETAL_CONFIG || 'src/config/sample.json');
  const token = process.env.SPAREMETAL_TOKEN;
  const command = process.argv[2] || 'serve';
  if (!['serve', 'rollback', 'stop'].includes(command)) throw new Error('Expected serve, rollback or stop');
  if (command !== 'stop' && !token) throw new Error('Set SPAREMETAL_TOKEN to the app bearer secret');
  if (command === 'rollback') return rollback(config, token);
  const runtime = new Runtime(config);
  const tunnel = config.supervisor === 'runit' ? new NamedTunnels(config) : null;
  let history;
  let service;
  let ready = false;
  let handler;
  const server = createServer();
  server.requestTimeout = 15000;
  server.headersTimeout = 10000;
  server.on('request', (req, res) => {
    if (!handler) { res.writeHead(503).end(); return; }
    handler(req, res);
  });
  await mkdir(config.stateDir, { recursive: true, mode: 0o700 });
  // An abstract Linux socket has no stale lockfile after SIGKILL and also covers management port changes.
  const owner = createSocketServer(socket => socket.destroy());
  const identity = createHash('sha256').update(await realpath(config.stateDir)).digest('hex');
  try {
    await listen(owner, { path: '\0sparemetal-' + identity });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error('Another controller owns this state directory');
    throw error;
  }
  async function close() {
    ready = false;
    await service?.close();
    if (server.listening) {
      await new Promise(resolve => {
        server.close(resolve);
        server.closeIdleConnections();
      });
    }
    history?.close();
    await new Promise(resolve => owner.close(resolve));
  }
  try {
    await listen(server, { port: config.controllerPort, host: '127.0.0.1' });
    if (command === 'stop') {
      await tunnel?.stop();
      await runtime.shutdown();
      await close();
      return;
    }
    history = new History(join(config.stateDir, 'history.sqlite'));
    service = new Deployments(history, runtime, config, token);
    handler = createApp({ config, token, service, tunnel, isReady: () => ready });
    await service.init();
    ready = true;
    console.log('SpareMetal controller listening on 127.0.0.1:' + config.controllerPort);
    let closing = false;
    const onSignal = () => {
      if (closing) return;
      closing = true;
      close().catch(error => { console.error(safeReason(error, token)); process.exitCode = 1; });
    };
    process.on('SIGTERM', onSignal);
    process.on('SIGINT', onSignal);
  } catch (error) {
    await close();
    throw error;
  }
}

main().catch(error => {
  console.error(safeReason(error, process.env.SPAREMETAL_TOKEN));
  process.exitCode = 1;
});
