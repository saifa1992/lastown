const path = require('path');
const os = require('os');
const crypto = require('crypto');
const Database = require('better-sqlite3');

function resolveDatabasePath() {
  const fs = require('fs');
  let target = process.env.MUTUALELITE_DB_PATH;
  if (!target) {
    let userData;
    try { userData = require('electron').app.getPath('userData'); } catch {}
    if (!userData) {
      const base = process.platform === 'win32' ? (process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'))
        : process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support')
        : (process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'));
      userData = path.join(base, 'LastownUnifiedPOS');
    }
    target = path.join(userData, 'mutualelite.db');
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (!fs.existsSync(target)) {
    const candidates = [process.env.MUTUALELITE_LEGACY_DB_PATH, path.join(__dirname, 'mutualelite.db')];
    if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'mutualelite.db'));
    if (process.execPath) candidates.push(path.join(path.dirname(process.execPath), 'mutualelite.db'));
    const legacy = candidates.find(candidate => candidate && fs.existsSync(candidate) && path.resolve(candidate) !== path.resolve(target));
    if (legacy) {
      // The old app must be closed so its WAL is stable before migration.
      fs.copyFileSync(legacy, target);
      for (const suffix of ['-wal', '-shm']) if (fs.existsSync(legacy + suffix)) fs.copyFileSync(legacy + suffix, target + suffix);
    }
  }
  return target;
}

const dbPath = resolveDatabasePath();
const db = new Database(dbPath);

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const derived = crypto.scryptSync(String(password), salt, 64);
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`;
}

function verifyPassword(password, stored) {
  const value = String(stored || '');
  if (!value.startsWith('scrypt$')) return value === String(password || '');
  const [, saltHex, hashHex] = value.split('$');
  try {
    const expected = Buffer.from(hashHex, 'hex');
    const actual = crypto.scryptSync(String(password || ''), Buffer.from(saltHex, 'hex'), expected.length);
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch { return false; }
}

db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS categories (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    sku TEXT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    category TEXT NOT NULL,
    stock_qty INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS stock_adjustments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL,
    sku TEXT NOT NULL,
    product_name TEXT NOT NULL,
    reason TEXT NOT NULL CHECK(reason IN ('Received Stock', 'Damaged', 'Loss', 'Inventory Count')),
    qty_change INTEGER NOT NULL,
    new_stock_qty INTEGER NOT NULL,
    note TEXT DEFAULT '',
    operator_name TEXT NOT NULL DEFAULT 'Administrator',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced INTEGER NOT NULL DEFAULT 0,
    FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    date TEXT NOT NULL,
    subtotal REAL NOT NULL,
    discount_pct REAL NOT NULL DEFAULT 0,
    discount_val REAL NOT NULL DEFAULT 0,
    tax_val REAL NOT NULL DEFAULT 0,
    total REAL NOT NULL,
    payment_method TEXT NOT NULL,
    change_given REAL NOT NULL DEFAULT 0,
    operator_name TEXT NOT NULL DEFAULT 'Administrator',
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS order_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    order_id TEXT NOT NULL,
    product_id INTEGER,
    sku TEXT NOT NULL,
    name TEXT NOT NULL,
    price REAL NOT NULL,
    qty INTEGER NOT NULL,
    FOREIGN KEY (order_id) REFERENCES orders(id) ON DELETE CASCADE
  );

  CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('Administrator', 'Cashier')),
    password TEXT NOT NULL,
    can_exit_kiosk INTEGER NOT NULL DEFAULT 0,
    active INTEGER NOT NULL DEFAULT 1,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS guesthouse_outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    action TEXT NOT NULL,
    payload TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','synced','conflict')),
    last_error TEXT DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    synced_at TEXT
  );
`);

// Keep cloud item identifiers separate from SQLite's local autoincrement IDs.
// The two databases allocate IDs independently and may legitimately overlap.
try { db.exec('ALTER TABLE products ADD COLUMN remote_id TEXT'); } catch {}
try { db.exec('ALTER TABLE order_items ADD COLUMN remote_id TEXT'); } catch {}
db.exec('CREATE UNIQUE INDEX IF NOT EXISTS order_items_remote_id_uq ON order_items(remote_id) WHERE remote_id IS NOT NULL');

function ensureDefaultAdministrator() {
  const defaultHash = hashPassword('1234');
  const existing = db.prepare(`SELECT id, password, active, can_exit_kiosk FROM users WHERE LOWER(name) = LOWER('Administrator') LIMIT 1`).get();
  if (!existing) {
    db.prepare(`
      INSERT INTO users (name, role, password, can_exit_kiosk, active, updated_at, synced)
      VALUES ('Administrator', 'Administrator', ?, 1, 1, datetime('now'), 0)
    `).run(defaultHash);
    return;
  }
  // Never reset an existing administrator password during app startup.
  // The default credential is created only for a genuinely new local database.
  return;
}

ensureDefaultAdministrator();

// --- CATEGORY QUERIES ---
function getCategories() {
  return db.prepare('SELECT * FROM categories ORDER BY name ASC').all();
}

function addCategory(name) {
  const clean = String(name || '').trim();
  if (!clean || clean.length > 80) throw new Error('Category name must be 1–80 characters.');
  const exists = db.prepare('SELECT id FROM categories WHERE LOWER(name) = LOWER(?)').get(clean);
  if (exists) throw new Error('Category already exists.');

  db.prepare(`
    INSERT INTO categories (name, updated_at, synced)
    VALUES (?, datetime('now'), 0)
  `).run(clean);

  return getCategories();
}

function deleteCategory(id) {
  db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  return getCategories();
}

// --- AUTH & USER QUERIES ---
function hasUsers() {
  return db.prepare('SELECT COUNT(*) AS count FROM users').get().count > 0;
}

function bootstrapAdmin({ name, password }) {
  const cleanName = String(name || '').trim();
  const cleanPassword = String(password || '');
  if (!cleanName || cleanName.length > 80 || cleanPassword.length < 4 || cleanPassword.length > 128) {
    throw new Error('Administrator name and password (4–128 characters) are required.');
  }
  const existing = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?)').get(cleanName);
  if (existing) {
    db.prepare(`
      UPDATE users
      SET role = 'Administrator', password = ?, can_exit_kiosk = 1, active = 1, updated_at = datetime('now'), synced = 0
      WHERE id = ?
    `).run(hashPassword(cleanPassword), existing.id);
    return db.prepare('SELECT id, name, role, can_exit_kiosk, active FROM users WHERE id = ?').get(existing.id);
  }
  const info = db.prepare(`
    INSERT INTO users (name, role, password, can_exit_kiosk, active, updated_at, synced)
    VALUES (?, 'Administrator', ?, 1, 1, datetime('now'), 0)
  `).run(cleanName, hashPassword(cleanPassword));
  return db.prepare('SELECT id, name, role, can_exit_kiosk, active FROM users WHERE id = ?').get(info.lastInsertRowid);
}

function getUsers() {
  return db.prepare(`
    SELECT id, name, role, can_exit_kiosk, active, updated_at
    FROM users
    ORDER BY CASE WHEN role = 'Administrator' THEN 0 ELSE 1 END, id ASC
  `).all();
}

function authenticateUser(userIdOrPayload, maybePassword) {
  const isObj = userIdOrPayload && typeof userIdOrPayload === 'object';
  const userId = isObj ? Number(userIdOrPayload.userId) : Number(userIdOrPayload);
  const username = isObj ? String(userIdOrPayload.username || '').trim() : '';
  const password = isObj ? String(userIdOrPayload.password || '') : String(maybePassword || '');

  const user = username
    ? db.prepare(`
        SELECT id, name, role, password, can_exit_kiosk, active
        FROM users
        WHERE LOWER(name) = LOWER(?) AND active = 1
        LIMIT 1
      `).get(username)
    : db.prepare(`
        SELECT id, name, role, password, can_exit_kiosk, active
        FROM users
        WHERE id = ? AND active = 1
        LIMIT 1
      `).get(userId);

  if (!user || !verifyPassword(password, user.password)) return null;
  if (!String(user.password).startsWith('scrypt$')) {
    db.prepare("UPDATE users SET password = ?, updated_at = datetime('now'), synced = 0 WHERE id = ?").run(hashPassword(password), user.id);
  }
  const cleanUser = { ...user };
  delete cleanUser.password;
  return cleanUser;
}

function verifyAdminPin(password) {
  const admin = db.prepare(`
    SELECT id, name, role, password
    FROM users
    WHERE active = 1 AND can_exit_kiosk = 1
  `).all();
  return admin.some((user) => verifyPassword(password, user.password));
}

function addUser({ name, role, password, can_exit_kiosk }) {
  const cleanName = String(name || '').trim();
  const cleanRole = role === 'Administrator' ? 'Administrator' : 'Cashier';
  const cleanPassword = String(password || '');
  const exitFlag = cleanRole === 'Administrator' ? 1 : (can_exit_kiosk ? 1 : 0);

  if (!cleanName || cleanName.length > 80 || cleanPassword.length < 4 || cleanPassword.length > 128) {
    throw new Error('Username and a password of at least 4 characters are required.');
  }

  const existing = db.prepare('SELECT id FROM users WHERE LOWER(name) = LOWER(?)').get(cleanName);
  if (existing) {
    throw new Error('A user with that username already exists.');
  }

  const info = db.prepare(`
    INSERT INTO users (name, role, password, can_exit_kiosk, active, updated_at, synced)
    VALUES (?, ?, ?, ?, 1, datetime('now'), 0)
  `).run(cleanName, cleanRole, hashPassword(cleanPassword), exitFlag);

  return db.prepare(`
    SELECT id, name, role, can_exit_kiosk, active, updated_at
    FROM users WHERE id = ?
  `).get(info.lastInsertRowid);
}

function changePassword({ userId, currentPassword, newPassword }) {
  const cleanNew = String(newPassword || '');
  if (cleanNew.length < 4 || cleanNew.length > 128) {
    throw new Error('New password must be at least 4 characters.');
  }

  const target = db.prepare('SELECT id, password FROM users WHERE id = ?').get(userId);
  if (!target) throw new Error('User not found.');
  if (!verifyPassword(currentPassword, target.password)) {
    throw new Error('Current password is incorrect.');
  }

  db.prepare(`
    UPDATE users
    SET password = ?, updated_at = datetime('now'), synced = 0
    WHERE id = ?
  `).run(hashPassword(cleanNew), userId);

  return true;
}

function toggleUserActive(userId) {
  const target = db.prepare('SELECT id, role, active FROM users WHERE id = ?').get(userId);
  if (!target) throw new Error('User not found.');

  if (target.role === 'Administrator' && target.active === 1) {
    const activeAdmins = db.prepare(`
      SELECT COUNT(*) AS count FROM users WHERE role = 'Administrator' AND active = 1
    `).get().count;
    if (activeAdmins <= 1) {
      throw new Error('Cannot deactivate the last active Administrator.');
    }
  }

  const nextActive = target.active === 1 ? 0 : 1;
  db.prepare(`
    UPDATE users SET active = ?, updated_at = datetime('now'), synced = 0 WHERE id = ?
  `).run(nextActive, userId);

  return getUsers();
}

function deleteUser(userId) {
  const target = db.prepare('SELECT id, role FROM users WHERE id = ?').get(userId);
  if (!target) throw new Error('User not found.');

  if (target.role === 'Administrator') {
    const adminCount = db.prepare(`
      SELECT COUNT(*) AS count FROM users WHERE role = 'Administrator'
    `).get().count;
    if (adminCount <= 1) {
      throw new Error('Cannot delete the primary Administrator account.');
    }
  }

  db.prepare('DELETE FROM users WHERE id = ?').run(userId);
  return getUsers();
}

// --- PRODUCT & STOCK ADJUSTMENT QUERIES ---
function getProducts() {
  return db.prepare('SELECT * FROM products ORDER BY id DESC').all();
}

function addProduct({ sku, name, price, category, stock_qty = 0 }) {
  const cleanCat = String(category || '').trim();
  const cleanSku = String(sku || '').trim();
  const cleanName = String(name || '').trim();
  const cleanPrice = Number(price);
  const cleanStock = Number(stock_qty);
  if (!cleanCat) throw new Error('Please select or create a category first.');
  if (!cleanSku || !cleanName || cleanName.length > 160 || cleanSku.length > 80 || !Number.isFinite(cleanPrice) || cleanPrice <= 0 || !Number.isSafeInteger(cleanStock) || cleanStock < 0) {
    throw new Error('Enter a valid SKU, name, positive price and non-negative whole stock quantity.');
  }

  db.prepare(`
    INSERT OR IGNORE INTO categories (name, updated_at, synced)
    VALUES (?, datetime('now'), 0)
  `).run(cleanCat);

  const info = db.prepare(`
    INSERT INTO products (sku, name, price, category, stock_qty, updated_at, synced)
    VALUES (@sku, @name, @price, @category, @stock_qty, datetime('now'), 0)
  `).run({ sku: cleanSku, name: cleanName, price: cleanPrice, category: cleanCat, stock_qty: cleanStock });

  return db.prepare('SELECT * FROM products WHERE id = ?').get(info.lastInsertRowid);
}

function updateProductPrice(productId, newPrice) {
  const numPrice = Number(newPrice);
  if (!Number.isFinite(numPrice) || numPrice <= 0) {
    throw new Error('Price must be greater than 0.');
  }

  const info = db.prepare(`
    UPDATE products
    SET price = ?, updated_at = datetime('now'), synced = 0
    WHERE id = ?
  `).run(numPrice, productId);

  if (info.changes === 0) {
    throw new Error('Item not found.');
  }

  return getProducts();
}

const VALID_REASONS = ['Received Stock', 'Damaged', 'Loss', 'Inventory Count'];

const adjustStockTx = db.transaction(({ productId, reason, quantity, note, operatorName }) => {
  if (!VALID_REASONS.includes(reason)) {
    throw new Error('Invalid stock adjustment reason.');
  }

  const prod = db.prepare('SELECT * FROM products WHERE id = ?').get(productId);
  if (!prod) throw new Error('Product not found.');

  const parsedQty = Number(quantity);
  if (!Number.isSafeInteger(parsedQty) || parsedQty < 0) throw new Error('Stock quantity must be a non-negative whole number.');
  const numQty = parsedQty;
  let nextStock = Number(prod.stock_qty || 0);
  let qtyChange = 0;

  if (reason === 'Received Stock') {
    nextStock = prod.stock_qty + numQty;
    qtyChange = numQty;
  } else if (reason === 'Damaged' || reason === 'Loss') {
    nextStock = Math.max(0, prod.stock_qty - numQty);
    qtyChange = nextStock - prod.stock_qty;
  } else if (reason === 'Inventory Count') {
    nextStock = numQty;
    qtyChange = nextStock - prod.stock_qty;
  }

  db.prepare(`
    UPDATE products
    SET stock_qty = ?, updated_at = datetime('now'), synced = 0
    WHERE id = ?
  `).run(nextStock, productId);

  db.prepare(`
    INSERT INTO stock_adjustments (
      product_id, sku, product_name, reason, qty_change, new_stock_qty, note, operator_name, created_at, synced
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), 0)
  `).run(
    prod.id,
    prod.sku,
    prod.name,
    reason,
    qtyChange,
    nextStock,
    String(note || '').trim(),
    operatorName || 'Administrator'
  );

  return {
    products: getProducts(),
    adjustments: getStockAdjustments()
  };
});

function getStockAdjustments() {
  return db.prepare('SELECT * FROM stock_adjustments ORDER BY id DESC LIMIT 50').all();
}

// --- ORDER QUERIES ---
function getOrders() {
  const orders = db.prepare('SELECT * FROM orders ORDER BY rowid DESC').all();
  const selectItems = db.prepare('SELECT * FROM order_items WHERE order_id = ?');

  return orders.map((ord) => ({
    id: ord.id,
    date: ord.date,
    subtotal: ord.subtotal,
    discountPct: ord.discount_pct,
    discountVal: ord.discount_val,
    taxVal: ord.tax_val,
    total: ord.total,
    paymentMethod: ord.payment_method,
    changeGiven: ord.change_given,
    operatorName: ord.operator_name,
    items: selectItems.all(ord.id)
  }));
}

const createOrderTx = db.transaction((order) => {
  if (!order || !order.id || !Array.isArray(order.items) || order.items.length < 1) throw new Error('A valid order with items is required.');
  if (order.items.some(item => !Number.isSafeInteger(Number(item.qty)) || Number(item.qty) <= 0 || !Number.isFinite(Number(item.price)) || Number(item.price) < 0 || !String(item.name || '').trim())) throw new Error('Order contains invalid items.');
  const gross = order.items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0);
  const discountPct = Number(order.discountPct || 0);
  const expectedTotal = gross * (1 - discountPct / 100);
  const financialValues = ['subtotal','discountVal','taxVal','total','changeGiven'].map(key => Number(order[key] || 0));
  if (financialValues.some(value => !Number.isFinite(value) || value < 0) || !Number.isFinite(Number(order.total)) || Number(order.changeGiven || 0) < 0 || discountPct < 0 || discountPct > 100 || Math.abs(expectedTotal - Number(order.total)) > 0.03 || Math.abs(Number(order.subtotal || 0) + Number(order.taxVal || 0) - Number(order.total)) > 0.03 || Math.abs(Number(order.discountVal || 0) - gross * discountPct / 100) > 0.03) throw new Error('Order totals do not match the item prices, discount and VAT.');
  if (!['Cash', 'Card', 'Mobile'].includes(String(order.paymentMethod))) throw new Error('Invalid payment method.');
  db.prepare(`
    INSERT INTO orders (
      id, date, subtotal, discount_pct, discount_val, tax_val, total,
      payment_method, change_given, operator_name, updated_at, synced
    ) VALUES (
      @id, @date, @subtotal, @discountPct, @discountVal, @taxVal, @total,
      @paymentMethod, @changeGiven, @operatorName, datetime('now'), 0
    )
  `).run({
    id: order.id,
    date: order.date,
    subtotal: order.subtotal,
    discountPct: order.discountPct || 0,
    discountVal: order.discountVal || 0,
    taxVal: order.taxVal || 0,
    total: order.total,
    paymentMethod: order.paymentMethod,
    changeGiven: order.changeGiven || 0,
    operatorName: order.operatorName || 'Administrator'
  });

  const insertItem = db.prepare(`
    INSERT INTO order_items (order_id, product_id, sku, name, price, qty)
    VALUES (@order_id, @product_id, @sku, @name, @price, @qty)
  `);

  const decrementStock = db.prepare(`
    UPDATE products
    SET stock_qty = stock_qty - @qty, updated_at = datetime('now'), synced = 0
    WHERE id = @id AND stock_qty >= @qty
  `);

  for (const item of order.items) {
    insertItem.run({
      order_id: order.id,
      product_id: item.id,
      sku: item.sku || 'ME-ITEM',
      name: item.name,
      price: item.price,
      qty: item.qty
    });
    if (item.id) {
      const changed = decrementStock.run({ id: item.id, qty: item.qty });
      if (changed.changes !== 1) throw new Error(`Insufficient stock for ${String(item.name || 'item')}.`);
    }
  }

  return order;
});

// --- NEON SYNC HELPERS (SQLITE = SOURCE OF TRUTH) ---
function getPendingSyncCounts() {
  const categories = db.prepare('SELECT COUNT(*) AS count FROM categories WHERE synced = 0').get().count;
  const products = db.prepare('SELECT COUNT(*) AS count FROM products WHERE synced = 0').get().count;
  const stockAdjustments = db.prepare('SELECT COUNT(*) AS count FROM stock_adjustments WHERE synced = 0').get().count;
  const orders = db.prepare('SELECT COUNT(*) AS count FROM orders WHERE synced = 0').get().count;
  const users = db.prepare('SELECT COUNT(*) AS count FROM users WHERE synced = 0').get().count;

  return {
    categories,
    products,
    stockAdjustments,
    orders,
    users,
    totalPending: categories + products + stockAdjustments + orders + users
  };
}

function getUnsyncedBatch(limit = 50) {
  const categories = db.prepare('SELECT * FROM categories WHERE synced = 0 ORDER BY id ASC LIMIT ?').all(limit);
  const products = db.prepare('SELECT * FROM products WHERE synced = 0 ORDER BY id ASC LIMIT ?').all(limit);
  const stockAdjustments = db.prepare('SELECT * FROM stock_adjustments WHERE synced = 0 ORDER BY id ASC LIMIT ?').all(limit);
  const orders = db.prepare('SELECT * FROM orders WHERE synced = 0 ORDER BY rowid ASC LIMIT ?').all(limit);
  const users = db.prepare('SELECT * FROM users WHERE synced = 0 ORDER BY id ASC LIMIT ?').all(limit);

  const selectOrderItems = db.prepare('SELECT * FROM order_items WHERE order_id = ? ORDER BY id ASC');
  const orderItems = [];
  for (const ord of orders) {
    const items = selectOrderItems.all(ord.id);
    for (const item of items) {
      orderItems.push(item);
    }
  }

  return {
    categories,
    products,
    stockAdjustments,
    orders,
    orderItems,
    users
  };
}

const markBatchSyncedTx = db.transaction(({
  categoryIds = [],
  productIds = [],
  adjustmentIds = [],
  orderIds = [],
  userIds = []
}) => {
  if (categoryIds.length > 0) {
    const stmt = db.prepare('UPDATE categories SET synced = 1 WHERE id = ?');
    for (const id of categoryIds) stmt.run(id);
  }
  if (productIds.length > 0) {
    const stmt = db.prepare('UPDATE products SET synced = 1 WHERE id = ?');
    for (const id of productIds) stmt.run(id);
  }
  if (adjustmentIds.length > 0) {
    const stmt = db.prepare('UPDATE stock_adjustments SET synced = 1 WHERE id = ?');
    for (const id of adjustmentIds) stmt.run(id);
  }
  if (orderIds.length > 0) {
    const stmt = db.prepare('UPDATE orders SET synced = 1 WHERE id = ?');
    for (const id of orderIds) stmt.run(id);
  }
  if (userIds.length > 0) {
    const stmt = db.prepare('UPDATE users SET synced = 1 WHERE id = ?');
    for (const id of userIds) stmt.run(id);
  }
});

const upsertRemoteSnapshotTx = db.transaction(({ categories = [], products = [], users = [], orders = [], orderItems = [] }) => {
  const upsertCategory = db.prepare(`
    INSERT INTO categories (name, updated_at, synced)
    VALUES (?, ?, 1)
    ON CONFLICT(name) DO UPDATE SET
      updated_at = excluded.updated_at,
      synced = 1
    WHERE categories.synced = 1
  `);

  const upsertProduct = db.prepare(`
    INSERT INTO products (sku, name, price, category, stock_qty, updated_at, synced, remote_id)
    VALUES (?, ?, ?, ?, ?, ?, 1, ?)
    ON CONFLICT(sku) DO UPDATE SET
      name = excluded.name,
      price = excluded.price,
      category = excluded.category,
      stock_qty = excluded.stock_qty,
      updated_at = excluded.updated_at,
      remote_id = excluded.remote_id,
      synced = 1
    WHERE products.synced = 1
  `);

  const upsertUser = db.prepare(`
    INSERT INTO users (name, role, password, can_exit_kiosk, active, updated_at, synced)
    VALUES (?, ?, ?, ?, ?, ?, 1)
    ON CONFLICT(name) DO UPDATE SET
      role = excluded.role,
      password = excluded.password,
      can_exit_kiosk = excluded.can_exit_kiosk,
      active = excluded.active,
      updated_at = excluded.updated_at,
      synced = 1
    WHERE users.synced = 1
  `);

  for (const cat of categories) {
    if (!cat || !cat.name) continue;
    upsertCategory.run(
      String(cat.name).trim(),
      String(cat.updated_at || new Date().toISOString())
    );
  }

  for (const prod of products) {
    if (!prod || !prod.sku || !prod.name) continue;
    upsertProduct.run(
      String(prod.sku).trim(),
      String(prod.name).trim(),
      Number(prod.price || 0),
      String(prod.category || 'Uncategorized').trim(),
      Number(prod.stock_qty || 0),
      String(prod.updated_at || new Date().toISOString()),
      prod.id == null ? null : String(prod.id)
    );
  }

  for (const usr of users) {
    if (!usr || !usr.name || !usr.password) continue;
    upsertUser.run(
      String(usr.name).trim(),
      usr.role === 'Administrator' ? 'Administrator' : 'Cashier',
      String(usr.password),
      usr.can_exit_kiosk ? 1 : 0,
      usr.active === 0 ? 0 : 1,
      String(usr.updated_at || new Date().toISOString())
    );
  }

  // Cloud orders are imported idempotently. Locally-created unsynced orders always win.
  const upsertOrder = db.prepare(`
    INSERT INTO orders (id,date,subtotal,discount_pct,discount_val,tax_val,total,payment_method,change_given,operator_name,updated_at,synced)
    VALUES (@id,@date,@subtotal,@discount_pct,@discount_val,@tax_val,@total,@payment_method,@change_given,@operator_name,@updated_at,1)
    ON CONFLICT(id) DO UPDATE SET
      date=excluded.date, subtotal=excluded.subtotal, discount_pct=excluded.discount_pct,
      discount_val=excluded.discount_val, tax_val=excluded.tax_val, total=excluded.total,
      payment_method=excluded.payment_method, change_given=excluded.change_given,
      operator_name=excluded.operator_name, updated_at=excluded.updated_at, synced=1
    WHERE orders.synced=1
  `);
  const insertItem = db.prepare(`
    INSERT OR IGNORE INTO order_items (remote_id,order_id,product_id,sku,name,price,qty)
    VALUES (@remote_id,@order_id,@product_id,@sku,@name,@price,@qty)
  `);
  const importedOrderIds = new Set();
  for (const ord of orders) {
    if (!ord || ord.id === undefined || ord.id === null) continue;
    const id = String(ord.id);
    const exists = db.prepare('SELECT synced FROM orders WHERE id=?').get(id);
    if (exists && Number(exists.synced) === 0) continue;
    upsertOrder.run({
      id, date: String(ord.date || new Date().toISOString()),
      subtotal: Number(ord.subtotal || 0), discount_pct: Number(ord.discount_pct || 0),
      discount_val: Number(ord.discount_val || 0), tax_val: Number(ord.tax_val || 0),
      total: Number(ord.total || 0), payment_method: String(ord.payment_method || 'Cash'),
      change_given: Number(ord.change_given || 0), operator_name: String(ord.operator_name || 'Cashier'),
      updated_at: String(ord.updated_at || ord.date || new Date().toISOString())
    });
    importedOrderIds.add(id);
  }
  for (const item of orderItems) {
    if (!item || !importedOrderIds.has(String(item.order_id))) continue;
    insertItem.run({
      remote_id: String(item.id), order_id: String(item.order_id),
      product_id: item.product_id == null ? null : Number(item.product_id),
      sku: String(item.sku || ''), name: String(item.name || 'Item'),
      price: Number(item.price || 0), qty: Number(item.qty || 0)
    });
  }
});

async function createBackup(retain = 14) {
  const fs = require('fs');
  const backupDir = path.join(path.dirname(dbPath), 'backups');
  fs.mkdirSync(backupDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const destination = path.join(backupDir, `mutualelite-${stamp}.db`);
  await db.backup(destination);
  const backups = fs.readdirSync(backupDir).filter(name => /^mutualelite-.*\.db$/.test(name)).sort().reverse();
  for (const old of backups.slice(Math.max(1, retain))) fs.rmSync(path.join(backupDir, old), { force: true });
  return destination;
}

function queueGuestHouseAction(action, payload) {
  const allowed = ['checkin', 'checkout', 'status', 'cashier', 'reset'];
  if (!allowed.includes(action)) throw new Error('Invalid Guest House action.');
  const info = db.prepare('INSERT INTO guesthouse_outbox (action, payload) VALUES (?, ?)').run(action, JSON.stringify(payload || {}));
  return Number(info.lastInsertRowid);
}
function getPendingGuestHouseActions(limit = 50) {
  return db.prepare("SELECT * FROM guesthouse_outbox WHERE status = 'pending' ORDER BY id ASC LIMIT ?").all(limit).map(row => ({...row, payload: JSON.parse(row.payload)}));
}
function markGuestHouseActionSynced(id) {
  db.prepare("UPDATE guesthouse_outbox SET status='synced', synced_at=datetime('now'), last_error='' WHERE id=?").run(id);
}
function markGuestHouseActionConflict(id, message) {
  db.prepare("UPDATE guesthouse_outbox SET status='conflict', last_error=? WHERE id=?").run(String(message || 'Conflict').slice(0, 500), id);
}
function getGuestHouseSyncStatus() {
  return db.prepare("SELECT status, COUNT(*) AS count FROM guesthouse_outbox GROUP BY status").all();
}

module.exports = {
  dbPath,
  close: () => db.close(),
  hasUsers,
  bootstrapAdmin,
  getCategories,
  addCategory,
  deleteCategory,
  getUsers,
  authenticateUser,
  verifyAdminPin,
  addUser,
  changePassword,
  toggleUserActive,
  deleteUser,
  getProducts,
  getRemoteProductIdBySku: (sku) => {
    const row = db.prepare('SELECT remote_id FROM products WHERE sku = ?').get(String(sku || '').trim());
    return row && row.remote_id != null ? String(row.remote_id) : null;
  },
  addProduct,
  updateProductPrice,
  adjustStock: (payload) => adjustStockTx(payload),
  getStockAdjustments,
  getOrders,
  createOrder: (order) => createOrderTx(order),
  getPendingSyncCounts,
  getUnsyncedBatch,
  markBatchSynced: (ids) => markBatchSyncedTx(ids),
  upsertRemoteSnapshot: (snapshot) => upsertRemoteSnapshotTx(snapshot),
  queueGuestHouseAction, getPendingGuestHouseActions, markGuestHouseActionSynced, markGuestHouseActionConflict, getGuestHouseSyncStatus, createBackup
};