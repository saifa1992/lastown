// Browser/Online API bridge for POS Back Office & Terminal (when window.posApi is not injected by Electron).
// Include this script in index.html right before the main POS script, and route calls through window.posWebApi when !window.posApi.
(function (global) {
  const LS_KEYS = {
    categories: 'mutualelite_web_categories_v1',
    products: 'mutualelite_web_products_v1',
    adjustments: 'mutualelite_web_adjustments_v1',
    orders: 'mutualelite_web_orders_v1',
    users: 'mutualelite_web_users_v1',
    sessionUser: 'lastown_session_user',
    accessToken: 'lastown_access_token'
  };

  function readLs(key, fallback) {
    try {
      const raw = localStorage.getItem(key);
      return raw ? JSON.parse(raw) : fallback;
    } catch {
      return fallback;
    }
  }

  function writeLs(key, value) {
    try {
      localStorage.setItem(key, JSON.stringify(value));
    } catch {
      // Ignore storage quota errors in restricted browser modes
    }
  }

  function removeLs(key) {
    try {
      localStorage.removeItem(key);
    } catch {
      // Ignore storage errors
    }
  }

  function getStoredSessionUser() {
    const user = readLs(LS_KEYS.sessionUser, null);
    return user && typeof user === 'object' ? user : null;
  }

  async function req(url, options = {}) {
    const token = (() => {
      try {
        return localStorage.getItem(LS_KEYS.accessToken) || '';
      } catch {
        return '';
      }
    })();

    const headers = {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(options.headers || {})
    };

    const res = await fetch(url, {
      credentials: 'same-origin',
      ...options,
      headers
    });

    const rawText = await res.text();
    let data = null;
    if (rawText) {
      try {
        data = JSON.parse(rawText);
      } catch {
        data = { message: rawText };
      }
    }

    if (!res.ok) {
      const err = new Error((data && (data.error || data.message)) || `Request failed (${res.status})`);
      err.status = res.status;
      throw err;
    }

    return data;
  }

  global.posWebApi = {
    async getSessionUser() {
      const cached = getStoredSessionUser();
      try {
        const res = await req('/api/auth/me', { method: 'GET' });
        if (res && res.user) {
          writeLs(LS_KEYS.sessionUser, res.user);
          return res.user;
        }
        return cached;
      } catch (error) {
        if (error && (error.status === 401 || error.status === 403)) {
          removeLs(LS_KEYS.sessionUser);
          return null;
        }
        return cached;
      }
    },

    async logout() {
      try {
        await req('/api/auth/logout', { method: 'POST' });
      } catch {
        // Proceed with local cleanup even if offline
      } finally {
        removeLs(LS_KEYS.sessionUser);
        removeLs(LS_KEYS.accessToken);
        if (typeof global.location !== 'undefined' && global.location.protocol !== 'file:') {
          global.location.replace('/mobile/login?app=admin');
        }
      }
    },

    async getCategories() {
      try {
        const rows = await req('/api/categories');
        writeLs(LS_KEYS.categories, rows);
        return rows;
      } catch {
        return readLs(LS_KEYS.categories, []);
      }
    },

    async addCategory(name) {
      const rows = await req('/api/categories', {
        method: 'POST',
        body: JSON.stringify({ name })
      });
      writeLs(LS_KEYS.categories, rows);
      return rows;
    },

    async deleteCategory(id) {
      const rows = await req(`/api/categories/${id}`, {
        method: 'DELETE'
      });
      writeLs(LS_KEYS.categories, rows);
      return rows;
    },

    async getProducts() {
      try {
        const rows = await req('/api/products');
        writeLs(LS_KEYS.products, rows);
        return rows;
      } catch {
        return readLs(LS_KEYS.products, []);
      }
    },

    async addProduct(product) {
      const created = await req('/api/products', {
        method: 'POST',
        body: JSON.stringify(product)
      });
      const all = await this.getProducts();
      writeLs(LS_KEYS.products, all);
      return created;
    },

    async updateProductPrice(productId, price) {
      const rows = await req(`/api/products/${productId}/price`, {
        method: 'PATCH',
        body: JSON.stringify({ price })
      });
      writeLs(LS_KEYS.products, rows);
      return rows;
    },

    async adjustStock(payload) {
      const res = await req('/api/stock/adjust', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
      if (res && Array.isArray(res.products)) writeLs(LS_KEYS.products, res.products);
      if (res && Array.isArray(res.adjustments)) writeLs(LS_KEYS.adjustments, res.adjustments);
      return res;
    },

    async getStockAdjustments() {
      try {
        const rows = await req('/api/stock/adjustments');
        writeLs(LS_KEYS.adjustments, rows);
        return rows;
      } catch {
        return readLs(LS_KEYS.adjustments, []);
      }
    },

    async getOrders() {
      try {
        const rows = await req('/api/orders');
        writeLs(LS_KEYS.orders, rows);
        return rows;
      } catch {
        return readLs(LS_KEYS.orders, []);
      }
    },

    async createOrder(order) {
      return await req('/api/orders', {
        method: 'POST',
        body: JSON.stringify(order)
      });
    },

    async getUsers() {
      try {
        const rows = await req('/api/users');
        writeLs(LS_KEYS.users, rows);
        return rows;
      } catch {
        return readLs(LS_KEYS.users, []);
      }
    },

    async addUser(user) {
      const created = await req('/api/users', {
        method: 'POST',
        body: JSON.stringify(user)
      });
      const all = await this.getUsers();
      writeLs(LS_KEYS.users, all);
      return created;
    },

    async changePassword(payload) {
      return await req('/api/users/change-password', {
        method: 'POST',
        body: JSON.stringify(payload)
      });
    },

    async toggleUserActive(userId) {
      const rows = await req(`/api/users/${userId}/toggle-active`, {
        method: 'POST'
      });
      if (Array.isArray(rows)) writeLs(LS_KEYS.users, rows);
      return rows;
    },

    async deleteUser(userId) {
      const rows = await req(`/api/users/${userId}`, {
        method: 'DELETE'
      });
      if (Array.isArray(rows)) writeLs(LS_KEYS.users, rows);
      return rows;
    }
  };
})(window);