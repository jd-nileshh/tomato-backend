import { serialize } from './orders.js';

const DONE = ['DELIVERED', 'CANCELLED'];

export function createTracking({ db, bus, eta }) {
  const open = new Set();

  async function stream(reply, orderId) {
    reply.hijack();
    const res = reply.raw;
    res.writeHead(200, {
      'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive',
      'x-accel-buffering': 'no', 'access-control-allow-origin': '*',
    });
    let order, ctx, offOrder, offRider, riderId, closed = false;
    let queue = Promise.resolve();
    const run = (fn) => (queue = queue.then(() => closed || fn()).catch((e) => console.error('sse', e.message)));
    const send = (event, data) => !closed && res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const close = () => {
      if (closed) return;
      closed = true;
      clearInterval(beat); offOrder?.(); offRider?.(); open.delete(close);
      res.end();
    };
    const view = () => ({ order: serialize(order), rider: ctx.rider, eta_seconds: eta.seconds(order, ctx.rider, ctx.held) });

    const refresh = async (event) => {
      [order] = await db.q('SELECT * FROM orders WHERE id=$1', [orderId]);
      if (order.rider_id && order.rider_id !== riderId) {
        offRider?.();
        riderId = order.rider_id;
        offRider = await bus.subscribe(`rider:${riderId}`, (p) => run(() => {
          if (DONE.includes(order.status)) return;
          ctx.rider = p;
          send('location', { order_id: orderId, ...p, eta_seconds: eta.seconds(order, p, ctx.held) });
        }));
      }
      ctx = await eta.context(order);
      send(event, view());
      if (DONE.includes(order.status)) close();
    };

    const beat = setInterval(() => run(async () => {
      ctx = await eta.context(order);
      send('eta', { order_id: orderId, rider: ctx.rider, rider_online: !!ctx.rider, eta_seconds: eta.seconds(order, ctx.rider, ctx.held) });
    }), 15000);
    open.add(close);
    res.on('close', close);
    // Subscribe before the first read so no change can slip between them.
    offOrder = await bus.subscribe(`order:${orderId}`, () => run(() => refresh('status')));
    if (closed) return offOrder();
    await run(() => refresh('snapshot'));
  }

  return { stream, closeAll: () => [...open].forEach((c) => c()) };
}
