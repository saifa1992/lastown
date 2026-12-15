# Electron → Render → Neon cloud connection repair

## What changed

- Electron can now read the Render API URL from `cloud-config.json` (or `API_BASE_URL` in `.env`).
- Electron authenticates with the same `/api/auth/login` endpoint as the web back office.
- The login screen accepts a typed username, so a cashier created in the cloud back office does not need to exist in the local SQLite user dropdown.
- After cloud login, Electron downloads categories, products, orders, and order items from the authenticated Render API.
- Opening the POS order, product, or category data also triggers a cloud refresh.
- The SQLite importer now writes cloud item identifiers to `order_items.remote_id`, not the local autoincrement `id`. This prevents cloud/local ID collisions and restores order line items.
- The login screen reports whether the Render API and Neon database are reachable.

## Required configuration

Open `cloud-config.json` and replace the placeholder with the exact Render service URL that serves the working Guest House back office:

```json
{
  "apiBaseUrl": "https://YOUR-ACTUAL-RENDER-SERVICE.onrender.com"
}
```

Use the base service URL only; do not append `/api`, `/guesthouse`, or a page path. Keep HTTPS.

Alternatively, create `.env` from `.env.example` and set `API_BASE_URL` to the same URL. The `.env` value takes precedence over `cloud-config.json`.

## Run from VS Code / PowerShell

```powershell
npm ci
npm start
```

Log in using the same cloud username and password used in the web back office. The login screen should say:

`Cloud connected — Neon data is available.`

Once logged in, the Electron POS downloads the current cloud products, categories, orders, and order items. The order list also refreshes when the POS requests orders, in addition to background refreshes.

## Important

- Do not put the Neon `DATABASE_URL`, database password, JWT secret, or any other server secret in `cloud-config.json` or in the Electron app.
- Electron talks to Render over HTTPS. Render talks to Neon.
- SQLite remains the local offline cache and queue.
- The actual Render URL was not present in the uploaded project; replace the placeholder with the same exact URL used by the working web back office.
- If the Render service's `/api/health` does not report `ok: true` and `dbConnected: true`, fix the Render/Neon deployment before expecting Electron to download data.
