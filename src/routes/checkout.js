'use strict';

const express = require('express');
const config = require('../config');
const requireIdempotencyKey = require('../middlewares/idempotencyKey');
const { validateCheckoutInput } = require('../utils/validate');
const { checkout } = require('../services/checkoutService');

const router = express.Router();

router.post('/', requireIdempotencyKey, async (req, res) => {
  const input = validateCheckoutInput(req.body);
  const mockHeaders = {};
  let forceAllocFail = false;

  if (config.enableTestHooks) {
    if (req.get('x-mock-outcome')) {
      mockHeaders['x-mock-outcome'] = req.get('x-mock-outcome');
    }
    if (req.get('x-mock-delay-ms')) {
      mockHeaders['x-mock-delay-ms'] = req.get('x-mock-delay-ms');
    }
    forceAllocFail = req.get('x-force-alloc-fail') === 'true';
  }

  const { statusCode, rawBody } = await checkout({
    key: req.idempotency.key,
    requestHash: req.idempotency.requestHash,
    input,
    mockHeaders,
    forceAllocFail,
  });

  return res.status(statusCode).type('application/json').send(rawBody);
});

module.exports = router;
