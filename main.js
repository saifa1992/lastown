const fs = require('fs');
const path = require('path');
const { fileURLToPath } = require('url');
const { app, BrowserWindow, ipcMain, globalShortcut } = require('electron');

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

// Read the non-secret Render service URL from cloud-config.json.
// A process environment variable or .env value always takes precedence.
function loadCloudConfig() {
  const configPath = path.join(__dirname, 'cloud-config.json');
  try {
    const config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    const currentUrl = String(process.env.API_BASE_URL || '').trim();
    const isPlaceholder = /your[-_ ]?(service|render)|your-actual-render/i.test(currentUrl);
    if ((!currentUrl || isPlaceholder) && typeof config.apiBaseUrl === 'string') {
      process.env.API_BASE_URL = config.apiBaseUrl.trim();
    }
  } catch {
    // Missing config is allowed; the cloud status screen reports it clearly.
  }
}
loadCloudConfig();
app.setName('LastownUnifiedPOS');

const db = require('./db');
const { syncToNeon } = require('./sync');

let mainWindow = null;
let isKioskLocked = true;
let activeSessionUser = null;
let syncTimer = null;
let backupTimer = null;
let remoteSessionToken = null;
const API_BASE_URL = String(process.env.API_BASE_URL || '').trim().replace(/\/$/, '');

function requireSession() {
  if (!activeSessionUser) throw new Error('Please sign in first.');
}

function requireAdmin() {
  requireSession();
  if (activeSessionUser.role !== 'Administrator') {
    throw new Error('Access denied: Administrator privileges required.');
  }
}

async function remoteRequest(route, method = 'GET', payload) {
  if (!API_BASE_URL || !remoteSessionToken) throw new Error('Cloud session is unavailable.');
  const base = new URL(API_BASE_URL);
  if (process.env.NODE_ENV === 'production' && base.protocol !== 'https:') throw new Error('Cloud API must use HTTPS.');
  const response = await fetch(new URL(route, base), {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${remoteSessionToken}` },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(15000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || 'Cloud request failed.');
  return data;
}

async function flushGuestHouseOutbox() {
  if (!remoteSessionToken) return { pushed: 0, pending: db.getPendingGuestHouseActions().length };
  let pushed = 0;
  for (const action of db.getPendingGuestHouseActions(25)) {
    const routes = {
      checkin: ['/api/guesthouse/checkin', 'POST'],
      checkout: ['/api/guesthouse/checkout', 'POST'],
      status: ['/api/guesthouse/status', 'POST'],
      cashier: ['/api/guesthouse/cashier', 'POST'],
      reset: ['/api/guesthouse/reset', 'POST']
    };
    const [route, method] = routes[action.action];
    try {
      await remoteRequest(route, method, action.payload);
      db.markGuestHouseActionSynced(action.id);
      pushed += 1;
    } catch (error) {
      // Keep network errors pending; mark business conflicts for administrator review.
      if (/not available|insufficient|conflict|invalid|not found/i.test(error.message)) db.markGuestHouseActionConflict(action.id, error.message);
      break;
    }
  }
  return { pushed, status: db.getGuestHouseSyncStatus() };
}

async function pullRemoteOrders() {
  if (!remoteSessionToken) return { pulled: 0, skipped: true, reason: 'No cloud session.' };

  // Pull from the same authenticated Render API used by the working web back office.
  const [remoteCategories, remoteProducts, remoteOrders] = await Promise.all([
    remoteRequest('/api/categories'),
    remoteRequest('/api/products'),
    remoteRequest('/api/orders')
  ]);
  if (!Array.isArray(remoteCategories) || !Array.isArray(remoteProducts) || !Array.isArray(remoteOrders)) {
    throw new Error('Cloud returned an invalid POS data snapshot.');
  }

  const orders = remoteOrders.map(order => ({
    id: String(order.id),
    date: order.date,
    subtotal: order.subtotal,
    discount_pct: order.discountPct ?? order.discount_pct,
    discount_val: order.discountVal ?? order.discount_val,
    tax_val: order.taxVal ?? order.tax_val,
    total: order.total,
    payment_method: order.paymentMethod ?? order.payment_method,
    change_given: order.changeGiven ?? order.change_given,
    operator_name: order.operatorName ?? order.operator_name,
    updated_at: order.updated_at || order.date
  }));
  const orderItems = remoteOrders.flatMap(order =>
    (Array.isArray(order.items) ? order.items : []).map(item => ({
      ...item,
      id: item.id == null ? null : String(item.id),
      order_id: String(order.id)
    }))
  );

  db.upsertRemoteSnapshot({ categories: remoteCategories, products: remoteProducts, orders, orderItems });
  return {
    pulled: orders.length,
    products: remoteProducts.length,
    categories: remoteCategories.length,
    items: orderItems.length,
    syncedAt: new Date().toISOString()
  };
}

async function getCloudConnectionStatus() {
  if (!API_BASE_URL) {
    return { configured: false, connected: false, message: 'Cloud API URL is not configured. Set apiBaseUrl in cloud-config.json.' };
  }
  try {
    const base = new URL(API_BASE_URL);
    if (!['https:', 'http:'].includes(base.protocol)) throw new Error('Cloud API URL must use HTTP or HTTPS.');
    if (process.env.NODE_ENV === 'production' && base.protocol !== 'https:') throw new Error('Production cloud API must use HTTPS.');
    const response = await fetch(new URL('/api/health', base), { method: 'GET', signal: AbortSignal.timeout(12000) });
    const data = await response.json().catch(() => ({}));
    return {
      configured: true,
      connected: Boolean(response.ok && data.ok && data.dbConnected),
      apiBaseUrl: API_BASE_URL,
      dbConnected: Boolean(data.dbConnected),
      message: response.ok && data.ok ? 'Render API and Neon database are reachable.' : 'Render API responded but Neon is not ready.'
    };
  } catch (error) {
    return { configured: true, connected: false, apiBaseUrl: API_BASE_URL, message: `Cloud connection failed: ${error.message}` };
  }
}

async function pushPendingOrdersToCloud() {
  if (!remoteSessionToken) return { pushed: 0, pending: db.getPendingSyncCounts().orders };
  const batch = db.getUnsyncedBatch(50);
  const products = db.getProducts();
  const localToRemoteProductId = new Map(
    products.map(product => [String(product.sku), product.remote_id == null ? null : String(product.remote_id)])
  );
  let pushed = 0;

  for (const order of batch.orders) {
    const localItems = batch.orderItems.filter(item => String(item.order_id) === String(order.id));
    if (!localItems.length) continue;
    const payload = {
      id: String(order.id),
      date: order.date,
      subtotal: Number(order.subtotal),
      discountPct: Number(order.discount_pct || 0),
      discountVal: Number(order.discount_val || 0),
      taxVal: Number(order.tax_val || 0),
      total: Number(order.total),
      paymentMethod: ['Cash', 'Card', 'Mobile'].includes(order.payment_method) ? order.payment_method : 'Cash',
      changeGiven: Number(order.change_given || 0),
      operatorName: activeSessionUser?.name || order.operator_name || 'Cashier',
      items: localItems.map(item => {
        const remoteProductId = localToRemoteProductId.get(String(item.sku));
        return {
          ...(remoteProductId ? { id: Number(remoteProductId) } : {}),
          sku: item.sku,
          name: item.name,
          price: Number(item.price),
          qty: Number(item.qty)
        };
      })
    };
    try {
      await remoteRequest('/api/orders', 'POST', payload);
      db.markBatchSynced({ orderIds: [order.id] });
      pushed += 1;
    } catch (error) {
      // Preserve the order locally. A later retry will send the same idempotent order ID.
      break;
    }
  }
  return { pushed, pending: db.getPendingSyncCounts().orders };
}

async function triggerBackgroundSync() {
  try { await pushPendingOrdersToCloud(); } catch {}
  try { await syncToNeon(db); } catch {}
  try { await pullRemoteOrders(); } catch {}
  try { await flushGuestHouseOutbox(); } catch {}
}

async function connectRemoteSession(username, password) {
  remoteSessionToken = null;
  if (!API_BASE_URL) return null;
  try {
    const base = new URL(API_BASE_URL);
    if (base.protocol !== 'https:' && process.env.NODE_ENV === 'production') return null;
    const response = await fetch(new URL('/api/auth/login', base), {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Electron-Client': '1' },
      body: JSON.stringify({ username, password }),
      signal: AbortSignal.timeout(15000)
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.token || !data.user) return null;
    remoteSessionToken = data.token;
    return data.user;
  } catch { return null; }
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1366,
    height: 768,
    fullscreen: true,
    kiosk: true,
    autoHideMenuBar: true,
    backgroundColor: '#020617',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      devTools: !app.isPackaged
    }
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    try {
      const target = path.resolve(fileURLToPath(url));
      const project = path.resolve(__dirname) + path.sep;
      if (!target.startsWith(project)) event.preventDefault();
    } catch { event.preventDefault(); }
  });
  mainWindow.loadFile(path.join(__dirname, 'login.html'));

  mainWindow.on('close', (e) => {
    if (isKioskLocked) {
      e.preventDefault();
      mainWindow.webContents.send('kiosk:prompt-unlock');
    }
  });
}

app.whenReady().then(() => {
  // --- AUTH & SESSION IPC ---
  ipcMain.handle('auth:login', async (_event, payload) => {
    const loginPayload = payload && typeof payload === 'object'
      ? payload
      : { userId: payload, password: '' };
    const username = String(loginPayload.username || '').trim();
    const localUser = db.authenticateUser(loginPayload);
    // Cloud-first auth allows cashiers created in the mobile back office to
    // sign in on a newly-installed POS terminal.
    const remoteUser = await connectRemoteSession(username || localUser?.name || '', loginPayload.password);
    const user = remoteUser || localUser;
    if (!user) {
      const cloud = await getCloudConnectionStatus();
      if (!cloud.configured) return { ok: false, message: 'Cloud API is not configured. Add your Render URL to cloud-config.json. Local login only works for accounts already stored on this computer.' };
      if (!cloud.connected) return { ok: false, message: `${cloud.message} Check the Render URL or internet connection, then try again.` };
      return { ok: false, message: 'Invalid username or password. Check the cashier username and password in the cloud back office.' };
    }
    activeSessionUser = user;
    try { await pushPendingOrdersToCloud(); } catch {}
    try { await syncToNeon(db); } catch {}
    try { await pullRemoteOrders(); } catch {}
    try { await flushGuestHouseOutbox(); } catch {}
    if (mainWindow) {
      mainWindow.loadFile(path.join(__dirname, 'index.html'));
    }
    triggerBackgroundSync();
    return { ok: true, user };
  });

  ipcMain.handle('auth:bootstrapAdmin', (_event, payload) => {
    const user = db.bootstrapAdmin(payload);
    return { ok: true, user };
  });

  ipcMain.handle('auth:getSessionUser', () => {
    return activeSessionUser;
  });

  ipcMain.handle('cloud:getStatus', async () => {
    const status = await getCloudConnectionStatus();
    return { ...status, authenticated: Boolean(remoteSessionToken), user: activeSessionUser?.name || null };
  });

  ipcMain.handle('cloud:syncNow', async () => {
    requireSession();
    if (!remoteSessionToken) throw new Error('Sign in with a cloud account before synchronising.');
    const result = await pullRemoteOrders();
    return { ok: true, ...result };
  });

  ipcMain.handle('auth:logout', () => {
    activeSessionUser = null;
    remoteSessionToken = null;
    if (mainWindow) mainWindow.loadFile(path.join(__dirname, 'login.html'));
    return true;
  });

  // --- USERS IPC (ADMIN ONLY FOR MUTATIONS) ---
  ipcMain.handle('users:get', () => {
    return db.getUsers();
  });

  ipcMain.handle('users:add', (_event, payload) => {
    requireAdmin();
    const res = db.addUser(payload);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('users:changePassword', (_event, payload) => {
    requireAdmin();
    const res = db.changePassword(payload);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('users:toggleActive', (_event, userId) => {
    requireAdmin();
    const res = db.toggleUserActive(userId);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('users:delete', (_event, userId) => {
    requireAdmin();
    const res = db.deleteUser(userId);
    triggerBackgroundSync();
    return res;
  });

  // --- CATEGORIES, PRODUCTS & STOCK ADJUSTMENTS IPC ---
  ipcMain.handle('categories:get', async () => {
    requireSession();
    try { await pullRemoteOrders(); } catch {}
    return db.getCategories();
  });

  ipcMain.handle('categories:add', (_event, name) => {
    requireAdmin();
    const res = db.addCategory(name);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('categories:delete', (_event, id) => {
    requireAdmin();
    const res = db.deleteCategory(id);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('products:get', async () => {
    requireSession();
    try { await pullRemoteOrders(); } catch {}
    return db.getProducts();
  });

  ipcMain.handle('products:add', (_event, product) => {
    requireAdmin();
    const res = db.addProduct(product);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('products:updatePrice', (_event, { productId, price }) => {
    requireAdmin();
    const res = db.updateProductPrice(productId, price);
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('stock:adjust', (_event, payload) => {
    requireAdmin();
    const res = db.adjustStock({
      ...payload,
      operatorName: activeSessionUser ? activeSessionUser.name : 'Administrator'
    });
    triggerBackgroundSync();
    return res;
  });

  ipcMain.handle('stock:getAdjustments', () => {
    requireAdmin();
    return db.getStockAdjustments();
  });

  // --- ORDERS IPC ---
  ipcMain.handle('orders:get', async () => {
    requireSession();
    try { await pullRemoteOrders(); } catch {}
    return db.getOrders();
  });

  ipcMain.handle('orders:create', (_event, order) => {
    requireSession();
    const saved = db.createOrder({
      ...order,
      operatorName: activeSessionUser ? activeSessionUser.name : 'Cashier'
    });
    triggerBackgroundSync();
    return saved;
  });

  // --- GUEST HOUSE CLOUD + OFFLINE OUTBOX IPC ---
  ipcMain.handle('guesthouse:loadState', async () => {
    requireSession();
    try { await flushGuestHouseOutbox(); return { ok: true, state: await remoteRequest('/api/guesthouse/state') }; }
    catch { return { ok: false, pending: db.getGuestHouseSyncStatus() }; }
  });
  ipcMain.handle('guesthouse:import', async (_event, payload) => { requireAdmin(); return remoteRequest('/api/guesthouse/import', 'POST', payload); });
  ipcMain.handle('guesthouse:checkIn', async (_event, payload) => { requireSession(); return remoteRequest('/api/guesthouse/checkin', 'POST', payload); });
  ipcMain.handle('guesthouse:checkOut', async (_event, roomId) => { requireSession(); return remoteRequest('/api/guesthouse/checkout', 'POST', { roomId }); });
  ipcMain.handle('guesthouse:updateStatus', async (_event, payload) => { requireSession(); return remoteRequest('/api/guesthouse/status', 'POST', payload); });
  ipcMain.handle('guesthouse:saveCashier', async (_event, cashierName) => { requireAdmin(); return remoteRequest('/api/guesthouse/cashier', 'POST', { cashierName }); });
  ipcMain.handle('guesthouse:reset', async () => { requireAdmin(); return remoteRequest('/api/guesthouse/reset', 'POST', {}); });
  ipcMain.handle('guesthouse:queueAction', (_event, { action, payload }) => { requireSession(); if (['cashier','reset'].includes(action)) requireAdmin(); return db.queueGuestHouseAction(action, payload); });
  ipcMain.handle('guesthouse:syncStatus', () => { requireSession(); return db.getGuestHouseSyncStatus(); });

  // --- SQLITE + NEON SYNC IPC ---
  ipcMain.handle('sync:status', () => {
    requireSession();
    return db.getPendingSyncCounts();
  });

  ipcMain.handle('sync:now', async () => {
    requireSession();
    return await syncToNeon(db);
  });

  // --- KIOSK UNLOCK IPC ---
  ipcMain.handle('kiosk:verify-pin', (_event, password) => {
    const valid = db.verifyAdminPin(password);
    if (valid && mainWindow) {
      isKioskLocked = false;
      mainWindow.setKiosk(false);
      mainWindow.setFullScreen(false);
      app.quit();
      return true;
    }
    return false;
  });

  createWindow();

  // Attempt background sync after startup and periodically when network is back
  setTimeout(triggerBackgroundSync, 3000);
  syncTimer = setInterval(triggerBackgroundSync, 60000);
  setTimeout(() => db.createBackup().catch(() => {}), 10000);
  backupTimer = setInterval(() => db.createBackup().catch(() => {}), 24 * 60 * 60 * 1000);

  globalShortcut.register('CommandOrControl+Shift+U', () => {
    if (mainWindow) {
      mainWindow.webContents.send('kiosk:prompt-unlock');
    }
  });
});

app.on('will-quit', () => {
  if (syncTimer) clearInterval(syncTimer);
  if (backupTimer) clearInterval(backupTimer);
  globalShortcut.unregisterAll();
  try { db.close(); } catch {}
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit();
  }
});