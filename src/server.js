import { buildApp } from './app.js';

const app = await buildApp({}, { logger: true });
await app.listen({ port: app.deps.cfg.port, host: '0.0.0.0' });
for (const sig of ['SIGINT', 'SIGTERM']) process.once(sig, () => app.close().then(() => process.exit(0)));
