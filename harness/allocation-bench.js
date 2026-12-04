'use strict';

const { performance } = require('node:perf_hooks');
const { allocate, allocateNearestGreedy } = require('../src/allocator');
const { buildSeedData } = require('../src/db/seed');

function makeRng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.floor((sorted.length - 1) * p));
  return sorted[idx];
}

function runBench() {
  const { nodes, inventory } = buildSeedData();
  const nodeMap = new Map(nodes.map(([id, _type, lat, lng]) => [id, { lat, lng }]));
  const stock = inventory.map(([node_id, sku, _init, available, _res, _sold, safety_stock]) => {
    const loc = nodeMap.get(node_id);
    return {
      node_id,
      sku,
      sellable: available - safety_stock,
      lat: loc.lat,
      lng: loc.lng,
    };
  });

  const skus = [];
  for (let i = 1; i <= 50; i += 1) {
    skus.push(`SKU-${String(i).padStart(3, '0')}`);
  }

  const rand = makeRng(998877);
  const cases = 400;

  const stats = {
    greedy: { solved: 0, splits: 0, totalNodes: 0, totalDist: 0, times: [] },
    ours: { solved: 0, splits: 0, totalNodes: 0, totalDist: 0, times: [] },
  };

  for (let c = 0; c < cases; c += 1) {
    const numSkus = 2 + Math.floor(rand() * 4); // 2 to 5 SKUs
    const picked = new Set();
    const lines = [];
    while (lines.length < numSkus) {
      const sku = skus[Math.floor(rand() * skus.length)];
      if (picked.has(sku)) continue;
      picked.add(sku);
      lines.push({ sku, qty: 1 + Math.floor(rand() * 2) });
    }
    const lat = 12.9 + rand() * 15.8;
    const lng = 72.8 + rand() * 15.6;

    const t0 = performance.now();
    const gPlan = allocateNearestGreedy({ lines, lat, lng, stock });
    const gMs = performance.now() - t0;

    const t1 = performance.now();
    const oPlan = allocate({ lines, lat, lng, stock, budgetMs: 50 });
    const oMs = performance.now() - t1;

    if (gPlan) {
      stats.greedy.solved += 1;
      if (gPlan.nodeCount > 1) stats.greedy.splits += 1;
      stats.greedy.totalNodes += gPlan.nodeCount;
      stats.greedy.totalDist += gPlan.totalDistanceKm;
      stats.greedy.times.push(gMs);
    }

    if (oPlan) {
      stats.ours.solved += 1;
      if (oPlan.nodeCount > 1) stats.ours.splits += 1;
      stats.ours.totalNodes += oPlan.nodeCount;
      stats.ours.totalDist += oPlan.totalDistanceKm;
      stats.ours.times.push(oMs);
    }
  }

  for (const name of ['greedy', 'ours']) {
    const s = stats[name];
    s.times.sort((a, b) => a - b);
    const splitRate = ((s.splits / s.solved) * 100).toFixed(2);
    const avgNodes = (s.totalNodes / s.solved).toFixed(3);
    const avgDist = (s.totalDist / s.solved).toFixed(1);
    const p50 = percentile(s.times, 0.5).toFixed(2);
    const p95 = percentile(s.times, 0.95).toFixed(2);
    console.log(
      `${name.padEnd(7)} | solved=${s.solved} | splitRate=${splitRate}% | avgShipments=${avgNodes} | avgDistKm=${avgDist} | p50=${p50}ms | p95=${p95}ms`
    );
  }

  const greedySplitRate = stats.greedy.splits / stats.greedy.solved;
  const oursSplitRate = stats.ours.splits / stats.ours.solved;
  if (oursSplitRate >= greedySplitRate) {
    console.error(`FAIL: our split rate (${oursSplitRate}) is not below greedy (${greedySplitRate})`);
    process.exit(1);
  }
  console.log('PASS: split-shipment rate is strictly below greedy baseline.');
}

runBench();
