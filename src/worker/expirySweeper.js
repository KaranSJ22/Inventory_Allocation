'use strict';

const config = require('../config');
const { withTransaction } = require('../db/transaction');
const inventoryQueries = require('../db/queries/inventory');
const reservationQueries = require('../db/queries/reservations');
const logger = require('../utils/logger');

const BATCH_SIZE = 50;

async function sweepExpiredBatch() {
  return withTransaction(async (conn) => {
    const ids = await reservationQueries.claimExpiredReservations(conn, BATCH_SIZE);
    if (ids.length === 0) return 0;

    const lines = await reservationQueries.getLinesForReservations(conn, ids);
    const aggregated = new Map();

    for (const line of lines) {
      const mapKey = `${line.nodeId}:${line.sku}`;
      const existing = aggregated.get(mapKey);
      if (existing) {
        existing.qty += line.qty;
      } else {
        aggregated.set(mapKey, { nodeId: line.nodeId, sku: line.sku, qty: line.qty });
      }
    }

    const sortedLines = Array.from(aggregated.values()).sort(
      (a, b) => a.nodeId - b.nodeId || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0)
    );

    for (const line of sortedLines) {
      const affected = await inventoryQueries.releaseLine(conn, line);
      if (affected === 0) {
        throw new Error(
          `Invariant error releasing expired stock for node=${line.nodeId} sku=${line.sku} qty=${line.qty}`
        );
      }
    }

    await reservationQueries.markBatchExpired(conn, ids);
    return ids.length;
  });
}

async function runExpirySweepOnce() {
  let total = 0;
  while (true) {
    const count = await sweepExpiredBatch();
    total += count;
    if (count < BATCH_SIZE) break;
  }
  return total;
}

function startExpirySweeper() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const expired = await runExpirySweepOnce();
      if (expired > 0) {
        logger.info({ expired }, 'Expired reservations swept');
      }
    } catch (err) {
      logger.error({ err }, 'Expiry sweeper failed');
    } finally {
      running = false;
    }
  }, config.worker.expiryIntervalMs);

  timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  startExpirySweeper,
};
