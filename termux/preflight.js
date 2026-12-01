import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, open, readFile, realpath, statfs, unlink } from 'node:fs/promises';
import { createServer } from 'node:net';
import { basename, dirname, join, resolve, sep } from 'node:path';

// @group Configuration : Resolve the one handset installation and run commands with a bounded environment
export function paths(env = process.env) {
  if (!env.HOME || !env.PREFIX) throw new Error('Run inside Termux with HOME and PREFIX set');
  const home = resolve(env.SPAREMETAL_HOME || join(env.HOME, '.local/share/sparemetal'));
  return {
    home, userHome: resolve(env.HOME), prefix: resolve(env.PREFIX), config: join(home, 'registry.json'),
    secret: join(home, 'controller.env'), installation: join(home, 'controller'), logs: join(home, 'logs'),
    supervisor: join(resolve(env.PREFIX), 'var/service/sparemetal-services'),
  };
}

export function execute(file, args, options = {}) {
  const env = {};
  for (const key of ['HOME', 'PATH', 'PREFIX', 'TMPDIR', 'LANG', 'LD_LIBRARY_PATH', 'LD_PRELOAD', 'SSL_CERT_FILE',
    'ANDROID_ROOT', 'ANDROID_DATA', 'ANDROID_ART_ROOT', 'ANDROID_I18N_ROOT', 'ANDROID_TZDATA_ROOT']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const result = spawnSync(file, args, {
    encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'], ...options,
    env: { ...env, ...options.env },
  });
  if (result.status !== 0 || result.error) {
    throw new Error(`${basename(file)} failed (${result.error?.code || result.signal || result.status})`);
  }
  return result.stdout?.trim();
}

// @group Validation > Platform : Verify the Android ABI, supported LTS runtime and an actual SQLite transaction
const LTS_END = { 22: '2027-04-30', 24: '2028-04-30', 26: '2029-04-30' };

export function validatePlatform({ arch, sdk, version, lts, date = new Date() }) {
  if (arch !== 'arm64' || !Number.isInteger(sdk) || sdk < 28) {
    throw new Error('DroidRunner needs a 64-bit ARM installation and Android 9 (API 28) or later');
  }
  const [major, minor] = version.split('.').map(Number);
  if (!lts || !LTS_END[major] || date.toISOString().slice(0, 10) >= LTS_END[major] || (major === 22 && minor < 13)) {
    throw new Error('Install a supported nodejs-lts package (22.13+, 24.x or 26.x) with node:sqlite');
  }
}

export async function checkDevice(layout) {
  const sdk = Number(execute('/system/bin/getprop', ['ro.build.version.sdk']));
  validatePlatform({ arch: process.arch, sdk, version: process.versions.node, lts: process.release.lts });
  try {
    const { DatabaseSync } = await import('node:sqlite');
    const database = new DatabaseSync(':memory:');
    try {
      database.exec('CREATE TABLE probe (value INTEGER); INSERT INTO probe VALUES (42)');
      if (database.prepare('SELECT value FROM probe').get().value !== 42) throw new Error();
    } finally { database.close(); }
  } catch { throw new Error('The installed Termux Node cannot read/write using node:sqlite DatabaseSync'); }
  for (const binary of ['sh', 'env', 'node', 'npm', 'git', 'nginx', 'ssh', 'ssh-keygen', 'service-daemon',
    'runsv', 'runsvdir', 'sv', 'svlogd', 'chpst']) {
    try { await access(join(layout.prefix, 'bin', binary), constants.X_OK); }
    catch { throw new Error('Missing Termux executable ' + binary + '. Install the packages listed in the runbook.'); }
  }
  for (const [binary, flag] of [['npm', '--version'], ['git', '--version'], ['nginx', '-v'], ['ssh', '-V']]) {
    execute(join(layout.prefix, 'bin', binary), [flag]);
  }
}

// @group Validation > Storage : Check paths and permissions before generating or reading any credential
async function resolvedTarget(path) {
  try { return await realpath(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    // A dangling symlink must never be followed while creating private state.
    try { await lstat(path); }
    catch (missing) {
      if (missing.code === 'ENOENT') return join(await resolvedTarget(dirname(path)), basename(path));
      throw missing;
    }
    throw new Error('Dangling symlink in private path ' + path);
  }
}

export async function inPrivateHome(path, userHome) {
  const root = await realpath(userHome);
  const target = await resolvedTarget(resolve(path));
  if (!target.startsWith(root + sep)) throw new Error('Expected a path inside the private Termux home: ' + path);
  return target;
}

export async function privateDirectory(path, layout) {
  await inPrivateHome(path, layout.userHome);
  await mkdir(path, { recursive: true, mode: 0o700 });
  await privateEntry(path, true);
}

export async function privateEntry(path, directory = false) {
  const entry = await lstat(path);
  if (!(directory ? entry.isDirectory() : entry.isFile()) || entry.uid !== process.getuid() || (entry.mode & 0o077)) {
    throw new Error('Expected an owner-private ' + (directory ? 'directory' : 'file') + ' at ' + path);
  }
}

export async function verifyStorage(layout, config, minFreeMiB) {
  if (!Number.isSafeInteger(minFreeMiB) || minFreeMiB < 1) throw new Error('Invalid SPAREMETAL_MIN_FREE_MIB');
  for (const path of [layout.home, config.stateDir, config.serviceDir, layout.logs]) {
    await privateDirectory(path, layout);
    const probe = join(path, '.write-test-' + randomUUID());
    const file = await open(probe, 'wx', 0o600);
    try { await file.writeFile('ok'); } finally { await file.close(); await unlink(probe); }
    const disk = await statfs(path);
    if (disk.bavail * disk.bsize < minFreeMiB * 1024 * 1024) {
      throw new Error('Need at least ' + minFreeMiB + ' MiB free at ' + path);
    }
  }
  for (const path of [config.sshKeyPath, config.knownHostsPath, layout.config, layout.secret]) {
    const target = await inPrivateHome(path, layout.userHome);
    const releases = await resolvedTarget(join(config.stateDir, 'releases'));
    if (target.startsWith(releases + sep)) throw new Error('Keep credentials and registration outside application checkouts');
    await privateEntry(path);
  }
  if (!/^SPAREMETAL_TOKEN=[0-9a-f]{64}\n?$/.test(await readFile(layout.secret, 'utf8'))) {
    throw new Error('Invalid generated controller credential file');
  }
  if (!execute('ssh-keygen', ['-F', 'github.com', '-f', config.knownHostsPath])) throw new Error('Missing GitHub host key');
  execute('ssh-keygen', ['-P', '', '-y', '-f', config.sshKeyPath]);
}

// @group Validation > Networking : Probe the exact bind addresses and recognize already supervised listeners
export async function verifyPorts(config, isManaged) {
  const bindings = [
    ['sparemetal-controller', '127.0.0.1', config.controllerPort],
    ['sparemetal-nginx', config.listenHost, config.listenPort],
    ['sparemetal-blue', '127.0.0.1', config.ports[0]],
    ['sparemetal-green', '127.0.0.1', config.ports[1]],
  ];
  if (new Set(bindings.map(([, , port]) => port)).size !== 4) throw new Error('Four distinct TCP ports are required');
  for (const [name, host, port] of bindings) {
    try {
      await new Promise((complete, reject) => {
        const server = createServer();
        server.once('error', reject);
        server.listen(port, host, () => server.close(complete));
      });
    } catch (error) {
      if (error.code !== 'EADDRINUSE' || !await isManaged(name, host, port)) {
        throw new Error(`Cannot bind ${name} at ${host}:${port} (${error.code})`);
      }
    }
  }
}
