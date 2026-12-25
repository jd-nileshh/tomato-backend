import { fail } from './errors.js';
import { serialize, TRANSITIONS } from './orders.js';
import { checkPassword, hashPassword } from './auth.js';
import { verifySignature } from './payments.js';
import { classifyDelay } from './support.js';
import { planRoute } from './geo.js';

const str = (extra) => ({ type: 'string', minLength: 1, maxLength: 200, ...extra });
const uuid = { type: 'string', format: 'uuid' };
const lat = { type: 'number', minimum: -85, maximum: 85 }; // Redis GEO latitude limit
const lng = { type: 'number', minimum: -180, maximum: 180 };
const point = { type: 'object', required: ['lat', 'lng'], properties: { lat, lng } };
const obj = (required, properties) => ({ type: 'object', required, properties });
const ids = (...names) => obj(names, Object.fromEntries(names.map((n) => [n, uuid])));
const count = { type: 'integer', minimum: 0, maximum: 1000 };

export function registerRoutes(app, { cfg, db, locations, orders, dispatch, eta, tracking, payments, support, auth }) {
  const secured = (tag, roles, schema = {}) => ({
    schema: { tags: [tag], security: [{ bearer: [] }], ...schema },
    onRequest: auth.guard(...roles),
  });
  const self = (req) => {
    if (req.user.role !== 'admin' && req.user.sub !== req.params.id) fail(403, 'FORBIDDEN', 'Not your rider account');
    return req.params.id;
  };
  const view = async (order) => {
    const ctx = await eta.context(order);
    return { ...serialize(order), rider: ctx.rider, eta_seconds: eta.seconds(order, ctx.rider, ctx.held) };
  };

  app.get('/health', async () => ({ ok: true }));
  app.get('/', { schema: { hide: true } }, async () => ({
    service: 'Tomato delivery backend', status: 'ok', docs: '/docs', health: '/health',
    tracking: 'GET /api/orders/:id/track (SSE)', readme: 'https://github.com/jd-nileshh/tomato-backend#readme',
  }));

  app.post('/api/auth/register', {
    schema: { tags: ['auth'], body: obj(['email', 'password', 'role'], {
      email: str({ format: 'email' }), password: str({ minLength: 8 }), name: str(),
      role: { type: 'string', enum: ['customer', 'restaurant', 'rider'] }, lat, lng,
      capacity: { type: 'integer', minimum: 1, maximum: 5 } }) },
  }, async (req, reply) => {
    await auth.limit(`auth:${req.ip}`, cfg.authRateLimit);
    const b = req.body;
    if (b.role === 'restaurant' && (b.lat == null || b.lng == null)) fail(400, 'VALIDATION_ERROR', 'Restaurants need lat and lng');
    const [u] = await db.q(
      `INSERT INTO users (role,email,password,name,lat,lng,capacity) VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (email) DO NOTHING RETURNING id,role`,
      [b.role, b.email.toLowerCase(), hashPassword(b.password), b.name, b.lat, b.lng, b.role === 'rider' ? b.capacity ?? 2 : null]);
    if (!u) fail(409, 'EMAIL_TAKEN', 'Email already registered');
    reply.code(201);
    return { id: u.id, role: u.role, token: auth.token(u) };
  });

  app.post('/api/auth/login', {
    schema: { tags: ['auth'], body: obj(['email', 'password'], { email: str(), password: str() }) },
  }, async (req) => {
    await auth.limit(`auth:${req.ip}`, cfg.authRateLimit);
    const [u] = await db.q('SELECT * FROM users WHERE email=$1', [req.body.email.toLowerCase()]);
    if (!u || !checkPassword(req.body.password, u.password)) fail(401, 'INVALID_CREDENTIALS', 'Wrong email or password');
    return { id: u.id, role: u.role, token: auth.token(u) };
  });

  // Accept common spellings of the order body so clients written against a looser contract still work.
  const normalizeOrder = async (req) => {
    const b = req.body;
    if (!b || typeof b !== 'object') return;
    b.restaurant_id ??= b.restaurantId ?? b.restaurant;
    const d = b.drop ?? b.dropoff ?? b.delivery_location ?? b.deliveryLocation ?? b.delivery ?? b.location ?? b.address;
    if (d && typeof d === 'object') b.drop = { lat: d.lat ?? d.latitude, lng: d.lng ?? d.lon ?? d.longitude };
    if (Array.isArray(b.items)) b.items = b.items.map((i) => (i && typeof i === 'object'
      ? { name: i.name ?? i.item ?? i.title ?? i.id ?? 'item', qty: i.qty ?? i.quantity, price: i.price ?? i.unit_price }
      : i));
  };

  app.post('/api/orders', { ...secured('orders', ['customer'], {
    headers: obj(['idempotency-key'], { 'idempotency-key': str() }),
    body: obj(['restaurant_id', 'items'], {
      restaurant_id: uuid, drop: point,
      items: { type: 'array', minItems: 1, maxItems: 50, items: obj(['name'], {
        name: str(), qty: { type: 'integer', minimum: 1, maximum: 100 }, price: { type: 'number', minimum: 0, maximum: 100000 } }) },
    }),
  }), preValidation: normalizeOrder }, async (req, reply) => {
    const { order, replayed } = await orders.create(req.user, req.headers['idempotency-key'], req.body);
    if (replayed) reply.header('idempotent-replayed', 'true');
    reply.code(201);
    return serialize(order);
  });

  app.get('/api/orders', secured('orders', []), async (req) => {
    const col = { customer: 'customer_id', restaurant: 'restaurant_id', rider: 'rider_id' }[req.user.role];
    const rows = await db.q(`SELECT * FROM orders ${col ? `WHERE ${col}=$1` : ''} ORDER BY created_at DESC LIMIT 100`, col ? [req.user.sub] : []);
    return { orders: rows.map(serialize) };
  });

  app.get('/api/orders/:id', secured('orders', [], { params: ids('id') }),
    async (req) => view(await orders.getFor(req.user, req.params.id)));

  app.post('/api/orders/:id/status', { ...secured('orders', [], {
    params: ids('id'), body: obj(['status'], { status: { type: 'string', enum: Object.keys(TRANSITIONS) } }),
  }), preValidation: async (req) => { if (typeof req.body?.status === 'string') req.body.status = req.body.status.toUpperCase(); } }, async (req) => serialize(await orders.transition(req.user, req.params.id, req.body.status)));

  app.get('/api/orders/:id/track', {
    ...secured('tracking', [], {
      params: ids('id'), querystring: obj([], { access_token: { type: 'string' } }),
      description: 'Server-Sent Events. Events: snapshot, status, location, eta. Browsers may pass ?access_token=.',
    }),
    config: { queryToken: true },
  }, async (req, reply) => {
    await orders.getFor(req.user, req.params.id);
    await tracking.stream(reply, req.params.id);
  });

  app.post('/api/riders/:id/location', { ...secured('riders', ['rider', 'admin'], { params: ids('id'), body: point }),
    preValidation: async (req) => {
      const b = req.body;
      if (b && typeof b === 'object') { b.lat ??= b.latitude; b.lng ??= b.lon ?? b.longitude; }
    } },
    async (req, reply) => {
      await locations.ping(self(req), req.body.lat, req.body.lng);
      reply.code(202);
      return { ok: true };
    });

  app.get('/api/riders/:id/offers', secured('riders', ['rider', 'admin'], { params: ids('id') }),
    async (req) => ({ offers: await dispatch.pendingOffers(self(req)) }));

  app.post('/api/riders/:id/offers/:offerId/accept', secured('riders', ['rider', 'admin'], { params: ids('id', 'offerId') }),
    async (req) => serialize(await dispatch.accept(self(req), req.params.offerId)));

  app.post('/api/riders/:id/offers/:offerId/reject', secured('riders', ['rider', 'admin'], { params: ids('id', 'offerId') }),
    async (req) => serialize(await dispatch.reject(self(req), req.params.offerId)));

  app.get('/api/riders/:id/route', secured('riders', ['rider', 'admin'], { params: ids('id') }), async (req) => {
    const id = self(req);
    const held = await orders.activeForRider(id);
    const pos = await locations.get(id);
    return { stops: held.length ? planRoute(pos ?? { lat: held[0].pickup_lat, lng: held[0].pickup_lng }, held) : [] };
  });

  app.post('/api/payments/webhook', {
    schema: { tags: ['payments'], body: obj(['id', 'type', 'data'], {
      id: str(), type: str(), data: obj(['order_id', 'amount'], { order_id: uuid, amount: { type: 'number', minimum: 0 } }) }) },
    preValidation: async (req) => verifySignature(cfg.webhookSecret, req.headers['x-signature'], req.rawBody),
  }, async (req) => payments(req.body));

  app.post('/api/support/ask', secured('support', ['customer', 'admin'], {
    body: obj(['question'], { question: str({ maxLength: 1000 }), order_id: uuid }),
  }), async (req) => support(req.user, req.body));

  app.get('/api/admin/delays', secured('admin', ['admin']), async () => {
    const rows = await db.q(`SELECT * FROM orders WHERE status NOT IN ('DELIVERED','CANCELLED') ORDER BY created_at LIMIT 1000`);
    const delayed = rows.map((o) => ({ order_id: o.id, status: o.status, ...classifyDelay(o, cfg.prepMinutes) })).filter((d) => d.late);
    const summary = {};
    for (const d of delayed) summary[d.code] = (summary[d.code] ?? 0) + 1;
    return { summary, orders: delayed };
  });

  app.get('/api/admin/surge', secured('admin', ['admin']), async () => {
    const { on, waiting, online } = await dispatch.surgeState();
    return { surge: on, waiting_orders: waiting, online_riders: online };
  });

  if (!cfg.evalHooks) return;
  app.post('/api/eval/actors', {
    schema: { tags: ['eval'], body: obj(['near'], {
      riders: count, restaurants: count, customers: count, near: point,
      rider_capacity: { type: 'integer', minimum: 1, maximum: 10 } }) },
  }, async (req) => {
    const b = req.body;
    const make = async (role, n = 0, capacity = null) => {
      const jitter = () => (Math.random() - 0.5) * 0.02; // about 1 km
      const pts = Array.from({ length: n }, () => [b.near.lat + jitter(), b.near.lng + jitter()]);
      const rows = await db.q(
        `INSERT INTO users (role,lat,lng,capacity) SELECT $1, a, o, $4 FROM unnest($2::float8[], $3::float8[]) AS t(a,o) RETURNING id, role`,
        [role, pts.map((p) => p[0]), pts.map((p) => p[1]), capacity]);
      return rows.map((u) => ({ id: u.id, token: auth.token(u), ...(capacity && { capacity }) }));
    };
    return {
      riders: await make('rider', b.riders, b.rider_capacity ?? 2),
      restaurants: await make('restaurant', b.restaurants),
      customers: await make('customer', b.customers),
    };
  });
}
