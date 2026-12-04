'use strict';

const AppError = require('./AppError');

const validationError = (message, details = null) =>
  new AppError(400, 'VALIDATION_ERROR', message, details);

const missingIdempotencyKeyError = () =>
  new AppError(400, 'MISSING_IDEMPOTENCY_KEY', 'Idempotency-Key header is required');

const notFoundError = (message, details = null) =>
  new AppError(404, 'NOT_FOUND', message, details);

const outOfStockError = (message = 'Insufficient sellable stock', details = null) =>
  new AppError(409, 'OUT_OF_STOCK', message, details);

const reservationUnavailableError = (message = 'Reservation is expired, consumed, or unavailable', details = null) =>
  new AppError(409, 'RESERVATION_UNAVAILABLE', message, details);

const idempotencyConflictError = () =>
  new AppError(422, 'IDEMPOTENCY_KEY_REUSED', 'Idempotency-Key already used with a different request body');

const idempotencyInProgressError = () =>
  new AppError(409, 'IDEMPOTENCY_IN_PROGRESS', 'Original request is still in progress; retry shortly');

module.exports = {
  AppError,
  validationError,
  missingIdempotencyKeyError,
  notFoundError,
  outOfStockError,
  reservationUnavailableError,
  idempotencyConflictError,
  idempotencyInProgressError,
};
