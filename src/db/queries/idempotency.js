'use strict';

async function insertInProgress(conn, { scope, key, requestHash }) {
  await conn.query(
    `INSERT INTO idempotency_keys (scope, idem_key, request_hash, status)
     VALUES (?, ?, ?, 'IN_PROGRESS')`,
    [scope, key, requestHash]
  );
}

async function findKey(executor, { scope, key }) {
  const [rows] = await executor.query(
    `SELECT request_hash, status, order_id, response_code, response_body
     FROM idempotency_keys
     WHERE scope = ? AND idem_key = ?`,
    [scope, key]
  );
  return rows[0] || null;
}

async function attachOrder(conn, { scope, key, orderId }) {
  await conn.query(
    `UPDATE idempotency_keys
     SET order_id = ?
     WHERE scope = ? AND idem_key = ?`,
    [orderId, scope, key]
  );
}

async function markDone(conn, { scope, key, responseCode, responseBody, orderId = null }) {
  await conn.query(
    `UPDATE idempotency_keys
     SET status = 'DONE',
         order_id = COALESCE(?, order_id),
         response_code = ?,
         response_body = ?
     WHERE scope = ? AND idem_key = ? AND status = 'IN_PROGRESS'`,
    [orderId, responseCode, responseBody, scope, key]
  );
}

async function markDoneByOrderId(conn, { orderId, responseCode, responseBody }) {
  const [res] = await conn.query(
    `UPDATE idempotency_keys
     SET status = 'DONE',
         response_code = ?,
         response_body = ?
     WHERE order_id = ? AND status = 'IN_PROGRESS'`,
    [responseCode, responseBody, orderId]
  );
  return res.affectedRows;
}

async function findByOrderId(executor, orderId) {
  const [rows] = await executor.query(
    `SELECT status, response_code, response_body
     FROM idempotency_keys
     WHERE order_id = ?
     LIMIT 1`,
    [orderId]
  );
  return rows[0] || null;
}

module.exports = {
  insertInProgress,
  findKey,
  attachOrder,
  markDone,
  markDoneByOrderId,
  findByOrderId,
};
