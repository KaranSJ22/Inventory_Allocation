t# Inventory Reservation & Allocation Engine — Design Doc

## 1. Architecture Overview
![System Architecture](./images/System_overview1.png)
<!-- ```
               ┌────────────┐
  Clients ───▶ │   nginx    │  (round-robin, health-aware failover)
               └─────┬──────┘
            ┌────────┴────────┐
            ▼                 ▼
     ┌────────────┐    ┌────────────┐
     │    api1    │    │    api2    │  Stateless Node.js 20 + Express 5 replicas
     │  + worker  │    │  + worker  │  (expiry sweeper + saga recovery loop)
     └─────┬──────┘    └─────┬──────┘
           │                 │
           ├────────┬────────┘
           ▼        ▼
     ┌──────────┐  ┌────────────────┐
     │ MySQL 8  │  │  mock-payment  │  (HTTP provider: charge, query, void, refund)
     │ (SoT)    │  └────────────────┘
     └──────────┘
``` -->

- **Two stateless API replicas (`api1`, `api2`)** run behind `nginx`. Neither replica holds business state in memory; all stock, holds, orders, and idempotency records live in **MySQL 8** as the single source of truth.
- **Background workers in both replicas** run `expirySweeper` (releases expired `ACTIVE` reservations every 1s) and `recoveryWorker` (claims due/expired-lease saga orders with `FOR UPDATE SKIP LOCKED` every 1s).

## 2. Data Model

- `nodes (id, type, lat, lng)`: 5 `WAREHOUSE` and 200 `STORE` nodes.
- `inventory (node_id, sku, initial_qty, available, reserved, sold, safety_stock)`: Primary key `(node_id, sku)` with database `CHECK (available + reserved + sold = initial_qty)` and non-negative counters.
- `reservations (id, status, lat, lng, expires_at, created_at)` and `reservation_lines (reservation_id, node_id, sku, qty)`: Tracks 5-minute holds (`ACTIVE -> IN_CHECKOUT -> CONSUMED | RELEASED | EXPIRED`).
- `orders (id, reservation_id UNIQUE, state, amount_minor, version, attempts, lease_until, next_run_at)` and `shipments (order_id, node_id, sku, qty)` and `order_events`: Orchestrated saga state, lease timer, optimistic fencing version, and audit log.
- `idempotency_keys (scope, idem_key, request_hash, status, order_id, response_code, response_body)`: Stores `IN_PROGRESS` before execution and `TEXT` `response_body` on completion so replays are byte-identical.

## 3. Consistency Model

- **Isolation level**: `READ COMMITTED` on every transaction (no gap-lock inflation; conditional updates evaluate against the latest committed row).
- **Zero oversell**: Stock is reserved with an atomic conditional update per `(node_id, sku)`:
  ```sql
  UPDATE inventory
  SET available = available - ?, reserved = reserved + ?
  WHERE node_id = ? AND sku = ? AND available - safety_stock >= ?;
  ```
  If `affectedRows = 0`, the transaction rolls back to a `SAVEPOINT` and re-plans up to 3 times before returning `409 OUT_OF_STOCK`.
- **Deadlock avoidance**: Multi-line reservations, releases, and confirmations always lock `inventory` rows in sorted `(node_id, sku)` ascending order, and `withTransaction` retries MySQL errors `1213` (deadlock) and `1205` (lock wait timeout).
- **Node selection at reservation time**: Because carts hold physical inventory for 5 minutes across shared store/warehouse stock, nodes are selected when creating the hold (`POST /reservations`, or inline during `POST /checkout`), and confirmed into `shipments` upon payment.
- **Allocator**: Iterative deepening on shipment count `k = 1, 2, ...` with branch-and-bound on the unfilled SKU with fewest candidate nodes, capacity lower-bound pruning, and distance pruning (`50 ms` time cap falling back to most-coverage greedy).

## 4. Failure Modes & Mitigations

| Failure Mode | Mitigation |
|---|---|
| **Replica killed mid-saga (`kill -9`)** | State is saved in `orders` before every external call. Once the 10s `lease_until` passes, the surviving replica claims the row via `FOR UPDATE SKIP LOCKED`, increments `version`, and finishes or compensates. |
| **Stale replica wakes up late** | Every saga state update checks `WHERE id = ? AND state = ? AND version = ?`. If `affectedRows = 0`, the stale owner rolls back. |
| **Payment timeout (`PAYMENT_UNKNOWN`)** | Checkout persists `PAYMENT_UNKNOWN` (`202`), keeps stock reserved, and `recoveryWorker` queries the provider with `orderId` as the idempotency key. |
| **Late charge after timeout** | Before releasing stock for an uncharged `PAYMENT_UNKNOWN` order, the worker calls `/void`. Mock payment records `VOIDED` and rejects any late-arriving `/charge` (`409`). If `/void` discovers it was already `CHARGED`, the saga proceeds to `PAID -> CONFIRMED`. |
| **Provider outage (5xx / network down)** | Orders remain in `PAYMENT_UNKNOWN` or `REFUND_PENDING` with stock held and exponential backoff (`2^attempts` seconds, capped at 60s). |
| **Deadlock / lock wait timeout** | Sorted `(node_id, sku)` lock ordering prevents cycles; `withTransaction` retries `1213`/`1205` up to 5 times. |
| **Duplicate / concurrent requests** | `INSERT INTO idempotency_keys ... IN_PROGRESS` serializes duplicates (`1062` waits/polls for `DONE`). Body mismatches return `422`. If a replica crashes mid-checkout, the recovery worker finalizes `idempotency_keys` by `order_id`. |
| **Expiry sweeper racing checkout** | Both run conditional updates under DB time `NOW(3)`: checkout requires `status = 'ACTIVE' AND expires_at > NOW(3)`, while sweeper claims `status = 'ACTIVE' AND expires_at <= NOW(3) FOR UPDATE SKIP LOCKED`. Exactly one succeeds. |
| **MySQL restart** | All durable state is in InnoDB; in-flight uncommitted transactions roll back automatically, and `recoveryWorker` resumes committed `PAYMENT_PENDING`/`PAYMENT_UNKNOWN`/`PAID`/`REFUND_PENDING` orders on reconnect. |

## 5. Deliberate Trade-offs & Scope Boundaries

- **Single MySQL instance**: Simple transactional guarantees across stock, orders, and idempotency keys, at the cost of MySQL being a single point of failure and hot `(node_id, sku)` rows serializing writes.
- **Left out on purpose**: Hot-SKU counter sharding, allocation explanation API, user authentication, frontend UI, and automated MySQL primary/replica failover.
