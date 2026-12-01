import { createHash, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { access, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, isIPv4 } from 'node:net';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config/load-config.js';
import { NamedTunnels } from '../src/services/named-tunnels.js';
import { checkDevice, execute, inPrivateHome, paths, privateDirectory, privateEntry, verifyPorts, verifyStorage } from './preflight.js';
import { controllerPath, installController, installServices, startServices, status, stopServices } from './services.js';

// @group Constants : The verified public GitHub host key ships separately from the repository's private deploy key
const GITHUB_ED25519 = 'github.com ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n';
const PROJECT = fileURLToPath(new URL('../', import.meta.url));

// @group Validation > Registry : Use a trusted GitHub repository and a concrete LAN address for the dashboard
export function registry(layout, slug, address) {
  if (typeof slug !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[a-zA-Z0-9_.-]+$/.test(slug)
      || /\/(?:\.|\.\.)$/.test(slug) || slug.endsWith('.git')) throw new Error('Expected a GitHub OWNER/REPO slug');
  const url = new URL(address);
  if (url.protocol !== 'http:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash ||
      !isIPv4(url.hostname) || url.hostname === '0.0.0.0' || url.hostname.startsWith('127.')) {
    throw new Error('Use the handset Wi-Fi URL, for example http://192.168.1.40:8080');
  }
  return {
    id: 'sample', repo: 'git@github.com:' + slug + '.git', branch: 'main', appDir: 'sample-app',
    entry: 'src/index.js', build: false, supervisor: 'runit', serviceDir: join(layout.home, 'services'),
    stateDir: join(layout.home, 'state'), sshKeyPath: join(layout.home, 'deploy-key'),
    knownHostsPath: join(layout.home, 'known_hosts'), publicUrl: url.origin,
    ports: [7101, 7102], listenHost: '0.0.0.0', listenPort: Number(url.port || 80), controllerPort: 7070,
    buildTimeoutMs: 120000, healthTimeoutMs: 5000, drainMs: 1000, nginx: join(layout.prefix, 'bin/nginx'),
  };
}

async function ensureFile(path, content, isPublic = false) {
  try {
    const entry = await lstat(path);
    if (isPublic) {
      if (!entry.isFile() || entry.uid !== process.getuid() || (entry.mode & 0o022)) {
        throw new Error('Expected an owner-controlled public key at ' + path);
      }
    } else await privateEntry(path);
    return;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = await mkdtemp(join(dirname(path), '.sparemetal-init-'));
  try {
    const file = join(staging, 'new');
    await writeFile(file, content, { flag: 'wx', mode: 0o600 });
    await rename(file, path);
  } finally { await rm(staging, { force: true, recursive: true }); }
}

export async function initialize(layout, slug, url) {
  const initial = registry(layout, slug, url);
  const target = await inPrivateHome(layout.home, layout.userHome);
  const source = await realpath(PROJECT);
  if (target === source || target.startsWith(source + sep)) throw new Error('Keep SPAREMETAL_HOME outside the source checkout');
  await privateDirectory(layout.home, layout);
  // Android permits same-directory rename but denies hard links. Serialize first creation across CLI processes.
  const owner = createServer(socket => socket.destroy());
  const identity = createHash('sha256').update(target).digest('hex');
  try {
    await new Promise((done, reject) => {
      owner.once('error', reject);
      owner.listen({ path: '\0sparemetal-init-' + identity }, done);
    });
  } catch (error) {
    if (error.code === 'EADDRINUSE') throw new Error('Another setup command is initializing this installation');
    throw error;
  }
  try { return await initializeFiles(layout, initial, slug); }
  finally { await new Promise(done => owner.close(done)); }
}

async function initializeFiles(layout, initial, slug) {
  await ensureFile(layout.config, JSON.stringify(initial, null, 2) + '\n');
  const saved = JSON.parse(await readFile(layout.config, 'utf8'));
  if (saved.repo !== initial.repo || saved.publicUrl !== initial.publicUrl) {
    throw new Error('Installation already has a different repository or publicUrl; edit registry.json to reconfigure');
  }
  await ensureFile(layout.secret, 'SPAREMETAL_TOKEN=' + randomBytes(32).toString('hex') + '\n');
  for (const file of [saved.sshKeyPath, saved.knownHostsPath]) await inPrivateHome(file, layout.userHome);
  await ensureFile(saved.knownHostsPath, GITHUB_ED25519);
  try { await lstat(saved.sshKeyPath); await privateEntry(saved.sshKeyPath); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const staging = await mkdtemp(join(layout.home, '.sparemetal-key-'));
    try {
      const key = join(staging, 'new-key');
      execute('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', 'sparemetal read-only ' + slug, '-f', key]);
      await ensureFile(saved.sshKeyPath, await readFile(key));
    } finally { await rm(staging, { force: true, recursive: true }); }
  }
  const publicKey = execute('ssh-keygen', ['-P', '', '-y', '-f', saved.sshKeyPath]);
  const publicPath = saved.sshKeyPath + '.pub';
  await ensureFile(publicPath, publicKey + '\n', true);
  const publicMaterial = value => value.trim().split(/\s+/).slice(0, 2).join(' ');
  if (publicMaterial(await readFile(publicPath, 'utf8')) !== publicMaterial(publicKey)) {
    throw new Error('Existing public key does not match the configured deploy key');
  }
  return saved;
}

// @group Validation > Lifecycle : Recognize only a supervised listener matching the expected HTTP contract
async function managedListener(config, name, host, port) {
  if (!status(join(config.serviceDir, name)).startsWith('run:')) return false;
  try {
    const address = host === '0.0.0.0' ? '127.0.0.1' : host;
    const result = await fetch('http://' + address + ':' + port + '/healthz', {
      redirect: 'error', signal: AbortSignal.timeout(1500),
    });
    if (name === 'sparemetal-nginx') {
      const generation = result.headers.get('x-sparemetal-route');
      await result.body?.cancel();
      if (!generation) return false;
      const configText = await readFile(join(config.stateDir, 'nginx/nginx.conf'), 'utf8');
      return configText.includes('add_header X-SpareMetal-Route "' + generation + '"');
    }
    const body = await result.json();
    return result.ok && body.status === 'ok' && (name === 'sparemetal-controller' || /^[0-9a-f]{40}$/.test(body.sha));
  } catch { return false; }
}

async function installedConfig(layout) {
  await inPrivateHome(layout.config, layout.userHome);
  await privateEntry(layout.config);
  const config = await loadConfig(layout.config);
  if (config.supervisor !== 'runit' || !/^git@github\.com:/.test(config.repo)) {
    throw new Error('Termux installation needs supervisor runit and a GitHub SSH deployment source');
  }
  return config;
}

async function preflight(layout, config) {
  await verifyStorage(layout, config, Number(process.env.SPAREMETAL_MIN_FREE_MIB || 512));
  await mkdir(join(layout.prefix, 'var/service'), { recursive: true, mode: 0o700 });
  await access(join(layout.prefix, 'var/service'), constants.W_OK);
  await verifyPorts(config, (name, host, port) => managedListener(config, name, host, port));
  console.log('ARM64, Android, Node LTS + node:sqlite, tools, storage, credentials and four ports passed.');
}

// @group APIEndpoints > CLI : Provision, inspect and operate the durable phone-side services
async function main() {
  process.umask(0o077);
  const [action, slug, address] = process.argv.slice(2);
  if (!['init', 'preflight', 'install', 'status', 'start', 'stop', 'rollback', 'tunnel-setup', 'tunnel-key'].includes(action)) {
    throw new Error('Use init OWNER/REPO http://PHONE:8080, preflight, install, start, stop, status, rollback, tunnel-setup DOMAIN or tunnel-key');
  }
  const layout = paths();
  if (['init', 'preflight', 'install'].includes(action)) await checkDevice(layout);
  if (action === 'init') {
    const config = await initialize(layout, slug, address);
    console.log('Register this PUBLIC deploy key with read-only access: ' + config.sshKeyPath + '.pub');
    console.log('Private controller credential file: ' + layout.secret);
    return;
  }
  const config = await installedConfig(layout);
  if (action === 'tunnel-setup') {
    try { await access(join(layout.prefix, 'bin/cloudflared'), constants.X_OK); }
    catch { throw new Error('Install cloudflared in Termux with pkg install cloudflared.'); }
    await new NamedTunnels(config).configure(slug);
    console.log('Tunnel domain configured. Use node termux/setup.js tunnel-key for the dashboard owner key.');
  } else if (action === 'tunnel-key') {
    console.log(await new NamedTunnels(config).ownerKey());
  } else if (action === 'install' || action === 'preflight') {
    await preflight(layout, config);
    if (action === 'preflight') return;
    const source = await realpath(PROJECT);
    const changed = await installController(source, layout);
    await installServices(layout, config);
    await startServices(layout, config, changed);
    console.log('Controller ready on 127.0.0.1:' + config.controllerPort);
  } else if (action === 'start') {
    await startServices(layout, config, false);
  } else if (action === 'stop') {
    await stopServices(layout, config);
  } else if (action === 'status') {
    const services = [layout.supervisor, controllerPath(config), ...['sparemetal-nginx', 'sparemetal-blue', 'sparemetal-green']
      .map(name => join(config.serviceDir, name))];
    for (const service of services) console.log(status(service) || 'unsupervised: ' + service);
  } else {
    await privateEntry(layout.secret);
    const secret = (await readFile(layout.secret, 'utf8')).trim();
    if (!/^SPAREMETAL_TOKEN=[0-9a-f]{64}$/.test(secret)) throw new Error('Invalid controller credential file');
    // Inherit the credential only in the authenticated rollback client.
    execute(process.execPath, [join(layout.installation, 'src/index.js'), 'rollback'], {
      env: { SPAREMETAL_CONFIG: layout.config, SPAREMETAL_TOKEN: secret.slice('SPAREMETAL_TOKEN='.length) },
      timeout: config.buildTimeoutMs + 8 * config.healthTimeoutMs + config.drainMs + 60000,
      stdio: ['ignore', 'inherit', 'inherit'],
    });
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === await realpath(resolve(process.argv[1]))) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
