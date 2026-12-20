# Firebase Static Hosting Setup — Digital Arsenal (Stage F1)

This guide explains how to deploy Digital Arsenal's **static PWA frontend** to **Firebase Hosting on the Spark Plan (₹0, no billing required)** while keeping the Node.js backend unchanged.

---

## 1. Dedicated Public Directory (`public/`) & Exclusions

`firebase.json` points `"public"` to `./public`, which is populated by `node scripts/prepare-firebase-public.mjs` (`npm run build:hosting`).

### Publicly Deployed Files (`./public`)
- `index.html`
- `manifest.webmanifest`
- `sw.js`
- `assets/**` (`assets/css/**`, `assets/js/**`, `assets/icons/**`)

### Strictly Excluded from Deployment
- `data/resources.json`, `data/collections.json`, `data/tags.json` (kept locally only — never published to Firebase Hosting; fresh browsers initialize cleanly with an empty library via `loadSeedData()`).
- `server/**` (Node.js backend)
- `.env`, `.env.*`, `.git/**`, `.gitignore`, `.dockerignore`
- `.sessions/**` (AES-256-GCM encrypted session files)
- `tests/**`, `docs/**`, `extension/**`, `node_modules/**`
- `Dockerfile`, `package.json`, `package-lock.json`, `README.md`
- `firebase.json`, `.firebaserc`, `.firebase/**`

---

## 2. Routing, Service Worker & Caching Policy

- **Hash-based routing preserved**: Routes like `#/library`, `#/settings`, and `#/resource/<id>` resolve client-side on `/index.html`.
- **No catch-all rewrite**: `firebase.json` intentionally omits `"source": "**", "destination": "/index.html"` so `/api/*` and `/auth/*` requests return `404` in static-only mode instead of silently returning `index.html`.
- **Caching headers**:
  - `/` and `/index.html`: `Cache-Control: no-cache, must-revalidate`
  - `/sw.js`: `Cache-Control: no-cache, must-revalidate` and `Service-Worker-Allowed: /`
  - `/manifest.webmanifest`: `Content-Type: application/manifest+json; charset=utf-8` and `Cache-Control: no-cache, must-revalidate`
  - `/assets/**`: `Cache-Control: public, max-age=3600, must-revalidate`
  - Security headers on `**`: `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: same-origin`

---

## 3. Manual Setup & Deployment Commands

1. **Install Firebase CLI** (if not already installed):
   ```powershell
   npm install -g firebase-tools
   ```
2. **Sign in to Firebase**:
   ```powershell
   firebase login
   ```
3. **Select your Firebase Spark-plan project** (creates `.firebaserc` locally; do not invent a project ID):
   ```powershell
   firebase use --add
   ```
4. **Refresh `./public` before deploying**:
   ```powershell
   node scripts/prepare-firebase-public.mjs
   ```
5. **Preview locally with the Firebase Hosting emulator** (optional):
   ```powershell
   firebase emulators:start --only hosting
   ```
6. **Deploy static frontend to Firebase Hosting**:
   ```powershell
   firebase deploy --only hosting
   ```

---

## 4. Behaviour in Static-Only Spark Mode vs. Local Node.js Server

- **On Firebase Hosting (static-only Spark mode)**:
  - Library, IndexedDB persistence, offline PWA shell, search/filters, JSON import/export, and GitHub public API metadata lookup work completely offline/client-side.
  - Backend-dependent features (`/auth/*`, `/api/cloud/*`, `/api/sync/*`, `/api/metadata/website`, `/api/intelligence/analyze`) are unavailable until a backend is connected in a future stage; the UI detects this via `/api/health` and displays `Backend offline (static mode)` honestly.
- **Local full-stack development** remains unchanged:
  ```powershell
  node server/index.mjs
  ```
