'use strict';

const crypto = require('node:crypto');
const config = require('../config');
const { allocate } = require('../allocator');
const inventoryQueries = require('../db/queries/inventory');
const reservationQueries = require('../db/queries/reservations');
const { outOfStockError } = require('../errors');
const { runSingleTxIdempotent } = require('./idempotencyService');

async function reserveWithReplan(conn, { lat, lng, lines, status = 'ACTIVE', ttlSeconds }) {
  const skus = lines.map((l) => l.sku);
  const maxAttempts = config.saga.maxReserveRetries;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    const stock = await inventoryQueries.getCandidateStock(conn, skus);
    const plan = allocate({
      lines,
      lat,
      lng,
      stock,
      budgetMs: config.saga.allocatorBudgetMs,
    });

    if (!plan) {
      throw outOfStockError('Insufficient sellable stock');
    }

    await conn.query('SAVEPOINT before_reserve');
    let contested = false;

    for (const shipment of plan.shipments) {
      const affected = await inventoryQueries.reserveLine(conn, shipment);
      if (affected === 0) {
        contested = true;
        break;
      }
    }

    if (contested) {
      await conn.query('ROLLBACK TO SAVEPOINT before_reserve');
      continue;
    }

    const reservationId = crypto.randomUUID();
    await reservationQueries.insertReservation(conn, {
      id: reservationId,
      status,
      lat,
      lng,
      ttlSeconds,
    });
    await reservationQueries.insertReservationLines(conn, reservationId, plan.shipments);

    const saved = await reservationQueries.getReservationById(conn, reservationId);
    return {
      reservationId,
      status: saved.status,
      expiresAt: saved.expires_at,
      lines: plan.shipments,
    };
  }

  throw outOfStockError('Insufficient sellable stock after concurrent contention');
}

async function createReservation({ key, requestHash, lat, lng, lines }) {
  return runSingleTxIdempotent({
    scope: 'POST:/reservations',
    key,
    requestHash,
    handler: async (conn) => {
      const result = await reserveWithReplan(conn, {
        lat,
        lng,
        lines,
        status: 'ACTIVE',
        ttlSeconds: config.reservationTtlSec,
      });
      return { statusCode: 201, body: result };
    },
  });
}

module.exports = {
  reserveWithReplan,
  createReservation,
};
