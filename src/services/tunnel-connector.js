import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, mkdir, open, readFile, rm } from 'node:fs/promises';
import { isIP } from 'node:net';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { RequestError } from '../utils/errors.js';
import { Runit } from './runit.js';
import { childEnvironment, command } from './runtime-command.js';
import { atomicWrite } from './runtime-nginx.js';

// @group Constants : Own one connector under the site's private runsvdir
const SERVICE = 'sparemetal-tunnel';
const PROFILE = '# SpareMetal profile ';
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

// @group Validation : Accept only a named tunnel and its owner-private credentials
async function validateProfile({ name, id, hostname, credentialsFile }) {
  if (typeof name !== 'string' || !name.trim() || name.length > 128 || /[\x00-\x1f\x7f]/.test(name) ||
      typeof id !== 'string' || !UUID.test(id) || typeof hostname !== 'string' || hostname.length > 253 ||
      !hostname.includes('.') || isIP(hostname) || !hostname.split('.').every(part => LABEL.test(part))) {
    throw new RequestError(400, 'Invalid named tunnel profile');
  }
  if (typeof credentialsFile !== 'string' || !path.isAbsolute(credentialsFile)) {
    throw new RequestError(400, 'A private named tunnel credentials file is required');
  }
  try {
    const file = await open(credentialsFile, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const info = await file.stat();
      if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077) || info.size > 16384) {
        throw new Error();
      }
      const credential = JSON.parse(await file.readFile('utf8'));
      if (credential.TunnelID?.toLowerCase() !== id.toLowerCase() ||
          typeof credential.AccountTag !== 'string' || !credential.AccountTag ||
          typeof credential.TunnelSecret !== 'string' || !credential.TunnelSecret) throw new Error();
    } finally { await file.close(); }
  } catch {
    throw new RequestError(409, 'The tunnel credentials must be owner-private and match the selected tunnel UUID');
  }
}

// @group Configuration : The only route targets website Nginx; all unmatched hosts receive 404
function renderProfile({ name, id, hostname, credentialsFile }, port) {
  const config = { tunnel: id, 'credentials-file': credentialsFile, metrics: '127.0.0.1:0',
    ingress: [{ hostname, service: 'http://127.0.0.1:' + port }, { service: 'http_status:404' }] };
  return PROFILE + JSON.stringify(name) + '\n' + JSON.stringify(config, null, 2) + '\n';
}

async function readProfile(file) {
  try { return await readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

function quote(value) { return "'" + value.replaceAll("'", "'\\''") + "'"; }

function runScript(binary, file, home) {
  const bin = name => process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', name) : '/usr/bin/' + name;
  const shell = process.env.PREFIX ? bin('sh') : '/bin/sh';
  const env = Object.entries({ ...childEnvironment(), HOME: home }).map(([key, value]) => key + '=' + value);
  const args = [bin('env'), '-i', ...env, 'chpst', '-P', binary, 'tunnel', '--no-autoupdate', '--config', file, 'run'];
  return ['#!' + shell, 'set -eu', 'umask 077', 'printf "%s\\n" "$$" > group',
    'exec ' + args.map(quote).join(' ') + ' 2>&1', ''].join('\n');
}

// @group Validation > Supervision : Confirm the exact selected connector when the start acknowledgement is lost
async function confirmStart(runit, directory, profile, script) {
  if (await readProfile(path.join(directory, 'ingress.yml')) !== profile ||
      await readProfile(path.join(directory, 'run')) !== script || await readProfile(path.join(directory, 'down')) !== null) {
    return false;
  }
  const deadline = Date.now() + 2000;
  let pending = false;
  let exited = false;
  do {
    const status = await runit.sv(SERVICE, 'status').catch(() => '');
    const run = 'run: ' + directory + ': ';
    if (status.startsWith(run)) {
      const detail = status.slice(run.length).split('; ')[0];
      const pid = /^\(pid ([1-9][0-9]*)\) /.exec(detail)?.[1];
      if (pid && !/want down|got TERM|paused/.test(detail) && (await readProfile(path.join(directory, 'group')))?.trim() === pid) {
        return true;
      }
    }
    const down = 'down: ' + directory + ': ';
    pending = status.startsWith(down) && status.slice(down.length).split('; ')[0].endsWith(', want up');
    if (status.startsWith('finish: ')) exited = true;
    if (Date.now() < deadline) await delay(100);
  } while (Date.now() < deadline);
  // A live supervisor explicitly reporting "want up" has accepted an asynchronous start.
  return pending && !exited;
}

// @group BusinessLogic > Supervision : Serialize operator changes and preserve the selected service across reboots
export class TunnelConnector {
  constructor(config) {
    this.config = config;
    this.runit = config.supervisor === 'runit' ? new Runit(config) : null;
    this.queue = Promise.resolve();
  }

  serialize(work) {
    const result = this.queue.then(work);
    this.queue = result.catch(() => {});
    return result;
  }

  start(profile) {
    return this.serialize(async () => {
      if (!this.runit) throw new RequestError(409, 'Tunnel connections require runit supervision');
      if (!['0.0.0.0', '127.0.0.1'].includes(this.config.listenHost)) {
        throw new RequestError(409, 'The website listener must accept loopback connections');
      }
      await validateProfile(profile);
      await mkdir(this.config.serviceDir, { recursive: true, mode: 0o700 });
      await this.runit.install(SERVICE);
      const directory = this.runit.directory(SERVICE);
      const file = path.join(directory, 'ingress.yml');
      const candidate = path.join(directory, '.ingress-' + randomUUID() + '.yml');
      const binary = this.config.cloudflared || 'cloudflared';
      const content = renderProfile(profile, this.config.listenPort);
      try {
        await atomicWrite(candidate, content);
        try {
          await command(binary, ['tunnel', '--config', candidate, 'ingress', 'validate'], {
            cwd: directory, commandEnv: { HOME: directory }, timeout: 10000, label: 'cloudflared ingress validation',
          });
        } catch { throw new RequestError(503, 'cloudflared could not validate the local ingress configuration'); }
        if (await readProfile(file) !== content) {
          // Never replace the active configuration while the old connector can still serve it.
          await this.runit.down(SERVICE);
          await atomicWrite(file, content);
        }
        const script = runScript(binary, file, directory);
        try { await this.runit.start(SERVICE, script); }
        catch {
          if (!await confirmStart(this.runit, directory, content, script)) {
            throw new RequestError(503, 'runit could not confirm the selected connector start. Check the connector service in Termux.');
          }
        }
      } finally { await rm(candidate, { force: true }); }
    });
  }

  stop() {
    return this.serialize(async () => {
      if (this.runit && await this.runit.owned(SERVICE)) await this.runit.down(SERVICE);
    });
  }

  status() {
    return this.serialize(async () => {
      if (!this.runit || !await this.runit.owned(SERVICE)) return { running: false, wanted: false, name: null, hostname: null };
      const directory = this.runit.directory(SERVICE);
      const content = await readProfile(path.join(directory, 'ingress.yml'));
      let name = null;
      let hostname = null;
      let wanted = false;
      if (content) {
        const line = content.indexOf('\n');
        if (!content.startsWith(PROFILE) || line < 0) throw new Error('Invalid installed tunnel profile');
        name = JSON.parse(content.slice(PROFILE.length, line));
        hostname = JSON.parse(content.slice(line + 1)).ingress[0].hostname;
        // A stopped or restarting process can still be enabled for the next runsv.
        try { await access(path.join(directory, 'down')); }
        catch (error) { if (error.code !== 'ENOENT') throw error; wanted = true; }
      }
      let running;
      try { running = (await this.runit.sv(SERVICE, 'status')).startsWith('run:'); }
      catch (error) { if (error.exitCode !== 1) throw error; running = false; }
      return { running, wanted, name, hostname };
    });
  }
}
