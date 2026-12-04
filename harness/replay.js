'use strict';

const crypto = require('node:crypto');
const mysql = require('mysql2/promise');

const API_URL = process.env.API_URL || 'http://127.0.0.1:8081';
const REPLAY_COUNT = Number(process.env.REPLAY_COUNT || 500);

const DB_CONFIG = {
  host: process.env.DB_HOST || '127.0.0.1',
  port: Number(process.env.DB_PORT || 3308),
  user: process.env.DB_USER || 'root',
  password: process.env.DB_PASSWORD || 'root',
  database: process.env.DB_NAME || 'inventory',
};

async function runPool(items, concurrency, fn) {
  let idx = 0;
  async function worker() {
    while (true) {
      const i = idx;
      idx += 1;
      if (i >= items.length) break;
      await fn(items[i], i);
    }
  }
  await Promise.all(Array.from({ length: concurrency }, worker));
}

async function main() {
  const conn = await mysql.createConnection(DB_CONFIG);
  try {
    const recorded = [];
    const items = Array.from({ length: REPLAY_COUNT }, (_, i) => ({
      key: `replay-${crypto.randomUUID()}-${i}`,
      body: JSON.stringify({
        lat: 19.076,
        lng: 72.8777,
        lines: [{ sku: `SKU-${String((i % 50) + 1).padStart(3, '0')}`, qty: 1 }],
      }),
    }));

    // Step 1: send 500 original checkout requests
    await runPool(items, 25, async (item, i) => {
      const res = await fetch(`${API_URL}/checkout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': item.key,
        },
        body: item.body,
      });
      const rawBody = await res.text();
      recorded[i] = { ...item, status: res.status, rawBody };
    });

    const [[beforeRow]] = await conn.query('SELECT COUNT(*) AS cnt FROM orders');
    const ordersBefore = Number(beforeRow.cnt);

    // Step 2: replay all 500 keys and verify identical status & byte-identical body
    let mismatches = 0;
    await runPool(recorded, 25, async (orig) => {
      const res = await fetch(`${API_URL}/checkout`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': orig.key,
        },
        body: orig.body,
      });
      const replayBody = await res.text();
      if (res.status !== orig.status || replayBody !== orig.rawBody) {
        mismatches += 1;
        console.error(`Mismatch for ${orig.key}: orig=${orig.status}/${orig.rawBody} vs replay=${res.status}/${replayBody}`);
      }
    });

    const [[afterRow]] = await conn.query('SELECT COUNT(*) AS cnt FROM orders');
    const ordersAfter = Number(afterRow.cnt);

    console.log(
      `Replayed ${REPLAY_COUNT} keys: mismatches=${mismatches}, ordersBefore=${ordersBefore}, ordersAfter=${ordersAfter}`
    );
    if (mismatches > 0 || ordersAfter !== ordersBefore) {
      process.exit(1);
    }
    console.log('PASS: all 500 replayed keys returned identical responses with 0 new orders.');
  } finally {
    await conn.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
