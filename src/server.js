'use strict';

const config = require('./config');
const pool = require('./db/pool');
const logger = require('./utils/logger');
const { createApp } = require('./app');
const { startExpirySweeper } = require('./worker/expirySweeper');
const { startRecoveryWorker } = require('./worker/recoveryWorker');

const app = createApp();
const server = app.listen(config.port, '0.0.0.0', 4096, () => {
  logger.info({ port: config.port, replica: config.replicaId }, 'API server listening');
});
server.keepAliveTimeout = 65000;
server.headersTimeout = 66000;
server.requestTimeout = 120000;

const stopSweeper = config.worker.enabled ? startExpirySweeper() : () => {};
const stopRecovery = config.worker.enabled ? startRecoveryWorker() : () => {};

function shutdown(signal) {
  logger.info({ signal }, 'Shutting down gracefully');
  stopSweeper();
  stopRecovery();
  server.close(async () => {
    try {
      await pool.end();
    } finally {
      process.exit(0);
    }
  });
}

process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
