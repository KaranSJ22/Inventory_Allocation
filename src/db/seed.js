'use strict';

const pool = require('./pool');
const logger = require('../utils/logger');

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildSeedData() {
  const rand = makeRng(20261204);
  const hubs = [
    { lat: 19.076, lng: 72.8777 },   // Mumbai
    { lat: 28.6139, lng: 77.209 },   // Delhi
    { lat: 12.9716, lng: 77.5946 },  // Bengaluru
    { lat: 17.385, lng: 78.4867 },   // Hyderabad
    { lat: 22.5726, lng: 88.3639 },  // Kolkata
  ];

  const nodes = [];
  for (let i = 0; i < 5; i += 1) {
    nodes.push([i + 1, 'WAREHOUSE', hubs[i].lat, hubs[i].lng]);
  }
  for (let i = 0; i < 200; i += 1) {
    const hub = hubs[i % hubs.length];
    const lat = Number((hub.lat + (rand() - 0.5) * 1.2).toFixed(6));
    const lng = Number((hub.lng + (rand() - 0.5) * 1.2).toFixed(6));
    nodes.push([i + 6, 'STORE', lat, lng]);
  }

  const skus = [];
  for (let i = 1; i <= 50; i += 1) {
    skus.push(`SKU-${String(i).padStart(3, '0')}`);
  }

  const inventory = [];
  let totalSellable = 0;

  // Each SKU is stocked in 2 warehouses: 8 sellable + 2 safety = 10 initial (100 rows => 800 sellable)
  for (let s = 0; s < skus.length; s += 1) {
    const sku = skus[s];
    const w1 = (s % 5) + 1;
    const w2 = ((s + 2) % 5) + 1;
    for (const nodeId of [w1, w2]) {
      const safety = 2;
      const sellable = 8;
      const qty = sellable + safety;
      inventory.push([nodeId, sku, qty, qty, 0, 0, safety]);
      totalSellable += sellable;
    }
  }

  // Each of 200 stores stocks 2 distinct SKUs: 1 sellable + 1 safety = 2 initial (400 rows => 400 sellable)
  for (let i = 0; i < 200; i += 1) {
    const nodeId = i + 6;
    const skuA = skus[i % 50];
    const skuB = skus[(i + 17) % 50];
    for (const sku of [skuA, skuB]) {
      const safety = 1;
      const sellable = 1;
      const qty = sellable + safety;
      inventory.push([nodeId, sku, qty, qty, 0, 0, safety]);
      totalSellable += sellable;
    }
  }

  return { nodes, inventory, totalSellable };
}

async function seedDatabase({ ifEmpty = false } = {}) {
  const conn = await pool.getConnection();
  try {
    if (ifEmpty) {
      const [[row]] = await conn.query('SELECT COUNT(*) AS cnt FROM nodes');
      if (Number(row.cnt) > 0) {
        logger.info({ existingNodes: Number(row.cnt) }, 'Seed skipped because database is non-empty');
        return { skipped: true };
      }
    }

    const { nodes, inventory, totalSellable } = buildSeedData();

    await conn.beginTransaction();
    await conn.query('DELETE FROM shipments');
    await conn.query('DELETE FROM order_events');
    await conn.query('DELETE FROM orders');
    await conn.query('DELETE FROM reservation_lines');
    await conn.query('DELETE FROM reservations');
    await conn.query('DELETE FROM idempotency_keys');
    await conn.query('DELETE FROM inventory');
    await conn.query('DELETE FROM nodes');

    await conn.query('INSERT INTO nodes (id, type, lat, lng) VALUES ?', [nodes]);
    await conn.query(
      'INSERT INTO inventory (node_id, sku, initial_qty, available, reserved, sold, safety_stock) VALUES ?',
      [inventory]
    );
    await conn.commit();

    logger.info(
      { nodes: nodes.length, inventoryRows: inventory.length, totalSellable },
      'Seed completed'
    );
    return { skipped: false, nodes: nodes.length, inventoryRows: inventory.length, totalSellable };
  } catch (err) {
    try {
      await conn.rollback();
    } catch (_) {
      // Ignore rollback error
    }
    throw err;
  } finally {
    conn.release();
  }
}

if (require.main === module) {
  const ifEmpty = process.argv.includes('--if-empty');
  seedDatabase({ ifEmpty })
    .then(() => pool.end())
    .catch((err) => {
      logger.error({ err }, 'Seed failed');
      pool.end().finally(() => process.exit(1));
    });
}

module.exports = { buildSeedData };
