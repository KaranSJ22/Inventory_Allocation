'use strict';

const config = require('../config');
const { withTransaction } = require('../db/transaction');
const inventoryQueries = require('../db/queries/inventory');
const reservationQueries = require('../db/queries/reservations');
const orderQueries = require('../db/queries/orders');
const idempotencyQueries = require('../db/queries/idempotency');
const paymentClient = require('../services/paymentClient');

class AllocationFailedError extends Error {
  constructor(message) {
    super(message);
    this.name = 'AllocationFailedError';
  }
}

function backoffSeconds(attempts) {
  return Math.min(config.saga.maxBackoffSec, 2 ** Math.min(attempts, 6));
}

async function storeOrLoadResponse(conn, { orderId, statusCode, body }) {
  const rawBody = JSON.stringify(body);
  const updated = await idempotencyQueries.markDoneByOrderId(conn, {
    orderId,
    responseCode: statusCode,
    responseBody: rawBody,
  });
  if (updated > 0) {
    return { lostLease: false, statusCode, rawBody };
  }
  const existing = await idempotencyQueries.findByOrderId(conn, orderId);
  if (existing && existing.status === 'DONE') {
    return {
      lostLease: false,
      statusCode: Number(existing.response_code),
      rawBody: existing.response_body,
    };
  }
  return { lostLease: false, statusCode, rawBody };
}

async function releaseReservationStockInTx(conn, reservationId) {
  const lines = await reservationQueries.getReservationLines(conn, reservationId);
  for (const line of lines) {
    const affected = await inventoryQueries.releaseLine(conn, line);
    if (affected === 0) {
      throw new Error(
        `Failed releasing reserved stock for node=${line.nodeId} sku=${line.sku} qty=${line.qty}`
      );
    }
  }
  await reservationQueries.markStatus(conn, reservationId, 'IN_CHECKOUT', 'RELEASED');
}

async function refundAndFailOrder({ orderId, reservationId, version, amountMinor, attempts = 0 }) {
  const res = await paymentClient.refund(orderId);

  if (res.outcome === 'REFUNDED' || res.outcome === 'NOT_FOUND') {
    return withTransaction(async (conn) => {
      const updated = await orderQueries.updateOrderStateFenced(conn, {
        id: orderId,
        fromState: 'REFUND_PENDING',
        toState: 'FAILED',
        version,
        releaseLease: true,
      });
      if (updated === 0) return { lostLease: true };

      await releaseReservationStockInTx(conn, reservationId);
      await orderQueries.insertOrderEvent(conn, {
        orderId,
        fromState: 'REFUND_PENDING',
        toState: 'FAILED',
        detail: `Refunded (${res.outcome})`,
      });

      return storeOrLoadResponse(conn, {
        orderId,
        statusCode: 409,
        body: {
          orderId,
          reservationId,
          state: 'FAILED',
          amountMinor,
          error: {
            code: 'ALLOCATION_FAILED',
            message: 'Order failed after payment and was refunded',
          },
        },
      });
    });
  }

  return withTransaction(async (conn) => {
    const updated = await orderQueries.rescheduleOrder(conn, {
      id: orderId,
      state: 'REFUND_PENDING',
      version,
      delaySec: backoffSeconds(attempts),
    });
    if (updated === 0) return { lostLease: true };

    return storeOrLoadResponse(conn, {
      orderId,
      statusCode: 202,
      body: {
        orderId,
        reservationId,
        state: 'REFUND_PENDING',
        amountMinor,
      },
    });
  });
}

async function confirmPaidOrder({
  orderId,
  reservationId,
  version,
  amountMinor,
  forceAllocFail = false,
}) {
  try {
    return await withTransaction(async (conn) => {
      const updated = await orderQueries.updateOrderStateFenced(conn, {
        id: orderId,
        fromState: 'PAID',
        toState: 'CONFIRMED',
        version,
        releaseLease: true,
      });
      if (updated === 0) return { lostLease: true };

      if (forceAllocFail) {
        throw new AllocationFailedError('Forced allocation failure');
      }

      const lines = await reservationQueries.getReservationLines(conn, reservationId);
      if (lines.length === 0) {
        throw new AllocationFailedError('Reservation has no lines to allocate');
      }

      for (const line of lines) {
        const affected = await inventoryQueries.consumeLine(conn, line);
        if (affected === 0) {
          throw new AllocationFailedError(
            `Insufficient reserved stock for node=${line.nodeId} sku=${line.sku}`
          );
        }
      }

      await orderQueries.insertShipments(conn, orderId, lines);
      const consumed = await reservationQueries.markStatus(
        conn,
        reservationId,
        'IN_CHECKOUT',
        'CONSUMED'
      );
      if (consumed === 0) {
        throw new AllocationFailedError('Reservation not in IN_CHECKOUT state');
      }

      await orderQueries.insertOrderEvent(conn, {
        orderId,
        fromState: 'PAID',
        toState: 'CONFIRMED',
        detail: `${lines.length} shipment line(s) written`,
      });

      return storeOrLoadResponse(conn, {
        orderId,
        statusCode: 201,
        body: {
          orderId,
          reservationId,
          state: 'CONFIRMED',
          amountMinor,
          shipments: lines,
        },
      });
    });
  } catch (err) {
    if (!(err instanceof AllocationFailedError)) throw err;

    const moved = await withTransaction(async (conn) => {
      const updated = await orderQueries.updateOrderStateFenced(conn, {
        id: orderId,
        fromState: 'PAID',
        toState: 'REFUND_PENDING',
        version,
      });
      if (updated === 0) return false;
      await orderQueries.insertOrderEvent(conn, {
        orderId,
        fromState: 'PAID',
        toState: 'REFUND_PENDING',
        detail: err.message,
      });
      return true;
    });

    if (!moved) return { lostLease: true };
    return refundAndFailOrder({
      orderId,
      reservationId,
      version: version + 1,
      amountMinor,
    });
  }
}

async function transitionToPaidAndConfirm({
  orderId,
  reservationId,
  fromState,
  version,
  amountMinor,
  forceAllocFail = false,
}) {
  const moved = await withTransaction(async (conn) => {
    const updated = await orderQueries.updateOrderStateFenced(conn, {
      id: orderId,
      fromState,
      toState: 'PAID',
      version,
    });
    if (updated === 0) return false;
    await orderQueries.insertOrderEvent(conn, {
      orderId,
      fromState,
      toState: 'PAID',
      detail: 'Payment charged',
    });
    return true;
  });

  if (!moved) return { lostLease: true };

  return confirmPaidOrder({
    orderId,
    reservationId,
    version: version + 1,
    amountMinor,
    forceAllocFail,
  });
}

async function releaseAndFinishOrder({
  orderId,
  reservationId,
  fromState,
  toState,
  version,
  amountMinor,
  responseCode,
  errorCode,
  errorMessage,
  detail,
}) {
  return withTransaction(async (conn) => {
    const updated = await orderQueries.updateOrderStateFenced(conn, {
      id: orderId,
      fromState,
      toState,
      version,
      releaseLease: true,
    });
    if (updated === 0) return { lostLease: true };

    await releaseReservationStockInTx(conn, reservationId);
    await orderQueries.insertOrderEvent(conn, {
      orderId,
      fromState,
      toState,
      detail,
    });

    return storeOrLoadResponse(conn, {
      orderId,
      statusCode: responseCode,
      body: {
        orderId,
        reservationId,
        state: toState,
        amountMinor,
        error: { code: errorCode, message: errorMessage },
      },
    });
  });
}

async function markPaymentUnknown({ orderId, reservationId, version, amountMinor }) {
  return withTransaction(async (conn) => {
    const updated = await orderQueries.updateOrderStateFenced(conn, {
      id: orderId,
      fromState: 'PAYMENT_PENDING',
      toState: 'PAYMENT_UNKNOWN',
      version,
      nextRunDelaySec: config.saga.unknownRetryDelaySec,
      releaseLease: true,
    });
    if (updated === 0) return { lostLease: true };

    await orderQueries.insertOrderEvent(conn, {
      orderId,
      fromState: 'PAYMENT_PENDING',
      toState: 'PAYMENT_UNKNOWN',
      detail: 'Payment provider timeout or unknown error',
    });

    return storeOrLoadResponse(conn, {
      orderId,
      statusCode: 202,
      body: {
        orderId,
        reservationId,
        state: 'PAYMENT_UNKNOWN',
        amountMinor,
      },
    });
  });
}

async function deferUnknownOnProviderDown({
  orderId,
  reservationId,
  fromState,
  version,
  amountMinor,
  attempts,
}) {
  return withTransaction(async (conn) => {
    let updated;
    if (fromState === 'PAYMENT_PENDING') {
      updated = await orderQueries.updateOrderStateFenced(conn, {
        id: orderId,
        fromState: 'PAYMENT_PENDING',
        toState: 'PAYMENT_UNKNOWN',
        version,
        nextRunDelaySec: backoffSeconds(attempts),
        releaseLease: true,
      });
      if (updated > 0) {
        await orderQueries.insertOrderEvent(conn, {
          orderId,
          fromState: 'PAYMENT_PENDING',
          toState: 'PAYMENT_UNKNOWN',
          detail: 'Provider unavailable during recovery',
        });
      }
    } else {
      updated = await orderQueries.rescheduleOrder(conn, {
        id: orderId,
        state: fromState,
        version,
        delaySec: backoffSeconds(attempts),
      });
    }

    if (updated === 0) return { lostLease: true };

    return storeOrLoadResponse(conn, {
      orderId,
      statusCode: 202,
      body: {
        orderId,
        reservationId,
        state: 'PAYMENT_UNKNOWN',
        amountMinor,
      },
    });
  });
}

async function resolveUnknownPayment({ orderId, reservationId, fromState, version, amountMinor, attempts }) {
  const queried = await paymentClient.query(orderId);

  if (queried.outcome === 'CHARGED') {
    return transitionToPaidAndConfirm({
      orderId,
      reservationId,
      fromState,
      version,
      amountMinor,
    });
  }

  if (queried.outcome === 'DECLINED') {
    return releaseAndFinishOrder({
      orderId,
      reservationId,
      fromState,
      toState: fromState === 'PAYMENT_PENDING' ? 'PAYMENT_DECLINED' : 'PAYMENT_FAILED',
      version,
      amountMinor,
      responseCode: 402,
      errorCode: 'PAYMENT_DECLINED',
      errorMessage: 'Payment was declined by provider',
      detail: 'Provider reported payment declined',
    });
  }

  if (queried.outcome !== 'NOT_FOUND' && queried.outcome !== 'VOIDED') {
    return deferUnknownOnProviderDown({
      orderId,
      reservationId,
      fromState,
      version,
      amountMinor,
      attempts,
    });
  }

  // NOT_FOUND or VOIDED: void first so any late-arriving charge is rejected before releasing stock.
  const voided = await paymentClient.voidPayment(orderId);
  if (voided.outcome === 'CHARGED') {
    return transitionToPaidAndConfirm({
      orderId,
      reservationId,
      fromState,
      version,
      amountMinor,
    });
  }

  if (voided.outcome !== 'VOIDED') {
    return deferUnknownOnProviderDown({
      orderId,
      reservationId,
      fromState,
      version,
      amountMinor,
      attempts,
    });
  }

  // If still in PAYMENT_PENDING (crashed before saving UNKNOWN), move through PAYMENT_UNKNOWN first.
  let currentFrom = fromState;
  let currentVersion = version;
  if (fromState === 'PAYMENT_PENDING') {
    const moved = await withTransaction(async (conn) => {
      const updated = await orderQueries.updateOrderStateFenced(conn, {
        id: orderId,
        fromState: 'PAYMENT_PENDING',
        toState: 'PAYMENT_UNKNOWN',
        version,
      });
      if (updated === 0) return false;
      await orderQueries.insertOrderEvent(conn, {
        orderId,
        fromState: 'PAYMENT_PENDING',
        toState: 'PAYMENT_UNKNOWN',
        detail: 'Recovered pending order with no charge',
      });
      return true;
    });
    if (!moved) return { lostLease: true };
    currentFrom = 'PAYMENT_UNKNOWN';
    currentVersion += 1;
  }

  return releaseAndFinishOrder({
    orderId,
    reservationId,
    fromState: currentFrom,
    toState: 'PAYMENT_FAILED',
    version: currentVersion,
    amountMinor,
    responseCode: 402,
    errorCode: 'PAYMENT_FAILED',
    errorMessage: 'Payment failed and was voided',
    detail: `Voided at provider (${voided.outcome})`,
  });
}

module.exports = {
  confirmPaidOrder,
  refundAndFailOrder,
  transitionToPaidAndConfirm,
  releaseAndFinishOrder,
  markPaymentUnknown,
  resolveUnknownPayment,
};
