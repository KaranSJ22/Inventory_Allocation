'use strict';

const crypto = require('node:crypto');
const { performance } = require('node:perf_hooks');

function parseArgs(argv = process.argv.slice(2), env = process.env) {
  let concurrency = Number(env.LOAD_CONCURRENCY || 80);
  let requests = Number(env.LOAD_REQUESTS || 5000);
  let timeoutMs = Number(env.LOAD_TIMEOUT_MS || 60000);
  let apiUrl = env.API_URL || 'http://127.0.0.1:8081';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const [flag, inlineVal] = arg.split('=');
    const nextVal = inlineVal !== undefined ? inlineVal : argv[i + 1];
    const takeNext = inlineVal === undefined;

    if (flag === '--concurrency' || flag === '-c') {
      concurrency = Number(nextVal);
      if (takeNext) i += 1;
    } else if (flag === '--requests' || flag === '-n') {
      requests = Number(nextVal);
      if (takeNext) i += 1;
    } else if (flag === '--timeout-ms') {
      timeoutMs = Number(nextVal);
      if (takeNext) i += 1;
    } else if (flag === '--url') {
      apiUrl = String(nextVal);
      if (takeNext) i += 1;
    }
  }

  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid concurrency: ${concurrency}`);
  }
  if (!Number.isInteger(requests) || requests < 1) {
    throw new Error(`Invalid requests: ${requests}`);
  }
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Invalid timeoutMs: ${timeoutMs}`);
  }

  return { concurrency, requests, timeoutMs, apiUrl };
}

function summarizeResults(results) {
  const statusBreakdown = {};
  const errorBreakdown = {};
  const latencies = [];
  let http5xx = 0;
  let timeouts = 0;
  let networkErrors = 0;

  for (const r of results) {
    if (typeof r.latencyMs === 'number') latencies.push(r.latencyMs);

    if (r.errorType) {
      const prefix = r.errorType === 'TIMEOUT' ? 'TIMEOUT' : 'NET';
      const errKey = `${prefix}_${r.errorCode || 'ERR'}`;
      errorBreakdown[errKey] = (errorBreakdown[errKey] || 0) + 1;
      if (r.errorType === 'TIMEOUT') timeouts += 1;
      else networkErrors += 1;
      continue;
    }

    const key = r.phase === 'RESERVE' ? `R${r.status}` : String(r.status);
    statusBreakdown[key] = (statusBreakdown[key] || 0) + 1;
    if (r.status >= 500) http5xx += 1;
  }

  latencies.sort((a, b) => a - b);
  const pct = (p) =>
    latencies.length === 0 ? 0 : Number(latencies[Math.floor((latencies.length - 1) * p)].toFixed(1));

  return {
    total: results.length,
    http5xx,
    timeouts,
    networkErrors,
    totalErrors: http5xx + timeouts + networkErrors,
    statusBreakdown,
    errorBreakdown,
    latencyMs: {
      p50: pct(0.5),
      p95: pct(0.95),
      max: pct(1),
    },
  };
}

function randomSku() {
  const n = 1 + Math.floor(Math.random() * 50);
  return `SKU-${String(n).padStart(3, '0')}`;
}

function buildPayload() {
  const numLines = 1 + Math.floor(Math.random() * 2);
  const lines = [];
  for (let i = 0; i < numLines; i += 1) {
    lines.push({ sku: randomSku(), qty: 1 });
  }
  return {
    lat: 12.9 + Math.random() * 15.8,
    lng: 72.8 + Math.random() * 15.6,
    lines,
  };
}

function classifyError(err) {
  const code = err?.cause?.code || err?.name || 'ERR';
  const isTimeout = err?.name === 'TimeoutError' || err?.name === 'AbortError' || code === 'UND_ERR_HEADERS_TIMEOUT';
  return {
    errorType: isTimeout ? 'TIMEOUT' : 'NETWORK',
    errorCode: code,
  };
}

async function main() {
  const { concurrency, requests, timeoutMs, apiUrl } = parseArgs();
  const results = new Array(requests);
  let nextIdx = 0;
  const started = performance.now();

  async function worker() {
    while (true) {
      const idx = nextIdx;
      nextIdx += 1;
      if (idx >= requests) break;

      const key = `load-${idx}-${crypto.randomUUID()}`;
      const body = buildPayload();
      const t0 = performance.now();

      try {
        if (idx % 3 === 0) {
          const rRes = await fetch(`${apiUrl}/reservations`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `res-${key}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
          });
          if (rRes.status === 201) {
            const rJson = await rRes.json();
            const cRes = await fetch(`${apiUrl}/checkout`, {
              method: 'POST',
              headers: {
                'content-type': 'application/json',
                'idempotency-key': `chk-${key}`,
              },
              body: JSON.stringify({ reservationId: rJson.reservationId }),
              signal: AbortSignal.timeout(timeoutMs),
            });
            await cRes.arrayBuffer();
            results[idx] = { status: cRes.status, latencyMs: performance.now() - t0 };
          } else {
            await rRes.arrayBuffer();
            results[idx] = { phase: 'RESERVE', status: rRes.status, latencyMs: performance.now() - t0 };
          }
        } else {
          const res = await fetch(`${apiUrl}/checkout`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              'idempotency-key': `chk-${key}`,
            },
            body: JSON.stringify(body),
            signal: AbortSignal.timeout(timeoutMs),
          });
          await res.arrayBuffer();
          results[idx] = { status: res.status, latencyMs: performance.now() - t0 };
        }
      } catch (err) {
        results[idx] = { ...classifyError(err), latencyMs: performance.now() - t0 };
      }
    }
  }

  const workers = Array.from({ length: concurrency }, () => worker());
  await Promise.all(workers);

  const elapsedSec = ((performance.now() - started) / 1000).toFixed(2);
  const summary = summarizeResults(results);
  console.log(`Completed ${requests} checkouts in ${elapsedSec}s (concurrency=${concurrency}, timeoutMs=${timeoutMs})`);
  console.log('Status breakdown:', summary.statusBreakdown);
  console.log('Errors & timeouts:', {
    http5xx: summary.http5xx,
    timeouts: summary.timeouts,
    networkErrors: summary.networkErrors,
    totalErrors: summary.totalErrors,
    errorBreakdown: summary.errorBreakdown,
  });
  console.log('Latency (ms):', summary.latencyMs);
}

if (require.main === module) {
  main().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

module.exports = { parseArgs, summarizeResults };
