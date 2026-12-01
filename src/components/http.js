import express from 'express';
import { createHash, timingSafeEqual } from 'node:crypto';
import { RequestError } from '../utils/errors.js';
import { mountDashboard } from './dashboard.js';

// @group Validation : Limit request data to the registered deployment contract
function validateBody(kind, body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  const fields = kind === 'deploy' ? ['deliveryId', 'sha'] : ['deliveryId'];
  return Object.keys(body).every(field => fields.includes(field)) &&
    typeof body.deliveryId === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(body.deliveryId) &&
    (kind === 'rollback' || (typeof body.sha === 'string' && /^[a-f0-9]{40}$/.test(body.sha)));
}

function digest(value) {
  return createHash('sha256').update(value).digest();
}

// @group APIEndpoints : Expose readiness and bearer-authenticated deployment operations on loopback
export function createApp({ config, token, service, tunnel, isReady = () => true }) {
  const app = express();
  app.disable('x-powered-by');
  app.disable('etag');
  const expected = digest('Bearer ' + token);
  app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.get('/healthz', (req, res) => {
    const ready = isReady();
    res.status(ready ? 200 : 503).json({ status: ready ? 'ok' : 'starting' });
  });
  mountDashboard(app, { config, service, tunnel, isReady });
  app.use('/v1/apps/:id', (req, res, next) => {
    if (!timingSafeEqual(digest(req.get('authorization') || ''), expected)) {
      return res.set('WWW-Authenticate', 'Bearer').status(401).json({ error: 'Authentication required' });
    }
    if (req.params.id !== config.id) return res.status(404).json({ error: 'Unknown app' });
    if (!isReady()) return res.status(503).json({ error: 'Controller is starting' });
    next();
  });
  const base = '/v1/apps/:id';
  app.get(base + '/status', (req, res) => res.json(service.status()));
  for (const [path, kind] of [['/deployments', 'deploy'], ['/rollback', 'rollback']]) {
    app.post(base + path, express.json({ limit: '4kb' }), (req, res) => {
      if (!validateBody(kind, req.body)) throw new RequestError(400, 'Invalid ' + kind + ' request');
      res.status(202).json(service.submit(kind, req.body));
    });
  }
  app.get(base + '/deployments/:deploymentId', (req, res) => {
    const record = service.get(req.params.deploymentId);
    if (!record) throw new RequestError(404, 'Unknown deployment');
    res.json(record);
  });
  app.use((req, res) => res.status(404).json({ error: 'Unknown endpoint' }));
  // Express recognizes error handlers by their four-argument signature.
  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    if (error instanceof RequestError) return res.status(error.status).json({ error: error.message });
    const status = [400, 413, 415].includes(error.status) ? error.status : 500;
    res.status(status).json({ error: status === 500 ? 'Internal controller error' : 'Invalid request body' });
  });
  return app;
}
