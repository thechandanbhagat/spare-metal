import { readFile } from 'node:fs/promises';
import { dirname, isAbsolute, resolve } from 'node:path';
import { isIPv4 } from 'node:net';
import { isGitHubSource } from '../services/source-ssh.js';

// @group Validation : Check operator-controlled registry fields before using paths, ports or timeouts
function check(ok, field) {
  if (!ok) throw new Error('Invalid configuration field ' + field);
}

function relativePath(value, field) {
  check(typeof value === 'string' && value.length > 0 && !isAbsolute(value) &&
    !value.includes('\\') && !value.includes('\0') && !value.split('/').includes('..'), field);
}

// @group Configuration : Load the single application registry relative to its configuration file
export async function loadConfig(path) {
  const config = JSON.parse(await readFile(path, 'utf8'));
  check(config && typeof config === 'object', 'registry');
  check(typeof config.id === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(config.id), 'id');
  check(typeof config.branch === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9./_-]*$/.test(config.branch) &&
    !config.branch.includes('..') && !config.branch.endsWith('/'), 'branch');
  relativePath(config.appDir, 'appDir');
  relativePath(config.entry, 'entry');
  function resolveField(name) {
    check(typeof config[name] === 'string' && config[name].length > 0 && !/[\u0000-\u001f]/.test(config[name]), name);
    config[name] = resolve(dirname(path), config[name]);
  }
  resolveField('stateDir');
  check(typeof config.repo === 'string' && config.repo.length > 0, 'repo');
  if (isGitHubSource(config.repo)) {
    resolveField('sshKeyPath');
    resolveField('knownHostsPath');
  } else {
    check(!config.repo.includes('://') && !/^[^/]+@[^/]+:/.test(config.repo), 'repo');
    resolveField('repo');
  }
  if (config.supervisor !== undefined) {
    check(config.supervisor === 'runit', 'supervisor');
    resolveField('serviceDir');
  }
  check(Array.isArray(config.ports) && config.ports.length === 2, 'ports');
  const ports = [...config.ports, config.controllerPort, config.listenPort];
  check(ports.every(port => Number.isInteger(port) && port >= 1 && port <= 65535) &&
    new Set(ports).size === ports.length, 'ports');
  check(typeof config.listenHost === 'string' && isIPv4(config.listenHost), 'listenHost');
  if (config.publicUrl !== undefined) {
    const url = URL.parse(config.publicUrl);
    check(url && url.protocol === 'http:' && !url.username && !url.password && url.pathname === '/' &&
      !url.search && !url.hash && Number(url.port || 80) === config.listenPort, 'publicUrl');
    config.publicUrl = url.origin;
  }
  check(typeof config.build === 'boolean', 'build');
  for (const name of ['buildTimeoutMs', 'healthTimeoutMs', 'drainMs']) {
    check(Number.isSafeInteger(config[name]) && config[name] >= (name === 'drainMs' ? 0 : 1) &&
      config[name] <= 2147483647, name);
  }
  check(typeof config.nginx === 'string' && config.nginx.length > 0, 'nginx');
  return config;
}
