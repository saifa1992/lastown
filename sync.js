const { Pool } = require('pg');

let pool = null;
let syncInFlight = false;

function hasValidDatabaseUrl() {
  const url = String(process.env.DATABASE_URL || '').trim();
  if (!url) return false;
  if (url.includes('YOUR_USER') || url.includes('YOUR_ENDPOINT')) return false;
  return url.startsWith('postgres://') || url.startsWith('postgresql://');
}

function getPool() {
  if (!hasValidDatabaseUrl()) return null;
  if (!pool) {
    pool = new Pool({
      connectionString: process.env.DATABASE_URL,
      connectionTimeoutMillis: 6000,
      idleTimeoutMillis: 15000,
      max: 3
    });
  }
  return pool;
}

async function pullFromNeon(client, db) {
  if (typeof db.upsertRemoteSnapshot !== 'function') return 0;

  const [catRes, prodRes, userRes, orderRes, itemRes] = await Promise.all([
    client.query('SELECT id, name, updated_at FROM categories ORDER BY id ASC'),
    client.query('SELECT id, sku, name, price, category, stock_qty, updated_at FROM products ORDER BY id ASC'),
    client.query('SELECT id, name, role, password, can_exit_kiosk, active, updated_at FROM users ORDER BY id ASC'),
    client.query(`SELECT id, date, subtotal, discount_pct, discount_val, tax_val, total, payment_method, change_given, operator_name, updated_at FROM orders ORDER BY date DESC LIMIT 500`),
    client.query(`SELECT oi.id, oi.order_id, oi.product_id, oi.sku, oi.name, oi.price, oi.qty FROM order_items oi JOIN orders o ON o.id=oi.order_id ORDER BY oi.id ASC`)
  ]);

  db.upsertRemoteSnapshot({
    categories: catRes.rows,
    products: prodRes.rows,
    users: userRes.rows,
    orders: orderRes.rows,
    orderItems: itemRes.rows
  });

  return catRes.rows.length + prodRes.rows.length + userRes.rows.length + orderRes.rows.length + itemRes.rows.length;
}

async function syncToNeon(db) {
  const pendingBefore = db.getPendingSyncCounts();

  if (!hasValidDatabaseUrl()) {
    return {
      ok: false,
      offlineOrUnconfigured: true,
      message: 'Neon DATABASE_URL not configured — running offline on SQLite.',
      pending: pendingBefore
    };
  }

  if (syncInFlight) {
    return {
      ok: false,
      busy: true,
      message: 'Sync already in progress.',
      pending: pendingBefore
    };
  }

  syncInFlight = true;
  const pgPool = getPool();
  let client = null;

  try {
    const batch = db.getUnsyncedBatch(50);
    const totalInBatch =
      batch.categories.length +
      batch.products.length +
      batch.stockAdjustments.length +
      batch.orders.length +
      batch.users.length;

    client = await pgPool.connect();

    if (totalInBatch > 0) {
      await client.query('BEGIN');

      const syncedIds = {
        categoryIds: [],
        productIds: [],
        adjustmentIds: [],
        orderIds: [],
        userIds: []
      };

      for (const cat of batch.categories) {
        await client.query(
          `INSERT INTO categories (id, name, updated_at)
           VALUES ($1, $2, $3)
           ON CONFLICT (name) DO UPDATE
           SET updated_at = EXCLUDED.updated_at`,
          [cat.id, cat.name, cat.updated_at]
        );
        syncedIds.categoryIds.push(cat.id);
      }

      for (const prod of batch.products) {
        await client.query(
          `INSERT INTO products (id, sku, name, price, category, stock_qty, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (sku) DO UPDATE
           SET name = EXCLUDED.name,
               price = EXCLUDED.price,
               category = EXCLUDED.category,
               stock_qty = EXCLUDED.stock_qty,
               updated_at = EXCLUDED.updated_at`,
          [prod.id, prod.sku, prod.name, prod.price, prod.category, prod.stock_qty, prod.updated_at]
        );
        syncedIds.productIds.push(prod.id);
      }

      for (const adj of batch.stockAdjustments) {
        await client.query(
          `INSERT INTO stock_adjustments (
             id, product_id, sku, product_name, reason, qty_change, new_stock_qty, note, operator_name, created_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
           ON CONFLICT (id) DO UPDATE
           SET new_stock_qty = EXCLUDED.new_stock_qty,
               note = EXCLUDED.note`,
          [
            adj.id,
            adj.product_id,
            adj.sku,
            adj.product_name,
            adj.reason,
            adj.qty_change,
            adj.new_stock_qty,
            adj.note || '',
            adj.operator_name,
            adj.created_at
          ]
        );
        syncedIds.adjustmentIds.push(adj.id);
      }

      for (const ord of batch.orders) {
        await client.query(
          `INSERT INTO orders (
             id, date, subtotal, discount_pct, discount_val, tax_val, total,
             payment_method, change_given, operator_name, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
           ON CONFLICT (id) DO UPDATE
           SET total = EXCLUDED.total,
               payment_method = EXCLUDED.payment_method,
               updated_at = EXCLUDED.updated_at`,
          [
            ord.id,
            ord.date,
            ord.subtotal,
            ord.discount_pct,
            ord.discount_val,
            ord.tax_val,
            ord.total,
            ord.payment_method,
            ord.change_given,
            ord.operator_name,
            ord.updated_at
          ]
        );
        syncedIds.orderIds.push(ord.id);
      }

      for (const item of batch.orderItems) {
        await client.query(
          `INSERT INTO order_items (order_id, product_id, sku, name, price, qty)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [item.order_id, item.product_id, item.sku, item.name, item.price, item.qty]
        );
      }

      for (const usr of batch.users) {
        await client.query(
          `INSERT INTO users (id, name, role, password, can_exit_kiosk, active, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7)
           ON CONFLICT (name) DO NOTHING`,
          [usr.id, usr.name, usr.role, usr.password, usr.can_exit_kiosk, usr.active, usr.updated_at]
        );
        syncedIds.userIds.push(usr.id);
      }

      await client.query('COMMIT');
      db.markBatchSynced(syncedIds);
    }

    const pulled = await pullFromNeon(client, db);

    return {
      ok: true,
      pushed: totalInBatch,
      pulled,
      syncedAt: new Date().toISOString(),
      message: `Synced ${totalInBatch} pushed / ${pulled} pulled with Neon.`,
      pending: db.getPendingSyncCounts()
    };
  } catch (err) {
    if (client) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback errors when connection dropped
      }
    }
    return {
      ok: false,
      offline: true,
      message: `Offline or Neon unreachable — kept in SQLite: ${err.message}`,
      pending: db.getPendingSyncCounts()
    };
  } finally {
    if (client) client.release();
    syncInFlight = false;
  }
}

module.exports = {
  syncToNeon,
  hasValidDatabaseUrl
};