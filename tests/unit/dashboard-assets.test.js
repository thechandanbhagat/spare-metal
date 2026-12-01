import assert from 'node:assert/strict';
import { once } from 'node:events';
import { cp, mkdir, mkdtemp, readFile, rm, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

// @group UnitTests > Installation : Serve allowlisted public assets from the controller's Termux install path
test('dashboard styles and font load from a controller under .local/share', async t => {
  const home = await mkdtemp(join(tmpdir(), 'sparemetal-assets-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  const install = join(home, '.local', 'share', 'sparemetal', 'controller');
  const project = fileURLToPath(new URL('../../', import.meta.url));
  await mkdir(install, { recursive: true });
  await Promise.all([
    cp(join(project, 'src'), join(install, 'src'), { recursive: true }),
    cp(join(project, 'public'), join(install, 'public'), { recursive: true }),
    cp(join(project, 'package.json'), join(install, 'package.json')),
    symlink(join(project, 'node_modules'), join(install, 'node_modules'), 'junction')
  ]);

  const { createApp } = await import(pathToFileURL(join(install, 'src', 'components', 'http.js')));
  const app = { id: 'demo', publicUrl: 'http://127.0.0.1:8080' };
  const service = { status: () => ({ app, active: null, recent: [] }) };
  const server = createApp({ config: app, service, token: 'test' }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => server.close(resolve)));
  const origin = 'http://127.0.0.1:' + server.address().port;
  const page = await fetch(origin);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /href="\/dashboard\.css"/);

  for (const [path, mediaType] of [['dashboard.css', 'text/css'], ['fonts/dm-sans.woff2', 'font/woff2']]) {
    await t.test(path, async () => {
      const response = await fetch(origin + '/' + path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get('content-type').split(';')[0], mediaType);
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), await readFile(join(project, 'public', path)));
    });
  }
  assert.equal((await fetch(origin + '/package.json')).status, 404);
});
