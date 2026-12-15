# Lastown Unified Ecosystem

Source project for the Windows Electron POS, Express API hosted on Render, Neon PostgreSQL, and two separate Capacitor Android wrappers (Guest House and Administrator Hub).

Read `docs/PRODUCTION-READINESS.md` before deploying. The ZIP intentionally excludes live SQLite data and `.env` secrets. Use `scripts/migrate-legacy-db.js` to preserve an existing local database before installing the new build.

The Android Administrator wrapper currently packages the existing Admin Hub and live Guest House summary; broader remote POS management is a future scope item and is not represented as complete.


For Electron cloud connection setup, see `docs/CLOUD-CONNECTION-REPAIR.md` and set the actual Render URL in `cloud-config.json` before running `npm start`.
