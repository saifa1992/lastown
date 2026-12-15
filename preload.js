const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('posApi', {
  // Authentication & Session
  login: (payloadOrUserId, password) =>
    ipcRenderer.invoke(
      'auth:login',
      typeof payloadOrUserId === 'object' && payloadOrUserId !== null
        ? payloadOrUserId
        : { userId: payloadOrUserId, password }
    ),
  bootstrapAdmin: (payload) => ipcRenderer.invoke('auth:bootstrapAdmin', payload),
  getSessionUser: () => ipcRenderer.invoke('auth:getSessionUser'),
  getCloudStatus: () => ipcRenderer.invoke('cloud:getStatus'),
  syncCloudNow: () => ipcRenderer.invoke('cloud:syncNow'),
  logout: () => ipcRenderer.invoke('auth:logout'),

  // Users & Passwords
  getUsers: () => ipcRenderer.invoke('users:get'),
  addUser: (user) => ipcRenderer.invoke('users:add', user),
  changePassword: (payload) => ipcRenderer.invoke('users:changePassword', payload),
  toggleUserActive: (userId) => ipcRenderer.invoke('users:toggleActive', userId),
  deleteUser: (userId) => ipcRenderer.invoke('users:delete', userId),

  // Categories, Products & Stock Adjustments
  getCategories: () => ipcRenderer.invoke('categories:get'),
  addCategory: (name) => ipcRenderer.invoke('categories:add', name),
  deleteCategory: (id) => ipcRenderer.invoke('categories:delete', id),
  getProducts: () => ipcRenderer.invoke('products:get'),
  addProduct: (product) => ipcRenderer.invoke('products:add', product),
  updateProductPrice: (productId, price) => ipcRenderer.invoke('products:updatePrice', { productId, price }),
  adjustStock: (payload) => ipcRenderer.invoke('stock:adjust', payload),
  getStockAdjustments: () => ipcRenderer.invoke('stock:getAdjustments'),

  // Orders
  getOrders: () => ipcRenderer.invoke('orders:get'),
  createOrder: (order) => ipcRenderer.invoke('orders:create', order),

  // Guest House cloud state and durable offline queue
  guesthouseLoadState: () => ipcRenderer.invoke('guesthouse:loadState'),
  guesthouseImport: (payload) => ipcRenderer.invoke('guesthouse:import', payload),
  guesthouseCheckIn: (payload) => ipcRenderer.invoke('guesthouse:checkIn', payload),
  guesthouseCheckOut: (roomId) => ipcRenderer.invoke('guesthouse:checkOut', roomId),
  guesthouseUpdateStatus: (payload) => ipcRenderer.invoke('guesthouse:updateStatus', payload),
  guesthouseSaveCashier: (name) => ipcRenderer.invoke('guesthouse:saveCashier', name),
  guesthouseReset: () => ipcRenderer.invoke('guesthouse:reset'),
  guesthouseQueueAction: (action, payload) => ipcRenderer.invoke('guesthouse:queueAction', { action, payload }),
  guesthouseSyncStatus: () => ipcRenderer.invoke('guesthouse:syncStatus'),

  // SQLite + Neon Sync
  getSyncStatus: () => ipcRenderer.invoke('sync:status'),
  syncNow: () => ipcRenderer.invoke('sync:now'),

  // Kiosk Lockdown
  verifyPin: (password) => ipcRenderer.invoke('kiosk:verify-pin', password),
  onUnlockPrompt: (callback) => ipcRenderer.on('kiosk:prompt-unlock', () => callback())
});