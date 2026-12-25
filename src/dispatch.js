import { fail } from './errors.js';
import { km, pickupOf, dropOf } from './geo.js';

// Lock order everywhere: order row -> offer -> rider row -> job row.
// A rider slot is reserved (users.load+1) when the offer is made, so accepting can never exceed capacity.
export function createDispatch({ db, locations, orders, cfg, log = console }) {
  const release = (c, riderId) => c.query('UPDATE users SET load=load-1 WHERE id=$1', [riderId]);
  const schedule = (c, orderId, at) => c.query('UPDATE dispatch_jobs SET run_at=$2 WHERE order_id=$1', [orderId, at]);
  const later = (ms) => new Date(Date.now() + ms);

  // Returns the order if it still needs an offer, expiring a stale one on the way.
  async function needsOffer(c, orderId) {
    const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [orderId]);
    if (!o || o.status !== 'READY' || o.rider_id) {
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [orderId]);
      return null;
    }
    const { rows: [live] } = await c.query(
      `SELECT *, expires_at <= clock_timestamp() AS expired FROM offers WHERE order_id=$1 AND status='PENDING' FOR UPDATE`, [orderId]);
    if (live && !live.expired) { await schedule(c, orderId, live.expires_at); return null; }
    if (live) {
      await c.query(`UPDATE offers SET status='EXPIRED' WHERE id=$1`, [live.id]);
      await release(c, live.rider_id);
    }
    return o;
  }

  // Surge: more waiting orders than half the online riders. Widen the search and batch harder.
  let surge = { at: 0, on: false, waiting: 0, online: 0 };
  async function surgeState() {
    if (Date.now() - surge.at > 2000) {
      const [{ n }] = await db.q(`SELECT count(*)::int n FROM orders WHERE status='READY' AND rider_id IS NULL`);
      const online = await locations.onlineCount();
      surge = { at: Date.now(), on: n > Math.max(2, online / 2), waiting: n, online };
    }
    return surge;
  }

  async function candidates(order) {
    const { on } = await surgeState();
    const near = await locations.nearby(pickupOf(order), cfg.radiusKm * (on ? 1.5 : 1));
    if (!near.length) return [];
    const ids = near.map((r) => r.id);
    // Skip full riders and anyone offered this order in the last 2 minutes.
    const free = await db.q(
      `SELECT id, load FROM users u WHERE id = ANY($1::uuid[]) AND role='rider' AND load < capacity
       AND NOT EXISTS (SELECT 1 FROM offers f WHERE f.order_id=$2 AND f.rider_id=u.id AND f.created_at > now() - make_interval(secs => $3))`,
      [ids, order.id, Math.max(120, cfg.offerTimeoutSec * 2)]);
    const load = new Map(free.map((r) => [r.id, r.load]));
    const busy = free.filter((r) => r.load > 0).map((r) => r.id);
    const held = busy.length ? await db.q(
      `SELECT rider_id, pickup_lat, pickup_lng, drop_lat, drop_lng FROM orders WHERE rider_id = ANY($1::uuid[]) AND status='READY'`, [busy]) : [];
    // Batching: a rider already heading to a nearby pickup with a nearby drop gets a distance discount.
    const batchable = new Set(held
      .filter((h) => km(pickupOf(h), pickupOf(order)) <= 0.5 && km(dropOf(h), dropOf(order)) <= 2)
      .map((h) => h.rider_id));
    const bonus = cfg.batchBonusKm * (on ? 2 : 1);
    return near.filter((r) => load.has(r.id))
      .map((r) => ({ ...r, score: r.km - (batchable.has(r.id) ? bonus : 0) }))
      .sort((a, b) => a.score - b.score);
  }

  async function processOrder(orderId) {
    const order = await db.tx((c) => needsOffer(c, orderId)); // commits any expiry first
    if (!order) return null;
    for (const rider of await candidates(order)) {
      const result = await db.tx(async (c) => {
        if (!(await needsOffer(c, orderId))) return { stop: true };
        const reserved = await c.query(`UPDATE users SET load=load+1 WHERE id=$1 AND load<capacity RETURNING id`, [rider.id]);
        if (!reserved.rowCount) return {}; // filled up by a parallel dispatch: try the next rider
        const { rows: [offer] } = await c.query(
          `INSERT INTO offers (order_id,rider_id,expires_at) VALUES ($1,$2, clock_timestamp() + make_interval(secs => $3)) RETURNING *`,
          [orderId, rider.id, cfg.offerTimeoutSec]);
        await schedule(c, orderId, offer.expires_at);
        return { stop: true, offer };
      });
      if (result.stop) return result.offer ?? null;
    }
    await db.q('UPDATE dispatch_jobs SET run_at=$2 WHERE order_id=$1', [orderId, later(2000)]);
    return null;
  }

  // The queue: claim due jobs with a short lease. SKIP LOCKED lets many workers run;
  // a crashed worker's job simply becomes due again.
  async function tick(batch = 20) {
    const jobs = await db.q(
      `UPDATE dispatch_jobs SET run_at = now() + interval '10 seconds' WHERE order_id IN (
         SELECT order_id FROM dispatch_jobs WHERE run_at <= now() ORDER BY queued_at LIMIT $1 FOR UPDATE SKIP LOCKED)
       RETURNING order_id`, [batch]);
    const results = await Promise.allSettled(jobs.map((j) => processOrder(j.order_id)));
    results.filter((r) => r.status === 'rejected').forEach((r) => log.error(r.reason));
    return jobs.length;
  }

  async function respond(riderId, offerId, accept) {
    const [found] = await db.q('SELECT order_id FROM offers WHERE id=$1 AND rider_id=$2', [offerId, riderId]);
    if (!found) fail(404, 'NOT_FOUND', 'Offer not found');
    const out = await db.tx(async (c) => {
      const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [found.order_id]);
      const { rows: [f] } = await c.query(
        'SELECT *, expires_at <= clock_timestamp() AS expired FROM offers WHERE id=$1 FOR UPDATE', [offerId]);
      if (accept && f.status === 'ACCEPTED' && o.rider_id === riderId) return { order: o, changed: false };
      if (f.status !== 'PENDING' || f.expired) fail(409, 'OFFER_EXPIRED', 'Offer is no longer available');
      if (!accept) {
        await c.query(`UPDATE offers SET status='REJECTED' WHERE id=$1`, [offerId]);
        await release(c, riderId);
        await schedule(c, o.id, new Date(0));
        return { order: o, changed: false };
      }
      if (o.status !== 'READY' || o.rider_id) fail(409, 'OFFER_EXPIRED', 'Order is no longer available');
      await c.query(`UPDATE offers SET status='ACCEPTED' WHERE id=$1`, [offerId]);
      const { rows: [updated] } = await c.query('UPDATE orders SET rider_id=$2, assigned_at=now() WHERE id=$1 RETURNING *', [o.id, riderId]);
      await c.query('DELETE FROM dispatch_jobs WHERE order_id=$1', [o.id]);
      return { order: updated, changed: true };
    });
    if (out.changed) await orders.notify(out.order.id);
    return out.order;
  }

  const pendingOffers = (riderId) => db.q(
    `SELECT id AS offer_id, order_id, expires_at FROM offers WHERE rider_id=$1 AND status='PENDING' AND expires_at > clock_timestamp() ORDER BY created_at`,
    [riderId]);

  function start(intervalMs = 200) {
    let stopped = false, timer, running;
    const loop = async () => {
      try { await (running = tick()); } catch (e) { log.error(e); }
      if (!stopped) timer = setTimeout(loop, intervalMs);
    };
    loop();
    return async () => { stopped = true; clearTimeout(timer); await running?.catch(() => {}); };
  }

  return { tick, processOrder, start, pendingOffers, surgeState,
    accept: (r, f) => respond(r, f, true), reject: (r, f) => respond(r, f, false) };
}
