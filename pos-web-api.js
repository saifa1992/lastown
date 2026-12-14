// Browser/Online API bridge for POS Back Office & Terminal (when window.posApi is not injected by Electron).
// Drop this script into index.html right before your main POS script, and route backend calls through window.posWebApi when !window.posApi.
(function (global) {
  const LS_KEYS = {
    categories: 'mutualelite_web_categories_v1',
    products: 'mutualelite_web_products_v1',
    adjustments: 'mutualelite_web_adjustments_v1',
    orders: 'mutualelite_web_orders_v1',
    users: 'mutualelite_web_users_v1'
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
    localStorage.setItem(key, JSON.stringify(value));
  }

  async function req(url, options = {}) {
    const res = await fetch(url, {
      headers: { 'Content-Type': 'application/json', ...(localStorage.getItem('lastown_access_token') ? { 'Authorization': `Bearer ${localStorage.getItem('lastown_access_token')}` } : {}) },
      ...options
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || data.message || 'Request failed');
    return data;
  }

  global.posWebApi = {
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
      try {
        const rows = await req('/api/categories', { method: 'POST', body: JSON.stringify({ name }) });
        writeLs(LS_KEYS.categories, rows);
        return rows;
      } catch (error) { throw error; }
    },
    async deleteCategory(id) {
      try {
        const rows = await req(`/api/categories/${id}`, { method: 'DELETE' });
        writeLs(LS_KEYS.categories, rows);
        return rows;
      } catch (error) { throw error; }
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
      try {
        const created = await req('/api/products', { method: 'POST', body: JSON.stringify(product) });
        const all = await this.getProducts();
        writeLs(LS_KEYS.products, all);
        return created;
      } catch (error) { throw error; }
    },
    async updateProductPrice(productId, price) {
      try {
        const rows = await req(`/api/products/${productId}/price`, {
          method: 'PATCH',
          body: JSON.stringify({ price })
        });
        writeLs(LS_KEYS.products, rows);
        return rows;
      } catch (error) { throw error; }
    },
    async adjustStock(payload) {
      try {
        const res = await req('/api/stock/adjust', { method: 'POST', body: JSON.stringify(payload) });
        writeLs(LS_KEYS.products, res.products);
        writeLs(LS_KEYS.adjustments, res.adjustments);
        return res;
      } catch (error) { throw error; }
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
      try {
        const saved = await req('/api/orders', { method: 'POST', body: JSON.stringify(order) });
        return saved;
      } catch (error) { throw error; }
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
      return await req('/api/users', { method: 'POST', body: JSON.stringify(user) });
    },
    async changePassword(payload) {
      return await req('/api/users/change-password', { method: 'POST', body: JSON.stringify(payload) });
    },
    async toggleUserActive(userId) {
      return await req(`/api/users/${userId}/toggle-active`, { method: 'POST' });
    },
    async deleteUser(userId) {
      return await req(`/api/users/${userId}`, { method: 'DELETE' });
    }
  };
})(window);
