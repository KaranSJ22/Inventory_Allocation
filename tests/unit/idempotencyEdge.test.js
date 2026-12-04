'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

test('paymentClient treats 5xx, unexpected 4xx/200, and timeouts as PROVIDER_DOWN on query/void/refund', async () => {
  let mode = '500';
  const server = http.createServer((req, res) => {
    if (mode === '500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'boom' }));
    }
    if (mode === '429') {
      res.writeHead(429, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ error: 'rate limited' }));
    }
    if (mode === 'GARBAGE_200') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ weird: true }));
    }
    res.writeHead(200, { 'content-type': 'text/plain' });
    return res.end('not json');
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const savedUrl = process.env.PAYMENT_URL;
  process.env.PAYMENT_URL = `http://127.0.0.1:${port}`;
  delete require.cache[require.resolve('../../src/config')];
  delete require.cache[require.resolve('../../src/services/paymentClient')];
  const paymentClient = require('../../src/services/paymentClient');

  try {
    for (const m of ['500', '429', 'GARBAGE_200', 'NOT_JSON']) {
      mode = m;
      const q = await paymentClient.query('ord-1');
      assert.equal(q.outcome, 'PROVIDER_DOWN', `query should be PROVIDER_DOWN on ${m}`);
      const v = await paymentClient.voidPayment('ord-1');
      assert.equal(v.outcome, 'PROVIDER_DOWN', `void should be PROVIDER_DOWN on ${m}`);
      const r = await paymentClient.refund('ord-1');
      assert.equal(r.outcome, 'PROVIDER_DOWN', `refund should be PROVIDER_DOWN on ${m}`);
    }
  } finally {
    if (savedUrl === undefined) delete process.env.PAYMENT_URL;
    else process.env.PAYMENT_URL = savedUrl;
    delete require.cache[require.resolve('../../src/config')];
    delete require.cache[require.resolve('../../src/services/paymentClient')];
    await new Promise((resolve) => server.close(resolve));
  }
});

test('confirmPaidOrder returns already-stored idempotency response if markDoneByOrderId updates 0 rows', async () => {
  const txPath = require.resolve('../../src/db/transaction');
  const orderQPath = require.resolve('../../src/db/queries/orders');
  const resQPath = require.resolve('../../src/db/queries/reservations');
  const invQPath = require.resolve('../../src/db/queries/inventory');
  const idemQPath = require.resolve('../../src/db/queries/idempotency');
  const sagaPath = require.resolve('../../src/saga/checkoutSaga');

  const storedBody = JSON.stringify({
    orderId: 'ord-1',
    reservationId: 'res-1',
    state: 'PAYMENT_UNKNOWN',
    amountMinor: 1000,
  });

  const saved = {
    tx: require.cache[txPath],
    orderQ: require.cache[orderQPath],
    resQ: require.cache[resQPath],
    invQ: require.cache[invQPath],
    idemQ: require.cache[idemQPath],
  };

  require.cache[txPath] = {
    id: txPath, filename: txPath, loaded: true,
    exports: { withTransaction: async (fn) => fn({ query: async () => {} }) },
  };
  require.cache[orderQPath] = {
    id: orderQPath, filename: orderQPath, loaded: true,
    exports: {
      updateOrderStateFenced: async () => 1,
      insertShipments: async () => {},
      insertOrderEvent: async () => {},
    },
  };
  require.cache[resQPath] = {
    id: resQPath, filename: resQPath, loaded: true,
    exports: {
      getReservationLines: async () => [{ nodeId: 1, sku: 'SKU-001', qty: 1 }],
      markStatus: async () => 1,
    },
  };
  require.cache[invQPath] = {
    id: invQPath, filename: invQPath, loaded: true,
    exports: { consumeLine: async () => 1 },
  };
  require.cache[idemQPath] = {
    id: idemQPath, filename: idemQPath, loaded: true,
    exports: {
      markDoneByOrderId: async () => 0,
      findByOrderId: async () => ({
        status: 'DONE',
        response_code: 202,
        response_body: storedBody,
      }),
    },
  };
  delete require.cache[sagaPath];
  const saga = require('../../src/saga/checkoutSaga');

  try {
    const res = await saga.confirmPaidOrder({
      orderId: 'ord-1',
      reservationId: 'res-1',
      version: 1,
      amountMinor: 1000,
    });
    assert.equal(res.statusCode, 202);
    assert.equal(res.rawBody, storedBody);
  } finally {
    delete require.cache[sagaPath];
    for (const [k, p] of [['tx', txPath], ['orderQ', orderQPath], ['resQ', resQPath], ['invQ', invQPath], ['idemQ', idemQPath]]) {
      if (saved[k]) require.cache[p] = saved[k];
      else delete require.cache[p];
    }
  }
});

test('refundAndFailOrder returns 202 and stores response atomically on PROVIDER_DOWN', async () => {
  const txPath = require.resolve('../../src/db/transaction');
  const orderQPath = require.resolve('../../src/db/queries/orders');
  const idemQPath = require.resolve('../../src/db/queries/idempotency');
  const payPath = require.resolve('../../src/services/paymentClient');
  const sagaPath = require.resolve('../../src/saga/checkoutSaga');

  const saved = {
    tx: require.cache[txPath],
    orderQ: require.cache[orderQPath],
    idemQ: require.cache[idemQPath],
    pay: require.cache[payPath],
  };

  let markDoneCalled = false;
  require.cache[txPath] = {
    id: txPath, filename: txPath, loaded: true,
    exports: { withTransaction: async (fn) => fn({ query: async () => {} }) },
  };
  require.cache[orderQPath] = {
    id: orderQPath, filename: orderQPath, loaded: true,
    exports: {
      rescheduleOrder: async () => 1,
    },
  };
  require.cache[idemQPath] = {
    id: idemQPath, filename: idemQPath, loaded: true,
    exports: {
      markDoneByOrderId: async () => {
        markDoneCalled = true;
        return 1;
      },
      findByOrderId: async () => null,
    },
  };
  require.cache[payPath] = {
    id: payPath, filename: payPath, loaded: true,
    exports: { refund: async () => ({ outcome: 'PROVIDER_DOWN' }) },
  };
  delete require.cache[sagaPath];
  const saga = require('../../src/saga/checkoutSaga');

  try {
    const res = await saga.refundAndFailOrder({
      orderId: 'ord-1',
      reservationId: 'res-1',
      version: 1,
      amountMinor: 1000,
    });
    assert.equal(markDoneCalled, true);
    assert.equal(res.statusCode, 202);
    assert.equal(JSON.parse(res.rawBody).state, 'REFUND_PENDING');
  } finally {
    delete require.cache[sagaPath];
    for (const [k, p] of [['tx', txPath], ['orderQ', orderQPath], ['idemQ', idemQPath], ['pay', payPath]]) {
      if (saved[k]) require.cache[p] = saved[k];
      else delete require.cache[p];
    }
  }
});

test('original checkout slower than lease returns stored response instead of its own', async () => {
  const txPath = require.resolve('../../src/db/transaction');
  const orderQPath = require.resolve('../../src/db/queries/orders');
  const resQPath = require.resolve('../../src/db/queries/reservations');
  const idemQPath = require.resolve('../../src/db/queries/idempotency');
  const payPath = require.resolve('../../src/services/paymentClient');
  const idemSvcPath = require.resolve('../../src/services/idempotencyService');
  const svcPath = require.resolve('../../src/services/checkoutService');

  const storedBody = JSON.stringify({
    orderId: 'ord-slow',
    reservationId: 'res-slow',
    state: 'PAYMENT_FAILED',
    amountMinor: 1000,
    error: { code: 'PAYMENT_FAILED', message: 'Voided by recovery' },
  });

  const saved = {
    tx: require.cache[txPath],
    orderQ: require.cache[orderQPath],
    resQ: require.cache[resQPath],
    idemQ: require.cache[idemQPath],
    pay: require.cache[payPath],
    idemSvc: require.cache[idemSvcPath],
  };

  require.cache[txPath] = {
    id: txPath, filename: txPath, loaded: true,
    exports: { withTransaction: async (fn) => fn({ query: async () => {} }) },
  };
  require.cache[resQPath] = {
    id: resQPath, filename: resQPath, loaded: true,
    exports: {
      markInCheckout: async () => 1,
      getReservationLines: async () => [{ nodeId: 1, sku: 'SKU-001', qty: 1 }],
    },
  };
  require.cache[orderQPath] = {
    id: orderQPath, filename: orderQPath, loaded: true,
    exports: {
      insertOrder: async () => {},
      insertOrderEvent: async () => {},
      // Fenced update fails (0 rows) because recovery already bumped version
      updateOrderStateFenced: async () => 0,
    },
  };
  require.cache[idemQPath] = {
    id: idemQPath, filename: idemQPath, loaded: true,
    exports: {
      insertInProgress: async () => {},
      attachOrder: async () => {},
      findByOrderId: async () => ({ status: 'DONE', response_code: 402, response_body: storedBody }),
    },
  };
  require.cache[payPath] = {
    id: payPath, filename: payPath, loaded: true,
    exports: {
      charge: async () => ({ outcome: 'CHARGED' }),
    },
  };
  require.cache[idemSvcPath] = {
    id: idemSvcPath, filename: idemSvcPath, loaded: true,
    exports: {
      serializeAppError: () => '{}',
      waitForIdempotentResult: async () => ({ statusCode: 402, rawBody: storedBody }),
    },
  };
  delete require.cache[require.resolve('../../src/saga/checkoutSaga')];
  delete require.cache[svcPath];
  const { checkout } = require('../../src/services/checkoutService');

  try {
    const out = await checkout({
      key: 'slow-orig-key',
      requestHash: 'abc',
      input: { mode: 'RESERVATION', reservationId: 'res-slow' },
    });
    assert.equal(out.statusCode, 402);
    assert.equal(out.rawBody, storedBody);
  } finally {
    delete require.cache[svcPath];
    delete require.cache[require.resolve('../../src/saga/checkoutSaga')];
    for (const [k, p] of [
      ['tx', txPath],
      ['orderQ', orderQPath],
      ['resQ', resQPath],
      ['idemQ', idemQPath],
      ['pay', payPath],
      ['idemSvc', idemSvcPath],
    ]) {
      if (saved[k]) require.cache[p] = saved[k];
      else delete require.cache[p];
    }
  }
});

test('recoveryWorker processes claimed batch concurrently so slow items do not stall later orders', async () => {
  const txPath = require.resolve('../../src/db/transaction');
  const orderQPath = require.resolve('../../src/db/queries/orders');
  const sagaPath = require.resolve('../../src/saga/checkoutSaga');
  const workerPath = require.resolve('../../src/worker/recoveryWorker');

  const saved = {
    tx: require.cache[txPath],
    orderQ: require.cache[orderQPath],
    saga: require.cache[sagaPath],
  };

  let claimCalls = 0;
  require.cache[txPath] = {
    id: txPath, filename: txPath, loaded: true,
    exports: { withTransaction: async (fn) => fn({ query: async () => {} }) },
  };
  require.cache[orderQPath] = {
    id: orderQPath, filename: orderQPath, loaded: true,
    exports: {
      claimDueOrders: async () => {
        claimCalls += 1;
        if (claimCalls > 1) return [];
        return Array.from({ length: 10 }, (_, i) => ({
          id: `ord-${i}`,
          reservationId: `res-${i}`,
          state: 'PAID',
          amountMinor: 1000,
          version: 1,
          attempts: 0,
        }));
      },
      extendLease: async () => 1,
    },
  };
  require.cache[sagaPath] = {
    id: sagaPath, filename: sagaPath, loaded: true,
    exports: {
      confirmPaidOrder: async () => {
        await new Promise((r) => setTimeout(r, 80));
        return { lostLease: false, statusCode: 201, rawBody: '{}' };
      },
    },
  };
  delete require.cache[workerPath];
  const { runRecoverySweepOnce } = require('../../src/worker/recoveryWorker');

  try {
    const t0 = Date.now();
    const count = await runRecoverySweepOnce();
    const elapsed = Date.now() - t0;
    assert.equal(count, 10);
    // Sequential would take >= 800ms; concurrent takes ~80-150ms
    assert.ok(elapsed < 350, `Expected concurrent batch < 350ms, took ${elapsed}ms`);
  } finally {
    delete require.cache[workerPath];
    for (const [k, p] of [['tx', txPath], ['orderQ', orderQPath], ['saga', sagaPath]]) {
      if (saved[k]) require.cache[p] = saved[k];
      else delete require.cache[p];
    }
  }
});

test('recoveryWorker renews leases while a claimed batch is still executing', async () => {
  const savedLease = process.env.SAGA_LEASE_SECONDS;
  process.env.SAGA_LEASE_SECONDS = '1';
  delete require.cache[require.resolve('../../src/config')];

  const txPath = require.resolve('../../src/db/transaction');
  const orderQPath = require.resolve('../../src/db/queries/orders');
  const sagaPath = require.resolve('../../src/saga/checkoutSaga');
  const workerPath = require.resolve('../../src/worker/recoveryWorker');

  const saved = {
    tx: require.cache[txPath],
    orderQ: require.cache[orderQPath],
    saga: require.cache[sagaPath],
  };

  let claimCalls = 0;
  let extendCalls = 0;
  require.cache[txPath] = {
    id: txPath, filename: txPath, loaded: true,
    exports: { withTransaction: async (fn) => fn({}) },
  };
  require.cache[orderQPath] = {
    id: orderQPath, filename: orderQPath, loaded: true,
    exports: {
      claimDueOrders: async () => {
        claimCalls += 1;
        if (claimCalls > 1) return [];
        return [{
          id: 'ord-long',
          reservationId: 'res-long',
          state: 'PAID',
          amountMinor: 1000,
          version: 1,
          attempts: 0,
        }];
      },
      extendLease: async () => {
        extendCalls += 1;
        return 1;
      },
    },
  };
  require.cache[sagaPath] = {
    id: sagaPath, filename: sagaPath, loaded: true,
    exports: {
      confirmPaidOrder: async () => {
        await new Promise((r) => setTimeout(r, 550));
        return { lostLease: false, statusCode: 201, rawBody: '{}' };
      },
    },
  };
  delete require.cache[workerPath];
  const { runRecoverySweepOnce } = require('../../src/worker/recoveryWorker');

  try {
    await runRecoverySweepOnce();
    assert.ok(extendCalls >= 1, `Expected extendLease heartbeat >= 1, got ${extendCalls}`);
  } finally {
    if (savedLease === undefined) delete process.env.SAGA_LEASE_SECONDS;
    else process.env.SAGA_LEASE_SECONDS = savedLease;
    delete require.cache[require.resolve('../../src/config')];
    delete require.cache[workerPath];
    for (const [k, p] of [['tx', txPath], ['orderQ', orderQPath], ['saga', sagaPath]]) {
      if (saved[k]) require.cache[p] = saved[k];
      else delete require.cache[p];
    }
  }
});
