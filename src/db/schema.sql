CREATE TABLE nodes (
  id    INT PRIMARY KEY,
  type  ENUM('WAREHOUSE','STORE') NOT NULL,
  lat   DECIMAL(9,6) NOT NULL,
  lng   DECIMAL(9,6) NOT NULL
);

CREATE TABLE inventory (
  node_id      INT NOT NULL,
  sku          VARCHAR(32) NOT NULL,
  initial_qty  INT NOT NULL,
  available    INT NOT NULL,
  reserved     INT NOT NULL DEFAULT 0,
  sold         INT NOT NULL DEFAULT 0,
  safety_stock INT NOT NULL DEFAULT 0,
  PRIMARY KEY (node_id, sku),
  KEY idx_inventory_sku (sku, node_id),
  FOREIGN KEY (node_id) REFERENCES nodes(id),
  CHECK (available >= 0 AND reserved >= 0 AND sold >= 0 AND safety_stock >= 0),
  CHECK (available + reserved + sold = initial_qty)
);

CREATE TABLE reservations (
  id         CHAR(36) PRIMARY KEY,
  status     ENUM('ACTIVE','IN_CHECKOUT','CONSUMED','RELEASED','EXPIRED') NOT NULL,
  lat        DECIMAL(9,6) NOT NULL,
  lng        DECIMAL(9,6) NOT NULL,
  expires_at DATETIME(3) NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_reservations_expiry (status, expires_at)
);

CREATE TABLE reservation_lines (
  reservation_id CHAR(36) NOT NULL,
  node_id        INT NOT NULL,
  sku            VARCHAR(32) NOT NULL,
  qty            INT NOT NULL,
  PRIMARY KEY (reservation_id, node_id, sku),
  FOREIGN KEY (reservation_id) REFERENCES reservations(id),
  CHECK (qty > 0)
);

CREATE TABLE orders (
  id             CHAR(36) PRIMARY KEY,
  reservation_id CHAR(36) NOT NULL UNIQUE,
  state          ENUM('PAYMENT_PENDING','PAYMENT_UNKNOWN','PAID','CONFIRMED',
                      'PAYMENT_DECLINED','PAYMENT_FAILED','REFUND_PENDING','FAILED') NOT NULL,
  amount_minor   BIGINT NOT NULL,
  version        INT NOT NULL DEFAULT 0,
  attempts       INT NOT NULL DEFAULT 0,
  lease_until    DATETIME(3) NOT NULL,
  next_run_at    DATETIME(3) NOT NULL,
  created_at     DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_orders_due (state, next_run_at, lease_until),
  FOREIGN KEY (reservation_id) REFERENCES reservations(id)
);

CREATE TABLE shipments (
  order_id CHAR(36) NOT NULL,
  node_id  INT NOT NULL,
  sku      VARCHAR(32) NOT NULL,
  qty      INT NOT NULL,
  PRIMARY KEY (order_id, node_id, sku),
  FOREIGN KEY (order_id) REFERENCES orders(id)
);

CREATE TABLE idempotency_keys (
  scope         VARCHAR(40) NOT NULL,
  idem_key      VARCHAR(128) NOT NULL,
  request_hash  CHAR(64) NOT NULL,
  status        ENUM('IN_PROGRESS','DONE') NOT NULL,
  order_id      CHAR(36) NULL,
  response_code SMALLINT NULL,
  response_body TEXT NULL, -- TEXT, not JSON, so replays are byte-identical
  PRIMARY KEY (scope, idem_key),
  KEY idx_idem_order (order_id)
);

CREATE TABLE order_events (
  id         BIGINT AUTO_INCREMENT PRIMARY KEY,
  order_id   CHAR(36) NOT NULL,
  from_state VARCHAR(32) NULL,
  to_state   VARCHAR(32) NOT NULL,
  detail     VARCHAR(255) NULL,
  at         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY idx_events_order (order_id)
);