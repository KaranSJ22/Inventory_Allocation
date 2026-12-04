'use strict';

async function insertReservation(conn, { id, status, lat, lng, ttlSeconds }) {
  await conn.query(
    `INSERT INTO reservations (id, status, lat, lng, expires_at)
     VALUES (?, ?, ?, ?, NOW(3) + INTERVAL ? SECOND)`,
    [id, status, lat, lng, ttlSeconds]
  );
}

async function insertReservationLines(conn, reservationId, lines) {
  if (lines.length === 0) return;
  const values = lines.map((l) => [reservationId, l.nodeId, l.sku, l.qty]);
  await conn.query(
    `INSERT INTO reservation_lines (reservation_id, node_id, sku, qty) VALUES ?`,
    [values]
  );
}

async function getReservationById(executor, id) {
  const [rows] = await executor.query(
    `SELECT id, status, lat, lng, expires_at, created_at
     FROM reservations
     WHERE id = ?`,
    [id]
  );
  return rows[0] || null;
}

async function getReservationLines(executor, reservationId) {
  const [rows] = await executor.query(
    `SELECT node_id, sku, qty
     FROM reservation_lines
     WHERE reservation_id = ?
     ORDER BY node_id ASC, sku ASC`,
    [reservationId]
  );
  return rows.map((r) => ({
    nodeId: Number(r.node_id),
    sku: r.sku,
    qty: Number(r.qty),
  }));
}

async function getLinesForReservations(conn, reservationIds) {
  if (reservationIds.length === 0) return [];
  const [rows] = await conn.query(
    `SELECT reservation_id, node_id, sku, qty
     FROM reservation_lines
     WHERE reservation_id IN (?)
     ORDER BY reservation_id ASC, node_id ASC, sku ASC`,
    [reservationIds]
  );
  return rows.map((r) => ({
    reservationId: r.reservation_id,
    nodeId: Number(r.node_id),
    sku: r.sku,
    qty: Number(r.qty),
  }));
}

async function markInCheckout(conn, id) {
  const [res] = await conn.query(
    `UPDATE reservations
     SET status = 'IN_CHECKOUT'
     WHERE id = ? AND status = 'ACTIVE' AND expires_at > NOW(3)`,
    [id]
  );
  return res.affectedRows;
}

async function markStatus(conn, id, fromStatus, toStatus) {
  const [res] = await conn.query(
    `UPDATE reservations
     SET status = ?
     WHERE id = ? AND status = ?`,
    [toStatus, id, fromStatus]
  );
  return res.affectedRows;
}

async function claimExpiredReservations(conn, limit) {
  const [rows] = await conn.query(
    `SELECT id
     FROM reservations
     WHERE status = 'ACTIVE' AND expires_at <= NOW(3)
     ORDER BY expires_at ASC
     LIMIT ?
     FOR UPDATE SKIP LOCKED`,
    [limit]
  );
  return rows.map((r) => r.id);
}

async function markBatchExpired(conn, ids) {
  if (ids.length === 0) return 0;
  const [res] = await conn.query(
    `UPDATE reservations
     SET status = 'EXPIRED'
     WHERE id IN (?) AND status = 'ACTIVE'`,
    [ids]
  );
  return res.affectedRows;
}

module.exports = {
  insertReservation,
  insertReservationLines,
  getReservationById,
  getReservationLines,
  getLinesForReservations,
  markInCheckout,
  markStatus,
  claimExpiredReservations,
  markBatchExpired,
};
