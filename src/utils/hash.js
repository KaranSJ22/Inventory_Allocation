'use strict';

const crypto = require('node:crypto');

function canonicalize(value) {
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  if (value !== null && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      out[key] = canonicalize(value[key]);
    }
    return out;
  }
  return value;
}

function hashBody(body) {
  const json = JSON.stringify(canonicalize(body ?? {}));
  return crypto.createHash('sha256').update(json).digest('hex');
}

module.exports = { hashBody };
