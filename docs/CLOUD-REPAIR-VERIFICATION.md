# Electron Cloud Connection Repair — 15 December 2026

## Root causes found

1. Electron reads `API_BASE_URL` from `.env`, but the uploaded project did not include a real `.env`. The example contained only a placeholder hostname. With no real URL, Electron silently fell back to local SQLite authentication and could not fetch cloud orders.
2. The cloud order-item importer passed `remote_id` while its SQL INSERT listed the local `id` column. This prevented proper import of order lines and risked collisions between independent SQLite and Neon identifiers.
3. The Electron login screen only offered a dropdown populated from local SQLite users. A cashier created in the web back office could not be typed into Electron if the cashier had never been synced locally.
4. Electron's existing background sync relied on a direct Neon `DATABASE_URL` to upload local orders. The desktop client should use the same authenticated Render API as the web application.

## Changes made

- Added `cloud-config.json` for the non-secret Render service base URL.
- Added cloud health checking against `/api/health` and visible status on the Electron login screen.
- Changed login to accept a typed username, allowing cloud-created cashiers to sign in with their own credentials.
- Added authenticated pulls for cloud categories, products, orders and order items through Render.
- Refreshes cloud data at login, during background sync, and when the POS requests products, categories or orders.
- Corrected remote order item insertion to use `order_items.remote_id`, not SQLite's local autoincrement `id`.
- Stores the Neon product ID separately as `products.remote_id`, so Electron sales can reference the correct cloud product ID.
- Added idempotent upload of pending local orders through `POST /api/orders`. Failed uploads remain pending in SQLite for retry.
- Added network timeouts for cloud requests.
- Electron talks to Render; Render talks to Neon. Do not put Neon credentials in the desktop application.

## Verification performed

- `node scripts/check.js`: passed; 10 JavaScript files syntax-checked.
- Inline JavaScript extracted from `login.html`: syntax passed.
- `npm test`: passed; 2 tests passed, 0 failed.
- Full Electron/SQLite runtime integration was not completed because `npm ci` timed out and `better-sqlite3` was not available in the environment.
- Live Render/Neon integration was not performed because the actual deployed Render service URL was not included in the project or previous messages.

## Required deployment setting

Edit `cloud-config.json` and set `apiBaseUrl` to the exact base URL used by the working Guest House web back office:

```json
{
  "apiBaseUrl": "https://YOUR-ACTUAL-RENDER-SERVICE.onrender.com"
}
```

Do not append `/api` or a page path. Use HTTPS. The URL must be the actual service hostname, not the example above.

Then run:

```powershell
npm ci
npm start
```

The Electron login screen should report `Cloud connected — Neon data is available.` before cloud login is attempted.
