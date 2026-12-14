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

    if (totalInBatch === 0) {
      return {
        ok: true,
        pushed: 0,
        message: 'All local SQLite records are synced with Neon.',
        pending: db.getPendingSyncCounts()
      };
    }

    client = await pgPool.connect();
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
        `INSERT INTO order_items (id, order_id, product_id, sku, name, price, qty)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (id) DO NOTHING`,
        [item.id, item.order_id, item.product_id, item.sku, item.name, item.price, item.qty]
      );
    }

    for (const usr of batch.users) {
      await client.query(
        `INSERT INTO users (id, name, role, password, can_exit_kiosk, active, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7)
         ON CONFLICT (name) DO UPDATE
         SET role = EXCLUDED.role,
             password = EXCLUDED.password,
             can_exit_kiosk = EXCLUDED.can_exit_kiosk,
             active = EXCLUDED.active,
             updated_at = EXCLUDED.updated_at`,
        [usr.id, usr.name, usr.role, usr.password, usr.can_exit_kiosk, usr.active, usr.updated_at]
      );
      syncedIds.userIds.push(usr.id);
    }

    await client.query('COMMIT');
    db.markBatchSynced(syncedIds);

    return {
      ok: true,
      pushed: totalInBatch,
      syncedAt: new Date().toISOString(),
      message: `Synced ${totalInBatch} record(s) to Neon.`,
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