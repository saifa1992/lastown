const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const express = require('express');
const { Pool } = require('pg');

function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;

  const lines = fs.readFileSync(envPath, 'utf8').split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx === -1) continue;

    const key = trimmed.slice(0, eqIdx).trim();
    let val = trimmed.slice(eqIdx + 1).trim();

    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }

    if (!(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadEnvFile();

const app = express();
const PORT = Number(process.env.PORT || 3000);
const PROJECT_ROOT = __dirname;
const JWT_SECRET = String(process.env.JWT_SECRET || '');
const TOKEN_TTL_SECONDS = 60 * 60 * 8;
const loginAttempts = new Map();

const pool = process.env.DATABASE_URL
  ? new Pool({
      connectionString: process.env.DATABASE_URL,
      max: 5,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 30000
    })
  : null;
if (pool) pool.on('error', () => console.error('Unexpected idle PostgreSQL client error.'));

const GH_RATES = {
  'Day Rest': 150,
  'Night': 350
};

app.disable('x-powered-by');
app.set('trust proxy', 1);
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('Cache-Control', 'no-store');
  if (process.env.NODE_ENV === 'production') res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  next();
});
const allowedOrigins = new Set(String(process.env.CORS_ORIGINS || '').split(',').map(x => x.trim()).filter(Boolean));
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (origin && allowedOrigins.has(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Idempotency-Key');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  }
  if (req.method === 'OPTIONS') return res.sendStatus(204);
  next();
});
app.use(express.json({ limit: '10mb' }));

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
function signToken(user) {
  if (!JWT_SECRET || JWT_SECRET.length < 32) throw new Error('JWT_SECRET must be configured with at least 32 characters.');
  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const header = b64({ alg: 'HS256', typ: 'JWT' });
  const payload = b64({ sub: String(user.id), name: user.name, role: user.role, iat: Math.floor(Date.now()/1000), exp: Math.floor(Date.now()/1000) + TOKEN_TTL_SECONDS });
  const body = `${header}.${payload}`;
  const signature = crypto.createHmac('sha256', JWT_SECRET).update(body).digest('base64url');
  return `${body}.${signature}`;
}
function verifyToken(token) {
  if (!JWT_SECRET || JWT_SECRET.length < 32) return null;
  const parts = String(token || '').split('.');
  if (parts.length !== 3) return null;
  const body = `${parts[0]}.${parts[1]}`;
  const expected = crypto.createHmac('sha256', JWT_SECRET).update(body).digest();
  let supplied;
  try { supplied = Buffer.from(parts[2], 'base64url'); } catch { return null; }
  if (expected.length !== supplied.length || !crypto.timingSafeEqual(expected, supplied)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!payload.sub || !payload.exp || payload.exp <= Math.floor(Date.now()/1000)) return null;
    return payload;
  } catch { return null; }
}
async function authenticate(req, res, next) {
  const header = String(req.headers.authorization || '');
  const cookieHeader = String(req.headers.cookie || '');
  const cookieToken = cookieHeader.split(';').map(part => part.trim()).find(part => part.startsWith('lastown_session='))?.slice('lastown_session='.length) || '';
  let token = header.startsWith('Bearer ') ? header.slice(7) : cookieToken;
  try { token = decodeURIComponent(token); } catch { return res.status(401).json({ ok: false, error: 'Authentication required or session expired.' }); }
  const claims = verifyToken(token);
  if (!claims || !pool) return res.status(401).json({ ok: false, error: 'Authentication required or session expired.' });
  try {
    const result = await pool.query('SELECT id,name,role,can_exit_kiosk,active FROM users WHERE id=$1 LIMIT 1', [Number(claims.sub)]);
    if (!result.rows.length || Number(result.rows[0].active) !== 1) return res.status(401).json({ ok: false, error: 'Account is inactive or session expired.' });
    req.auth = { ...claims, name: result.rows[0].name, role: result.rows[0].role, can_exit_kiosk: result.rows[0].can_exit_kiosk, active: result.rows[0].active };
    next();
  } catch { return res.status(503).json({ ok: false, error: 'Authentication service temporarily unavailable.' }); }
}
function requireRole(...roles) {
  return (req, res, next) => roles.includes(req.auth?.role) ? next() : res.status(403).json({ ok: false, error: 'Insufficient permissions.' });
}
function loginRateLimit(req, res, next) {
  const key = `${req.ip}:${String(req.body?.userId || req.body?.username || 'setup')}`;
  const now = Date.now();
  const current = loginAttempts.get(key) || { count: 0, resetAt: now + 15 * 60 * 1000 };
  if (current.resetAt <= now) { current.count = 0; current.resetAt = now + 15 * 60 * 1000; }
  if (current.count >= 10) return res.status(429).json({ ok: false, error: 'Too many login attempts. Try again later.' });
  current.count += 1; loginAttempts.set(key, current);
  if (loginAttempts.size > 5000) for (const [k, v] of loginAttempts) if (v.resetAt <= now) loginAttempts.delete(k);
  next();
}
app.use('/api', (req, res, next) => {
  if (req.path === '/health' || req.path === '/auth/login' || req.path === '/auth/bootstrap') return next();
  authenticate(req, res, next);
});
app.use('/api', (req, res, next) => {
  const p = req.path;
  if (p === '/users' || p.startsWith('/users/')) {
    if (p === '/users/change-password') return next();
    return requireRole('Administrator')(req, res, next);
  }
  if (['/categories', '/products', '/stock/adjust'].includes(p) || /^\/(categories|products)\//.test(p)) {
    if (req.method === 'GET') return next();
    return requireRole('Administrator')(req, res, next);
  }
  if (p === '/stock/adjustments' || p === '/orders' || p.startsWith('/orders/')) return next();
  if (p.startsWith('/guesthouse/')) {
    if (p === '/guesthouse/reset' || p === '/guesthouse/cashier' || p === '/guesthouse/rooms' || p === '/guesthouse/import') return requireRole('Administrator')(req, res, next);
    return next();
  }
  next();
});

async function ensureSchema() {
  if (!pool) return;
  await pool.query(`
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

    ALTER TABLE categories ALTER COLUMN id TYPE BIGINT;
    ALTER TABLE products ALTER COLUMN id TYPE BIGINT;
    ALTER TABLE stock_adjustments ALTER COLUMN id TYPE BIGINT;
    ALTER TABLE stock_adjustments ALTER COLUMN product_id TYPE BIGINT;
    ALTER TABLE users ALTER COLUMN id TYPE BIGINT;
    CREATE UNIQUE INDEX IF NOT EXISTS users_name_lower_uq ON users (LOWER(name));
    ALTER TABLE order_items ALTER COLUMN product_id TYPE BIGINT;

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
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    ALTER TABLE guesthouse_bookings ADD COLUMN IF NOT EXISTS request_id TEXT;
    CREATE UNIQUE INDEX IF NOT EXISTS guesthouse_bookings_request_id_uq ON guesthouse_bookings(request_id) WHERE request_id IS NOT NULL;
    ALTER TABLE products ALTER COLUMN price TYPE NUMERIC(12,2) USING ROUND(price::numeric,2);
    ALTER TABLE orders ALTER COLUMN subtotal TYPE NUMERIC(12,2) USING ROUND(subtotal::numeric,2);
    ALTER TABLE orders ALTER COLUMN discount_pct TYPE NUMERIC(5,2) USING ROUND(discount_pct::numeric,2);
    ALTER TABLE orders ALTER COLUMN discount_val TYPE NUMERIC(12,2) USING ROUND(discount_val::numeric,2);
    ALTER TABLE orders ALTER COLUMN tax_val TYPE NUMERIC(12,2) USING ROUND(tax_val::numeric,2);
    ALTER TABLE orders ALTER COLUMN total TYPE NUMERIC(12,2) USING ROUND(total::numeric,2);
    ALTER TABLE orders ALTER COLUMN change_given TYPE NUMERIC(12,2) USING ROUND(change_given::numeric,2);
    ALTER TABLE order_items ALTER COLUMN price TYPE NUMERIC(12,2) USING ROUND(price::numeric,2);
    ALTER TABLE guesthouse_bookings ALTER COLUMN amount TYPE NUMERIC(12,2) USING ROUND(amount::numeric,2);

    CREATE TABLE IF NOT EXISTS guesthouse_meta (
      id INTEGER PRIMARY KEY DEFAULT 1,
      cashier_name TEXT NOT NULL DEFAULT 'Cashier 1',
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS cashier_cash_movements (
      id BIGSERIAL PRIMARY KEY,
      cashier_user_id BIGINT,
      cashier_name TEXT NOT NULL,
      amount NUMERIC(12,2) NOT NULL CHECK (amount > 0),
      reason TEXT NOT NULL,
      recorded_by TEXT NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    );

    CREATE TABLE IF NOT EXISTS shift_reports (
      id TEXT PRIMARY KEY,
      shift_date TEXT NOT NULL,
      closed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      closed_by TEXT NOT NULL,
      operator_name TEXT NOT NULL,
      order_count INTEGER NOT NULL DEFAULT 0,
      gross_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      net_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      vat_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      cash_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      card_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      mobile_total NUMERIC(12,2) NOT NULL DEFAULT 0,
      notes TEXT DEFAULT ''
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
  `);
}

function requireDb(res) {
  if (!pool) {
    res.status(503).json({
      ok: false,
      offline: true,
      error: 'DATABASE_URL is not configured on the server.'
    });
    return false;
  }
  return true;
}

app.get('/api/health', async (_req, res) => {
  if (!pool) return res.status(503).json({ ok: false, dbConnected: false, ready: false });
  try {
    await pool.query('SELECT 1');
    return res.json({ ok: true, dbConnected: true, authConfigured: JWT_SECRET.length >= 32, ready: JWT_SECRET.length >= 32 });
  } catch {
    return res.status(503).json({ ok: false, dbConnected: false, ready: false });
  }
});

app.get('/api/auth/me', (req, res) => {
  return res.json({
    ok: true,
    user: {
      id: Number(req.auth.sub),
      name: req.auth.name,
      role: req.auth.role,
      can_exit_kiosk: req.auth.can_exit_kiosk,
      active: req.auth.active
    }
  });
});

app.post('/api/auth/bootstrap', loginRateLimit, async (req, res) => {
  if (!requireDb(res)) return;
  const setupKey = String(process.env.INITIAL_ADMIN_SETUP_KEY || '');
  const providedKey = String(req.body?.setupKey || '');
  const expectedKeyHash = crypto.createHash('sha256').update(setupKey).digest();
  const providedKeyHash = crypto.createHash('sha256').update(providedKey).digest();
  if (setupKey.length < 24 || !crypto.timingSafeEqual(expectedKeyHash, providedKeyHash)) {
    return res.status(403).json({ ok: false, error: 'Initial administrator setup is not authorised.' });
  }
  try {
    const count = await pool.query('SELECT COUNT(*)::int AS count FROM users');
    if (count.rows[0].count !== 0) return res.status(409).json({ ok: false, error: 'Administrator setup has already been completed.' });
    const name = String(req.body?.name || '').trim();
    const password = String(req.body?.password || '');
    if (!name || name.length > 80 || password.length < 12 || password.length > 128) return res.status(400).json({ ok: false, error: 'Name and a password of 12–128 characters are required.' });
    const id = Date.now() * 1000 + crypto.randomInt(0, 1000);
    const { rows } = await pool.query(
      `INSERT INTO users (id, name, role, password, can_exit_kiosk, active, updated_at, synced)
       VALUES ($1,$2,'Administrator',$3,1,1,$4,1) RETURNING id,name,role,can_exit_kiosk,active`,
      [id, name, hashPassword(password), new Date().toISOString()]
    );
    return res.status(201).json({ ok: true, user: rows[0] });
  } catch {
    return res.status(500).json({ ok: false, error: 'Administrator setup failed.' });
  }
});

app.post('/api/auth/login', loginRateLimit, async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const userId = Number(req.body?.userId);
    const username = String(req.body?.username || '').trim();
    const password = String(req.body?.password || '');
    if (((!Number.isSafeInteger(userId) || userId <= 0) && !username) || username.length > 80 || password.length < 1 || password.length > 128) return res.status(400).json({ ok: false, error: 'A valid username or user ID and password are required.' });
    const query = username
      ? await pool.query(`SELECT id,name,role,password,can_exit_kiosk,active FROM users WHERE LOWER(name)=LOWER($1) AND active=1 LIMIT 1`, [username])
      : await pool.query(`SELECT id,name,role,password,can_exit_kiosk,active FROM users WHERE id=$1 AND active=1 LIMIT 1`, [userId]);
    const { rows } = query;
    if (!rows.length || !verifyPassword(password, rows[0].password)) return res.status(401).json({ ok: false, error: 'Invalid username or password.' });
    const user = rows[0];
    if (!String(user.password).startsWith('scrypt$')) {
      await pool.query('UPDATE users SET password=$1, updated_at=$2 WHERE id=$3', [hashPassword(password), new Date().toISOString(), user.id]);
    }
    delete user.password;
    const token = signToken(user);
    res.cookie('lastown_session', token, { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/', maxAge: TOKEN_TTL_SECONDS * 1000 });
    return res.json({ ok: true, expiresIn: TOKEN_TTL_SECONDS, user, ...(req.get('x-electron-client') === '1' ? { token } : {}) });
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'Login service unavailable.' });
  }
});

app.post('/api/auth/logout', (_req, res) => { res.clearCookie('lastown_session', { httpOnly: true, secure: process.env.NODE_ENV === 'production', sameSite: 'strict', path: '/' }); return res.json({ ok: true }); });

app.get('/api/users', async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    const { rows } = await pool.query(
      `SELECT id, name, role, can_exit_kiosk, active, updated_at
       FROM users
       ORDER BY CASE WHEN role = 'Administrator' THEN 0 ELSE 1 END, id ASC`
    );
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/users', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const cleanName = String(req.body?.name || '').trim();
    const cleanRole = req.body?.role === 'Administrator' ? 'Administrator' : 'Cashier';
    const cleanPassword = String(req.body?.password || '');
    const exitFlag = cleanRole === 'Administrator' ? 1 : (req.body?.can_exit_kiosk ? 1 : 0);

    if (!cleanName || cleanName.length > 80 || cleanPassword.length < 12 || cleanPassword.length > 128) {
      return res.status(400).json({ error: 'Username and password (12–128 characters) required.' });
    }
    const duplicate = await pool.query('SELECT id FROM users WHERE LOWER(name)=LOWER($1) LIMIT 1', [cleanName]);
    if (duplicate.rows.length) return res.status(409).json({ error: 'A user with that username already exists.' });

    const id = Date.now() * 1000 + crypto.randomInt(0, 1000);
    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO users (id, name, role, password, can_exit_kiosk, active, updated_at, synced)
       VALUES ($1, $2, $3, $4, $5, 1, $6, 1)`,
      [id, cleanName, cleanRole, hashPassword(cleanPassword), exitFlag, now]
    );

    const { rows } = await pool.query(
      `SELECT id, name, role, can_exit_kiosk, active, updated_at FROM users WHERE id = $1`,
      [id]
    );
    return res.status(201).json(rows[0]);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

// --- CASHIER CASH CONTROL: administrator-only cash taken from a cashier ---
app.get('/api/cash-control/withdrawals', requireRole('Administrator'), async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const limit = Math.min(200, Math.max(1, Number(req.query.limit) || 100));
    const { rows } = await pool.query(
      `SELECT id, cashier_user_id, cashier_name, amount, reason, recorded_by, created_at
       FROM cashier_cash_movements ORDER BY created_at DESC, id DESC LIMIT $1`, [limit]
    );
    return res.json(rows);
  } catch { return res.status(500).json({ ok: false, error: 'Could not load cash movement records.' }); }
});

app.post('/api/cash-control/withdrawals', requireRole('Administrator'), async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const cashierUserId = req.body?.cashierUserId == null ? null : Number(req.body.cashierUserId);
    const cashierName = String(req.body?.cashierName || '').trim();
    const amount = Number(req.body?.amount);
    const reason = String(req.body?.reason || '').trim();
    if (!cashierName || cashierName.length > 80 || !Number.isFinite(amount) || amount <= 0 || amount > 1000000 || !reason || reason.length > 500) {
      return res.status(400).json({ error: 'Select a cashier and enter a valid amount and reason.' });
    }
    if (cashierUserId) {
      const user = await pool.query(`SELECT id,name,role,active FROM users WHERE id=$1`, [cashierUserId]);
      if (!user.rows.length || user.rows[0].role !== 'Cashier' || Number(user.rows[0].active) !== 1) return res.status(400).json({ error: 'Selected cashier account is not active.' });
    }
    const { rows } = await pool.query(
      `INSERT INTO cashier_cash_movements (cashier_user_id,cashier_name,amount,reason,recorded_by)
       VALUES ($1,$2,$3,$4,$5)
       RETURNING id,cashier_user_id,cashier_name,amount,reason,recorded_by,created_at`,
      [cashierUserId, cashierName, amount.toFixed(2), reason, req.auth.name]
    );
    return res.status(201).json(rows[0]);
  } catch { return res.status(500).json({ ok: false, error: 'Could not record cash movement.' }); }
});

// --- SHIFT CLOSE & DAILY SALES REPORTS ---
app.get('/api/shifts/reports', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const limit = Math.min(100, Math.max(1, Number(req.query.limit) || 25));
    const { rows } = await pool.query(
      `SELECT id, shift_date, closed_at, closed_by, operator_name, order_count,
              gross_total, net_total, vat_total, cash_total, card_total, mobile_total, notes
       FROM shift_reports
       ORDER BY closed_at DESC
       LIMIT $1`,
      [limit]
    );
    return res.json({
      ok: true,
      reports: rows.map((r) => ({
        id: r.id,
        shiftDate: r.shift_date,
        closedAt: r.closed_at,
        closedBy: r.closed_by,
        operatorName: r.operator_name,
        orderCount: Number(r.order_count || 0),
        grossTotal: Number(r.gross_total || 0),
        netTotal: Number(r.net_total || 0),
        vatTotal: Number(r.vat_total || 0),
        byMethod: {
          Cash: Number(r.cash_total || 0),
          Card: Number(r.card_total || 0),
          Mobile: Number(r.mobile_total || 0)
        },
        notes: r.notes || ''
      }))
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Could not load shift reports.' });
  }
});

app.post('/api/shifts/close', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const body = req.body || {};
    const shiftDate = String(body.shiftDate || new Date().toISOString().slice(0, 10)).trim().slice(0, 32);
    const operatorName = String(body.operatorName || req.auth?.name || 'Administrator').trim().slice(0, 80);
    const closedBy = String(req.auth?.name || operatorName).trim().slice(0, 80);
    const notes = String(body.notes || '').trim().slice(0, 500);

    const orderCount = Math.max(0, Math.floor(Number(body.orderCount) || 0));
    const grossTotal = Number(body.grossTotal);
    const netTotal = Number(body.netTotal);
    const vatTotal = Number(body.vatTotal);
    const cashTotal = Number(body.byMethod?.Cash ?? body.cashTotal ?? 0);
    const cardTotal = Number(body.byMethod?.Card ?? body.cardTotal ?? 0);
    const mobileTotal = Number(body.byMethod?.Mobile ?? body.mobileTotal ?? 0);

    const numericFields = [grossTotal, netTotal, vatTotal, cashTotal, cardTotal, mobileTotal];
    if (numericFields.some((n) => !Number.isFinite(n) || n < 0 || n > 100000000)) {
      return res.status(400).json({ ok: false, error: 'Invalid shift sales totals.' });
    }

    const reportId = String(body.id || `SHF-${Date.now()}-${crypto.randomInt(100, 999)}`).slice(0, 64);

    const { rows } = await pool.query(
      `INSERT INTO shift_reports (
         id, shift_date, closed_by, operator_name, order_count,
         gross_total, net_total, vat_total, cash_total, card_total, mobile_total, notes
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
       ON CONFLICT (id) DO UPDATE SET
         notes = EXCLUDED.notes
       RETURNING id, shift_date, closed_at, closed_by, operator_name, order_count,
                 gross_total, net_total, vat_total, cash_total, card_total, mobile_total, notes`,
      [
        reportId,
        shiftDate,
        closedBy,
        operatorName,
        orderCount,
        grossTotal.toFixed(2),
        netTotal.toFixed(2),
        vatTotal.toFixed(2),
        cashTotal.toFixed(2),
        cardTotal.toFixed(2),
        mobileTotal.toFixed(2),
        notes
      ]
    );

    const saved = rows[0];
    return res.status(201).json({
      ok: true,
      report: {
        id: saved.id,
        shiftDate: saved.shift_date,
        closedAt: saved.closed_at,
        closedBy: saved.closed_by,
        operatorName: saved.operator_name,
        orderCount: Number(saved.order_count || 0),
        grossTotal: Number(saved.gross_total || 0),
        netTotal: Number(saved.net_total || 0),
        vatTotal: Number(saved.vat_total || 0),
        byMethod: {
          Cash: Number(saved.cash_total || 0),
          Card: Number(saved.card_total || 0),
          Mobile: Number(saved.mobile_total || 0)
        },
        notes: saved.notes || ''
      }
    });
  } catch {
    return res.status(500).json({ ok: false, error: 'Could not close shift.' });
  }
});


app.post('/api/users/change-password', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { userId, currentPassword, newPassword } = req.body || {};
    if (req.auth.role !== 'Administrator' && Number(userId) !== Number(req.auth.sub)) return res.status(403).json({ error: 'You can only change your own password.' });
    if (String(newPassword || '').length < 12 || String(newPassword || '').length > 128) {
      return res.status(400).json({ error: 'New password must be 12–128 characters.' });
    }
    const { rows } = await pool.query(`SELECT id, password FROM users WHERE id = $1`, [Number(userId)]);
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    if (!verifyPassword(currentPassword, rows[0].password)) {
      return res.status(400).json({ error: 'Current password is incorrect.' });
    }
    await pool.query(
      `UPDATE users SET password = $1, updated_at = $2, synced = 1 WHERE id = $3`,
      [hashPassword(newPassword), new Date().toISOString(), Number(userId)]
    );
    return res.json(true);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/users/:id/toggle-active', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const userId = Number(req.params.id);
    const { rows } = await pool.query(`SELECT id, role, active FROM users WHERE id = $1`, [userId]);
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    const target = rows[0];
    if (target.role === 'Administrator' && target.active === 1) {
      const adminRes = await pool.query(
        `SELECT COUNT(*)::int AS count FROM users WHERE role = 'Administrator' AND active = 1`
      );
      if (adminRes.rows[0].count <= 1) {
        return res.status(400).json({ error: 'Cannot deactivate the last active Administrator.' });
      }
    }
    const nextActive = target.active === 1 ? 0 : 1;
    await pool.query(
      `UPDATE users SET active = $1, updated_at = $2, synced = 1 WHERE id = $3`,
      [nextActive, new Date().toISOString(), userId]
    );
    const allUsers = await pool.query(
      `SELECT id, name, role, can_exit_kiosk, active, updated_at
       FROM users ORDER BY CASE WHEN role = 'Administrator' THEN 0 ELSE 1 END, id ASC`
    );
    return res.json(allUsers.rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.delete('/api/users/:id', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const userId = Number(req.params.id);
    const { rows } = await pool.query(`SELECT id, role FROM users WHERE id = $1`, [userId]);
    if (!rows.length) return res.status(404).json({ error: 'User not found.' });
    if (rows[0].role === 'Administrator') {
      const adminRes = await pool.query(`SELECT COUNT(*)::int AS count FROM users WHERE role = 'Administrator'`);
      if (adminRes.rows[0].count <= 1) {
        return res.status(400).json({ error: 'Cannot delete the primary Administrator account.' });
      }
    }
    await pool.query(`DELETE FROM users WHERE id = $1`, [userId]);
    const allUsers = await pool.query(
      `SELECT id, name, role, can_exit_kiosk, active, updated_at
       FROM users ORDER BY CASE WHEN role = 'Administrator' THEN 0 ELSE 1 END, id ASC`
    );
    return res.json(allUsers.rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

// --- POS CATEGORIES ---
app.get('/api/categories', async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    const { rows } = await pool.query(`SELECT * FROM categories ORDER BY name ASC`);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/categories', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const clean = String(req.body?.name || '').trim();
    if (!clean || clean.length > 80) return res.status(400).json({ error: 'Category name must be 1–80 characters.' });
    const exists = await pool.query(`SELECT id FROM categories WHERE LOWER(name) = LOWER($1)`, [clean]);
    if (exists.rows.length) return res.status(409).json({ error: 'Category already exists.' });

    const id = Date.now() * 1000 + crypto.randomInt(0, 1000);
    await pool.query(
      `INSERT INTO categories (id, name, updated_at, synced) VALUES ($1, $2, $3, 1)`,
      [id, clean, new Date().toISOString()]
    );
    const { rows } = await pool.query(`SELECT * FROM categories ORDER BY name ASC`);
    return res.status(201).json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.delete('/api/categories/:id', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    await pool.query(`DELETE FROM categories WHERE id = $1`, [Number(req.params.id)]);
    const { rows } = await pool.query(`SELECT * FROM categories ORDER BY name ASC`);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

// --- POS PRODUCTS & STOCK ---
app.get('/api/products', async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    const { rows } = await pool.query(`SELECT * FROM products ORDER BY id DESC`);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/products', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const { sku, name, price, category, stock_qty = 0 } = req.body || {};
    const cleanCat = String(category || '').trim();
    const cleanSku = String(sku || '').trim();
    const cleanName = String(name || '').trim();
    const cleanPrice = Number(price);
    const cleanStock = Number(stock_qty);
    if (!cleanCat || cleanCat.length > 80 || !cleanSku || cleanSku.length > 80 || !cleanName || cleanName.length > 160 || !Number.isFinite(cleanPrice) || cleanPrice <= 0 || !Number.isSafeInteger(cleanStock) || cleanStock < 0) return res.status(400).json({ error: 'Valid SKU, name, category, positive price and non-negative whole stock quantity are required.' });

    const now = new Date().toISOString();
    await pool.query(
      `INSERT INTO categories (id, name, updated_at, synced)
       VALUES ($1, $2, $3, 1)
       ON CONFLICT (name) DO NOTHING`,
      [Date.now() * 1000 + crypto.randomInt(0, 1000), cleanCat, now]
    );

    const id = Date.now() * 1000 + crypto.randomInt(0, 1000);
    await pool.query(
      `INSERT INTO products (id, sku, name, price, category, stock_qty, updated_at, synced)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 1)`,
      [id, cleanSku, cleanName, cleanPrice, cleanCat, cleanStock, now]
    );

    const { rows } = await pool.query(`SELECT * FROM products WHERE id = $1`, [id]);
    return res.status(201).json(rows[0]);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.patch('/api/products/:id/price', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const numPrice = Number(req.body?.price);
    if (!Number.isFinite(numPrice) || numPrice <= 0) {
      return res.status(400).json({ error: 'Price must be greater than 0.' });
    }
    const result = await pool.query(
      `UPDATE products SET price = $1, updated_at = $2, synced = 1 WHERE id = $3`,
      [numPrice, new Date().toISOString(), Number(req.params.id)]
    );
    if (result.rowCount === 0) return res.status(404).json({ error: 'Item not found.' });
    const { rows } = await pool.query(`SELECT * FROM products ORDER BY id DESC`);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/stock/adjust', async (req, res) => {
  if (!requireDb(res)) return;
  const client = await pool.connect();
  try {
    const { productId, reason, quantity, note } = req.body || {};
    const validReasons = ['Received Stock', 'Damaged', 'Loss', 'Inventory Count'];
    if (!validReasons.includes(reason)) {
      return res.status(400).json({ error: 'Invalid stock adjustment reason.' });
    }
    if (!Number.isSafeInteger(Number(productId)) || Number(productId) <= 0 || !Number.isSafeInteger(Number(quantity)) || Number(quantity) < 0 || String(note || '').length > 500) return res.status(400).json({ error: 'Invalid product, stock quantity or note.' });

    await client.query('BEGIN');
    const prodRes = await client.query(`SELECT * FROM products WHERE id = $1 FOR UPDATE`, [Number(productId)]);
    if (!prodRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Product not found.' });
    }

    const prod = prodRes.rows[0];
    const numQty = Math.max(0, Math.floor(Number(quantity) || 0));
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

    const now = new Date().toISOString();
    await client.query(
      `UPDATE products SET stock_qty = $1, updated_at = $2, synced = 1 WHERE id = $3`,
      [nextStock, now, prod.id]
    );

    await client.query(
      `INSERT INTO stock_adjustments
       (id, product_id, sku, product_name, reason, qty_change, new_stock_qty, note, operator_name, created_at, synced)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 1)`,
      [
        Date.now() * 1000 + crypto.randomInt(0, 1000),
        prod.id,
        prod.sku,
        prod.name,
        reason,
        qtyChange,
        nextStock,
        String(note || '').trim(),
        req.auth.name || 'Administrator',
        now
      ]
    );

    await client.query('COMMIT');

    const products = (await pool.query(`SELECT * FROM products ORDER BY id DESC`)).rows;
    const adjustments = (await pool.query(`SELECT * FROM stock_adjustments ORDER BY id DESC LIMIT 50`)).rows;
    return res.json({ products, adjustments });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  } finally {
    client.release();
  }
});

app.get('/api/stock/adjustments', async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    const { rows } = await pool.query(`SELECT * FROM stock_adjustments ORDER BY id DESC LIMIT 50`);
    return res.json(rows);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

// --- POS ORDERS ---
app.get('/api/orders', async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    const ordersRes = await pool.query(`SELECT * FROM orders ORDER BY date DESC`);
    const itemsRes = await pool.query(`SELECT * FROM order_items ORDER BY id ASC`);

    const itemsByOrder = new Map();
    for (const item of itemsRes.rows) {
      if (!itemsByOrder.has(item.order_id)) itemsByOrder.set(item.order_id, []);
      itemsByOrder.get(item.order_id).push(item);
    }

    const formatted = ordersRes.rows.map((ord) => ({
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
      items: itemsByOrder.get(ord.id) || []
    }));

    return res.json(formatted);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/orders', async (req, res) => {
  if (!requireDb(res)) return;
  const order = req.body || {};
  const items = Array.isArray(order.items) ? order.items : [];
  if (!order.id || !Array.isArray(order.items) || items.length < 1 || items.length > 200) {
    return res.status(400).json({ ok: false, error: 'A unique order ID and 1–200 order items are required.' });
  }
  const validItems = items.every(item => Number.isSafeInteger(Number(item.qty)) && Number(item.qty) > 0 && Number.isFinite(Number(item.price)) && Number(item.price) >= 0 && String(item.name || '').trim());
  const amounts = ['subtotal','discountPct','discountVal','taxVal','total','changeGiven'];
  if (!validItems || amounts.some(key => order[key] !== undefined && (!Number.isFinite(Number(order[key])) || Number(order[key]) < 0))) {
    return res.status(400).json({ ok: false, error: 'Order contains invalid quantities or amounts.' });
  }
  const gross = items.reduce((sum, item) => sum + Number(item.price) * Number(item.qty), 0);
  const discountPct = Number(order.discountPct || 0);
  const expectedTotal = gross * (1 - discountPct / 100);
  if (discountPct < 0 || discountPct > 100 || Math.abs(expectedTotal - Number(order.total || 0)) > 0.03 || Math.abs(Number(order.subtotal || 0) + Number(order.taxVal || 0) - Number(order.total || 0)) > 0.03 || Math.abs(Number(order.discountVal || 0) - gross * discountPct / 100) > 0.03 || Math.abs(Number(order.taxVal || 0) - Number(order.total || 0) * 15 / 115) > 0.03 || !['Cash','Card','Mobile'].includes(String(order.paymentMethod || 'Cash'))) {
    return res.status(400).json({ ok: false, error: 'Order totals do not match the item prices, discount and VAT.' });
  }
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const inserted = await client.query(
      `INSERT INTO orders (id,date,subtotal,discount_pct,discount_val,tax_val,total,payment_method,change_given,operator_name,updated_at,synced)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1) ON CONFLICT (id) DO NOTHING RETURNING id`,
      [String(order.id), order.date || new Date().toISOString(), Number(order.subtotal || 0), Number(order.discountPct || 0), Number(order.discountVal || 0), Number(order.taxVal || 0), Number(order.total || 0), String(order.paymentMethod || 'Cash'), Number(order.changeGiven || 0), String(req.auth.name || 'Staff'), new Date().toISOString()]
    );
    if (!inserted.rowCount) {
      await client.query('COMMIT');
      return res.json({ ok: true, duplicate: true, id: String(order.id) });
    }
    for (const item of items) {
      const qty = Number(item.qty);
      if (item.id) {
        const stock = await client.query('UPDATE products SET stock_qty=stock_qty-$1, updated_at=$2, synced=1 WHERE id=$3 AND stock_qty >= $1 RETURNING id', [qty, new Date().toISOString(), Number(item.id)]);
        if (!stock.rowCount) throw new Error(`Insufficient stock for ${String(item.name).slice(0,80)}.`);
      }
      await client.query(`INSERT INTO order_items (order_id,product_id,sku,name,price,qty) VALUES ($1,$2,$3,$4,$5,$6)`, [String(order.id), item.id ? Number(item.id) : null, String(item.sku || 'ME-ITEM'), String(item.name).slice(0,160), Number(item.price), qty]);
    }
    await client.query('COMMIT');
    return res.status(201).json({ ok: true, id: String(order.id) });
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(409).json({ ok: false, error: err.message.startsWith('Insufficient stock') ? err.message : 'Order could not be saved.' });
  } finally { client.release(); }
});

// --- GUEST HOUSE SHARED ONLINE STATE ---
async function getGuestHousePayload() {
  const metaRes = await pool.query(`SELECT cashier_name FROM guesthouse_meta WHERE id = 1`);
  const roomsRes = await pool.query(`SELECT id, name, status, active_booking_id FROM guesthouse_rooms ORDER BY id ASC`);
  const bookingsRes = await pool.query(
    `SELECT id, room_id, room_name, guest_name, package_type, amount, cashier_name, checked_in_at, status
     FROM guesthouse_bookings
     ORDER BY created_at DESC, id DESC`
  );

  return {
    cashierName: metaRes.rows[0]?.cashier_name || 'Cashier 1',
    rooms: roomsRes.rows.map((r) => ({
      id: r.id,
      name: r.name,
      status: r.status,
      activeBookingId: r.active_booking_id ? String(r.active_booking_id) : null
    })),
    bookings: bookingsRes.rows.map((b) => ({
      id: String(b.id),
      roomId: b.room_id,
      roomName: b.room_name,
      guestName: b.guest_name,
      packageType: b.package_type,
      amount: Number(b.amount),
      cashierName: b.cashier_name,
      checkedInAt: b.checked_in_at,
      status: b.status
    }))
  };
}

app.get('/api/guesthouse/state', async (_req, res) => {
  if (!requireDb(res)) return;
  try {
    const state = await getGuestHousePayload();
    return res.json(state);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/guesthouse/import', requireRole('Administrator'), async (req, res) => {
  if (!requireDb(res)) return;
  const incoming = req.body || {};
  const rooms = Array.isArray(incoming.rooms) ? incoming.rooms : [];
  const bookings = Array.isArray(incoming.bookings) ? incoming.bookings : [];
  if (rooms.length < 1 || rooms.length > 100 || bookings.length > 50000) return res.status(400).json({ error: 'Guest House import has invalid room or booking counts.' });
  const roomIds = rooms.map(room => Number(room.id));
  const roomIdSet = new Set(roomIds);
  const validRooms = rooms.every(room => Number.isSafeInteger(Number(room.id)) && Number(room.id) > 0 && ['Available','Occupied','Cleaning','Maintenance'].includes(room.status)) && roomIdSet.size === rooms.length;
  const validBookings = bookings.every(booking => Number.isSafeInteger(Number(booking.roomId)) && roomIdSet.has(Number(booking.roomId)) && String(booking.guestName || '').trim().length <= 120 && ['Day Rest','Night'].includes(booking.packageType));
  if (!validRooms || !validBookings) return res.status(400).json({ error: 'Guest House import contains invalid room or booking data.' });
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const existing = await client.query('SELECT COUNT(*)::int AS count FROM guesthouse_bookings');
    const nonDefaultRooms = await client.query(`SELECT COUNT(*)::int AS count FROM guesthouse_rooms WHERE status <> 'Available' OR active_booking_id IS NOT NULL`);
    const cloudMeta = await client.query('SELECT cashier_name FROM guesthouse_meta WHERE id=1');
    if (existing.rows[0].count > 0 || nonDefaultRooms.rows[0].count > 0 || (cloudMeta.rows[0]?.cashier_name && cloudMeta.rows[0].cashier_name !== 'Cashier 1')) {
      await client.query('ROLLBACK'); return res.status(409).json({ error: 'Cloud Guest House already contains data. Import was not applied.' });
    }
    const cloudRooms = await client.query('SELECT id,name FROM guesthouse_rooms ORDER BY id');
    const roomMap = new Map(cloudRooms.rows.map(room => [Number(room.id), room]));
    if (roomMap.size !== rooms.length || roomIds.some(id => !roomMap.has(id))) throw new Error('Imported room list does not match the configured cloud rooms.');
    const activeByRoom = new Set();
    const activeIdByRoom = new Map();
    for (let bookingIndex = 0; bookingIndex < bookings.length; bookingIndex++) {
      const booking = bookings[bookingIndex];
      const roomId = Number(booking.roomId);
      if (!roomMap.has(roomId)) throw new Error('Booking references an unknown room.');
      const status = booking.status === 'Active' ? 'Active' : 'Completed';
      if (status === 'Active' && activeByRoom.has(roomId)) throw new Error('More than one active booking exists for a room.');
      const id = (BigInt(Date.now()) * 100000n + BigInt(bookingIndex + 1)).toString();
      const pkg = booking.packageType;
      await client.query(
        `INSERT INTO guesthouse_bookings (id,room_id,room_name,guest_name,package_type,amount,cashier_name,checked_in_at,status)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
        [id, roomId, roomMap.get(roomId).name, String(booking.guestName || 'Guest').trim() || 'Guest', pkg, GH_RATES[pkg], String(booking.cashierName || 'Imported').slice(0,120), String(booking.checkedInAt || '' ).slice(0,40), status]
      );
      if (status === 'Active') { activeByRoom.add(roomId); activeIdByRoom.set(roomId, id); }
    }
    for (const room of rooms) {
      const id = Number(room.id);
      if (!roomMap.has(id)) continue;
      let status = room.status;
      const activeId = activeIdByRoom.get(id) || null;
      if (activeId) status = 'Occupied';
      else if (status === 'Occupied') status = 'Available';
      await client.query('UPDATE guesthouse_rooms SET status=$1, active_booking_id=$2, updated_at=NOW() WHERE id=$3', [status, activeId, id]);
    }
    const cashierName = String(incoming.cashierName || 'Cashier 1').trim().slice(0,120) || 'Cashier 1';
    await client.query('UPDATE guesthouse_meta SET cashier_name=$1, updated_at=NOW() WHERE id=1', [cashierName]);
    await client.query('COMMIT');
    return res.status(201).json(await getGuestHousePayload());
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(400).json({ error: error.message === 'More than one active booking exists for a room.' ? error.message : 'Guest House import failed.' });
  } finally { client.release(); }
});

app.post('/api/guesthouse/checkin', async (req, res) => {
  if (!requireDb(res)) return;
  const client = await pool.connect();
  try {
    const roomId = Number(req.body?.roomId);
    const guestName = String(req.body?.guestName || '').trim() || 'Guest';
    if (!Number.isSafeInteger(roomId) || roomId <= 0 || guestName.length > 120) return res.status(400).json({ error: 'A valid room and guest name are required.' });
    if (!['Night', 'Day Rest'].includes(req.body?.packageType)) return res.status(400).json({ error: 'Invalid booking package.' });
    const packageType = req.body.packageType;
    const amount = GH_RATES[packageType];

    await client.query('BEGIN');
    const requestId = String(req.body?.requestId || '').trim();
    if (requestId.length > 128) { await client.query('ROLLBACK'); return res.status(400).json({ error: 'Invalid check-in request ID.' }); }
    if (requestId) {
      const prior = await client.query('SELECT id FROM guesthouse_bookings WHERE request_id=$1 LIMIT 1', [requestId]);
      if (prior.rows.length) { await client.query('COMMIT'); return res.json(await getGuestHousePayload()); }
    }
    const metaRes = await client.query(`SELECT cashier_name FROM guesthouse_meta WHERE id = 1`);
    const cashierName = String(req.auth?.name || metaRes.rows[0]?.cashier_name || 'Staff');

    const roomRes = await client.query(`SELECT * FROM guesthouse_rooms WHERE id = $1 FOR UPDATE`, [roomId]);
    if (!roomRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Room not found.' });
    }

    const room = roomRes.rows[0];
    if (requestId) {
      const priorAfterLock = await client.query('SELECT id FROM guesthouse_bookings WHERE request_id=$1 LIMIT 1', [requestId]);
      if (priorAfterLock.rows.length) { await client.query('COMMIT'); return res.json(await getGuestHousePayload()); }
    }
    if (room.status !== 'Available') {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: `${room.name} is not available.` });
    }

    const bookingId = Date.now() * 1000 + crypto.randomInt(0, 1000);
    const checkedInAt = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

    await client.query(
      `INSERT INTO guesthouse_bookings
       (id, room_id, room_name, guest_name, package_type, amount, cashier_name, checked_in_at, status, request_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'Active', $9)`,
      [bookingId, room.id, room.name, guestName, packageType, amount, cashierName, checkedInAt, requestId || null]
    );

    await client.query(
      `UPDATE guesthouse_rooms
       SET status = 'Occupied', active_booking_id = $1, updated_at = NOW()
       WHERE id = $2`,
      [bookingId, room.id]
    );

    await client.query('COMMIT');
    const state = await getGuestHousePayload();
    return res.status(201).json(state);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  } finally {
    client.release();
  }
});

app.post('/api/guesthouse/checkout', async (req, res) => {
  if (!requireDb(res)) return;
  const client = await pool.connect();
  try {
    const roomId = Number(req.body?.roomId);
    await client.query('BEGIN');
    const roomRes = await client.query(`SELECT * FROM guesthouse_rooms WHERE id = $1 FOR UPDATE`, [roomId]);
    if (!roomRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Room not found.' });
    }

    const room = roomRes.rows[0];
    if (room.active_booking_id) {
      await client.query(
        `UPDATE guesthouse_bookings SET status = 'Completed' WHERE id = $1 AND status = 'Active'`,
        [room.active_booking_id]
      );
    }

    await client.query(
      `UPDATE guesthouse_rooms SET status = 'Available', active_booking_id = NULL, updated_at = NOW() WHERE id = $1`,
      [room.id]
    );

    await client.query('COMMIT');
    const state = await getGuestHousePayload();
    return res.json(state);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  } finally {
    client.release();
  }
});

app.post('/api/guesthouse/status', async (req, res) => {
  if (!requireDb(res)) return;
  const client = await pool.connect();
  try {
    const roomId = Number(req.body?.roomId);
    const nextStatus = String(req.body?.status || 'Available');
    if (!['Available', 'Occupied', 'Cleaning', 'Maintenance'].includes(nextStatus)) return res.status(400).json({ error: 'Invalid room status.' });
    await client.query('BEGIN');
    const roomRes = await client.query(`SELECT * FROM guesthouse_rooms WHERE id = $1 FOR UPDATE`, [roomId]);
    if (!roomRes.rows.length) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Room not found.' });
    }

    const room = roomRes.rows[0];
    if (nextStatus === 'Occupied' && room.status !== 'Occupied' && !room.active_booking_id) { await client.query('ROLLBACK'); return res.status(409).json({ error: 'Use check-in to occupy a room.' }); }
    let activeBookingId = room.active_booking_id;
    if (room.status === 'Occupied' && nextStatus !== 'Occupied') {
      if (activeBookingId) {
        await client.query(
          `UPDATE guesthouse_bookings SET status = 'Completed' WHERE id = $1 AND status = 'Active'`,
          [activeBookingId]
        );
      }
      activeBookingId = null;
    }

    await client.query(
      `UPDATE guesthouse_rooms SET status = $1, active_booking_id = $2, updated_at = NOW() WHERE id = $3`,
      [nextStatus, activeBookingId, room.id]
    );

    await client.query('COMMIT');
    const state = await getGuestHousePayload();
    return res.json(state);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  } finally {
    client.release();
  }
});

app.post('/api/guesthouse/cashier', async (req, res) => {
  if (!requireDb(res)) return;
  try {
    const cashierName = String(req.body?.cashierName || '').trim();
    if (!cashierName || cashierName.length > 120) return res.status(400).json({ error: 'Cashier name must be 1–120 characters.' });
    await pool.query(
      `UPDATE guesthouse_meta SET cashier_name = $1, updated_at = NOW() WHERE id = 1`,
      [cashierName]
    );
    const state = await getGuestHousePayload();
    return res.json(state);
  } catch (err) {
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  }
});

app.post('/api/guesthouse/reset', async (_req, res) => {
  if (!requireDb(res)) return;
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE guesthouse_bookings SET status = 'Reset' WHERE status = 'Active'`);
    await client.query(
      `UPDATE guesthouse_rooms SET status = 'Available', active_booking_id = NULL, updated_at = NOW()`
    );
    await client.query(`UPDATE guesthouse_meta SET cashier_name = 'Cashier 1', updated_at = NOW() WHERE id = 1`);
    await client.query('COMMIT');
    const state = await getGuestHousePayload();
    return res.json(state);
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    return res.status(500).json({ ok: false, error: 'The request could not be completed.' });
  } finally {
    client.release();
  }
});

app.get('/pos-web-api.js', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'pos-web-api.js')));
app.get('/guesthouse-api-client.js', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'guesthouse-api-client.js')));
app.get('/mobile/login', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'mobile', 'login.html')));
app.get('/mobile/guesthouse', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'Guesthouse', 'guesthouse.html')));
app.get('/mobile/admin', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'Guesthouse', 'admin-hub.html')));
app.get('/mobile/backoffice', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'index.html')));
app.get('/mobile/admin-hub.html', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'Guesthouse', 'admin-hub.html')));
app.get('/mobile/guesthouse.html', (_req, res) => res.sendFile(path.join(PROJECT_ROOT, 'Guesthouse', 'guesthouse.html')));

async function start() {
  if (process.env.NODE_ENV === 'production' && (!pool || JWT_SECRET.length < 32)) {
    throw new Error('Production requires DATABASE_URL and JWT_SECRET (minimum 32 characters).');
  }
  await ensureSchema();
  return app.listen(PORT, () => console.log(`Lastown API listening on port ${PORT}`));
}

if (require.main === module) {
  let httpServer;
  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    if (httpServer) await new Promise(resolve => httpServer.close(resolve));
    if (pool) await pool.end().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
  start().then(server => { httpServer = server; }).catch((err) => { console.error('Server startup failed:', err.message); process.exit(1); });
}
module.exports = { app, start, verifyToken };
