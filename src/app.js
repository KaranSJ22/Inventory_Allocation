'use strict';

const express = require('express');
const config = require('./config');
const pool = require('./db/pool');
const requestLogger = require('./middlewares/requestLogger');
const errorHandler = require('./middlewares/errorHandler');
const reservationsRouter = require('./routes/reservations');
const checkoutRouter = require('./routes/checkout');
const ordersRouter = require('./routes/orders');

function createApp() {
  const app = express();

  app.use(requestLogger);
  app.use(express.json({ limit: '256kb' }));

  app.get('/health', async (_req, res) => {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', replica: config.replicaId });
  });

  app.use('/reservations', reservationsRouter);
  app.use('/checkout', checkoutRouter);
  app.use('/orders', ordersRouter);

  app.use(errorHandler);
  return app;
}

module.exports = { createApp };
