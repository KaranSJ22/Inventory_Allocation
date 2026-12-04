'use strict';

const os = require('node:os');

function intEnv(name, fallback, min = 1) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const val = Number(raw);
  if (!Number.isInteger(val) || val < min) {
    throw new Error(`Invalid integer env ${name}=${raw}`);
  }
  return val;
}

function boolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new Error(`Invalid boolean env ${name}=${raw}`);
}

const config = {
  port: intEnv('PORT', 3000),
  replicaId: process.env.REPLICA_ID || process.env.HOSTNAME || os.hostname(),
  logLevel: process.env.LOG_LEVEL || 'info',
  db: {
    host: process.env.DB_HOST || '127.0.0.1',
    port: intEnv('DB_PORT', 3306),
    user: process.env.DB_USER || 'root',
    password: process.env.DB_PASSWORD || 'root',
    database: process.env.DB_NAME || 'inventory',
    connectionLimit: intEnv('DB_POOL_SIZE', 25),
  },
  reservationTtlSec: intEnv('RESERVATION_TTL_SECONDS', 300),
  enableTestHooks: boolEnv('ENABLE_TEST_HOOKS', false),
  payment: {
    baseUrl: process.env.PAYMENT_URL || 'http://127.0.0.1:4000',
    timeoutMs: intEnv('PAYMENT_TIMEOUT_MS', 2000, 50),
  },
  saga: {
    leaseSeconds: intEnv('SAGA_LEASE_SECONDS', 10),
    unknownRetryDelaySec: intEnv('UNKNOWN_RETRY_DELAY_SECONDS', 2),
    maxBackoffSec: intEnv('MAX_BACKOFF_SECONDS', 60),
    idempotencyPollMs: intEnv('IDEM_POLL_MS', 40, 10),
    idempotencyWaitMs: intEnv('IDEM_WAIT_MS', 30000, 100),
    allocatorBudgetMs: intEnv('ALLOCATOR_BUDGET_MS', 50, 1),
    maxReserveRetries: intEnv('MAX_RESERVE_RETRIES', 3, 1),
  },
  worker: {
    enabled: boolEnv('WORKER_ENABLED', true),
    expiryIntervalMs: intEnv('EXPIRY_INTERVAL_MS', 1000, 50),
    recoveryIntervalMs: intEnv('RECOVERY_INTERVAL_MS', 1000, 50),
  },
};

module.exports = config;
