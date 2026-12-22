import { buildApp } from './app.js';
import { loadConfig } from './config.js';

const cfg = loadConfig({ logger: { level: process.env.LOG_LEVEL ?? 'info' } });
if (cfg.jwtSecret === 'dev-only-secret-change-me') console.warn('WARNING: JWT_SECRET not set; using an insecure development secret');
const app = buildApp({ logger: cfg.logger });
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => app.close().then(() => process.exit(0)));
await app.listen({ port: cfg.port, host: cfg.host });
