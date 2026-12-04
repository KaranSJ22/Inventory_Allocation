# Spec: inventory reservation and allocation engine

## Requirements
- POST /reservations holds cart lines for 5 minutes (TTL set by env). Expired holds return to stock without any API call.
- POST /checkout: confirm reservation, charge payment, allocate, confirm order. Each failure undoes exactly what came before. It accepts a reservation ID, or raw lines which it reserves inline.
- GET /orders/:id returns the current order state.
- Allocate for fewest shipments first, then shortest total distance. Online orders cannot use safety stock.
- Every write takes an Idempotency-Key. A replay returns the original result, even while the first call is running.
- Two API replicas behind nginx. Either may be killed with kill -9 during checkout.
- Mock payment: 15% decline, 5% timeout with unknown result.

## Stack and consistency
- MySQL 8 is the only source of truth. READ COMMITTED isolation.
- No global lock. Atomic conditional updates per (node_id, sku) row.
- Nodes are chosen at reservation time (request carries customer lat/lng). Allocation after payment turns holds into shipments.
- Orchestrated saga stored in the orders table. A worker loop in both replicas handles expiry and recovery.

## Tables
- nodes: id, type, lat, lng
- inventory: PK (node_id, sku); initial, available, reserved, sold, safety_stock; CHECK (available + reserved + sold = initial)
- reservations: id, status (ACTIVE, IN_CHECKOUT, CONSUMED, RELEASED, EXPIRED), expires_at, lat, lng
- reservation_lines: reservation_id, node_id, sku, qty
- orders: id, reservation_id (unique), state, version, lease_until, next_run_at
- shipments: order_id, node_id, sku, qty
- idempotency_keys: PK (scope, idem_key); request_hash, status, order_id, response_code, response_body
- order_events: order_id, from_state, to_state, at, detail

## Saga states
| From | Event | To | Stock effect |
|---|---|---|---|
| PAYMENT_PENDING | charged | PAID | stays reserved |
| PAYMENT_PENDING | declined | PAYMENT_DECLINED | reserved to available |
| PAYMENT_PENDING | timeout | PAYMENT_UNKNOWN | stays reserved |
| PAYMENT_UNKNOWN | charged | PAID | stays reserved |
| PAYMENT_UNKNOWN | not charged, voided | PAYMENT_FAILED | reserved to available |
| PAID | shipments written | CONFIRMED | reserved to sold |
| PAID | allocation fails | REFUND_PENDING | stays reserved |
| REFUND_PENDING | refunded | FAILED | reserved to available |

## Zero oversell
    UPDATE inventory SET available = available - ?, reserved = reserved + ?
    WHERE node_id = ? AND sku = ? AND available - safety_stock >= ?;
- affectedRows = 0: roll back, re-plan up to 3 times, then 409 OUT_OF_STOCK.
- Update rows in sorted (node_id, sku) order. Retry on errors 1213 and 1205.
- Change reservation status and stock in one transaction, conditional on the old status.
- Expiry sweeper runs every second on database time and only expires ACTIVE holds. Checkout moves ACTIVE to IN_CHECKOUT only if not expired.

## Idempotency
- Single-transaction writes: insert key, savepoint, do work, store response, commit. Failures such as 409 are stored too.
- Checkout: commit key and order together before calling payment. A retry waits for the stored response.
- Same key with a different body: 422.
- Payment timeout: store 202 PAYMENT_UNKNOWN as the response.

## Unknown payment and recovery
- Save state before every external call. Order ID is the payment key.
- On timeout, query the provider. If no charge exists, void it so a late charge is rejected, then release. If already charged, continue.
- Payment timeout 2 s, lease 10 s. The worker claims expired leases with FOR UPDATE SKIP LOCKED and increments version. Every later write checks version.
- Provider down: stay unknown, retry with backoff, keep stock reserved.

## Allocation
- Iterative deepening on shipment count k = 1, 2, 3...
- Within k, branch on the unfilled SKU with the fewest candidate nodes. Prune by best distance found.
- Sellable = available - safety_stock. A line may split across nodes.
- 50 ms limit: use the best found, else a most-coverage greedy.
- Baseline for comparison: nearest node per line.

## Worked examples to test
- 10 units, reserve 3: 7 available, 3 reserved. After expiry: 10 and 0.
- 1 unit, two simultaneous checkouts on two replicas: one 201, one 409.
- Order A, B, C: W1 (10 km) has A, B; S7 (5 km) has C; W2 (40 km) has all. Expect W2 only.
- 3 units with safety stock 2: only 1 sellable.
- Kill a replica after payment, before allocation: the saga still finishes.

