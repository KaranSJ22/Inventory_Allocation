'use strict';

const config = require('../config');
const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const orderQueries = require('../db/queries/orders');
const saga = require('../saga/checkoutSaga');
const logger = require('../utils/logger');

const CLAIM_LIMIT = 25;

async function processClaimedOrder(order) {
  const { id: orderId, reservationId, state, version, amountMinor, attempts } = order;

  if (state === 'PAYMENT_PENDING' || state === 'PAYMENT_UNKNOWN') {
    await saga.resolveUnknownPayment({
      orderId,
      reservationId,
      fromState: state,
      version,
      amountMinor,
      attempts,
    });
    return;
  }

  if (state === 'PAID') {
    await saga.confirmPaidOrder({
      orderId,
      reservationId,
      version,
      amountMinor,
    });
    return;
  }

  if (state === 'REFUND_PENDING') {
    await saga.refundAndFailOrder({
      orderId,
      reservationId,
      version,
      amountMinor,
      attempts,
    });
  }
}

async function processBatchWithLeaseRenewal(claimed) {
  const active = new Map(claimed.map((o) => [o.id, o]));
  const renewEveryMs = Math.max(400, Math.floor(config.saga.leaseSeconds * 400));

  const heartbeat = setInterval(async () => {
    for (const order of active.values()) {
      try {
        await orderQueries.extendLease(pool, {
          id: order.id,
          version: order.version,
          leaseSeconds: config.saga.leaseSeconds,
        });
      } catch (err) {
        logger.warn({ err, orderId: order.id }, 'Failed extending lease during recovery batch');
      }
    }
  }, renewEveryMs);
  heartbeat.unref();

  try {
    await Promise.all(
      claimed.map(async (order) => {
        try {
          await processClaimedOrder(order);
        } catch (err) {
          logger.error({ err, orderId: order.id, state: order.state }, 'Failed recovering order');
        } finally {
          active.delete(order.id);
        }
      })
    );
  } finally {
    clearInterval(heartbeat);
  }
}

async function runRecoverySweepOnce() {
  let total = 0;

  while (true) {
    const claimed = await withTransaction((conn) =>
      orderQueries.claimDueOrders(conn, CLAIM_LIMIT, config.saga.leaseSeconds)
    );
    if (claimed.length === 0) break;

    await processBatchWithLeaseRenewal(claimed);
    total += claimed.length;
    if (claimed.length < CLAIM_LIMIT) break;
  }

  return total;
}

function startRecoveryWorker() {
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      const count = await runRecoverySweepOnce();
      if (count > 0) {
        logger.info({ recovered: count }, 'Recovery worker processed due orders');
      }
    } catch (err) {
      logger.error({ err }, 'Recovery worker tick failed');
    } finally {
      running = false;
    }
  }, config.worker.recoveryIntervalMs);

  timer.unref();
  return () => clearInterval(timer);
}

module.exports = {
  runRecoverySweepOnce,
  startRecoveryWorker,
};
