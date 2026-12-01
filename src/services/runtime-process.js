import path from 'node:path';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, rm } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { childEnvironment } from './runtime-command.js';
import { atomicWrite } from './runtime-nginx.js';

// @group Validation > Processes : Identify owned groups even if a PID was recycled or a launch was interrupted
async function groupIdentity(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const stat = await readFile(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    if (fields[0] !== 'Z' && Number(fields[2]) === pid) return fields[19];
  } catch (error) {
    if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
  }
  return null;
}

export class ReleaseProcess {
  constructor(config, id) {
    this.file = path.join(config.stateDir, 'processes', id + '.json');
    this.marker = 'sparemetal-' + createHash('sha256').update(this.file).digest('hex');
    this.data = path.join(config.stateDir, 'data');
  }

  async find() {
    try {
      const saved = JSON.parse(await readFile(this.file, 'utf8'));
      const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
      if (saved.boot === boot && saved.started && await groupIdentity(saved.pid) === saved.started) return saved;
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    // A crash between spawn and PID-file publication can leave an owned process without a record.
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const args = await readFile(`/proc/${pid}/cmdline`, 'utf8');
        if (args.split('\0', 1)[0] !== this.marker) continue;
        const started = await groupIdentity(pid);
        if (!started) continue;
        const environment = (await readFile(`/proc/${pid}/environ`, 'utf8')).split('\0');
        const sha = environment.find(pair => pair.startsWith('RELEASE_SHA='))?.slice(12);
        const port = Number(environment.find(pair => pair.startsWith('PORT='))?.slice(5));
        return { pid, started, sha, port };
      } catch (error) {
        if (!['ENOENT', 'ESRCH', 'EACCES'].includes(error.code)) throw error;
      }
    }
    return null;
  }

  // @group BusinessLogic > Lifecycle : Run the entry point detached from the requesting controller
  async start({ directory, entry, sha, port }) {
    const running = await this.find();
    if (running?.sha === sha && running.port === port) return;
    if (running) await this.stop();
    const boot = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
    const child = spawn(process.execPath, [entry], {
      cwd: directory, argv0: this.marker, detached: true, stdio: 'ignore',
      env: { ...childEnvironment(), NODE_ENV: 'production', HOST: '127.0.0.1',
        PORT: String(port), RELEASE_SHA: sha, DATA_DIR: this.data },
    });
    await new Promise((resolve, reject) => {
      child.once('spawn', resolve);
      child.once('error', reject);
    });
    child.unref();
    const started = await groupIdentity(child.pid);
    if (!started) throw new Error('Candidate exited during startup');
    await atomicWrite(this.file, JSON.stringify({ pid: child.pid, started, boot, sha, port }));
  }

  async stop() {
    const owned = await this.find();
    if (owned) {
      try {
        process.kill(-owned.pid, 'SIGTERM');
        const deadline = performance.now() + 2000;
        while (await groupIdentity(owned.pid) === owned.started && performance.now() < deadline) await delay(25);
        // A child may outlive its group leader. An absent leader or the original identity still owns this group.
        const remaining = await groupIdentity(owned.pid);
        if (!remaining || remaining === owned.started) process.kill(-owned.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    await rm(this.file, { force: true });
  }
}
