import path from 'node:path';
import { lstat, mkdir, mkdtemp, open, readFile, rename, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { childEnvironment, command } from './runtime-command.js';
import { atomicWrite } from './runtime-nginx.js';

// @group Constants : Fixed services under the instance's runsvdir
const NGINX = 'sparemetal-nginx';
const SLOTS = ['sparemetal-blue', 'sparemetal-green'];

// @group Configuration > Scripts : Quote each registered argument and use the native Termux shell
function quote(value) { return "'" + String(value).replaceAll("'", "'\\''") + "'"; }

function script(lines) {
  const shell = process.env.PREFIX ? path.join(process.env.PREFIX, 'bin/sh') : '/bin/sh';
  return [`#!${shell}`, 'set -eu', 'umask 077', ...lines, ''].join('\n');
}

function cleanCommand(args, extra = {}) {
  const env = process.env.PREFIX ? path.join(process.env.PREFIX, 'bin/env') : '/usr/bin/env';
  const definitions = Object.entries({ ...childEnvironment(), ...extra }).map(([key, value]) => key + '=' + value);
  return [env, '-i', ...definitions, ...args].map(quote).join(' ');
}

function serviceScript(name, directory, args, extra, releaseId) {
  return script([
    releaseId ? '# release ' + releaseId : '# nginx',
    'printf "%s\\n" "$$" > group',
    'cd ' + quote(directory),
    'printf "%s\\n" ' + quote('Starting ' + name + (extra.RELEASE_SHA ? ' ' + extra.RELEASE_SHA : '')),
    // chpst preserves its PID and creates a group that includes any Nginx workers or app children.
    'exec ' + cleanCommand(['chpst', '-P', ...args], extra) + ' >/dev/null 2>&1',
  ]);
}

// @group BusinessLogic > Supervision : Install isolated services and persist runsv's desired state
export class Runit {
  constructor(config) {
    this.config = config;
    this.registered = false;
  }

  directory(name) { return path.join(this.config.serviceDir, name); }

  async owned(name) {
    const directory = this.directory(name);
    let existing;
    try { existing = await lstat(directory); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
    const marker = existing.isDirectory() && await readFile(path.join(directory, '.sparemetal-owner'), 'utf8').catch(() => '');
    if (marker !== this.config.stateDir) throw new Error('Service directory already registered by another owner: ' + name);
    return true;
  }

  async install(name) {
    if (await this.owned(name)) return;
    const logs = path.join(this.config.stateDir, 'logs', name);
    await mkdir(logs, { recursive: true, mode: 0o700 });
    await atomicWrite(path.join(logs, 'config'), 's1000000\nn5\n');
    // runsvdir ignores dot-prefixed directories until the complete service is published.
    const temporary = await mkdtemp(path.join(this.config.serviceDir, '.' + name + '-'));
    try {
      await mkdir(path.join(temporary, 'log'), { mode: 0o700 });
      await atomicWrite(path.join(temporary, '.sparemetal-owner'), this.config.stateDir);
      await atomicWrite(path.join(temporary, 'down'), '');
      await atomicWrite(path.join(temporary, 'run'), script(['exit 111']), 0o700);
      await atomicWrite(path.join(temporary, 'log', 'run'), script([
        'exec ' + cleanCommand(['svlogd', '-tt', logs]),
      ]), 0o700);
      await atomicWrite(path.join(temporary, 'finish'), script([
        // If the master was killed, its old workers can still hold the listener.
        'test -f group || exit 0', 'read -r group < group',
        'case "$group" in ""|*[!0-9]*) exit 1 ;; esac', 'test "$group" -gt 1 || exit 1',
        'if kill -TERM "-$group" 2>/dev/null; then sleep 0.25; kill -KILL "-$group" 2>/dev/null || :; fi',
        'rm -f group',
      ]), 0o700);
      if (name === NGINX) {
        await mkdir(path.join(temporary, 'control'), { mode: 0o700 });
        await atomicWrite(path.join(temporary, 'control/t'), script([
          'read -r master < supervise/pid', 'kill -QUIT "$master"',
        ]), 0o700);
      }
      await rename(temporary, this.directory(name));
    } finally { await rm(temporary, { recursive: true, force: true }); }
  }

  async init() {
    if (this.registered) return;
    await mkdir(this.config.serviceDir, { recursive: true, mode: 0o700 });
    for (const name of [NGINX, ...SLOTS]) await this.install(name);
    this.registered = true;
  }

  sv(name, ...args) {
    return command('sv', [...args, this.directory(name)], {
      cwd: this.config.serviceDir, timeout: 6000, label: 'sv ' + name,
    });
  }

  async waitForSupervisor(name) {
    const deadline = Date.now() + 12000;
    for (;;) {
      try { await this.sv(name, 'status'); return; }
      catch (error) {
        if (error.exitCode !== 1 || Date.now() >= deadline) throw error;
        await delay(150);
      }
    }
  }

  async down(name) {
    await atomicWrite(path.join(this.directory(name), 'down'), '');
    await this.waitForSupervisor(name);
    try { await this.sv(name, '-w', '3', 'stop'); }
    catch (error) {
      if (error.exitCode !== 1) throw error;
      await this.sv(name, 'kill');
      await this.sv(name, '-w', '3', 'stop');
    }
  }

  async start(name, content) {
    const directory = this.directory(name);
    const run = path.join(directory, 'run');
    if (await readFile(run, 'utf8') !== content) {
      // Wait until the previous incarnation has finished before publishing new release metadata.
      await this.down(name);
      await atomicWrite(run, content, 0o700);
    } else {
      await this.waitForSupervisor(name);
    }
    try {
      await rm(path.join(directory, 'down'));
      const handle = await open(directory, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    await this.sv(name, '-w', '3', 'start');
  }

  // @group BusinessLogic > Routing : Signal the dedicated foreground master through its runsv
  startNginx(prefix, file) {
    return this.start(NGINX, serviceScript(NGINX, prefix, [
      this.config.nginx, '-p', prefix, '-c', file, '-g', 'daemon off;',
    ], {}));
  }

  signalNginx() { return this.sv(NGINX, 'hup'); }

  async stopNginx() {
    if (await this.owned(NGINX)) await this.down(NGINX);
  }

  async stopSlots() {
    for (const slot of SLOTS) if (await this.owned(slot)) await this.down(slot);
  }

  // @group BusinessLogic > Releases : Bind each stable slot to an exact immutable checkout
  startRelease(id, { directory, entry, sha, port }) {
    const slot = SLOTS[this.config.ports.indexOf(port)];
    if (!slot) throw new Error('Unregistered application port');
    return this.start(slot, serviceScript(slot, directory, [process.execPath, entry], {
      NODE_ENV: 'production', HOST: '127.0.0.1', PORT: String(port), RELEASE_SHA: sha,
      DATA_DIR: path.join(this.config.stateDir, 'data'),
    }, id));
  }

  async stopRelease(id) {
    for (const slot of SLOTS) {
      if (!await this.owned(slot)) continue;
      const run = await readFile(path.join(this.directory(slot), 'run'), 'utf8');
      if (run.split('\n').includes('# release ' + id)) await this.down(slot);
    }
  }
}
