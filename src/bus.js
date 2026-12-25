import Redis from 'ioredis';

export function createRedis(url) {
  const redis = new Redis(url);
  const sub = new Redis(url);
  const channels = new Map(); // channel -> Set of handlers (one Redis subscription per channel)
  sub.on('message', (ch, msg) => channels.get(ch)?.forEach((fn) => fn(JSON.parse(msg))));
  return {
    redis,
    publish: (ch, data) => redis.publish(ch, JSON.stringify(data)),
    async subscribe(ch, fn) {
      if (!channels.has(ch)) channels.set(ch, new Set());
      channels.get(ch).add(fn);
      await sub.subscribe(ch);
      return () => {
        const set = channels.get(ch);
        set?.delete(fn);
        if (set && !set.size) { channels.delete(ch); sub.unsubscribe(ch).catch(() => {}); }
      };
    },
    close: () => { sub.disconnect(); redis.disconnect(); },
  };
}
