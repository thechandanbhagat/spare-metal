import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Runit } from '../../src/services/runit.js';

// @group UnitTests > Services : Keep the two slots disabled until a verified operation selects them
test('runit registration is idempotent and preserves a previously enabled service', {
  skip: process.platform !== 'linux',
}, async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'sparemetal-register-'));
  t.after(() => rm(stateDir, { force: true, recursive: true }));
  const config = { stateDir, serviceDir: path.join(stateDir, 'services') };
  await new Runit(config).init();
  for (const slot of ['nginx', 'blue', 'green']) await access(path.join(config.serviceDir, 'sparemetal-' + slot, 'down'));
  const blue = path.join(config.serviceDir, 'sparemetal-blue');
  await rm(path.join(blue, 'down'));
  const existing = await readFile(path.join(blue, 'run'), 'utf8');
  await new Runit(config).init();
  await assert.rejects(access(path.join(blue, 'down')), { code: 'ENOENT' });
  assert.equal(await readFile(path.join(blue, 'run'), 'utf8'), existing);
});

// @group EdgeCases > Ownership : An existing foreign service stays under its operator's control
test('registration rejects a conflicting service directory', { skip: process.platform !== 'linux' }, async t => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'sparemetal-conflict-'));
  t.after(() => rm(stateDir, { force: true, recursive: true }));
  const serviceDir = path.join(stateDir, 'services');
  const foreign = path.join(serviceDir, 'sparemetal-nginx');
  await mkdir(foreign, { recursive: true });
  await writeFile(path.join(foreign, 'run'), 'foreign service');
  await assert.rejects(new Runit({ stateDir, serviceDir }).init(), /another owner/);
  assert.equal(await readFile(path.join(foreign, 'run'), 'utf8'), 'foreign service');
});
