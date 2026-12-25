const num = (k, d) => Number(process.env[k] ?? d);
export function loadConfig(overrides = {}) {
  const c = {
    port: num('PORT', 3000),
    databaseUrl: process.env.DATABASE_URL ?? 'postgres://tomato:tomato@localhost:5432/tomato',
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    jwtSecret: process.env.JWT_SECRET ?? (process.env.NODE_ENV === 'production' ? null : 'dev-secret'),
    webhookSecret: process.env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    evalHooks: process.env.EVAL_HOOKS === 'true',
    role: process.env.ROLE ?? 'all', // all | api | worker
    offerTimeoutSec: num('OFFER_TIMEOUT_SECONDS', 30),
    offlineAfterSec: num('OFFLINE_AFTER_SECONDS', 60),
    radiusKm: num('DISPATCH_RADIUS_KM', 5),
    batchBonusKm: num('BATCH_BONUS_KM', 1.5),
    speedKmh: num('RIDER_SPEED_KMH', 20),
    prepMinutes: num('PREP_MINUTES', 15),
    rateLimit: num('RATE_LIMIT_PER_MIN', 3000),
    authRateLimit: num('AUTH_RATE_LIMIT_PER_MIN', 30),
    anthropicUrl: process.env.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
    anthropicKey: process.env.ANTHROPIC_API_KEY,
    supportModel: process.env.SUPPORT_MODEL ?? 'claude-haiku-5-5',
    adminEmail: process.env.ADMIN_EMAIL,
    adminPassword: process.env.ADMIN_PASSWORD,
    ...overrides,
  };
  if (!c.jwtSecret) throw new Error('JWT_SECRET is required in production');
  return c;
}
