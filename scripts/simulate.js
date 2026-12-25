// Black-box load test. Usage: BASE_URL=... ORDERS=200 RIDERS=100 DURATION=60 node scripts/simulate.js
import { createHmac, randomUUID } from 'node:crypto';

const BASE = process.env.BASE_URL ?? 'http://localhost:3000';
const SECRET = process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test';
const ORDERS = Number(process.env.ORDERS ?? 200);
const RIDERS = Number(process.env.RIDERS ?? 100);
const DURATION = Number(process.env.DURATION ?? 60) * 1000;
const near = { lat: 22.3072, lng: 73.1812 };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const errors = {};

async function api(method, path, token, body, headers = {}) {
  const res = await fetch(BASE + path, { method, body: typeof body === 'string' ? body : body && JSON.stringify(body),
    headers: { ...(body && { 'content-type': 'application/json' }), ...(token && { authorization: `Bearer ${token}` }), ...headers } });
  const json = await res.json();
  if (!res.ok) { const k = `${res.status} ${json.error?.code}`; errors[k] = (errors[k] ?? 0) + 1; }
  return { ok: res.ok, status: res.status, body: json };
}

const a = (await api('POST', '/api/eval/actors', null, { riders: RIDERS, restaurants: 20, customers: 50, near, rider_capacity: 2 })).body;
const winners = new Map(); // order -> rider
const restaurantOf = new Map();
const held = new Map(a.riders.map((r) => [r.id, new Set()]));
const assignMs = [], readyAt = new Map();
let delivered = 0, doubles = 0, peak = 0, running = true;

async function riderLoop(r) {
  const pos = { lat: near.lat + (Math.random() - 0.5) * 0.02, lng: near.lng + (Math.random() - 0.5) * 0.02 };
  let lastPing = 0;
  await sleep(Math.random() * 1000);
  while (running) {
    if (Date.now() - lastPing >= 5000) {
      pos.lat += (Math.random() - 0.5) * 0.001; pos.lng += (Math.random() - 0.5) * 0.001;
      await api('POST', `/api/riders/${r.id}/location`, r.token, pos);
      lastPing = Date.now();
    }
    const { body } = await api('GET', `/api/riders/${r.id}/offers`, r.token);
    for (const f of body.offers ?? []) {
      if (Math.random() < 0.05) { await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/reject`, r.token); continue; }
      const res = await api('POST', `/api/riders/${r.id}/offers/${f.offer_id}/accept`, r.token);
      if (!res.ok) continue;
      if (winners.has(f.order_id) && winners.get(f.order_id) !== r.id) doubles++;
      winners.set(f.order_id, r.id);
      assignMs.push(Date.now() - readyAt.get(f.order_id));
      held.get(r.id).add(f.order_id);
      peak = Math.max(peak, held.get(r.id).size);
      deliver(r, f.order_id);
    }
    await sleep(1000);
  }
}

async function deliver(r, id) {
  await sleep(3000 + Math.random() * 5000);
  await api('POST', `/api/orders/${id}/status`, r.token, { status: 'PICKED_UP' });
  await sleep(3000 + Math.random() * 7000);
  held.get(r.id).delete(id); // before the call: the server frees the slot during it
  const res = await api('POST', `/api/orders/${id}/status`, r.token, { status: 'DELIVERED' });
  if (res.ok) delivered++;
}

async function order(i) {
  await sleep((i / ORDERS) * DURATION);
  const c = a.customers[i % a.customers.length], rest = a.restaurants[i % a.restaurants.length];
  const { body: o } = await api('POST', '/api/orders', c.token,
    { restaurant_id: rest.id, items: [{ name: 'thali', qty: 1, price: 180 }] }, { 'idempotency-key': randomUUID() });
  const raw = JSON.stringify({ id: randomUUID(), type: 'payment.succeeded', data: { order_id: o.id, amount: o.total } });
  const t = Math.floor(Date.now() / 1000);
  await api('POST', '/api/payments/webhook', null, raw,
    { 'x-signature': `t=${t},v1=${createHmac('sha256', SECRET).update(`${t}.${raw}`).digest('hex')}` });
  await api('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'ACCEPTED' });
  restaurantOf.set(o.id, rest.id);
  readyAt.set(o.id, Date.now());
  await api('POST', `/api/orders/${o.id}/status`, rest.token, { status: 'READY' });
}

const started = Date.now();
a.riders.forEach(riderLoop);
await Promise.all(Array.from({ length: ORDERS }, (_, i) => order(i)));
while (delivered < ORDERS && Date.now() - started < DURATION + 120000) await sleep(1000);
running = false;
assignMs.sort((x, y) => x - y);
const pct = (p) => assignMs[Math.floor((assignMs.length - 1) * p)];
console.log({ orders: ORDERS, assigned: winners.size, delivered, doubleAssignments: doubles, peakPerRider: peak,
  assignMs: { p50: pct(0.5), p95: pct(0.95), max: pct(1) }, seconds: Math.round((Date.now() - started) / 1000), errors });
process.exit(doubles || peak > 2 || delivered < ORDERS ? 1 : 0);
