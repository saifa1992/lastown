# Lastown Unified Ecosystem — deployment and readiness

## Current architecture
- Windows POS: Electron + local SQLite. SQLite is stored in the per-user application data directory, not beside the executable, with scheduled local backups (14 most recent copies retained). When `API_BASE_URL` is configured, Guest House changes use the authenticated Render API; offline commands are kept in a SQLite outbox and replayed after reconnection.
- API: Express on Render.
- Cloud database: Neon PostgreSQL through `DATABASE_URL`.
- Android: two independent Capacitor projects, each configured to open its own authenticated mobile entry route on Render.

## Render environment variables
- `DATABASE_URL`: Neon connection string with TLS.
- `JWT_SECRET`: at least 32 random characters (the Render blueprint generates one).
- `INITIAL_ADMIN_SETUP_KEY`: one-time setup key, at least 24 characters (the blueprint generates one). Remove/rotate it after initial setup.
- `CORS_ORIGINS`: exact allowed origins. Do not use `*`.
- `NODE_ENV=production`.

## Windows POS `.env`
- Set `DATABASE_URL` to the same Neon connection string if the desktop POS should synchronise its local SQLite sales and inventory to the cloud.
- Set `API_BASE_URL` to the Render service URL, for example `https://your-service.onrender.com`, so Electron can authenticate to the shared Guest House API.
- Do not copy the Render `JWT_SECRET` or initial setup key into the desktop `.env`; the desktop obtains a short-lived session through the API.

## First administrator setup
After deployment and confirming `/api/health` reports `ready: true`, send one POST to `/api/auth/bootstrap` with JSON `{ "setupKey": "...", "name": "Administrator", "password": "a-long-unique-password" }`. This route works only while the users table is empty. Sign in to the Android apps using the administrator username and password. Remove or rotate `INITIAL_ADMIN_SETUP_KEY` immediately after setup.

## Windows build
1. Install Node.js 22 LTS and the project dependencies using `npm ci` after refreshing the lockfile (`npm install --package-lock-only` if package metadata changed).
2. Run `npm test` and `npm run check`.
3. Configure `DATABASE_URL` only if desktop-to-Neon sync is intended; keep local operation available if cloud is unreachable.
4. Close the old POS completely and make a separate backup of its `mutualelite.db` file. Before installing the new version, run `node scripts/migrate-legacy-db.js "C:\path\to\mutualelite.db"` (the script also copies matching `-wal` / `-shm` files). It refuses to overwrite an existing destination. Keep the original and backup until the new database has been verified.
5. Run `npm run dist:win`.
6. Test installer, app-data database persistence, barcode scanner, receipt printer, cash-up, backup/restore and offline sales on a clean Windows machine.

## Android builds
Each Android project is a separate app. Replace `YOUR-RENDER-SERVICE` in each `capacitor.config.ts` with the real Render hostname. Then, in each app folder, run `npm install`, `npx cap add android`, `npx cap sync android`, and `npx cap open android`. Build a signed APK/AAB in Android Studio. The Android apps require a reachable Render service; the POS remains the offline-capable terminal.

## Security and operational caveats
- API routes require a signed HttpOnly session cookie for Android or a short-lived bearer token held in the Electron main process; administrator-only routes are role-gated. Passwords are stored as scrypt hashes and legacy plaintext passwords are upgraded on successful server login.
- The Electron local database upgrades plaintext passwords when the user successfully logs in; existing local user accounts should change to unique passwords after migration.
- The original ZIP contained a SQLite database and WAL files. Those live business-data files are intentionally excluded from distributable archives. Back them up securely before replacing an existing installation.
- Before replacing an old Electron app, open its Guest House page and export the existing localStorage record. If the old page has no export button, run this in its DevTools console: `const d=localStorage.getItem('mutualelite_guesthouse_6rooms_v1'); const a=document.createElement('a'); a.href=URL.createObjectURL(new Blob([d],{type:'application/json'})); a.download='lastown-guesthouse-backup.json'; a.click();`. In the new app, sign in as Administrator, open Guest House Back Office, and use **Import Previous Data**. Cloud import is accepted only if the cloud Guest House is still empty/default; otherwise the local copy is preserved for manual reconciliation.
- Local automatic SQLite backups are not encrypted. Protect the Windows user profile and copy backups to an encrypted/off-device location.
- The app has not been penetration-tested or deployed to your Render/Neon accounts from this environment.
- Desktop Guest House offline commands are replayed through the durable outbox. A business conflict (for example, a room was occupied by another terminal before the queued check-in reached Render) is marked for administrator review; the current UI does not yet include a full conflict-resolution screen.
- Guest House offline writes are deliberately not silently committed to localStorage: Android writes require the authenticated API to prevent split-brain bookings. POS offline transactions continue to use SQLite. A durable Android offline command queue and conflict-resolution workflow remain a separate acceptance item.
- Neon monetary columns use fixed-point `NUMERIC` types. Database DDL is currently initialized by the server startup routine. Before high-volume production, convert this to versioned migrations, review the schema against the live Neon database, and test restore from backup.
- The current HTML contains externally hosted Tailwind and Google Fonts assets. Bundle these locally before a strict offline/mobile release and apply a reviewed Content Security Policy.
- The Android Administrator wrapper packages the Administrator Hub and Guest House summary. Individual cashier creation and administrator cash-taken audit records are available in the hub; full remote POS inventory and cash-drawer reconciliation remain separate work.
- Verify the business rules and financial totals with representative test transactions before accepting real payments.

## Acceptance checklist
- [ ] Render health reports database connected and auth configured.
- [ ] One-time administrator bootstrap completed; setup key rotated.
- [ ] Admin and cashier logins tested, including a cloud-created cashier signing into Electron; admin-only endpoints reject cashier tokens.
- [ ] Administrator creates a cashier and records a cash-taken event; verify the audit record and administrator-only access.
- [ ] Repeated identical order POST does not duplicate order items or deduct stock twice.
- [ ] Insufficient stock rejects the order without partial writes.
- [ ] Concurrent check-ins cannot occupy the same room.
- [ ] Guest House state is identical on desktop and both mobile views.
- [ ] Cloud orders and their line items appear in Electron after sign-in/background sync.
- [ ] SQLite offline sale and subsequent sync tested with network interruption.
- [ ] Restore from encrypted/off-device backup tested.
- [ ] Windows installer and both signed Android builds tested on actual devices.
