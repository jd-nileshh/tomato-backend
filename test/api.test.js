import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import Redis from 'ioredis';
import { buildApp } from '../src/app.js';
import { sign } from '../src/payments.js';

const databaseUrl = process.env.TEST_DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato_test';
const redisUrl = process.env.TEST_REDIS_URL ?? 'redis://localhost:6379/1';
const secret = 'whsec_aiopen_r2_test';
const near = { lat: 12.97, lng: 77.59 };
let app, base, deps;

before(async () => {
  const c = new pg.Client({ connectionString: databaseUrl });
  await c.connect();
  await c.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public');
  await c.end();
  app = await buildApp({ databaseUrl, redisUrl, evalHooks: true, anthropicKey: undefined, webhookSecret: secret }, { background: false });
  deps = app.deps;
  base = await app.listen({ port: 0, host: '127.0.0.1' });
});
after(() => app.close());
beforeEach(async () => {
  const r = new Redis(redisUrl); await r.flushdb(); r.disconnect();
  await deps.db.q('TRUNCATE users, orders, offers, dispatch_jobs, payment_events CASCADE');
});

async function api(method, path, { token, body, headers = {}, raw } = {}) {
  const payload = raw ?? (body && JSON.stringify(body));
  const res = await fetch(base + path, { method, body: payload, headers: {
    ...(payload && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  return { status: res.status, body: await res.json(), headers: res.headers };
}
const actors = async (riders, capacity = 2) =>
  (await api('POST', '/api/eval/actors', { body: { riders, restaurants: 1, customers: 1, near, rider_capacity: capacity } })).body;
const place = (a, key = crypto.randomUUID(), price = 250) => api('POST', '/api/orders', { token: a.customers[0].token,
  headers: { 'idempotency-key': key }, body: { restaurant_id: a.restaurants[0].id, items: [{ name: 'dosa', price }] } });
const move = (a, id, status, who = a.restaurants[0]) => api('POST', `/api/orders/${id}/status`, { token: who.token, body: { status } });
function pay(order, { id = crypto.randomUUID(), t = Math.floor(Date.now() / 1000), key = secret, amount = order.total } = {}) {
  const raw = JSON.stringify({ id, type: 'payment.succeeded', data: { order_id: order.id, amount } });
  return api('POST', '/api/payments/webhook', { raw, headers: { 'x-signature': `t=${t},v1=${sign(key, t, raw)}` } });
}
async function readyOrder(a) {
  const { body: o } = await place(a);
  await pay(o);
  await move(a, o.id, 'ACCEPTED');
  await move(a, o.id, 'READY');
  return o;
}
const ping = (r, lat = near.lat, lng = near.lng) => api('POST', `/api/riders/${r.id}/location`, { token: r.token, body: { lat, lng } });
const offers = async (r) => (await api('GET', `/api/riders/${r.id}/offers`, { token: r.token })).body.offers;
const accept = (r, offerId) => api('POST', `/api/riders/${r.id}/offers/${offerId}/accept`, { token: r.token });

test('idempotent creation, including concurrent retries', async () => {
  const a = await actors(0);
  const all = await Promise.all(Array.from({ length: 10 }, () => place(a, 'same-key')));
  assert.equal(new Set(all.map((r) => r.body.id)).size, 1);
  assert.equal((await place(a, 'same-key', 999)).status, 422);
});

test('illegal transitions, roles and payment gate', async () => {
  const a = await actors(0);
  const { body: o } = await place(a);
  assert.equal((await move(a, o.id, 'READY')).body.error.code, 'ILLEGAL_TRANSITION');
  assert.equal((await move(a, o.id, 'ACCEPTED')).body.error.code, 'PAYMENT_REQUIRED');
  assert.equal((await move(a, o.id, 'ACCEPTED', a.customers[0])).status, 403);
  await pay(o);
  assert.equal((await move(a, o.id, 'ACCEPTED')).status, 200);
  assert.equal((await move(a, o.id, 'CANCELLED', a.customers[0])).status, 403);
});

test('webhook rejects forged, stale and tampered events and ignores replays', async () => {
  const a = await actors(0);
  const { body: o } = await place(a);
  assert.equal((await pay(o, { key: 'wrong' })).status, 401);
  assert.equal((await pay(o, { t: Math.floor(Date.now() / 1000) - 600 })).status, 401);
  assert.equal((await pay(o, { amount: 1 })).status, 400);
  const both = await Promise.all([pay(o, { id: 'evt_1' }), pay(o, { id: 'evt_1' })]);
  assert.equal(both.filter((r) => r.body.duplicate).length, 1);
});

test('parallel workers: one offer per order, capacity never exceeded', async () => {
  const a = await actors(5);
  await Promise.all(a.riders.map((r) => ping(r)));
  for (let i = 0; i < 20; i++) await readyOrder(a);
  await Promise.all(Array.from({ length: 8 }, () => deps.dispatch.tick(50)));
  const lists = await Promise.all(a.riders.map(offers));
  const all = lists.flat();
  assert.equal(all.length, 10);
  assert.equal(new Set(all.map((f) => f.order_id)).size, 10);
  lists.forEach((l) => assert.ok(l.length <= 2));
  const results = await Promise.all(a.riders.flatMap((r, i) => lists[i].flatMap((f) => [accept(r, f.offer_id), accept(r, f.offer_id)])));
  results.forEach((r) => assert.equal(r.status, 200));
  const rows = await deps.db.q('SELECT load, capacity FROM users WHERE role=$1', ['rider']);
  rows.forEach((r) => assert.equal(r.load, 2));
});

test('nearest rider first; late accept is refused and the offer moves on', async () => {
  const a = await actors(2);
  const [{ lat, lng }] = await deps.db.q('SELECT lat,lng FROM users WHERE id=$1', [a.restaurants[0].id]);
  const [first, second] = a.riders;
  await ping(first, lat, lng);
  await ping(second, lat + 0.01, lng);
  const o = await readyOrder(a);
  await deps.dispatch.tick();
  const [offer] = await offers(first);
  assert.equal(offer.order_id, o.id);
  await deps.db.q(`UPDATE offers SET expires_at = clock_timestamp() - interval '1 second'`);
  assert.equal((await accept(first, offer.offer_id)).body.error.code, 'OFFER_EXPIRED');
  await deps.db.q('UPDATE dispatch_jobs SET run_at = now()');
  await deps.dispatch.tick();
  const [next] = await offers(second);
  assert.equal((await accept(second, next.offer_id)).status, 200);
  assert.equal((await accept(first, offer.offer_id)).status, 409);
});

test('cancel releases the reserved slot; silent riders get no offers', async () => {
  const a = await actors(1, 1);
  await ping(a.riders[0]);
  const o = await readyOrder(a);
  await deps.dispatch.tick();
  assert.equal((await offers(a.riders[0])).length, 1);
  await deps.db.q(`INSERT INTO users (role,email) VALUES ('admin','x@y.z')`);
  const [admin] = await deps.db.q(`SELECT id FROM users WHERE role='admin'`);
  await deps.orders.transition({ sub: admin.id, role: 'admin' }, o.id, 'CANCELLED');
  assert.equal((await deps.db.q(`SELECT load FROM users WHERE id=$1`, [a.riders[0].id]))[0].load, 0);
  await deps.bus.redis.zadd('riders:seen', Date.now() - 61000, a.riders[0].id);
  assert.equal(await deps.locations.get(a.riders[0].id), null);
  await readyOrder(a);
  await deps.dispatch.tick();
  assert.equal((await offers(a.riders[0])).length, 0);
  assert.equal(await deps.locations.sweep(), 1);
});

test('SSE delivers status and rider location; support stays grounded', async () => {
  const a = await actors(1);
  await ping(a.riders[0]);
  const o = await readyOrder(a);
  const ctrl = new AbortController();
  const res = await fetch(`${base}/api/orders/${o.id}/track?access_token=${a.customers[0].token}`, { signal: ctrl.signal });
  const reader = res.body.getReader();
  let text = '';
  const until = async (needle) => {
    while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
  };
  await until('event: snapshot');
  await deps.dispatch.tick();
  await accept(a.riders[0], (await offers(a.riders[0]))[0].offer_id);
  await until('event: status');
  await ping(a.riders[0], near.lat + 0.001);
  await until('event: location');
  assert.match(text, /"eta_seconds":\d+/);
  ctrl.abort();

  const { body } = await api('POST', '/api/support/ask', { token: a.customers[0].token, body: { question: 'where is my order?' } });
  assert.equal(body.order.status, 'READY');
  assert.match(body.answer, /ready at the restaurant/);
  assert.deepEqual(body.tool_calls, ['list_my_orders', 'get_order']);
  const other = await actors(0);
  const denied = await api('POST', '/api/support/ask', { token: other.customers[0].token, body: { question: 'where?', order_id: o.id } });
  assert.equal(denied.status, 404);
});

test('order body accepts common aliases', async () => {
  const a = await actors(0);
  const r = await api('POST', '/api/orders', { token: a.customers[0].token, headers: { 'idempotency-key': 'alias' },
    body: { restaurantId: a.restaurants[0].id, items: [{ item: 'naan', quantity: 2, price: 40 }], delivery_location: { latitude: 12.9, longitude: 77.6 } } });
  assert.equal(r.status, 201);
  assert.equal(r.body.total, 80);
  assert.deepEqual(r.body.drop, { lat: 12.9, lng: 77.6 });
});

test('LLM support: tool calls are used, contradicting answers are discarded', async () => {
  const { createServer } = await import('node:http');
  let finalText;
  const mock = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const msgs = JSON.parse(raw).messages;
      const last = msgs[msgs.length - 1];
      const reply = (content) => res.end(JSON.stringify({ content }));
      if (typeof last.content === 'string') return reply([{ type: 'tool_use', id: 't1', name: 'list_my_orders', input: {} }]);
      const result = JSON.parse(last.content[0].content);
      if (Array.isArray(result)) return reply([{ type: 'tool_use', id: 't2', name: 'get_order', input: { order_id: result[0].id } }]);
      reply([{ type: 'text', text: finalText }]);
    });
  });
  await new Promise((r) => mock.listen(0, r));
  const llmApp = await buildApp({ databaseUrl, redisUrl, evalHooks: true, anthropicKey: 'k', webhookSecret: secret,
    anthropicUrl: `http://127.0.0.1:${mock.address().port}` }, { background: false });
  try {
    const a = await actors(0);
    const { body: o } = await place(a);
    const user = { sub: a.customers[0].id, role: 'customer' };
    finalText = 'Your order is waiting for the restaurant to accept it.';
    const ok = await llmApp.deps.support(user, { question: 'where is my order?' });
    assert.equal(ok.source, 'llm');
    assert.deepEqual(ok.tool_calls, ['list_my_orders', 'get_order']);
    finalText = 'Great news, your order was delivered!';
    const bad = await llmApp.deps.support(user, { question: 'where is my order?', order_id: o.id });
    assert.equal(bad.source, 'rules');
    assert.match(bad.answer, /waiting for the restaurant/);
  } finally { await llmApp.close(); mock.close(); }
});

test('status is case-insensitive and pings accept latitude/longitude', async () => {
  const a = await actors(1);
  const { body: o } = await place(a);
  await pay(o);
  assert.equal((await api('POST', `/api/orders/${o.id}/status`, { token: a.restaurants[0].token, body: { status: 'accepted' } })).status, 200);
  const r = await api('POST', `/api/riders/${a.riders[0].id}/location`, { token: a.riders[0].token, body: { latitude: 12.97, longitude: 77.59 } });
  assert.equal(r.status, 202);
  assert.ok(await deps.locations.get(a.riders[0].id));
});
