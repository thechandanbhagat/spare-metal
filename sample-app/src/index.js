import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import express from 'express';

// @group Configuration : Read the release identity and listener assigned by the controller
const { HOST = '127.0.0.1', PORT = '3000', RELEASE_SHA, DATA_DIR } = process.env;
if (!RELEASE_SHA || !DATA_DIR) {
  throw new Error('Set RELEASE_SHA and DATA_DIR before starting the sample API.');
}

// @group DatabaseOperations : Store an installation identity shared by successive releases
mkdirSync(DATA_DIR, { recursive: true });
const instanceFile = join(DATA_DIR, 'instance-id');
try {
  writeFileSync(instanceFile, randomUUID(), { flag: 'wx', mode: 0o600 });
} catch (error) {
  if (error.code !== 'EEXIST') throw error;
}
const instanceId = readFileSync(instanceFile, 'utf8');

// @group APIEndpoints : Report readiness and the version currently serving requests
const app = express();
app.disable('x-powered-by');
app.get('/healthz', (request, response) => {
  response.json({ status: 'ok', sha: RELEASE_SHA });
});
app.get('/api/version', (request, response) => {
  response.json({ sha: RELEASE_SHA, instanceId });
});

// @group BusinessLogic > Lifecycle : Drain active connections during process retirement
const server = app.listen(Number(PORT), HOST);
function shutdown() {
  server.close(() => process.exit(0));
  setTimeout(() => server.closeAllConnections(), 5000).unref();
}
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
