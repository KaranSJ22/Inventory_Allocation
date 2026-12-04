'use strict';

async function getCandidateStock(executor, skus) {
  if (skus.length === 0) return [];
  const [rows] = await executor.query(
    `SELECT i.node_id, i.sku, (i.available - i.safety_stock) AS sellable, n.lat, n.lng
     FROM inventory i
     JOIN nodes n ON n.id = i.node_id
     WHERE i.sku IN (?) AND i.available > i.safety_stock`,
    [skus]
  );
  return rows.map((r) => ({
    node_id: Number(r.node_id),
    sku: r.sku,
    sellable: Number(r.sellable),
    lat: Number(r.lat),
    lng: Number(r.lng),
  }));
}

async function reserveLine(conn, { nodeId, sku, qty }) {
  const [res] = await conn.query(
    `UPDATE inventory
     SET available = available - ?, reserved = reserved + ?
     WHERE node_id = ? AND sku = ? AND available - safety_stock >= ?`,
    [qty, qty, nodeId, sku, qty]
  );
  return res.affectedRows;
}

async function releaseLine(conn, { nodeId, sku, qty }) {
  const [res] = await conn.query(
    `UPDATE inventory
     SET reserved = reserved - ?, available = available + ?
     WHERE node_id = ? AND sku = ? AND reserved >= ?`,
    [qty, qty, nodeId, sku, qty]
  );
  return res.affectedRows;
}

async function consumeLine(conn, { nodeId, sku, qty }) {
  const [res] = await conn.query(
    `UPDATE inventory
     SET reserved = reserved - ?, sold = sold + ?
     WHERE node_id = ? AND sku = ? AND reserved >= ?`,
    [qty, qty, nodeId, sku, qty]
  );
  return res.affectedRows;
}

module.exports = {
  getCandidateStock,
  reserveLine,
  releaseLine,
  consumeLine,
};
