-- MutualElite Neon PostgreSQL Schema (POS Back Office + Guest House)
-- Run this in your Neon SQL Editor before starting the online/API server.

CREATE TABLE IF NOT EXISTS categories (
  id BIGINT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  updated_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS products (
  id BIGINT PRIMARY KEY,
  sku TEXT UNIQUE NOT NULL,
  name TEXT NOT NULL,
  price NUMERIC(12,2) NOT NULL,
  category TEXT NOT NULL,
  stock_qty INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS stock_adjustments (
  id BIGINT PRIMARY KEY,
  product_id BIGINT NOT NULL,
  sku TEXT NOT NULL,
  product_name TEXT NOT NULL,
  reason TEXT NOT NULL,
  qty_change INTEGER NOT NULL,
  new_stock_qty INTEGER NOT NULL,
  note TEXT DEFAULT '',
  operator_name TEXT NOT NULL DEFAULT 'Administrator',
  created_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS orders (
  id TEXT PRIMARY KEY,
  date TEXT NOT NULL,
  subtotal NUMERIC(12,2) NOT NULL,
  discount_pct NUMERIC(5,2) NOT NULL DEFAULT 0,
  discount_val NUMERIC(12,2) NOT NULL DEFAULT 0,
  tax_val NUMERIC(12,2) NOT NULL DEFAULT 0,
  total NUMERIC(12,2) NOT NULL,
  payment_method TEXT NOT NULL,
  change_given NUMERIC(12,2) NOT NULL DEFAULT 0,
  operator_name TEXT NOT NULL DEFAULT 'Administrator',
  updated_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS order_items (
  id SERIAL PRIMARY KEY,
  order_id TEXT NOT NULL,
  product_id BIGINT,
  sku TEXT NOT NULL,
  name TEXT NOT NULL,
  price NUMERIC(12,2) NOT NULL,
  qty INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS users (
  id BIGINT PRIMARY KEY,
  name TEXT UNIQUE NOT NULL,
  role TEXT NOT NULL,
  password TEXT NOT NULL,
  can_exit_kiosk INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1,
  updated_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 1
);

-- Guest House shared state & bookings so Admin Hub, Guest House POS, and POS Back Office see live updates online
CREATE TABLE IF NOT EXISTS guesthouse_rooms (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Available',
  active_booking_id BIGINT,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS guesthouse_bookings (
  id BIGINT PRIMARY KEY,
  room_id INTEGER NOT NULL REFERENCES guesthouse_rooms(id),
  room_name TEXT NOT NULL,
  guest_name TEXT NOT NULL,
  package_type TEXT NOT NULL,
  amount NUMERIC(12,2) NOT NULL,
  cashier_name TEXT NOT NULL,
  checked_in_at TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'Active',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_id TEXT
);

CREATE UNIQUE INDEX IF NOT EXISTS guesthouse_bookings_request_id_uq ON guesthouse_bookings(request_id) WHERE request_id IS NOT NULL;

ALTER TABLE categories ALTER COLUMN id TYPE BIGINT;
ALTER TABLE products ALTER COLUMN id TYPE BIGINT;
ALTER TABLE stock_adjustments ALTER COLUMN id TYPE BIGINT;
ALTER TABLE stock_adjustments ALTER COLUMN product_id TYPE BIGINT;
ALTER TABLE users ALTER COLUMN id TYPE BIGINT;
ALTER TABLE order_items ALTER COLUMN product_id TYPE BIGINT;
ALTER TABLE products ALTER COLUMN price TYPE NUMERIC(12,2) USING ROUND(price::numeric,2);
ALTER TABLE orders ALTER COLUMN subtotal TYPE NUMERIC(12,2) USING ROUND(subtotal::numeric,2);
ALTER TABLE orders ALTER COLUMN discount_pct TYPE NUMERIC(5,2) USING ROUND(discount_pct::numeric,2);
ALTER TABLE orders ALTER COLUMN discount_val TYPE NUMERIC(12,2) USING ROUND(discount_val::numeric,2);
ALTER TABLE orders ALTER COLUMN tax_val TYPE NUMERIC(12,2) USING ROUND(tax_val::numeric,2);
ALTER TABLE orders ALTER COLUMN total TYPE NUMERIC(12,2) USING ROUND(total::numeric,2);
ALTER TABLE orders ALTER COLUMN change_given TYPE NUMERIC(12,2) USING ROUND(change_given::numeric,2);
ALTER TABLE order_items ALTER COLUMN price TYPE NUMERIC(12,2) USING ROUND(price::numeric,2);
ALTER TABLE guesthouse_bookings ALTER COLUMN amount TYPE NUMERIC(12,2) USING ROUND(amount::numeric,2);
CREATE UNIQUE INDEX IF NOT EXISTS users_name_lower_uq ON users (LOWER(name));
ALTER TABLE guesthouse_bookings ADD COLUMN IF NOT EXISTS request_id TEXT;

CREATE TABLE IF NOT EXISTS guesthouse_meta (
  id INTEGER PRIMARY KEY DEFAULT 1,
  cashier_name TEXT NOT NULL DEFAULT 'Cashier 1',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

INSERT INTO guesthouse_meta (id, cashier_name)
VALUES (1, 'Cashier 1')
ON CONFLICT (id) DO NOTHING;

INSERT INTO guesthouse_rooms (id, name, status, active_booking_id)
VALUES
  (1, 'Room 1', 'Available', NULL),
  (2, 'Room 2', 'Available', NULL),
  (3, 'Room 3', 'Available', NULL),
  (4, 'Room 4', 'Available', NULL),
  (5, 'Room 5', 'Available', NULL),
  (6, 'Room 6', 'Available', NULL)
ON CONFLICT (id) DO NOTHING;
