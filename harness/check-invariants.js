'use strict';

const mysql = require('mysql2/promise');

const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3308),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'root',
  database: process.env.DB_NAME || 'inventory',
};

const PAYMENT_URL = process.env.PAYMENT_URL || 'http://127.0.0.1:4000';
const requireZeroReserved = process.argv.includes('--require-zero-reserved');

async function main() {
  const conn = await mysql.createConnection(DB_CONFIG);
  let failures = 0;

  try {
    // 1. Conservation of stock: available + reserved + sold = initial_qty
    const [conservationBad] = await conn.query(
      'SELECT node_id, sku, initial_qty, available, reserved, sold FROM inventory WHERE available + reserved + sold <> initial_qty'
    );
    console.log(`1. Stock conservation violations: ${conservationBad.length}`);
    if (conservationBad.length > 0) failures += 1;

    // 2. Safety stock: available >= LEAST(safety_stock, initial_qty)
    const [safetyBad] = await conn.query(
      'SELECT node_id, sku, available, safety_stock, initial_qty FROM inventory WHERE available < LEAST(safety_stock, initial_qty)'
    );
    console.log(`2. Safety stock violations: ${safetyBad.length}`);
    if (safetyBad.length > 0) failures += 1;

    // 3. Reserved stock matches open reservation_lines (ACTIVE + IN_CHECKOUT)
    const [reservedBad] = await conn.query(
      `SELECT i.node_id, i.sku, i.reserved, COALESCE(SUM(l.qty), 0) AS held
       FROM inventory i
       LEFT JOIN (
         SELECT rl.node_id, rl.sku, rl.qty
         FROM reservation_lines rl
         JOIN reservations r ON r.id = rl.reservation_id
         WHERE r.status IN ('ACTIVE', 'IN_CHECKOUT')
       ) l ON l.node_id = i.node_id AND l.sku = i.sku
       GROUP BY i.node_id, i.sku, i.reserved
       HAVING i.reserved <> held`
    );
    console.log(`3. Reserved-vs-open-lines mismatches: ${reservedBad.length}`);
    if (reservedBad.length > 0) failures += 1;

    // 4. Optional zero-reserved check (after expiry + recovery)
    const [[sumRow]] = await conn.query(
      'SELECT COALESCE(SUM(reserved), 0) AS total_reserved, COALESCE(SUM(sold), 0) AS total_sold FROM inventory'
    );
    console.log(`4. Totals: reserved=${sumRow.total_reserved}, sold=${sumRow.total_sold}`);
    if (requireZeroReserved && Number(sumRow.total_reserved) !== 0) {
      console.error(`FAIL: Expected reserved=0, got ${sumRow.total_reserved}`);
      failures += 1;
    }

    // 5. Shipments match CONFIRMED orders
    const [shipmentBad] = await conn.query(
      `SELECT o.id, o.state, COUNT(s.node_id) AS shipment_count
       FROM orders o
       LEFT JOIN shipments s ON s.order_id = o.id
       GROUP BY o.id, o.state
       HAVING (o.state = 'CONFIRMED' AND shipment_count = 0)
           OR (o.state <> 'CONFIRMED' AND shipment_count > 0)`
    );
    console.log(`5. Order-vs-shipment state mismatches: ${shipmentBad.length}`);
    if (shipmentBad.length > 0) failures += 1;

    // 6. Charged payments match CONFIRMED orders (or active PAID/REFUND_PENDING in-flight)
    const payRes = await fetch(`${PAYMENT_URL}/payments`);
    if (!payRes.ok) {
      throw new Error(`Failed querying mock payment: ${payRes.status}`);
    }
    const payData = await payRes.json();
    const chargedSet = new Set(payData.chargedOrderIds);

    const [orderRows] = await conn.query('SELECT id, state FROM orders');
    const confirmedIds = new Set();
    const activePaidIds = new Set();
    for (const o of orderRows) {
      if (o.state === 'CONFIRMED') confirmedIds.add(o.id);
      if (o.state === 'PAID' || o.state === 'REFUND_PENDING') activePaidIds.add(o.id);
    }

    const chargedNotConfirmed = [...chargedSet].filter(
      (id) => !confirmedIds.has(id) && !activePaidIds.has(id)
    );
    const confirmedNotCharged = [...confirmedIds].filter((id) => !chargedSet.has(id));

    console.log(
      `6. Payment vs orders: charged=${chargedSet.size}, confirmed=${confirmedIds.size}, chargedNotConfirmed=${chargedNotConfirmed.length}, confirmedNotCharged=${confirmedNotCharged.length}`
    );
    if (chargedNotConfirmed.length > 0 || confirmedNotCharged.length > 0) {
      failures += 1;
    }

    if (failures > 0) {
      console.error(`INVARIANT CHECK FAILED (${failures} check(s) failed)`);
      process.exit(1);
    }
    console.log('ALL INVARIANTS PASSED.');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
