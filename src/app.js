import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import cors from '@fastify/cors';
import { loadConfig } from './config.js';
import { createDb } from './db.js';
import { createRedis } from './bus.js';
import { createLocations } from './locations.js';
import { createOrders } from './orders.js';
import { createDispatch } from './dispatch.js';
import { createEta } from './eta.js';
import { createTracking } from './tracking.js';
import { createPayments } from './payments.js';
import { createSupport } from './support.js';
import { createAuth, hashPassword } from './auth.js';
import { registerRoutes } from './routes.js';
import { AppError } from './errors.js';

export async function buildApp(overrides = {}, opts = {}) {
  const cfg = loadConfig(overrides);
  const db = await createDb(cfg.databaseUrl);
  const bus = createRedis(cfg.redisUrl);
  const locations = createLocations(bus, cfg);
  const orders = createOrders({ db, bus });
  const dispatch = createDispatch({ db, locations, orders, cfg });
  const eta = createEta({ orders, locations, cfg });
  const tracking = createTracking({ db, bus, eta });
  const payments = createPayments({ db, orders });
  const support = createSupport({ db, orders, eta, cfg });
  const auth = createAuth({ bus, cfg });
  const deps = { cfg, db, bus, locations, orders, dispatch, eta, tracking, payments, support, auth };

  if (cfg.adminEmail && cfg.adminPassword) {
    await db.q(`INSERT INTO users (role,email,password) VALUES ('admin',$1,$2) ON CONFLICT (email) DO NOTHING`,
      [cfg.adminEmail, hashPassword(cfg.adminPassword)]);
  }

  const app = Fastify({ logger: opts.logger ?? false, disableRequestLogging: true, trustProxy: true, forceCloseConnections: true });

  // Keep the raw bytes for webhook signatures; tolerate empty JSON bodies (e.g. accept).
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body;
    if (!body) return done(null, undefined);
    try { done(null, JSON.parse(body)); }
    catch { done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON')); }
  });

  app.setErrorHandler((err, req, reply) => {
    let status = err.status ?? err.statusCode ?? 500;
    let code = err instanceof AppError ? err.code : 'BAD_REQUEST';
    let message = err.message, details = err.details;
    if (err.validation) { status = 400; code = 'VALIDATION_ERROR'; details = err.validation.map((v) => ({ path: v.instancePath, message: v.message })); }
    if (status >= 500) { console.error(err); code = 'INTERNAL'; message = 'Internal server error'; }
    reply.code(status).send({ error: { code, message, ...(details && { details }) } });
  });
  app.setNotFoundHandler((req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));

  await app.register(cors, { origin: '*' });
  await app.register(swagger, {
    openapi: {
      info: { title: 'Tomato API', version: '1.0.0', description: 'Orders, dispatch, rider locations, tracking (SSE), payments, support. Errors are {error:{code,message,details?}}.' },
      components: { securitySchemes: { bearer: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } } },
    },
  });
  await app.register(swaggerUi, { routePrefix: '/docs' });
  registerRoutes(app, deps);

  const stops = [];
  if (opts.background !== false && cfg.role !== 'api') {
    stops.push(dispatch.start());
    const sweeper = setInterval(() => locations.sweep().catch((e) => console.error(e.message)), 5000);
    stops.push(() => clearInterval(sweeper));
  }
  app.addHook('preClose', async () => tracking.closeAll());
  app.addHook('onClose', async () => {
    for (const stop of stops) await stop();
    bus.close();
    await db.close();
  });
  app.decorate('deps', deps);
  return app;
}
