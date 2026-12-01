import path from 'node:path';
import { isIP } from 'node:net';
import { Agent, get } from 'node:http';
import { mkdir, open, readFile, rename, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from './runtime-command.js';

// @group Constants : The reserved probe name fits a 32-byte Nginx server-name hash bucket on ARM64
const HANDOFF_HOST = 'sm.invalid';
const LEGACY_HANDOFF = 'server_name sparemetal-reload.invalid;';
const HANDOFF_DIRECTIVE = 'server_name ' + HANDOFF_HOST + ';';

// @group DatabaseOperations > Files : Publish complete files and sync the directory entry
export async function atomicWrite(destination, content, mode = 0o600) {
  const temporary = destination + '.' + randomUUID() + '.tmp';
  try {
    const file = await open(temporary, 'wx', mode);
    try { await file.writeFile(content); await file.sync(); } finally { await file.close(); }
    await rename(temporary, destination);
    const directory = await open(path.dirname(destination), 'r');
    try { await directory.sync(); } finally { await directory.close(); }
  } finally {
    await rm(temporary, { force: true });
  }
}

// @group Validation > Health : Probe on a new connection and limit the body and total elapsed time
function probe(host, port, { sha, generation }, timeout) {
  return new Promise((resolve, reject) => {
    const request = get({
      host, port, path: '/healthz', agent: false, signal: AbortSignal.timeout(timeout),
      headers: { Connection: 'close' },
    }, response => {
      if (generation && response.headers['x-sparemetal-route'] !== generation) {
        reject(new Error('previous nginx configuration still answering'));
        response.destroy();
        return;
      }
      if (sha === undefined) {
        resolve();
        response.destroy();
        return;
      }
      if (response.statusCode !== 200) {
        reject(new Error(`HTTP ${response.statusCode}`));
        response.destroy();
        return;
      }
      const chunks = [];
      let size = 0;
      response.on('error', reject);
      response.on('data', chunk => {
        size += chunk.length;
        if (size > 8192) return response.destroy(new Error('health response exceeds 8 KiB'));
        chunks.push(chunk);
      });
      response.on('end', () => {
        try {
          let health;
          try { health = JSON.parse(Buffer.concat(chunks)); }
          catch { throw new Error('invalid health JSON'); }
          if (health?.status !== 'ok') throw new Error('unhealthy status');
          if (health.sha !== sha) throw new Error('release SHA mismatch');
          resolve();
        } catch (error) { reject(error); }
      });
    });
    request.on('error', reject);
  });
}

export async function checkHealth(host, port, sha, timeout, label, generation) {
  const deadline = performance.now() + timeout;
  let reason;
  do {
    const remaining = Math.max(1, Math.ceil(deadline - performance.now()));
    try {
      await probe(host, port, { sha, generation }, Math.min(1000, remaining));
      return;
    } catch (error) {
      // A short final attempt should preserve an actionable response from a previous attempt.
      if (error.code !== 'ABORT_ERR' || !reason) {
        reason = error.code === 'ABORT_ERR' ? 'request timed out' : (error.code || error.message);
      }
    }
    await delay(Math.max(0, Math.min(60, deadline - performance.now())));
  } while (performance.now() < deadline);
  throw new Error(`${label} health check failed: ${reason}`);
}

// @group Validation > Handoff : Keep one acknowledged connection idle on the current worker until Nginx retires it
function holdWorker(host, port, agent, timeout) {
  return new Promise((resolve, reject) => {
    const request = get({ host, port, path: '/', method: 'HEAD', agent, headers: { Host: HANDOFF_HOST } }, response => {
      if (response.statusCode !== 204 || response.headers['x-sparemetal-handoff'] !== 'ready' ||
          response.headers.connection === 'close') {
        reject(new Error('Previous Nginx worker did not acknowledge the keep-alive probe'));
        response.destroy();
        return;
      }
      const socket = response.socket;
      const closed = new Promise(done => socket.once('close', done));
      response.on('error', reject);
      response.on('end', () => resolve({ closed }));
      response.resume();
    });
    const timer = setTimeout(() => request.destroy(new Error('Nginx worker probe timed out')), timeout);
    request.on('close', () => clearTimeout(timer));
    request.on('error', reject);
  });
}

// @group Configuration > Nginx : Keep the master, temp files and configuration inside the application prefix
export class Nginx {
  constructor(config, runit = null) {
    this.config = config;
    this.runit = runit;
    this.prefix = path.join(config.stateDir, 'nginx') + '/';
    this.file = path.join(this.prefix, 'nginx.conf');
    this.host = ({ '0.0.0.0': '127.0.0.1', '::': '::1' })[config.listenHost] || config.listenHost;
  }

  handoffServer() {
    const { listenHost, listenPort } = this.config;
    const listener = isIP(listenHost) === 6 ? `[${listenHost}]` : listenHost;
    return `  server {
    listen ${listener}:${listenPort};
    server_name ${HANDOFF_HOST};
    keepalive_timeout 1h;
    add_header X-SpareMetal-Handoff ready always;
    return 204;
  }`;
  }

  render(port, generation = randomUUID()) {
    const { listenHost, listenPort, ports } = this.config;
    if (!isIP(listenHost) || !Number.isInteger(listenPort) || listenPort < 1 || listenPort > 65535) {
      throw new Error('Invalid Nginx listener');
    }
    if (port !== null && (!ports.includes(port) || !Number.isInteger(port))) {
      throw new Error('Unregistered upstream port');
    }
    const listener = isIP(listenHost) === 6 ? `[${listenHost}]` : listenHost;
    const upstream = port === null ? '' : `upstream sparemetal_app { server 127.0.0.1:${port}; }`;
    const location = port === null ? 'return 503;' : [
      'proxy_hide_header X-SpareMetal-Route;',
      'proxy_set_header Host $host;',
      'proxy_set_header X-Forwarded-For $remote_addr;',
      'proxy_pass http://sparemetal_app;',
    ].join('\n      ');
    return `worker_processes 1;
pid nginx.pid;
error_log error.log warn;
events { worker_connections 512; }
http {
  access_log off;
  client_body_temp_path client_temp;
  proxy_temp_path proxy_temp;
  fastcgi_temp_path fastcgi_temp;
  uwsgi_temp_path uwsgi_temp;
  scgi_temp_path scgi_temp;
  ${upstream}
  server {
    listen ${listener}:${listenPort};
    add_header X-SpareMetal-Route "${generation}" always;
    location / {
      ${location}
    }
  }
${this.handoffServer()}
}
`;
  }

  run(args) {
    return command(this.config.nginx || 'nginx', ['-p', this.prefix, ...args], {
      cwd: this.prefix, timeout: 10000, label: 'nginx',
    });
  }

  async master() {
    try {
      const pid = Number((await readFile(path.join(this.prefix, 'nginx.pid'), 'utf8')).trim());
      if (!Number.isSafeInteger(pid) || pid <= 1) return null;
      const title = (await readFile(`/proc/${pid}/cmdline`, 'utf8')).replaceAll('\0', ' ').trim();
      if (title.startsWith('nginx: master process ') && title.endsWith(` -p ${this.prefix} -c ${this.file}`)) return pid;
    } catch (error) {
      if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
    }
    return null;
  }

  async init() {
    await mkdir(this.prefix, { recursive: true, mode: 0o700 });
    let existing;
    try { existing = await readFile(this.file, 'utf8'); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      await atomicWrite(this.file, this.render(null));
    }
    // Older installs can already have the long name on disk. Repair it before a cold master's first nginx -t.
    if (existing?.includes(LEGACY_HANDOFF)) {
      await this.writeValidated(existing.replace(LEGACY_HANDOFF, HANDOFF_DIRECTIVE));
    }
    if (!this.runit && await this.master()) return;
    if (this.runit) {
      if (!this.validated) {
        await this.run(['-t', '-c', this.file]);
        this.validated = true;
      }
      await this.runit.startNginx(this.prefix, this.file);
      return;
    }
    await this.run(['-t', '-c', this.file]);
    await this.run(['-c', this.file]);
  }

  async writeValidated(content, beforeReload) {
    const candidate = path.join(this.prefix, `candidate-${randomUUID()}.conf`);
    try {
      await atomicWrite(candidate, content);
      await this.run(['-t', '-c', candidate]);
      if (beforeReload) await beforeReload();
      await atomicWrite(this.file, content);
    } finally {
      await rm(candidate, { force: true });
    }
  }

  async install(content, beforeReload) {
    await this.writeValidated(content, beforeReload);
    await this.reload();
  }

  async reload() {
    if (this.runit) return this.runit.signalNginx();
    const master = await this.master();
    if (!master) throw new Error('Dedicated nginx master is unavailable');
    process.kill(master, 'SIGHUP');
  }

  async route(port) {
    const generation = randomUUID();
    const content = this.render(port, generation);
    const previous = await readFile(this.file, 'utf8');
    if (!previous.includes(HANDOFF_DIRECTIVE)) {
      // Keep the current upstream while upgrading earlier probe names or adding a missing probe.
      const upgraded = previous.includes(LEGACY_HANDOFF) ? previous.replace(LEGACY_HANDOFF, HANDOFF_DIRECTIVE) :
        previous.trimEnd().replace(/\}$/, this.handoffServer() + '\n}\n');
      await this.install(upgraded);
    }
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    const { listenPort, healthTimeoutMs } = this.config;
    let retired;
    try {
      await this.install(content, async () => {
        const deadline = Date.now() + healthTimeoutMs;
        let retriedReload = false;
        for (;;) {
          try {
            retired = await holdWorker(this.host, listenPort, agent, Math.max(1, Math.min(500, deadline - Date.now())));
            break;
          } catch (error) {
            if (Date.now() >= deadline) throw error;
            // A crash during migration can leave the updated predecessor on disk before its HUP was delivered.
            if (!retriedReload) {
              await this.reload();
              retriedReload = true;
            }
            await delay(Math.min(40, deadline - Date.now()));
          }
        }
      });
      // A new worker can answer before its predecessor stops accepting connections.
      // On graceful shutdown Nginx closes listening sockets, then idle keep-alives, before draining busy requests.
      let timer;
      try {
        await Promise.race([retired.closed, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('Previous Nginx worker did not retire its listener')), healthTimeoutMs);
        })]);
      } finally { clearTimeout(timer); }
      await this.probeSite(undefined, generation);
    } finally { agent.destroy(); }
  }

  probeSite(sha, generation) {
    const { listenPort, healthTimeoutMs } = this.config;
    return checkHealth(this.host, listenPort, sha, healthTimeoutMs, 'Nginx', generation);
  }

  async verify(sha) {
    const content = await readFile(this.file, 'utf8');
    const match = /add_header X-SpareMetal-Route "([0-9a-f-]+)" always;/.exec(content);
    if (!match) throw new Error('Nginx configuration has no managed generation');
    await this.probeSite(sha, match[1]);
  }

  async shutdown() {
    if (this.runit) return this.runit.stopNginx();
    const master = await this.master();
    if (!master) return;
    process.kill(master, 'SIGQUIT');
    const deadline = performance.now() + 4000;
    while (await this.master() === master && performance.now() < deadline) await delay(40);
    if (await this.master() === master) process.kill(master, 'SIGTERM');
  }
}
