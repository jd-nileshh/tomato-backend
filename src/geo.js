const rad = (d) => (d * Math.PI) / 180;
export function km(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2 +
    Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lng - a.lng) / 2) ** 2;
  return 12742 * Math.asin(Math.sqrt(h));
}
export const pickupOf = (o) => ({ lat: o.pickup_lat, lng: o.pickup_lng });
export const dropOf = (o) => ({ lat: o.drop_lat, lng: o.drop_lng });

// Shortest stop sequence with every pickup before its drop. Exhaustive: riders carry few orders.
// Above 4 orders it takes the nearest feasible stop each step to stay cheap.
export function planRoute(start, orders) {
  const stops = orders.flatMap((o) => [
    ...(o.status === 'PICKED_UP' ? [] : [{ order_id: o.id, type: 'pickup', ...pickupOf(o) }]),
    { order_id: o.id, type: 'drop', ...dropOf(o) },
  ]);
  const feasible = (s, left) => s.type === 'pickup' || !left.some((x) => x.type === 'pickup' && x.order_id === s.order_id);
  const greedy = orders.length > 4;
  let best = { dist: Infinity, stops: [] };
  const walk = (pos, left, path, dist) => {
    if (dist >= best.dist) return;
    if (!left.length) { best = { dist, stops: path }; return; }
    let next = left.filter((s) => feasible(s, left));
    if (greedy) next = [next.reduce((a, b) => (km(pos, a) <= km(pos, b) ? a : b))];
    for (const s of next) walk(s, left.filter((x) => x !== s), [...path, s], dist + km(pos, s));
  };
  walk(start, stops, [], 0);
  return best.stops;
}
