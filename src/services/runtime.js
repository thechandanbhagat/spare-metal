import path from 'node:path';
import { mkdir, mkdtemp, readdir, realpath, rename, rm, stat } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { command } from './runtime-command.js';
import { remoteGitEnv } from './source-ssh.js';
import { Nginx, checkHealth } from './runtime-nginx.js';
import { ReleaseProcess } from './runtime-process.js';
import { Runit } from './runit.js';

// @group Constants : Only controller-created UUID names participate in retention
const MANAGED_RELEASE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
const STAGING = /^\.preparing-(.+)-[A-Za-z0-9]{6}$/;

// @group Validation > Paths : Resolve registered application files strictly inside the release
async function contained(base, name) {
  const root = await realpath(base);
  const target = await realpath(path.resolve(root, name));
  if (target !== root && !target.startsWith(root + path.sep)) throw new Error('Application path escapes its release');
  return target;
}

function releaseId(value) {
  const id = String(value);
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id)) throw new Error('Invalid release id');
  return id;
}

// @group BusinessLogic > Runtime : Initialize app-owned state and wrap the dedicated Nginx master
export class Runtime {
  constructor(config) {
    this.config = config;
    this.releases = path.join(config.stateDir, 'releases');
    this.runit = config.supervisor === 'runit' ? new Runit(config) : null;
    this.nginx = new Nginx(config, this.runit);
  }

  async init() {
    for (const directory of [this.releases, ...['data', 'processes'].map(name => path.join(this.config.stateDir, name))]) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
    }
    if (this.runit) await this.runit.init();
    await this.nginx.init();
  }

  // @group DatabaseOperations > Source : Read the configured branch directly from the trusted remote
  async tip() {
    const { repo, branch, stateDir, buildTimeoutMs } = this.config;
    const ref = 'refs/heads/' + branch;
    const result = await command('git', ['ls-remote', '--exit-code', '--refs', '--', repo, ref], {
      cwd: stateDir, timeout: buildTimeoutMs, label: 'git branch lookup', commandEnv: remoteGitEnv(this.config),
    });
    const found = result.split('\n').map(line => line.split('\t')).find(([, name]) => name === ref);
    if (!found || !/^[a-f0-9]{40}$/.test(found[0])) throw new Error('Allowed branch has no commit');
    return found[0];
  }

  async isOlder(sha, liveReleaseId) {
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid release SHA');
    const options = { cwd: path.join(this.releases, releaseId(liveReleaseId)), timeout: this.config.buildTimeoutMs,
      label: 'git ancestry check' };
    const head = await command('git', ['rev-parse', '--verify', 'HEAD^{commit}'], options);
    if (head === sha) return false;
    try {
      await command('git', ['rev-parse', '--verify', '--quiet', sha + '^{commit}'], options);
      await command('git', ['merge-base', '--is-ancestor', sha, head], options);
      return true;
    } catch (error) {
      // A missing object and a known commit on a different line of history both return 1.
      if (error.exitCode === 1) return false;
      throw error;
    }
  }

  // @group BusinessLogic > Releases : Publish a private, fully installed checkout only after setup finishes
  async prepare(value, sha) {
    const id = releaseId(value);
    if (!/^[a-f0-9]{40}$/.test(sha)) throw new Error('Invalid release SHA');
    const { repo, branch, appDir, entry, build, buildTimeoutMs } = this.config;
    const published = path.join(this.releases, id);
    const deadline = performance.now() + buildTimeoutMs;
    const execute = (file, args, cwd, label, commandEnv) => {
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout < 1) throw new Error('Release preparation deadline exceeded');
      return command(file, args, { cwd, timeout, label, trackOwner: true, commandEnv });
    };
    try {
      await stat(published);
      const existing = await execute('git', ['rev-parse', 'HEAD'], published, 'git verify release');
      if (existing !== sha) throw new Error('Existing release has a different SHA');
      return;
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
    const staging = await mkdtemp(path.join(this.releases, '.preparing-' + id + '-'));
    try {
      await execute('git', ['clone', '--no-checkout', '--no-local', '--single-branch', '--no-tags',
        '--branch', branch, '--', repo, staging], this.releases, 'git fetch', remoteGitEnv(this.config));
      await execute('git', ['checkout', '--detach', sha], staging, 'git checkout');
      const directory = await contained(staging, appDir);
      await contained(directory, 'package.json');
      await contained(directory, 'package-lock.json');
      await execute('npm', ['ci', '--no-audit', '--no-fund'], directory, 'npm ci');
      if (build) await execute('npm', ['run', 'build'], directory, 'npm run build');
      await contained(directory, entry);
      await rename(staging, published);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }

  // @group BusinessLogic > Processes : Give each release a known port and a stable external data directory
  async start(value, sha, port) {
    const id = releaseId(value);
    if (!this.config.ports.includes(port)) throw new Error('Unregistered application port');
    const directory = await contained(path.join(this.releases, id), this.config.appDir);
    const entry = await contained(directory, this.config.entry);
    const release = { directory, entry, sha, port };
    if (this.runit) await this.runit.startRelease(id, release);
    else await new ReleaseProcess(this.config, id).start(release);
  }

  async stop(value) {
    const id = releaseId(value);
    if (this.runit) await this.runit.stopRelease(id);
    else await new ReleaseProcess(this.config, id).stop();
  }

  async drain() {
    await delay(this.config.drainMs);
  }

  // @group Validation > Routing : Verify the candidate directly and the active release through a fresh site request
  async healthy(port, sha) {
    return checkHealth('127.0.0.1', port, sha, this.config.healthTimeoutMs, 'Candidate');
  }

  async route(port) { return this.nginx.route(port); }

  async verify(sha) { return this.nginx.verify(sha); }

  // @group BusinessLogic > Retention : Reclaim completed checkouts and interrupted, unreferenced preparations
  async collect(keepIds) {
    const keep = new Set([...keepIds].filter(id => id != null).map(releaseId));
    for (const entry of await readdir(this.releases, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const staging = STAGING.exec(entry.name);
      if (staging && MANAGED_RELEASE.test(staging[1]) && !keep.has(staging[1])) {
        await rm(path.join(this.releases, entry.name), { recursive: true, force: true });
      } else if (MANAGED_RELEASE.test(entry.name) && !keep.has(entry.name)) {
        await this.stop(entry.name);
        await rm(path.join(this.releases, entry.name), { recursive: true, force: true });
      }
    }
  }

  async shutdown() {
    await this.nginx.shutdown();
    if (this.runit) return this.runit.stopSlots();
    let entries;
    try { entries = await readdir(this.releases, { withFileTypes: true }); }
    catch (error) { if (error.code === 'ENOENT') return; throw error; }
    for (const entry of entries) {
      if (entry.isDirectory() && MANAGED_RELEASE.test(entry.name)) await this.stop(entry.name);
    }
  }
}
