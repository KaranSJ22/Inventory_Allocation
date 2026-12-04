'use strict';

const express = require('express');
const requireIdempotencyKey = require('../middlewares/idempotencyKey');
const { validateReservationInput } = require('../utils/validate');
const { createReservation } = require('../services/reservationService');

const router = express.Router();

router.post('/', requireIdempotencyKey, async (req, res) => {
  const { lat, lng, lines } = validateReservationInput(req.body);
  const { statusCode, rawBody } = await createReservation({
    key: req.idempotency.key,
    requestHash: req.idempotency.requestHash,
    lat,
    lng,
    lines,
  });

  return res.status(statusCode).type('application/json').send(rawBody);
});

module.exports = router;
