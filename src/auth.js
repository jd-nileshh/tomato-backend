import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { fail } from './errors.js';

export const hashPassword = (p, salt = randomBytes(16).toString('hex')) => `${salt}:${scryptSync(p, salt, 32).toString('hex')}`;
export const checkPassword = (p, stored) =>
  !!stored && timingSafeEqual(Buffer.from(hashPassword(p, stored.split(':')[0])), Buffer.from(stored));

export function createAuth({ bus, cfg }) {
  const token = (u) => jwt.sign({ sub: u.id, role: u.role }, cfg.jwtSecret, { expiresIn: '24h' });

  async function limit(key, max) {
    const k = `rl:${key}:${Math.floor(Date.now() / 60000)}`;
    const [[, n]] = await bus.redis.multi().incr(k).expire(k, 120).exec();
    if (n > max) fail(429, 'RATE_LIMITED', 'Too many requests, slow down');
  }

  const guard = (...roles) => async (req) => {
    const raw = req.headers.authorization?.replace(/^Bearer /i, '') ?? (req.routeOptions.config.queryToken ? req.query.access_token : null);
    if (!raw) fail(401, 'UNAUTHENTICATED', 'Bearer token required');
    try { req.user = jwt.verify(raw, cfg.jwtSecret, { algorithms: ['HS256'] }); }
    catch { fail(401, 'UNAUTHENTICATED', 'Invalid or expired token'); }
    if (roles.length && !roles.includes(req.user.role)) fail(403, 'FORBIDDEN', `Requires role: ${roles.join(' or ')}`);
    await limit(req.user.sub, cfg.rateLimit);
  };
  return { token, guard, limit };
}
