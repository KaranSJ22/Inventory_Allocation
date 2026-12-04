'use strict';

const { missingIdempotencyKeyError, validationError } = require('../errors');
const { hashBody } = require('../utils/hash');

function requireIdempotencyKey(req, _res, next) {
  const rawKey = req.get('Idempotency-Key');
  if (!rawKey || rawKey.trim() === '') {
    return next(missingIdempotencyKeyError());
  }
  const key = rawKey.trim();
  if (key.length > 128) {
    return next(validationError('Idempotency-Key must be at most 128 characters'));
  }

  req.idempotency = {
    key,
    requestHash: hashBody(req.body),
  };
  return next();
}

module.exports = requireIdempotencyKey;
