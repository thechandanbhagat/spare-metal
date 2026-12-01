import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../../src/config/load-config.js';
import { remoteGitEnv } from '../../src/services/source-ssh.js';
import { childEnvironment } from '../../src/services/runtime-command.js';

// @group TestSetup : Use a disposable operator registry with no real GitHub key
const registry = JSON.parse(await readFile(new URL('../../src/config/sample.json', import.meta.url), 'utf8'));
async function configFixture(t, changes) {
  const directory = await mkdtemp(path.join(tmpdir(), 'sparemetal-registry-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = path.join(directory, 'registry.json');
  await writeFile(file, JSON.stringify({ ...registry, ...changes }));
  return loadConfig(file);
}

// @group UnitTests > GitConfiguration : Use private per-command SSH settings and preserve local repositories
test('local Git registries work without supplying deploy credentials to children', async t => {
  const config = await configFixture(t, {});
  assert.ok(path.isAbsolute(config.repo));
  assert.deepEqual(remoteGitEnv(config), {});
  assert.equal(childEnvironment().GIT_SSH_COMMAND, undefined);
  assert.equal(childEnvironment().SPAREMETAL_TOKEN, undefined);
});

test('pinned host and deploy key reach OpenSSH with quoted paths intact', { skip: process.platform !== 'linux' }, async t => {
  const config = await configFixture(t, { repo: 'git@github.com:owner/portfolio.git',
    sshKeyPath: "my key's path", knownHostsPath: "my hosts' file", supervisor: 'runit',
    serviceDir: 'services', publicUrl: 'http://192.168.10.15:8080/' });
  assert.equal(config.publicUrl, 'http://192.168.10.15:8080');
  assert.ok(path.isAbsolute(config.serviceDir));
  const environment = remoteGitEnv(config);
  assert.equal(environment.GIT_ALLOW_PROTOCOL, 'ssh');
  await writeFile(config.sshKeyPath, 'fixture', { mode: 0o600 });
  // ssh -G displays the computed config without contacting any host or reading a private key.
  const ssh = execFileSync('sh', ['-c', environment.GIT_SSH_COMMAND + ' -T -G github.com'], { encoding: 'utf8' });
  assert.ok(ssh.includes('identityfile ' + config.sshKeyPath + '\n'));
  assert.ok(ssh.includes(config.knownHostsPath));
  assert.match(ssh, /stricthostkeychecking (true|yes)/);
  assert.match(ssh, /identitiesonly yes/);
});

test('reject unknown remote schemes, missing deploy keys, mismatched listener URLs and unsupported supervisors', async t => {
  await assert.rejects(configFixture(t, { repo: 'https://example.com/app.git' }), /repo/);
  await assert.rejects(configFixture(t, { repo: 'git@github.com:owner/project.git' }), /sshKeyPath/);
  await assert.rejects(configFixture(t, { publicUrl: 'http://user:secret@host:8080/' }), /publicUrl/);
  await assert.rejects(configFixture(t, { publicUrl: 'https://host:8080/' }), /publicUrl/);
  await assert.rejects(configFixture(t, { publicUrl: 'http://host:7000/' }), /publicUrl/);
  await assert.rejects(configFixture(t, { supervisor: 'invalid' }), /supervisor/);
});
