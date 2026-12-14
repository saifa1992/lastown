# Lastown Guest House Android wrapper

- Android package: `za.co.lastown.guesthouse`
- This app opens the matching authenticated Render route.
- Replace `YOUR-RENDER-SERVICE` in `capacitor.config.ts` with the exact Render hostname before building.

## Create and build the Android project
1. Install Node.js 22 LTS and Android Studio (with a supported Android SDK).
2. Run `npm install` in this folder.
3. Run `npx cap add android` once.
4. Run `npx cap sync android`.
5. Run `npx cap open android`, then build a signed APK/AAB in Android Studio.

The Android app requires an active internet connection to reach the Render API. Offline POS transactions remain on the Windows Electron terminal; Guest House writes from Android are rejected while offline rather than creating conflicting local copies.
