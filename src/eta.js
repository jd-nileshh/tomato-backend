import { km, pickupOf, dropOf, planRoute } from './geo.js';

export function createEta({ orders, locations, cfg }) {
  const travel = (a, b) => ((km(a, b) * 1.3) / cfg.speedKmh) * 3600; // 1.3 = road detour factor

  function seconds(order, rider, held) {
    if (['DELIVERED', 'CANCELLED'].includes(order.status)) return null;
    const cooking = ['READY', 'PICKED_UP'].includes(order.status) ? 0
      : Math.max(60, cfg.prepMinutes * 60 - (Date.now() - (order.accepted_at ?? order.created_at)) / 1000);
    if (!order.rider_id || !rider) {
      const waitForRider = order.rider_id ? 0 : 180;
      return Math.round(cooking + waitForRider + travel(pickupOf(order), dropOf(order)));
    }
    let t = 0, pos = rider;
    for (const stop of planRoute(rider, held)) { // includes earlier stops of a batched trip
      t += travel(pos, stop) + (stop.type === 'pickup' ? 60 : 0);
      pos = stop;
      if (stop.order_id === order.id && stop.type === 'drop') break;
    }
    return Math.round(t);
  }

  // Everything a tracking client needs; `held` is cached by streams between status changes.
  async function context(order) {
    const active = order.rider_id && ['READY', 'PICKED_UP'].includes(order.status);
    return {
      rider: active ? await locations.get(order.rider_id) : null,
      held: active ? await orders.activeForRider(order.rider_id) : [],
    };
  }
  return { seconds, context };
}
