'use strict';

const config = require('../config');

async function postJson(path, body, extraHeaders = {}) {
  const res = await fetch(`${config.payment.baseUrl}${path}`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(config.payment.timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function getJson(path, extraHeaders = {}) {
  const res = await fetch(`${config.payment.baseUrl}${path}`, {
    method: 'GET',
    headers: { ...extraHeaders },
    signal: AbortSignal.timeout(config.payment.timeoutMs),
  });
  const data = await res.json().catch(() => ({}));
  return { status: res.status, data };
}

async function charge(orderId, amountMinor, mockHeaders = {}) {
  try {
    const { status, data } = await postJson('/charge', { orderId, amountMinor }, mockHeaders);
    if (status === 200 && data.status === 'CHARGED') return { outcome: 'CHARGED' };
    if (status === 402 || data.status === 'DECLINED') return { outcome: 'DECLINED' };
    if (status === 409 && data.status === 'VOIDED') return { outcome: 'VOIDED' };
    return { outcome: 'UNKNOWN' };
  } catch (_err) {
    return { outcome: 'UNKNOWN' };
  }
}

const VALID_QUERY_STATUSES = new Set(['CHARGED', 'DECLINED', 'VOIDED', 'REFUNDED']);
const VALID_VOID_STATUSES = new Set(['VOIDED', 'CHARGED', 'REFUNDED']);

async function query(orderId, mockHeaders = {}) {
  try {
    const { status, data } = await getJson(`/payments/${encodeURIComponent(orderId)}`, mockHeaders);
    if (status === 404) return { outcome: 'NOT_FOUND' };
    if (status === 200 && VALID_QUERY_STATUSES.has(data?.status)) {
      return { outcome: data.status };
    }
    return { outcome: 'PROVIDER_DOWN' };
  } catch (_err) {
    return { outcome: 'PROVIDER_DOWN' };
  }
}

async function voidPayment(orderId, mockHeaders = {}) {
  try {
    const { status, data } = await postJson('/void', { orderId }, mockHeaders);
    if (status === 200 && VALID_VOID_STATUSES.has(data?.status)) {
      return { outcome: data.status };
    }
    return { outcome: 'PROVIDER_DOWN' };
  } catch (_err) {
    return { outcome: 'PROVIDER_DOWN' };
  }
}

async function refund(orderId, mockHeaders = {}) {
  try {
    const { status, data } = await postJson('/refund', { orderId }, mockHeaders);
    if (status === 404) return { outcome: 'NOT_FOUND' };
    if (status === 200 && data?.status === 'REFUNDED') return { outcome: 'REFUNDED' };
    return { outcome: 'PROVIDER_DOWN' };
  } catch (_err) {
    return { outcome: 'PROVIDER_DOWN' };
  }
}

module.exports = {
  charge,
  query,
  voidPayment,
  refund,
};
