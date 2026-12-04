'use strict';

const config = require('../config');
const pool = require('../db/pool');
const { withTransaction } = require('../db/transaction');
const idempotencyQueries = require('../db/queries/idempotency');
const { AppError, idempotencyConflictError, idempotencyInProgressError } = require('../errors');
const sleep = require('../utils/sleep');

function serializeAppError(err) {
  return JSON.stringify({
    error: {
      code: err.code,
      message: err.message,
      ...(err.details ? { details: err.details } : {}),
    },
  });
}

async function waitForIdempotentResult({ scope, key, requestHash }) {
  const deadline = Date.now() + config.saga.idempotencyWaitMs;

  while (true) {
    const row = await idempotencyQueries.findKey(pool, { scope, key });
    if (row) {
      if (row.request_hash !== requestHash) {
        throw idempotencyConflictError();
      }
      if (row.status === 'DONE') {
        return {
          statusCode: Number(row.response_code),
          rawBody: row.response_body,
        };
      }
    }
    if (Date.now() >= deadline) {
      throw idempotencyInProgressError();
    }
    await sleep(config.saga.idempotencyPollMs);
  }
}

async function runSingleTxIdempotent({ scope, key, requestHash, handler }) {
  const txResult = await withTransaction(async (conn) => {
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
      const { statusCode, body } = await handler(conn);
      const rawBody = JSON.stringify(body);
      await idempotencyQueries.markDone(conn, {
        scope,
        key,
        responseCode: statusCode,
        responseBody: rawBody,
      });
      return { replay: false, statusCode, rawBody };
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
        return { replay: false, statusCode: err.statusCode, rawBody };
      }
      throw err;
    }
  });

  if (txResult.replay) {
    return waitForIdempotentResult({ scope, key, requestHash });
  }
  return { statusCode: txResult.statusCode, rawBody: txResult.rawBody };
}

module.exports = {
  serializeAppError,
  waitForIdempotentResult,
  runSingleTxIdempotent,
};
