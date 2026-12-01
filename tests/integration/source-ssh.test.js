import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Runtime } from '../../src/services/runtime.js';

// @group IntegrationTests > PrivateSource : Drive the actual tip lookup, clone, install and build without network access
test('Git alone receives the registered SSH identity for both branch lookup and deployment', {
  skip: process.platform !== 'linux', timeout: 30000,
}, async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'sparemetal-ssh-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = path.join(root, 'source');
  const bare = path.join(root, 'remote.git');
  const bin = path.join(root, 'bin');
  const calls = path.join(root, 'transport.jsonl');
  const stateDir = path.join(root, 'state');
  const releases = path.join(stateDir, 'releases');
  const sshKeyPath = path.join(root, "owner's deploy key");
  const knownHostsPath = path.join(root, "owner's host pins");
  for (const directory of [source, bin, releases]) await mkdir(directory, { recursive: true });
  const saved = Object.fromEntries(['PATH', 'HOME', 'SPAREMETAL_TOKEN'].map(name => [name, process.env[name]]));
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.PATH = bin + path.delimiter + saved.PATH;
  process.env.HOME = root;
  process.env.SPAREMETAL_TOKEN = 'test-only-controller-secret';

  // @group TestSetup > Repository : A dependency-free project generates its entry only after checking its environment
  const manifest = { name: 'private-source-test', version: '1.0.0', scripts: { build: 'node build.cjs' } };
  await writeFile(path.join(source, 'package.json'), JSON.stringify(manifest));
  await writeFile(path.join(source, 'package-lock.json'), JSON.stringify({
    name: manifest.name, version: manifest.version, lockfileVersion: 3,
    packages: { '': { name: manifest.name, version: manifest.version } },
  }));
  await writeFile(path.join(source, 'build.cjs'), [
    "const assert = require('node:assert/strict');",
    "for (const key of ['GIT_SSH_COMMAND', 'GIT_SSH_VARIANT', 'GIT_ALLOW_PROTOCOL', 'SPAREMETAL_TOKEN']) {",
    "  assert.equal(Object.hasOwn(process.env, key), false, 'Unexpected build variable ' + key);",
    '}',
    "require('node:fs').writeFileSync('index.js', '// built with a clean environment');",
  ].join('\n'));
  const git = (cwd, ...args) => execFileSync('git', [
    '-c', 'user.name=Fixture', '-c', 'user.email=test@localhost', '-c', 'commit.gpgSign=false', ...args,
  ], { cwd, env: { PATH: process.env.PATH, HOME: root, GIT_CONFIG_NOSYSTEM: '1' }, encoding: 'utf8' }).trim();
  git(source, 'init', '-q', '-b', 'main');
  git(source, 'add', '.');
  git(source, 'commit', '-qm', 'Test private source');
  const sha = git(source, 'rev-parse', 'HEAD');
  git(root, 'clone', '--bare', '--quiet', '--', source, bare);

  // @group TestSetup > Transport : Capture only SSH arguments and forward the read-only Git protocol to the local bare repo
  await writeFile(sshKeyPath, 'fixture identity', { mode: 0o600 });
  await writeFile(knownHostsPath, 'fixture host pin', { mode: 0o600 });
  await writeFile(path.join(bin, 'ssh'), [
    '#!' + process.execPath,
    "const assert = require('node:assert/strict');",
    "const args = process.argv.slice(2);",
    "assert.deepEqual(args.slice(-2), ['git@github.com', \"git-upload-pack 'owner/repo.git'\"]);",
    "assert.equal(Object.hasOwn(process.env, 'SPAREMETAL_TOKEN'), false);",
    `require('node:fs').appendFileSync(${JSON.stringify(calls)}, JSON.stringify(args) + '\\n');`,
    `const result = require('node:child_process').spawnSync('git-upload-pack', [${JSON.stringify(bare)}], { stdio: 'inherit' });`,
    'process.exit(result.status ?? 1);',
  ].join('\n'), { mode: 0o700 });

  const runtime = new Runtime({
    repo: 'git@github.com:owner/repo.git', branch: 'main', sshKeyPath, knownHostsPath,
    stateDir, appDir: '.', entry: 'index.js', build: true, buildTimeoutMs: 15000,
  });
  const recorded = async () => (await readFile(calls, 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  assert.equal(await runtime.tip(), sha);
  assert.equal((await recorded()).length, 1);
  await runtime.prepare('ssh-release', sha);
  const transports = await recorded();
  assert.equal(transports.length, 2);
  for (const args of transports) {
    const option = (flag, value) => args.some((arg, index) => arg === flag && args[index + 1] === value);
    assert.ok(option('-F', '/dev/null'));
    assert.ok(option('-i', sshKeyPath));
    for (const value of ['BatchMode=yes', 'IdentitiesOnly=yes', 'IdentityAgent=none', 'StrictHostKeyChecking=yes',
      'GlobalKnownHostsFile=/dev/null', 'UserKnownHostsFile="' + knownHostsPath + '"']) assert.ok(option('-o', value), value);
  }
  const checkout = path.join(releases, 'ssh-release');
  assert.equal(git(checkout, 'rev-parse', 'HEAD'), sha);
  assert.equal(await readFile(path.join(checkout, 'index.js'), 'utf8'), '// built with a clean environment');
});
