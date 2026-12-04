'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const http = require('node:http');

function loadCheckoutRouterWith({ enableTestHooksEnv, onCheckout }) {
  const savedEnv = process.env.ENABLE_TEST_HOOKS;
  if (enableTestHooksEnv === undefined) {
    delete process.env.ENABLE_TEST_HOOKS;
  } else {
    process.env.ENABLE_TEST_HOOKS = enableTestHooksEnv;
  }

  const configPath = require.resolve('../../src/config');
  const servicePath = require.resolve('../../src/services/checkoutService');
  const routePath = require.resolve('../../src/routes/checkout');

  delete require.cache[configPath];
  delete require.cache[servicePath];
  delete require.cache[routePath];

  const config = require('../../src/config');
  // Stub checkoutService before requiring the router
  require.cache[servicePath] = {
    id: servicePath,
    filename: servicePath,
    loaded: true,
    exports: {
      checkout: async (args) => {
        onCheckout(args);
        return { statusCode: 201, rawBody: JSON.stringify({ ok: true }) };
      },
      getOrderDetails: async () => ({}),
    },
  };

  const router = require('../../src/routes/checkout');

  if (savedEnv === undefined) delete process.env.ENABLE_TEST_HOOKS;
  else process.env.ENABLE_TEST_HOOKS = savedEnv;

  return { config, router };
}

async function postCheckout(router, headers) {
  const app = express();
  app.use(express.json());
  app.use('/checkout', router);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const { port } = server.address();
    return await fetch(`http://127.0.0.1:${port}/checkout`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'idempotency-key': 'hook-test-key',
        ...headers,
      },
      body: JSON.stringify({
        lat: 19.076,
        lng: 72.8777,
        lines: [{ sku: 'SKU-001', qty: 1 }],
      }),
    });
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

test('ENABLE_TEST_HOOKS defaults to false and ignores x-mock-* and x-force-alloc-fail', async () => {
  let captured = null;
  const { config, router } = loadCheckoutRouterWith({
    enableTestHooksEnv: undefined,
    onCheckout: (args) => {
      captured = args;
    },
  });

  assert.equal(config.enableTestHooks, false);

  const res = await postCheckout(router, {
    'x-mock-outcome': 'DECLINE',
    'x-mock-delay-ms': '5000',
    'x-force-alloc-fail': 'true',
  });
  assert.equal(res.status, 201);
  assert.deepEqual(captured.mockHeaders, {});
  assert.equal(captured.forceAllocFail, false);
});

test('ENABLE_TEST_HOOKS=true forwards x-mock-* and x-force-alloc-fail', async () => {
  let captured = null;
  const { config, router } = loadCheckoutRouterWith({
    enableTestHooksEnv: 'true',
    onCheckout: (args) => {
      captured = args;
    },
  });

  assert.equal(config.enableTestHooks, true);

  const res = await postCheckout(router, {
    'x-mock-outcome': 'DECLINE',
    'x-mock-delay-ms': '5000',
    'x-force-alloc-fail': 'true',
  });
  assert.equal(res.status, 201);
  assert.deepEqual(captured.mockHeaders, {
    'x-mock-outcome': 'DECLINE',
    'x-mock-delay-ms': '5000',
  });
  assert.equal(captured.forceAllocFail, true);
});
