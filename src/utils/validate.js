'use strict';

const { validationError } = require('../errors');

function validateLocation(lat, lng) {
  if (typeof lat !== 'number' || !Number.isFinite(lat) || lat < -90 || lat > 90) {
    throw validationError('lat must be a finite number between -90 and 90');
  }
  if (typeof lng !== 'number' || !Number.isFinite(lng) || lng < -180 || lng > 180) {
    throw validationError('lng must be a finite number between -180 and 180');
  }
}

// Merges duplicate SKUs and sorts by SKU so downstream hashing/locking is deterministic.
function validateAndMergeLines(lines) {
  if (!Array.isArray(lines) || lines.length === 0) {
    throw validationError('lines must be a non-empty array');
  }
  const totals = new Map();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || typeof line !== 'object') {
      throw validationError(`lines[${i}] must be an object`);
    }
    const { sku, qty } = line;
    if (typeof sku !== 'string' || sku.trim() === '' || sku.length > 32) {
      throw validationError(`lines[${i}].sku must be a non-empty string up to 32 chars`);
    }
    if (!Number.isInteger(qty) || qty <= 0) {
      throw validationError(`lines[${i}].qty must be a positive integer`);
    }
    const cleanSku = sku.trim();
    totals.set(cleanSku, (totals.get(cleanSku) || 0) + qty);
  }

  return Array.from(totals.entries())
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([sku, qty]) => ({ sku, qty }));
}

function validateReservationInput(body) {
  if (!body || typeof body !== 'object') {
    throw validationError('Request body must be a JSON object');
  }
  validateLocation(body.lat, body.lng);
  const lines = validateAndMergeLines(body.lines);
  return { lat: body.lat, lng: body.lng, lines };
}

function validateCheckoutInput(body) {
  if (!body || typeof body !== 'object') {
    throw validationError('Request body must be a JSON object');
  }
  if (body.reservationId !== undefined) {
    if (typeof body.reservationId !== 'string' || body.reservationId.trim() === '' || body.reservationId.length > 36) {
      throw validationError('reservationId must be a valid UUID string');
    }
    if (body.lines !== undefined) {
      throw validationError('Provide either reservationId or lines, not both');
    }
    return { mode: 'RESERVATION', reservationId: body.reservationId.trim() };
  }
  validateLocation(body.lat, body.lng);
  const lines = validateAndMergeLines(body.lines);
  return { mode: 'INLINE', lat: body.lat, lng: body.lng, lines };
}

module.exports = {
  validateReservationInput,
  validateCheckoutInput,
};
