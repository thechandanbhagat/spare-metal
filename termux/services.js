import { createHash, randomUUID } from 'node:crypto';
import { access, cp, mkdir, mkdtemp, readFile, readdir, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { execute, privateDirectory } from './preflight.js';

// @group Configuration > Services : Write run scripts atomically with literal paths and owner-private permissions
function quote(value) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

async function publish(path, content, mode) {
  const tmp = path + '.' + randomUUID();
  try {
    await writeFile(tmp, content, { flag: 'wx', mode });
    await rename(tmp, path);
  } finally { await rm(tmp, { force: true }); }
}

export function serviceScripts(layout, config) {
  const bin = name => quote(join(layout.prefix, 'bin', name));
  const header = '#!' + join(layout.prefix, 'bin/sh') + '\nset -eu\numask 077\n';
  const parentEnv = ['HOME=' + layout.userHome, 'PREFIX=' + layout.prefix,
    'PATH=' + join(layout.prefix, 'bin') + ':/system/bin', 'TMPDIR=' + join(layout.prefix, 'tmp'),
    'LANG=C.UTF-8', 'SVDIR=' + config.serviceDir];
  for (const key of ['LD_LIBRARY_PATH', 'LD_PRELOAD', 'SSL_CERT_FILE', 'ANDROID_ROOT', 'ANDROID_DATA',
    'ANDROID_ART_ROOT', 'ANDROID_I18N_ROOT', 'ANDROID_TZDATA_ROOT']) {
    if (process.env[key]) parentEnv.push(key + '=' + process.env[key]);
  }
  return {
    supervisor: header + `exec ${bin('env')} -i ${parentEnv.map(quote).join(' ')} ${bin('runsvdir')} ${quote(config.serviceDir)}\n`,
    controller: header + 'exec 2>&1\n' +
      `IFS= read -r credential < ${quote(layout.secret)}\nexport "$credential"\nunset credential\n` +
      `export SPAREMETAL_CONFIG=${quote(layout.config)}\n` +
      `exec ${bin('node')} ${quote(join(layout.installation, 'src/index.js'))}\n`,
    logger: header + `exec ${bin('svlogd')} -tt ${quote(join(layout.logs, 'controller'))}\n`,
  };
}

async function createService(path, owner, scripts) {
  const marker = '.sparemetal-owner';
  try {
    if (await readFile(join(path, marker), 'utf8') !== owner) throw new Error('Unexpected service owner at ' + path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    try { await access(path); throw new Error('Existing unmanaged service at ' + path); }
    catch (existing) { if (existing.code !== 'ENOENT') throw existing; }
    const stage = await mkdtemp(join(dirname(path), '.sparemetal-service-'));
    try {
      await writeFile(join(stage, marker), owner, { mode: 0o600 });
      await writeFile(join(stage, 'down'), '', { mode: 0o600 });
      for (const [name, script] of Object.entries(scripts)) {
        await mkdir(dirname(join(stage, name)), { recursive: true, mode: 0o700 });
        await writeFile(join(stage, name), script, { mode: 0o700 });
      }
      await rename(stage, path);
      return;
    } finally { await rm(stage, { recursive: true, force: true }); }
  }
  for (const [name, script] of Object.entries(scripts)) await publish(join(path, name), script, 0o700);
}

// @group BusinessLogic > Installation : Install the controller independently of deployments in an immutable version
export async function installController(project, layout) {
  const installs = join(layout.home, 'installations');
  await privateDirectory(installs, layout);
  const stage = await mkdtemp(join(installs, '.staging-'));
  const digest = createHash('sha256').update(process.version);
  async function fingerprint(directory) {
    const entries = (await readdir(directory, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const target = join(directory, entry.name);
      digest.update(target.slice(stage.length) + '\0');
      if (entry.isDirectory()) await fingerprint(target);
      else digest.update(createHash('sha256').update(await readFile(target)).digest());
    }
  }
  try {
    for (const part of ['package.json', 'package-lock.json', 'src', 'public', 'termux']) {
      await cp(join(project, part), join(stage, part), { recursive: true });
    }
    await fingerprint(stage);
    const version = join(installs, digest.digest('hex'));
    try { await access(version); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      execute('npm', ['ci', '--omit=dev', '--ignore-scripts', '--no-audit', '--no-fund'], { cwd: stage, timeout: 180000 });
      await rename(stage, version);
    }
    let previous;
    try { previous = await readlink(layout.installation); }
    catch (error) { if (error.code !== 'ENOENT') throw error; }
    if (previous === version) return false;
    const link = join(layout.home, '.controller-' + randomUUID());
    try { await symlink(version, link); await rename(link, layout.installation); }
    finally { await rm(link, { force: true }); }
    return true;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

// @group BusinessLogic > Lifecycle : Activate the Termux-owned runsvdir and control only this installation
export function status(path) {
  try { return execute('sv', ['status', path]); }
  catch { return ''; }
}

async function waitFor(label, probe, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await probe()) return;
    await delay(200);
  }
  throw new Error('Timed out waiting for ' + label);
}

async function enable(path) {
  await waitFor('runsv to supervise ' + basename(path), () => Boolean(status(path)));
  await rm(join(path, 'down'), { force: true });
  execute('sv', ['up', path]);
}

export function controllerPath(config) {
  return join(config.serviceDir, 'sparemetal-controller');
}

export async function installServices(layout, config) {
  const scripts = serviceScripts(layout, config);
  await privateDirectory(join(layout.logs, 'controller'), layout);
  await createService(controllerPath(config), layout.home, { run: scripts.controller, 'log/run': scripts.logger });
  // A termux-services install owns the global scan directory. Publish only this project's service in it.
  await createService(layout.supervisor, layout.home, { run: scripts.supervisor });
}

export async function startServices(layout, config, restart) {
  if (!status(layout.supervisor)) {
    // The login profile normally starts this daemon. An already-running daemon can also be scanning a new service.
    try { execute('service-daemon', ['start'], { env: { SVDIR: dirname(layout.supervisor) } }); }
    catch (error) {
      try { await access(join(layout.prefix, 'var/run/service-daemon.pid')); }
      catch { throw error; }
    }
  }
  await enable(layout.supervisor);
  const controller = controllerPath(config);
  await waitFor('controller supervision', () => Boolean(status(controller)));
  if (restart && status(controller).startsWith('run:')) {
    // Let an in-progress deployment finish before a controller upgrade.
    execute('sv', ['-w', String(stopSeconds(config)), 'stop', controller], { timeout: (stopSeconds(config) + 2) * 1000 });
  }
  await enable(controller);
  await waitFor('controller readiness; inspect ' + join(layout.logs, 'controller/current'), async () => {
    try {
      const answer = await fetch('http://127.0.0.1:' + config.controllerPort + '/healthz', {
        signal: AbortSignal.timeout(1000), redirect: 'error',
      });
      return answer.ok && (await answer.json()).status === 'ok';
    } catch { return false; }
  }, 45000);
}

function stopSeconds(config) {
  return Math.ceil((config.buildTimeoutMs + 8 * config.healthTimeoutMs + config.drainMs) / 1000) + 30;
}

export async function stopServices(layout, config) {
  const controller = controllerPath(config);
  await writeFile(join(controller, 'down'), '', { mode: 0o600 });
  execute('sv', ['-w', String(stopSeconds(config)), 'stop', controller], { timeout: (stopSeconds(config) + 2) * 1000 });
  execute(process.execPath, [join(layout.installation, 'src/index.js'), 'stop'], {
    env: { SPAREMETAL_CONFIG: layout.config }, timeout: 90000,
  });
}
