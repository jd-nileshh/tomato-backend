import { createHmac, timingSafeEqual } from 'node:crypto';
import { fail } from './errors.js';

export const sign = (secret, t, raw) => createHmac('sha256', secret).update(`${t}.${raw}`).digest('hex');

export function verifySignature(secret, header, raw, toleranceSec = 300) {
  const m = /^t=(\d+),v1=([0-9a-f]{64})$/i.exec(header ?? '');
  if (!m) fail(401, 'INVALID_SIGNATURE', 'Missing or malformed X-Signature');
  const [, t, v1] = m;
  if (!timingSafeEqual(Buffer.from(v1.toLowerCase()), Buffer.from(sign(secret, t, raw ?? ''))))
    fail(401, 'INVALID_SIGNATURE', 'Signature mismatch');
  if (Math.abs(Date.now() / 1000 - Number(t)) > toleranceSec)
    fail(401, 'STALE_SIGNATURE', 'Signature timestamp outside the 5 minute window');
}

export function createPayments({ db, orders }) {
  return async function handle(event) {
    if (event.type !== 'payment.succeeded') return { received: true, ignored: true };
    const { order_id, amount } = event.data;
    const out = await db.tx(async (c) => {
      const { rows: [o] } = await c.query('SELECT * FROM orders WHERE id=$1 FOR UPDATE', [order_id]);
      if (!o) fail(404, 'NOT_FOUND', 'Order not found');
      const fresh = await c.query('INSERT INTO payment_events (id,order_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [event.id, order_id]);
      if (!fresh.rowCount) return { received: true, duplicate: true };
      if (Math.round(amount * 100) !== Math.round(Number(o.total) * 100))
        fail(400, 'AMOUNT_MISMATCH', 'Amount does not match the order total'); // rolls back the event id too
      if (o.payment_status !== 'PENDING') return { received: true, duplicate: true };
      await c.query('UPDATE orders SET payment_status=$2 WHERE id=$1', [order_id, o.status === 'CANCELLED' ? 'REFUND_DUE' : 'PAID']);
      return { received: true };
    });
    if (!out.duplicate) await orders.notify(order_id);
    return out;
  };
}
