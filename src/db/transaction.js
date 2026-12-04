'use strict';

const pool = require('./pool');
const sleep = require('../utils/sleep');

const RETRYABLE_ERRNOS = new Set([1213, 1205]);

// Runs fn(conn) under READ COMMITTED and retries only on deadlock (1213) or lock timeout (1205).
async function withTransaction(fn, { maxRetries = 5 } = {}) {
  let attempt = 0;

  while (true) {
    const conn = await pool.getConnection();
    try {
      await conn.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED');
      await conn.beginTransaction();
      const result = await fn(conn);
      await conn.commit();
      return result;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {
        // Ignore rollback error if connection already dropped
      }

      attempt += 1;
      if (RETRYABLE_ERRNOS.has(err && err.errno) && attempt <= maxRetries) {
        const delayMs = 10 + Math.floor(Math.random() * 25 * attempt);
        await sleep(delayMs);
        continue;
      }
      throw err;
    } finally {
      conn.release();
    }
  }
}

module.exports = { withTransaction };
