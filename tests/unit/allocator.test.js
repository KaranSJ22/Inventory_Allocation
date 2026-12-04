'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { allocate, allocateNearestGreedy } = require('../../src/allocator');

// Helper: build node at approx km north of origin (0, 0)
function nodeAtKm(nodeId, kmNorth, sku, sellable) {
  const lat = kmNorth / 111.195;
  return { node_id: nodeId, sku, sellable, lat, lng: 0 };
}

test('W2 worked example: prefers 1 shipment at 40km over 2 shipments at 15km total', () => {
  const stock = [
    // W1 at 10km has A, B
    nodeAtKm(1, 10, 'A', 1),
    nodeAtKm(1, 10, 'B', 1),
    // S7 at 5km has C
    nodeAtKm(7, 5, 'C', 1),
    // W2 at 40km has A, B, C
    nodeAtKm(2, 40, 'A', 1),
    nodeAtKm(2, 40, 'B', 1),
    nodeAtKm(2, 40, 'C', 1),
  ];

  const lines = [
    { sku: 'A', qty: 1 },
    { sku: 'B', qty: 1 },
    { sku: 'C', qty: 1 },
  ];

  const plan = allocate({ lines, lat: 0, lng: 0, stock });
  assert.ok(plan);
  assert.equal(plan.nodeCount, 1);
  assert.deepEqual(plan.shipments, [
    { nodeId: 2, sku: 'A', qty: 1 },
    { nodeId: 2, sku: 'B', qty: 1 },
    { nodeId: 2, sku: 'C', qty: 1 },
  ]);

  const greedy = allocateNearestGreedy({ lines, lat: 0, lng: 0, stock });
  assert.equal(greedy.nodeCount, 2);
});

test('tie-breaks same shipment count by shortest total distance', () => {
  const stock = [
    nodeAtKm(10, 50, 'A', 2),
    nodeAtKm(10, 50, 'B', 2),
    nodeAtKm(11, 12, 'A', 2),
    nodeAtKm(11, 12, 'B', 2),
  ];
  const lines = [
    { sku: 'A', qty: 1 },
    { sku: 'B', qty: 1 },
  ];

  const plan = allocate({ lines, lat: 0, lng: 0, stock });
  assert.equal(plan.nodeCount, 1);
  assert.equal(plan.shipments[0].nodeId, 11);
});

test('splits a single SKU line across multiple nodes when no single node has enough', () => {
  const stock = [
    nodeAtKm(1, 10, 'A', 2),
    nodeAtKm(2, 20, 'A', 3),
    nodeAtKm(3, 5, 'A', 1),
  ];
  const lines = [{ sku: 'A', qty: 4 }];

  const plan = allocate({ lines, lat: 0, lng: 0, stock });
  assert.equal(plan.nodeCount, 2);
  // Node 3 (5km, qty 1) + Node 2 (20km, qty 3) => 25km < Node 1 (10km) + Node 2 (20km) = 30km
  assert.deepEqual(plan.shipments, [
    { nodeId: 2, sku: 'A', qty: 3 },
    { nodeId: 3, sku: 'A', qty: 1 },
  ]);
});

test('returns null when total sellable stock is insufficient', () => {
  const stock = [
    nodeAtKm(1, 10, 'A', 2),
    nodeAtKm(2, 20, 'A', 1),
  ];
  const plan = allocate({ lines: [{ sku: 'A', qty: 4 }], lat: 0, lng: 0, stock });
  assert.equal(plan, null);
});

test('respects 50ms budget and still returns valid plan on large candidate set', () => {
  const stock = [];
  // 205 nodes each holding 1 unit of a different subset, forcing multi-node search
  for (let n = 1; n <= 205; n += 1) {
    stock.push(nodeAtKm(n, n, `SKU-${(n % 10) + 1}`, 1));
  }
  const lines = [];
  for (let s = 1; s <= 10; s += 1) {
    lines.push({ sku: `SKU-${s}`, qty: 2 });
  }

  const t0 = performance.now();
  const plan = allocate({ lines, lat: 0, lng: 0, stock, budgetMs: 50 });
  const elapsed = performance.now() - t0;

  assert.ok(plan);
  assert.ok(elapsed < 150, `Expected quick return near 50ms budget, got ${elapsed}ms`);
  const totals = new Map();
  for (const s of plan.shipments) {
    totals.set(s.sku, (totals.get(s.sku) || 0) + s.qty);
  }
  for (const l of lines) {
    assert.equal(totals.get(l.sku), l.qty);
  }
});
