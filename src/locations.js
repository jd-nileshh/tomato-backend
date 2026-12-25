const GEO = 'riders:geo';   // geohash-sorted set: rider -> position
const SEEN = 'riders:seen'; // sorted set: rider -> last ping (ms)

export function createLocations({ redis }, cfg) {
  const cutoff = () => Date.now() - cfg.offlineAfterSec * 1000;
  return {
    // One pipelined round trip per ping, no SQL. PUBLISH feeds any open tracking streams.
    async ping(riderId, lat, lng) {
      const ts = Date.now();
      await redis.pipeline()
        .geoadd(GEO, lng, lat, riderId)
        .zadd(SEEN, ts, riderId)
        .publish(`rider:${riderId}`, JSON.stringify({ lat, lng, ts }))
        .exec();
    },
    async get(riderId) {
      const [[, pos], [, ts]] = await redis.pipeline().geopos(GEO, riderId).zscore(SEEN, riderId).exec();
      if (!pos?.[0] || Number(ts) < cutoff()) return null;
      return { lng: Number(pos[0][0]), lat: Number(pos[0][1]), ts: Number(ts) };
    },
    async nearby({ lat, lng }, radiusKm) {
      const rows = await redis.geosearch(GEO, 'FROMLONLAT', lng, lat, 'BYRADIUS', radiusKm, 'km', 'ASC', 'COUNT', 500, 'WITHDIST', 'WITHCOORD');
      if (!rows.length) return [];
      const seen = await redis.zmscore(SEEN, ...rows.map((r) => r[0]));
      return rows
        .map(([id, dist, [x, y]], i) => ({ id, km: Number(dist), lng: Number(x), lat: Number(y), ts: Number(seen[i]) }))
        .filter((r) => r.ts >= cutoff());
    },
    onlineCount: () => redis.zcount(SEEN, cutoff(), '+inf'),
    // Atomic, so a ping arriving mid-sweep is never removed.
    sweep: () => redis.eval(
      `local ids = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', '(' .. ARGV[1], 'LIMIT', 0, 1000)
       if #ids > 0 then redis.call('ZREM', KEYS[1], unpack(ids)); redis.call('ZREM', KEYS[2], unpack(ids)) end
       return #ids`, 2, SEEN, GEO, cutoff()),
  };
}
