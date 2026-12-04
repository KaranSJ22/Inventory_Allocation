'use strict';

const express = require('express');
const { validationError } = require('../errors');
const { getOrderDetails } = require('../services/checkoutService');

const router = express.Router();

router.get('/:id', async (req, res) => {
  const orderId = (req.params.id || '').trim();
  if (!orderId || orderId.length > 36) {
    throw validationError('Invalid order id');
  }
  const order = await getOrderDetails(orderId);
  return res.json(order);
});

module.exports = router;
