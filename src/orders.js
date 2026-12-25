import { createHash } from 'node:crypto';
import { fail } from './errors.js';

export const TRANSITIONS = {
  PLACED: ['ACCEPTED', 'CANCELLED'],
  ACCEPTED: ['READY', 'CANCELLED'],
  READY: ['PICKED_UP', 'CANCELLED'],
  PICKED_UP: ['DELIVERED'],
  DELIVERED: [],
  CANCELLED: [],
};
// Who may request each target status (admin may request any legal one).
const ALLOWED = {
  ACCEPTED: () => ['restaurant'],
  READY: () => ['restaurant'],
  PICKED_UP: () => ['rider'],
  DELIVERED: () => ['rider'],
  CANCELLED: (from) => ({ PLACED: ['customer', 'restaurant'], ACCEPTED: ['restaurant'] }[from] ?? []),
};
const STAMP = { ACCEPTED: 'accepted_at', READY: 'ready_at', PICKED_UP: 'picked_up_at', DELIVERED: 'delivered_at', CANCELLED: 'cancelled_at' };

export const serialize = (o) => {
  const { idem_key, idem_hash, pickup_lat, pickup_lng, drop_lat, drop_lng, total, ...rest } = o;
  return { ...rest, total: Number(total), pickup: { lat: pickup_lat, lng: pickup_lng }, drop: { lat: drop_lat, lng: drop_lng } };
};

export const isParty = (o, u) =>
  u.role === 'admin' || (u.role === 'customer' && o.customer_id === u.sub) ||
  (u.role === 'restaurant' && o.restaurant_id === u.sub) || (u.role === 'rider' && o.rider_id === u.sub);

export function createOrders({ db, bus }) {
  const notify = (id) => bus.publish(`order:${id}`, { id });

  // 404 rather than 403, so order ids cannot be probed.
  async function getFor(user, id) {
    const [o] = await db.q('SELECT * FROM orders WHERE id=$1', [id]);
    if (!o || !isParty(o, user)) fail(404, 'NOT_FOUND', 'Order not found');
    return o;
  }

  async function create(user, key, body) {
    const hash = createHash('sha256').update(JSON.stringify(body)).digest('hex');
    const replay = async () => {
      const [o] = await db.q('SELECT * FROM orders WHERE customer_id=$1 AND idem_key=$2', [user.sub, key]);
      if (o && o.idem_hash !== hash) fail(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key was already used with a different body');
      return o && { order: o, replayed: true };
    };
    const existing = await replay();
    if (existing) return existing;

    const [restaurant] = await db.q(`SELECT lat,lng FROM users WHERE id=$1 AND role='restaurant'`, [body.restaurant_id]);
    if (!restaurant) fail(404, 'NOT_FOUND', 'Restaurant not found');
    const [customer] = await db.q('SELECT lat,lng FROM users WHERE id=$1', [user.sub]);
    const drop = body.drop ?? customer;
    if (drop?.lat == null) fail(400, 'VALIDATION_ERROR', 'drop {lat,lng} is required');
    const items = body.items.map((i) => ({ name: i.name, qty: i.qty ?? 1, price: i.price ?? 100 }));
    const total = items.reduce((s, i) => s + Math.round(i.price * 100) * i.qty, 0) / 100;

    const [order] = await db.q(
      `INSERT INTO orders (customer_id,restaurant_id,items,total,pickup_lat,pickup_lng,drop_lat,drop_lng,idem_key,idem_hash)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (customer_id,idem_key) DO NOTHING RETURNING *`,
      [user.sub, body.restaurant_id, JSON.stringify(items), total, restaurant.lat, restaurant.lng, drop.lat, drop.lng, key, hash]);
    return order ? { order, replayed: false } : replay(); // lost a concurrent race on the same key
  }

  async function transition(user, id, to) {
    const order = await db.tx(async (c) => {
      const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [id]);
      if (!o || !isParty(o, user)) fail(404, 'NOT_FOUND', 'Order not found');
      if (!TRANSITIONS[o.status].includes(to)) fail(409, 'ILLEGAL_TRANSITION', `Cannot move ${o.status} to ${to}`);
      if (user.role !== 'admin' && !ALLOWED[to](o.status).includes(user.role)) fail(403, 'FORBIDDEN', `${user.role} cannot set ${to} from ${o.status}`);
      if (to === 'ACCEPTED' && o.payment_status !== 'PAID') fail(409, 'PAYMENT_REQUIRED', 'Order cannot be accepted before payment succeeds');
      if (to === 'PICKED_UP' && !o.rider_id) fail(409, 'NO_RIDER', 'No rider has accepted this order');

      const refund = to === 'CANCELLED' && o.payment_status === 'PAID' ? `, payment_status='REFUND_DUE'` : '';
      const { rows: [updated] } = await c.query(
        `UPDATE orders SET status=$2, ${STAMP[to]}=now()${refund} WHERE id=$1 RETURNING *`, [id, to]);

      if (to === 'READY') await c.query('INSERT INTO dispatch_jobs (order_id) VALUES ($1) ON CONFLICT DO NOTHING', [id]);
      if (to === 'DELIVERED') await c.query('UPDATE users SET load=load-1 WHERE id=$1', [o.rider_id]);
      if (to === 'CANCELLED') {
        const { rows } = await c.query(
          `UPDATE offers SET status='CANCELLED' WHERE order_id=$1 AND status IN ('PENDING','ACCEPTED') RETURNING rider_id`, [id]);
        for (const r of rows) await c.query('UPDATE users SET load=load-1 WHERE id=$1', [r.rider_id]);
        await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [id]);
      }
      return updated;
    });
    await notify(id);
    return order;
  }

  const activeForRider = (riderId) =>
    db.q(`SELECT * FROM orders WHERE rider_id=$1 AND status IN ('READY','PICKED_UP') ORDER BY assigned_at`, [riderId]);

  return { create, transition, getFor, activeForRider, notify };
}
