'use strict';

const crypto = require('node:crypto');
const pinoHttp = require('pino-http');
const logger = require('../utils/logger');

const requestLogger = pinoHttp({
  logger,
  genReqId(req) {
    const headerId = req.headers['x-request-id'];
    if (typeof headerId === 'string' && headerId.trim() !== '') {
      return headerId.trim();
    }
    return crypto.randomUUID();
  },
  autoLogging: {
    ignore(req) {
      return req.url === '/health';
    },
  },
});

module.exports = requestLogger;
