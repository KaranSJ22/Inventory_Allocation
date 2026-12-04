'use strict';

async function insertOrder(conn, { id, reservationId, state, amountMinor, leaseSeconds }) {
  await conn.query(
    `INSERT INTO orders (id, reservation_id, state, amount_minor, version, attempts, lease_until, next_run_at)
     VALUES (?, ?, ?, ?, 0, 0, NOW(3) + INTERVAL ? SECOND, NOW(3) + INTERVAL ? SECOND)`,
    [id, reservationId, state, amountMinor, leaseSeconds, leaseSeconds]
  );
}

async function getOrderById(executor, id) {
  const [rows] = await executor.query(
    `SELECT id, reservation_id, state, amount_minor, version, attempts, lease_until, next_run_at, created_at
     FROM orders
     WHERE id = ?`,
    [id]
  );
  if (!rows[0]) return null;
  const r = rows[0];
  return {
    id: r.id,
    reservationId: r.reservation_id,
    state: r.state,
    amountMinor: Number(r.amount_minor),
    version: Number(r.version),
    attempts: Number(r.attempts),
    leaseUntil: r.lease_until,
    nextRunAt: r.next_run_at,
    createdAt: r.created_at,
  };
}

async function getShipmentsByOrderId(executor, orderId) {
  const [rows] = await executor.query(
    `SELECT node_id, sku, qty
     FROM shipments
     WHERE order_id = ?
     ORDER BY node_id ASC, sku ASC`,
    [orderId]
  );
  return rows.map((r) => ({
    nodeId: Number(r.node_id),
    sku: r.sku,
    qty: Number(r.qty),
  }));
}

async function getOrderEvents(executor, orderId) {
  const [rows] = await executor.query(
    `SELECT from_state, to_state, detail, at
     FROM order_events
     WHERE order_id = ?
     ORDER BY id ASC`,
    [orderId]
  );
  return rows.map((r) => ({
    fromState: r.from_state,
    toState: r.to_state,
    detail: r.detail,
    at: r.at,
  }));
}

async function insertOrderEvent(conn, { orderId, fromState, toState, detail = null }) {
  await conn.query(
    `INSERT INTO order_events (order_id, from_state, to_state, detail)
     VALUES (?, ?, ?, ?)`,
    [orderId, fromState, toState, detail ? String(detail).slice(0, 255) : null]
  );
}

async function insertShipments(conn, orderId, lines) {
  if (lines.length === 0) return;
  const values = lines.map((l) => [orderId, l.nodeId, l.sku, l.qty]);
  await conn.query(
    `INSERT INTO shipments (order_id, node_id, sku, qty) VALUES ?`,
    [values]
  );
}

// Fenced state transition: only succeeds if state and version still match our lease.
async function updateOrderStateFenced(
  conn,
  { id, fromState, toState, version, nextRunDelaySec = 0, releaseLease = false }
) {
  const leaseExpr = releaseLease ? 'NOW(3)' : 'lease_until';
  const [res] = await conn.query(
    `UPDATE orders
     SET state = ?,
         version = version + 1,
         lease_until = ${leaseExpr},
         next_run_at = NOW(3) + INTERVAL ? SECOND
     WHERE id = ? AND state = ? AND version = ?`,
    [toState, nextRunDelaySec, id, fromState, version]
  );
  return res.affectedRows;
}

async function rescheduleOrder(conn, { id, state, version, delaySec }) {
  const [res] = await conn.query(
    `UPDATE orders
     SET attempts = attempts + 1,
         version = version + 1,
         lease_until = NOW(3),
         next_run_at = NOW(3) + INTERVAL ? SECOND
     WHERE id = ? AND state = ? AND version = ?`,
    [delaySec, id, state, version]
  );
  return res.affectedRows;
}

async function extendLease(conn, { id, version, leaseSeconds }) {
  const [res] = await conn.query(
    `UPDATE orders
     SET lease_until = NOW(3) + INTERVAL ? SECOND
     WHERE id = ? AND version = ?
       AND state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING')`,
    [leaseSeconds, id, version]
  );
  return res.affectedRows;
}

async function claimDueOrders(conn, limit, leaseSeconds) {
  const [rows] = await conn.query(
    `SELECT id, reservation_id, state, amount_minor, version, attempts
     FROM orders
     WHERE state IN ('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','REFUND_PENDING')
       AND next_run_at <= NOW(3)
       AND lease_until <= NOW(3)
     ORDER BY next_run_at ASC
     LIMIT ?
     FOR UPDATE SKIP LOCKED`,
    [limit]
  );

  const claimed = [];
  for (const r of rows) {
    const [upd] = await conn.query(
      `UPDATE orders
       SET version = version + 1,
           lease_until = NOW(3) + INTERVAL ? SECOND
       WHERE id = ? AND version = ?`,
      [leaseSeconds, r.id, r.version]
    );
    if (upd.affectedRows === 1) {
      claimed.push({
        id: r.id,
        reservationId: r.reservation_id,
        state: r.state,
        amountMinor: Number(r.amount_minor),
        version: Number(r.version) + 1,
        attempts: Number(r.attempts),
      });
    }
  }
  return claimed;
}

module.exports = {
  insertOrder,
  getOrderById,
  getShipmentsByOrderId,
  getOrderEvents,
  insertOrderEvent,
  insertShipments,
  updateOrderStateFenced,
  rescheduleOrder,
  extendLease,
  claimDueOrders,
};
