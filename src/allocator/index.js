'use strict';

const { performance } = require('node:perf_hooks');

const EARTH_RADIUS_KM = 6371;

function toRad(deg) {
  return (deg * Math.PI) / 180;
}

function haversineKm(lat1, lng1, lat2, lng2) {
  const dLat = toRad(lat2 - lat1);
  const dLng = toRad(lng2 - lng1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

function indexStock({ lines, lat, lng, stock }) {
  const neededSkus = new Set(lines.map((l) => l.sku));
  const nodeDist = new Map();
  const nodeInv = new Map(); // nodeId -> Map<sku, sellable>
  const skuCandidates = new Map(); // sku -> Array<{ nodeId, sellable, dist }>

  for (const sku of neededSkus) {
    skuCandidates.set(sku, []);
  }

  for (const row of stock) {
    if (!neededSkus.has(row.sku) || row.sellable <= 0) continue;

    if (!nodeDist.has(row.node_id)) {
      nodeDist.set(row.node_id, haversineKm(lat, lng, row.lat, row.lng));
      nodeInv.set(row.node_id, new Map());
    }
    const dist = nodeDist.get(row.node_id);
    const invMap = nodeInv.get(row.node_id);
    invMap.set(row.sku, (invMap.get(row.sku) || 0) + row.sellable);
    skuCandidates.get(row.sku).push({
      nodeId: row.node_id,
      sellable: row.sellable,
      dist,
    });
  }

  for (const list of skuCandidates.values()) {
    list.sort((a, b) => a.dist - b.dist || b.sellable - a.sellable || a.nodeId - b.nodeId);
  }

  return { nodeDist, nodeInv, skuCandidates };
}

function hasSufficientTotalStock(lines, skuCandidates) {
  for (const { sku, qty } of lines) {
    const candidates = skuCandidates.get(sku) || [];
    let total = 0;
    for (const c of candidates) total += c.sellable;
    if (total < qty) return false;
  }
  return true;
}

function buildPlanFromNodes(chosenNodeIds, lines, nodeInv, nodeDist) {
  const orderedNodes = [...chosenNodeIds].sort(
    (a, b) => nodeDist.get(a) - nodeDist.get(b) || a - b
  );
  const shipments = [];
  const usedNodes = new Set();

  for (const { sku, qty } of lines) {
    let remaining = qty;
    for (const nodeId of orderedNodes) {
      if (remaining === 0) break;
      const avail = nodeInv.get(nodeId)?.get(sku) || 0;
      if (avail <= 0) continue;
      const take = Math.min(remaining, avail);
      shipments.push({ nodeId, sku, qty: take });
      usedNodes.add(nodeId);
      remaining -= take;
    }
    if (remaining > 0) return null;
  }

  shipments.sort((a, b) => a.nodeId - b.nodeId || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));

  let totalDistanceKm = 0;
  for (const nodeId of usedNodes) {
    totalDistanceKm += nodeDist.get(nodeId);
  }

  return {
    shipments,
    nodeCount: usedNodes.size,
    totalDistanceKm,
  };
}

// Baseline: for each SKU independently, take from nearest nodes until qty is met.
function allocateNearestGreedy({ lines, lat, lng, stock }) {
  const { nodeDist, nodeInv, skuCandidates } = indexStock({ lines, lat, lng, stock });
  if (!hasSufficientTotalStock(lines, skuCandidates)) return null;

  const shipments = [];
  const usedNodes = new Set();

  for (const { sku, qty } of lines) {
    let remaining = qty;
    const candidates = skuCandidates.get(sku);
    for (const cand of candidates) {
      if (remaining === 0) break;
      const take = Math.min(remaining, cand.sellable);
      shipments.push({ nodeId: cand.nodeId, sku, qty: take });
      usedNodes.add(cand.nodeId);
      remaining -= take;
    }
  }

  shipments.sort((a, b) => a.nodeId - b.nodeId || (a.sku < b.sku ? -1 : a.sku > b.sku ? 1 : 0));

  let totalDistanceKm = 0;
  for (const nodeId of usedNodes) {
    totalDistanceKm += nodeDist.get(nodeId);
  }

  // Re-verify nodeInv isn't unused (for lint cleanliness)
  void nodeInv;

  return {
    shipments,
    nodeCount: usedNodes.size,
    totalDistanceKm,
  };
}

// Fallback when exact search hits its time budget: greedily pick the node covering the most remaining units.
function allocateMostCoverageGreedy({ lines, nodeDist, nodeInv }) {
  const remaining = new Map(lines.map((l) => [l.sku, l.qty]));
  const chosen = [];
  const chosenSet = new Set();

  while (true) {
    let totalLeft = 0;
    for (const qty of remaining.values()) totalLeft += qty;
    if (totalLeft === 0) break;

    let bestNode = null;
    let bestUnitsCovered = 0;
    let bestDist = Infinity;

    for (const [nodeId, inv] of nodeInv.entries()) {
      if (chosenSet.has(nodeId)) continue;
      let covered = 0;
      for (const [sku, need] of remaining.entries()) {
        if (need <= 0) continue;
        const avail = inv.get(sku) || 0;
        covered += Math.min(need, avail);
      }
      if (covered === 0) continue;
      const dist = nodeDist.get(nodeId);
      if (
        covered > bestUnitsCovered ||
        (covered === bestUnitsCovered && (dist < bestDist || (dist === bestDist && nodeId < bestNode)))
      ) {
        bestNode = nodeId;
        bestUnitsCovered = covered;
        bestDist = dist;
      }
    }

    if (bestNode === null) return null;
    chosen.push(bestNode);
    chosenSet.add(bestNode);
    const inv = nodeInv.get(bestNode);
    for (const [sku, need] of remaining.entries()) {
      if (need <= 0) continue;
      const take = Math.min(need, inv.get(sku) || 0);
      remaining.set(sku, need - take);
    }
  }

  return buildPlanFromNodes(chosen, lines, nodeInv, nodeDist);
}

function allocate({ lines, lat, lng, stock, budgetMs = 50 }) {
  if (!lines || lines.length === 0) {
    return { shipments: [], nodeCount: 0, totalDistanceKm: 0 };
  }

  const { nodeDist, nodeInv, skuCandidates } = indexStock({ lines, lat, lng, stock });
  if (!hasSufficientTotalStock(lines, skuCandidates)) {
    return null;
  }

  const startMs = performance.now();
  const maxNodes = Math.min(
    nodeDist.size,
    lines.reduce((sum, l) => sum + l.qty, 0)
  );
  const skus = lines.map((l) => l.sku);
  const initialRemaining = lines.map((l) => l.qty);
  // Pre-build capacity-sorted candidate lists for fast upper-bound capacity pruning.
  const skuByCap = skus.map((sku) =>
    [...skuCandidates.get(sku)].sort((a, b) => b.sellable - a.sellable)
  );

  let timedOut = false;
  let visits = 0;

  for (let k = 1; k <= maxNodes; k += 1) {
    let bestDist = Infinity;
    let bestNodes = null;
    const chosenSet = new Set();
    const chosenList = [];

    function canCoverInSlots(rem, slotsLeft) {
      for (let i = 0; i < skus.length; i += 1) {
        if (rem[i] <= 0) continue;
        let cap = 0;
        let usedSlots = 0;
        const capList = skuByCap[i];
        for (let j = 0; j < capList.length && usedSlots < slotsLeft; j += 1) {
          if (chosenSet.has(capList[j].nodeId)) continue;
          cap += capList[j].sellable;
          usedSlots += 1;
          if (cap >= rem[i]) break;
        }
        if (cap < rem[i]) return false;
      }
      return true;
    }

    function dfs(rem, currentDist) {
      visits += 1;
      if ((visits & 255) === 0 && performance.now() - startMs >= budgetMs) {
        timedOut = true;
        return;
      }
      if (timedOut) return;

      // Find unfilled SKU with the fewest available candidate nodes.
      let targetIdx = -1;
      let targetCands = null;
      let minCandCount = Infinity;

      for (let i = 0; i < skus.length; i += 1) {
        if (rem[i] <= 0) continue;
        const cands = skuCandidates.get(skus[i]);
        let count = 0;
        for (let j = 0; j < cands.length; j += 1) {
          if (!chosenSet.has(cands[j].nodeId)) count += 1;
        }
        if (count === 0) return;
        if (count < minCandCount) {
          minCandCount = count;
          targetIdx = i;
          targetCands = cands;
        }
      }

      if (targetIdx === -1) {
        bestDist = currentDist;
        bestNodes = [...chosenList];
        return;
      }

      const slotsLeft = k - chosenList.length;
      if (slotsLeft <= 0 || currentDist >= bestDist) return;
      if (!canCoverInSlots(rem, slotsLeft)) return;

      // Minimum distance of any unchosen candidate for targetSku is a valid lower bound.
      let minCandDist = Infinity;
      for (let j = 0; j < targetCands.length; j += 1) {
        if (!chosenSet.has(targetCands[j].nodeId)) {
          minCandDist = targetCands[j].dist;
          break;
        }
      }
      if (currentDist + minCandDist >= bestDist) return;

      for (let j = 0; j < targetCands.length; j += 1) {
        if (timedOut) return;
        const cand = targetCands[j];
        if (chosenSet.has(cand.nodeId)) continue;
        if (currentDist + cand.dist >= bestDist) break; // targetCands is sorted by dist asc

        chosenSet.add(cand.nodeId);
        chosenList.push(cand.nodeId);

        const inv = nodeInv.get(cand.nodeId);
        const nextRem = new Array(skus.length);
        for (let i = 0; i < skus.length; i += 1) {
          if (rem[i] <= 0) {
            nextRem[i] = 0;
          } else {
            const avail = inv.get(skus[i]) || 0;
            nextRem[i] = Math.max(0, rem[i] - avail);
          }
        }

        dfs(nextRem, currentDist + cand.dist);

        chosenList.pop();
        chosenSet.delete(cand.nodeId);
      }
    }

    dfs(initialRemaining, 0);

    if (bestNodes !== null) {
      return buildPlanFromNodes(bestNodes, lines, nodeInv, nodeDist);
    }
    if (timedOut) {
      break;
    }
  }

  return allocateMostCoverageGreedy({ lines, nodeDist, nodeInv });
}

module.exports = {
  allocate,
  allocateNearestGreedy,
};
