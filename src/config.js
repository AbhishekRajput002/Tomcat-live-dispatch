const env = process.env;
const num = (k, d) => (env[k] !== undefined && env[k] !== '' ? Number(env[k]) : d);
const bool = (k, d) => (env[k] !== undefined ? ['1', 'true', 'yes'].includes(env[k].toLowerCase()) : d);

/** All tunables in one place. Tests override via loadConfig({...}). */
export function loadConfig(overrides = {}) {
  return {
    port: num('PORT', 3000),
    host: env.HOST ?? '0.0.0.0',
    dbPath: env.DB_PATH ?? './data/tomato.db',
    jwtSecret: env.JWT_SECRET ?? 'dev-only-secret-change-me',
    jwtTtlSec: num('JWT_TTL_SEC', 7 * 24 * 3600),
    adminEmail: env.ADMIN_EMAIL,
    adminPassword: env.ADMIN_PASSWORD,
    // Test hooks (/api/eval/*). Off unless explicitly enabled.
    evalEnabled: bool('EVAL_ENABLED', false),
    // Payments
    webhookSecret: env.WEBHOOK_SECRET ?? 'whsec_aiopen_r2_test',
    webhookToleranceSec: num('WEBHOOK_TOLERANCE_SEC', 300),
    strictPaymentAmount: bool('STRICT_PAYMENT_AMOUNT', true),
    autoAcceptOnPayment: bool('AUTO_ACCEPT_ON_PAYMENT', true),
    // Dispatch
    offerTtlMs: num('OFFER_TTL_MS', 30_000),
    dispatchRadiusM: num('DISPATCH_RADIUS_M', 5_000),
    dispatchRetryMs: num('DISPATCH_RETRY_MS', 1_000),
    offerRetryCooldownMs: num('OFFER_RETRY_COOLDOWN_MS', 60_000),
    workerIntervalMs: num('WORKER_INTERVAL_MS', 100),
    sweepMs: num('SWEEP_MS', 500),
    // Locations
    offlineAfterMs: num('RIDER_OFFLINE_AFTER_MS', 60_000),
    locationFlushMs: num('LOCATION_FLUSH_MS', 2_000),
    // Rate limiting (per principal per minute; 0 disables)
    rateLimitPerMin: num('RATE_LIMIT_PER_MIN', 1200),
    // AI support (optional LLM; deterministic tool-based answers otherwise)
    anthropicKey: env.ANTHROPIC_API_KEY,
    supportModel: env.SUPPORT_MODEL ?? 'claude-haiku-5-5',
    llmFetch: undefined,
    // Delay classification thresholds (ms)
    delay: {
      paymentWaitMs: 2 * 60_000,
      prepSlowMs: 25 * 60_000,
      dispatchSlowMs: 2 * 60_000,
      pickupSlowMs: 12 * 60_000,
      transitSlowMs: 40 * 60_000,
    },
    startBackground: true,
    ...overrides,
  };
}
