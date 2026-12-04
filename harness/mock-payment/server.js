'use strict';

const express = require('express');

const app = express();
app.use(express.json());

const PORT = Number(process.env.PAYMENT_PORT || 4000);
const ENABLE_TEST_HOOKS = process.env.ENABLE_TEST_HOOKS === 'true';
const payments = new Map();
let globalMode = process.env.MOCK_PAYMENT_MODE || 'RANDOM';
let resetEpoch = 0;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isDownRequest(req) {
  return globalMode === 'DOWN' || (ENABLE_TEST_HOOKS && req.get('x-mock-outcome') === 'DOWN');
}

function pickOutcome(req) {
  const header = ENABLE_TEST_HOOKS ? req.get('x-mock-outcome') : null;
  if (header) return header.toUpperCase();
  if (globalMode && globalMode !== 'RANDOM') return globalMode.toUpperCase();

  const r = Math.random();
  if (r < 0.15) return 'DECLINE';
  if (r < 0.175) return 'TIMEOUT_CHARGED';
  if (r < 0.20) return 'TIMEOUT_NOT_CHARGED';
  return 'CHARGE';
}

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', mode: globalMode, count: payments.size });
});

app.post('/admin/mode', (req, res) => {
  globalMode = String(req.body?.mode || 'RANDOM').toUpperCase();
  res.json({ mode: globalMode });
});

app.post('/admin/reset', (_req, res) => {
  resetEpoch += 1;
  payments.clear();
  globalMode = 'RANDOM';
  res.json({ reset: true });
});

app.get('/payments', (_req, res) => {
  const counts = { CHARGED: 0, REFUNDED: 0, VOIDED: 0, DECLINED: 0 };
  const chargedOrderIds = [];
  const refundedOrderIds = [];
  const voidedOrderIds = [];
  const declinedOrderIds = [];

  for (const p of payments.values()) {
    counts[p.status] = (counts[p.status] || 0) + 1;
    if (p.status === 'CHARGED') chargedOrderIds.push(p.orderId);
    else if (p.status === 'REFUNDED') refundedOrderIds.push(p.orderId);
    else if (p.status === 'VOIDED') voidedOrderIds.push(p.orderId);
    else if (p.status === 'DECLINED') declinedOrderIds.push(p.orderId);
  }

  res.json({
    counts,
    chargedOrderIds,
    refundedOrderIds,
    voidedOrderIds,
    declinedOrderIds,
  });
});

app.get('/payments/:orderId', (req, res) => {
  if (isDownRequest(req)) {
    return res.status(503).json({ error: 'Provider unavailable' });
  }
  const record = payments.get(req.params.orderId);
  if (!record) {
    return res.status(404).json({ orderId: req.params.orderId, status: 'NOT_FOUND' });
  }
  return res.json(record);
});

app.post('/charge', async (req, res) => {
  if (isDownRequest(req)) {
    return res.status(503).json({ error: 'Provider unavailable' });
  }

  const { orderId, amountMinor } = req.body || {};
  if (!orderId || typeof amountMinor !== 'number') {
    return res.status(400).json({ error: 'orderId and amountMinor are required' });
  }

  const existing = payments.get(orderId);
  if (existing) {
    if (existing.status === 'VOIDED') {
      return res.status(409).json(existing);
    }
    if (existing.status === 'DECLINED') {
      return res.status(402).json(existing);
    }
    return res.status(200).json(existing);
  }

  const outcome = pickOutcome(req);
  const delayMs = Number((ENABLE_TEST_HOOKS && req.get('x-mock-delay-ms')) || 3000);
  const startEpoch = resetEpoch;

  if (outcome === 'CHARGE') {
    const rec = { orderId, status: 'CHARGED', amountMinor };
    payments.set(orderId, rec);
    return res.status(200).json(rec);
  }

  if (outcome === 'DECLINE') {
    const rec = { orderId, status: 'DECLINED', amountMinor };
    payments.set(orderId, rec);
    return res.status(402).json(rec);
  }

  if (outcome === 'TIMEOUT_CHARGED') {
    const rec = { orderId, status: 'CHARGED', amountMinor };
    payments.set(orderId, rec);
    await sleep(delayMs);
    return res.status(200).json(rec);
  }

  if (outcome === 'TIMEOUT_NOT_CHARGED') {
    await sleep(delayMs);
    return res.status(504).json({ orderId, status: 'TIMEOUT' });
  }

  if (outcome === 'LATE_CHARGE') {
    await sleep(delayMs);
    if (startEpoch !== resetEpoch) {
      return res.status(409).json({ orderId, status: 'RESET' });
    }
    const afterSleep = payments.get(orderId);
    if (afterSleep && afterSleep.status === 'VOIDED') {
      return res.status(409).json(afterSleep);
    }
    const rec = { orderId, status: 'CHARGED', amountMinor };
    payments.set(orderId, rec);
    return res.status(200).json(rec);
  }

  return res.status(500).json({ error: `Unknown outcome ${outcome}` });
});

app.post('/void', (req, res) => {
  if (isDownRequest(req)) {
    return res.status(503).json({ error: 'Provider unavailable' });
  }
  const { orderId } = req.body || {};
  if (!orderId) {
    return res.status(400).json({ error: 'orderId is required' });
  }

  const existing = payments.get(orderId);
  if (existing) {
    if (existing.status === 'CHARGED' || existing.status === 'REFUNDED') {
      return res.status(200).json(existing);
    }
    existing.status = 'VOIDED';
    return res.status(200).json(existing);
  }

  const rec = { orderId, status: 'VOIDED', amountMinor: 0 };
  payments.set(orderId, rec);
  return res.status(200).json(rec);
});

app.post('/refund', (req, res) => {
  if (isDownRequest(req)) {
    return res.status(503).json({ error: 'Provider unavailable' });
  }
  const { orderId } = req.body || {};
  if (!orderId) {
    return res.status(400).json({ error: 'orderId is required' });
  }

  const existing = payments.get(orderId);
  if (!existing) {
    return res.status(404).json({ orderId, status: 'NOT_FOUND' });
  }
  if (existing.status === 'CHARGED' || existing.status === 'REFUNDED') {
    existing.status = 'REFUNDED';
    return res.status(200).json(existing);
  }
  return res.status(409).json(existing);
});

app.listen(PORT, () => {
  console.log(`Mock payment listening on port ${PORT}`);
});
