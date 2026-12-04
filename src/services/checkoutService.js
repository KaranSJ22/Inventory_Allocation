'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const idempotencyQueries = require('../db/queries/idempotency');
const reservationQueries = require('../db/queries/reservations');
const orderQueries = require('../db/queries/orders');
const {
  AppError,
  notFoundError,
  reservationUnavailableError,
} = require('../errors');
const { serializeAppError, waitForIdempotentResult } = require('./idempotencyService');
const { reserveWithReplan } = require('./reservationService');
const paymentClient = require('./paymentClient');
const saga = require('../saga/checkoutSaga');

const UNIT_PRICE_MINOR = 1000;

function computeAmountMinor(lines) {
  let units = 0;
  for (const l of lines) units += l.qty;
  return units * UNIT_PRICE_MINOR;
}

async function checkout({ key, requestHash, input, mockHeaders = {}, forceAllocFail = false }) {
  const scope = 'POST:/checkout';

  const init = await withTransaction(async (conn) => {
    try {
      await idempotencyQueries.insertInProgress(conn, { scope, key, requestHash });
    } catch (err) {
      if (err && err.errno === 1062) {
        return { replay: true };
      }
      throw err;
    }

    await conn.query('SAVEPOINT before_work');
    try {
      let reservationId;
      let lines;

      if (input.mode === 'RESERVATION') {
        reservationId = input.reservationId;
        const affected = await reservationQueries.markInCheckout(conn, reservationId);
        if (affected === 0) {
          const existing = await reservationQueries.getReservationById(conn, reservationId);
          if (!existing) {
            throw notFoundError('Reservation not found', { reservationId });
          }
          throw reservationUnavailableError(
            `Reservation cannot be checked out (status=${existing.status})`,
            { reservationId, status: existing.status }
          );
        }
        lines = await reservationQueries.getReservationLines(conn, reservationId);
      } else {
        const reserved = await reserveWithReplan(conn, {
          lat: input.lat,
          lng: input.lng,
          lines: input.lines,
          status: 'IN_CHECKOUT',
          ttlSeconds: config.reservationTtlSec,
        });
        reservationId = reserved.reservationId;
        lines = reserved.lines;
      }

      const amountMinor = computeAmountMinor(lines);
      const orderId = crypto.randomUUID();

      await orderQueries.insertOrder(conn, {
        id: orderId,
        reservationId,
        state: 'PAYMENT_PENDING',
        amountMinor,
        leaseSeconds: config.saga.leaseSeconds,
      });
      await orderQueries.insertOrderEvent(conn, {
        orderId,
        fromState: null,
        toState: 'PAYMENT_PENDING',
        detail: `Checkout started (${input.mode})`,
      });
      await idempotencyQueries.attachOrder(conn, { scope, key, orderId });

      return { replay: false, orderId, reservationId, amountMinor };
    } catch (err) {
      if (err instanceof AppError) {
        await conn.query('ROLLBACK TO SAVEPOINT before_work');
        const rawBody = serializeAppError(err);
        await idempotencyQueries.markDone(conn, {
          scope,
          key,
          responseCode: err.statusCode,
          responseBody: rawBody,
        });
        return { replay: false, earlyError: true, statusCode: err.statusCode, rawBody };
      }
      throw err;
    }
  });

  if (init.replay) {
    return waitForIdempotentResult({ scope, key, requestHash });
  }
  if (init.earlyError) {
    return { statusCode: init.statusCode, rawBody: init.rawBody };
  }

  const { orderId, reservationId, amountMinor } = init;
  const chargeRes = await paymentClient.charge(orderId, amountMinor, mockHeaders);

  let outcomeResult;
  if (chargeRes.outcome === 'CHARGED') {
    outcomeResult = await saga.transitionToPaidAndConfirm({
      orderId,
      reservationId,
      fromState: 'PAYMENT_PENDING',
      version: 0,
      amountMinor,
      forceAllocFail,
    });
  } else if (chargeRes.outcome === 'DECLINED') {
    outcomeResult = await saga.releaseAndFinishOrder({
      orderId,
      reservationId,
      fromState: 'PAYMENT_PENDING',
      toState: 'PAYMENT_DECLINED',
      version: 0,
      amountMinor,
      responseCode: 402,
      errorCode: 'PAYMENT_DECLINED',
      errorMessage: 'Payment declined',
      detail: 'Payment declined by provider',
    });
  } else if (chargeRes.outcome === 'VOIDED') {
    outcomeResult = await saga.releaseAndFinishOrder({
      orderId,
      reservationId,
      fromState: 'PAYMENT_PENDING',
      toState: 'PAYMENT_FAILED',
      version: 0,
      amountMinor,
      responseCode: 402,
      errorCode: 'PAYMENT_VOIDED',
      errorMessage: 'Payment was already voided',
      detail: 'Provider returned VOIDED',
    });
  } else {
    outcomeResult = await saga.markPaymentUnknown({
      orderId,
      reservationId,
      version: 0,
      amountMinor,
    });
  }

  if (outcomeResult.lostLease) {
    return waitForIdempotentResult({ scope, key, requestHash });
  }

  return {
    statusCode: outcomeResult.statusCode,
    rawBody: outcomeResult.rawBody,
  };
}

async function getOrderDetails(orderId) {
  const order = await orderQueries.getOrderById(pool, orderId);
  if (!order) {
    throw notFoundError('Order not found', { orderId });
  }
  const [shipments, events] = await Promise.all([
    orderQueries.getShipmentsByOrderId(pool, orderId),
    orderQueries.getOrderEvents(pool, orderId),
  ]);
  return {
    orderId: order.id,
    reservationId: order.reservationId,
    state: order.state,
    amountMinor: order.amountMinor,
    version: order.version,
    attempts: order.attempts,
    shipments,
    events,
    createdAt: order.createdAt,
  };
}

module.exports = {
  checkout,
  getOrderDetails,
};
