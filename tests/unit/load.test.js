'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const { parseArgs, summarizeResults } = require('../../harness/load');

test('parseArgs reads --concurrency, --requests, --timeout-ms and env fallbacks', () => {
  const fromCli = parseArgs(['--concurrency', '5000', '--requests', '5000', '--timeout-ms', '30000'], {});
  assert.equal(fromCli.concurrency, 5000);
  assert.equal(fromCli.requests, 5000);
  assert.equal(fromCli.timeoutMs, 30000);

  const fromEq = parseArgs(['--concurrency=250', '--requests=1000'], {});
  assert.equal(fromEq.concurrency, 250);
  assert.equal(fromEq.requests, 1000);

  const fromEnv = parseArgs([], { LOAD_CONCURRENCY: '120', LOAD_REQUESTS: '300', LOAD_TIMEOUT_MS: '15000' });
  assert.equal(fromEnv.concurrency, 120);
  assert.equal(fromEnv.requests, 300);
  assert.equal(fromEnv.timeoutMs, 15000);
});

test('summarizeResults separates timeouts, network errors, and 5xx counts', () => {
  const summary = summarizeResults([
    { status: 201 },
    { status: 409 },
    { status: 502 },
    { errorType: 'TIMEOUT', errorCode: 'TimeoutError' },
    { errorType: 'NETWORK', errorCode: 'UND_ERR_SOCKET' },
  ]);

  assert.equal(summary.total, 5);
  assert.equal(summary.http5xx, 1);
  assert.equal(summary.timeouts, 1);
  assert.equal(summary.networkErrors, 1);
  assert.equal(summary.totalErrors, 3);
  assert.deepEqual(summary.statusBreakdown, { 201: 1, 409: 1, 502: 1 });
  assert.deepEqual(summary.errorBreakdown, { TIMEOUT_TimeoutError: 1, NET_UND_ERR_SOCKET: 1 });
});
