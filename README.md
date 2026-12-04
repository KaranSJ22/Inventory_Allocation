# Omnichannel Inventory Reservation & Allocation Engine

Backend-only inventory reservation, checkout saga, and multi-node fulfillment allocation service built with **Node.js 20, Express 5, MySQL 8 (`mysql2`), nginx, and Docker Compose**.

For architecture diagrams, state transitions, and failure-mode analysis, see [docs/design.md](docs/design.md) and [docs/spec.md](docs/spec.md).

## How It Works (Overview)

- **Shared omnichannel stock:** Models **5 warehouses + 200 stores** across **50 SKUs** (`1,200` online-sellable units + `600` safety-stock units = `1,800` initial units), auto-seeded on first empty-volume boot (`--if-empty`, never resets existing data on restart).
- **Zero oversell without a global lock:** Runs under `READ COMMITTED`. Every reservation atomically checks `available - safety_stock >= qty` in sorted `(node_id, sku)` lock order, rolls back to a `SAVEPOINT` and re-plans up to 3 times on contention, and retries MySQL deadlocks/lock timeouts (`1213`/`1205`).
- **Idempotency:** Every write requires `Idempotency-Key`. Responses are stored as exact `TEXT` in `idempotency_keys` (and finalized by recovery if a replica crashes mid-checkout); body mismatches return `422`.
- **Crash-safe checkout saga:** Persists `orders` (`PAYMENT_PENDING`, `10s` lease) before calling the mock payment provider (`15%` decline, `5%` timeout). Background workers on both replicas sweep expired 5-minute holds every `1s` and recover timed-out/crashed orders via `FOR UPDATE SKIP LOCKED` + `version` fencing, calling `/void` before releasing unknown payments and escalating to `MANUAL_REVIEW` after `MAX_RECOVERY_ATTEMPTS`.
- **Allocator:** Iterative deepening on shipment count `k = 1, 2, ...`, then shortest total Haversine distance (`50 ms` time budget), beating the nearest-node greedy baseline (`72.25%` vs `98.50%` split-shipment rate).

## Quick Start

```bash
# Starts MySQL 8, one-shot seed (--if-empty), mock-payment, api1, api2, and nginx
docker compose up -d --build
```

Default host ports (override via env if needed):
- **API (nginx load balancer):** `http://127.0.0.1:8081` (`NGINX_PORT`)
- **MySQL 8:** `127.0.0.1:3308` (`MYSQL_PORT`)
- **Mock Payment Provider:** `http://127.0.0.1:4000` (`PAYMENT_PORT`)

Quick smoke check:
```bash
curl -s http://127.0.0.1:8081/health/ready
curl -s -X POST http://127.0.0.1:8081/reservations \
  -H "Content-Type: application/json" \
  -H "Idempotency-Key: demo-res-1" \
  -d '{"lat":19.076,"lng":72.8777,"lines":[{"sku":"SKU-001","qty":2}]}'
```

## API Endpoints

All write endpoints require an `Idempotency-Key` header.

- `GET /health/live` — Liveness probe (`200`).
- `GET /health/ready` (alias `GET /health`) — DB readiness probe; returns `503` while draining on `SIGTERM`/`SIGINT`.
- `GET /metrics` — Operational counters (`deadlockRetriesTotal`, `allocatorFallbacksTotal`, `reserveReplansTotal`, `recoveryOrdersClaimedTotal`, `manualReviewTotal`, `lastRecoveryLagMs`, `paymentOutcomes`).
- `POST /reservations` — Holds stock for `RESERVATION_TTL_SECONDS` (default `300s`):
  `{ "lat": 19.076, "lng": 72.8777, "lines": [{ "sku": "SKU-001", "qty": 2 }] }`
- `POST /checkout` — Accepts `{ "reservationId": "<uuid>" }` or inline `{ "lat": ..., "lng": ..., "lines": [...] }`.
  Returns `201 CONFIRMED`, `202 PAYMENT_UNKNOWN`, `402 PAYMENT_DECLINED` / `PAYMENT_FAILED`, `409 OUT_OF_STOCK` / `RESERVATION_UNAVAILABLE`, or `422 IDEMPOTENCY_KEY_REUSED`.
- `GET /orders/:id` — Returns order state, `shipments`, and chronological `order_events`.

## Running Tests & Verification

Install host dependencies once after unzipping (for `tests/` and `harness/`):
```bash
npm ci
```

1. **Unit tests & allocator benchmark**
```bash
npm run test:unit
npm run bench
```

2. **Integration tests (enables `ENABLE_TEST_HOOKS=true` for test headers, then restores off)**

*Bash:*
```bash
ENABLE_TEST_HOOKS=true docker compose up -d
npm run test:integration
docker compose up -d --wait
```

*PowerShell:*
```powershell
$env:ENABLE_TEST_HOOKS = 'true'; docker compose up -d
npm run test:integration
Remove-Item Env:ENABLE_TEST_HOOKS; docker compose up -d --wait
```

3. **5,000 all-in-flight load test, 500-key replay, & invariant check**

*Bash:*
```bash
DB_PORT=3308 npm run seed
curl -s -X POST http://127.0.0.1:4000/admin/reset
node harness/load.js --concurrency 5000 --requests 5000 --timeout-ms 120000
node harness/replay.js
sleep 6
node harness/check-invariants.js
```

*PowerShell:*
```powershell
$env:DB_PORT = '3308'; node src/db/seed.js
Invoke-RestMethod -Method Post http://127.0.0.1:4000/admin/reset
node harness/load.js --concurrency 5000 --requests 5000 --timeout-ms 120000
node harness/replay.js
Start-Sleep -Seconds 6
node harness/check-invariants.js
```

4. **Chaos test (`SIGKILL` on `api1` mid-load, 6-minute drain, asserts `reserved = 0`)**
```bash
DB_PORT=3308 npm run seed
curl -s -X POST http://127.0.0.1:4000/admin/reset
bash harness/chaos.sh
```

## Project Structure

- `src/allocator/` — Iterative-deepening branch-and-bound allocator + greedy baseline.
- `src/db/` — MySQL pool, `READ COMMITTED` + deadlock retry helper, schema, seed, parameterized SQL modules.
- `src/services/` — Idempotency, reservation planning/re-planning, payment client, checkout orchestration.
- `src/saga/` — Fenced state transitions (`PAYMENT_PENDING`, `PAYMENT_UNKNOWN`, `PAID`, `REFUND_PENDING`, `MANUAL_REVIEW`, terminal states).
- `src/worker/` — 1s expiry sweeper (+ 24h `DONE` idempotency cleanup) and `FOR UPDATE SKIP LOCKED` recovery worker.
- `src/routes/`, `src/middlewares/`, `src/errors/`, `src/utils/` — Express 5 routes, validation, structured `pino` logging, `/metrics`.
- `harness/` — Standalone mock payment provider, allocator benchmark, load/replay drivers, invariant checker, chaos script.
- `tests/` — Unit (`tests/unit/`) and end-to-end integration (`tests/integration/`) suites.

## Known Limits & Next Week's Roadmap

- **Known limits:** Hot flash-sale SKUs serialize on a single `(node_id, sku)` InnoDB row lock; single MySQL instance is a single point of failure; fulfillment nodes are fixed at reservation time up to 5 minutes before checkout.
- **With another week:** Add hot-SKU sub-key counter sharding, MySQL Group Replication / read replicas for candidate stock reads, Prometheus/OpenTelemetry export for `/metrics`, and an allocation explanation endpoint (`"why this node"`).
