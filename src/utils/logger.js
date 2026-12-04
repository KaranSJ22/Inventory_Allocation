'use strict';

const pino = require('pino');
const config = require('../config');

const logger = pino({
  level: config.logLevel,
  base: { replica: config.replicaId },
  redact: {
    paths: ['req.headers.authorization', 'req.headers.cookie', 'password'],
    remove: true,
  },
});

module.exports = logger;
