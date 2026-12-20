# Deployment Architecture Evaluation — Digital Arsenal (Stage 4.3)

## 1. Existing Application Profile

Digital Arsenal is a **zero-dependency Node.js 20+ ESM monolith** (`server/index.mjs`) that:
- Serves the static PWA frontend (`index.html`, `manifest.webmanifest`, `sw.js`, `assets/`, `data/`) from the same origin.
- Mediates GitHub App OAuth + PKCE, private repository selection, and bidirectional cloud sync (`/auth/*`, `/api/github/repos*`, `/api/cloud/*`, `/api/sync/*`).
- Persists AES-256-GCM encrypted server-side sessions to a local filesystem directory (`SESSION_STORE_DIR`, default `.sessions/`).
- Stores the user's primary local library cache in browser **IndexedDB** and canonical shared library in a private GitHub repository (`Digital-Arsenal-Data`).

---

## 2. Hosting Options Evaluated

| Criterion | Option A: Single VPS + Caddy/Nginx (Docker or systemd) | Option B: Managed Node.js PaaS w/ Persistent Volume (e.g. Render Disk, Fly.io Volume, Railway Volume) | Option C: Ephemeral Serverless / Static+Functions (e.g. Vercel, GitHub Pages, Cloud Run w/o volume) |
|---|---|---|---|
| **Persistent Filesystem** | Native POSIX disk (`/var/lib/digital-arsenal/sessions`) | Supported only when explicitly attaching a persistent volume | **Not suitable** — ephemeral `/tmp` wipes `.sessions` on cold start/redeploy |
| **HTTPS Support** | Automatic TLS via Caddy (Let's Encrypt) or Nginx + Certbot | Managed automatic TLS at platform edge | Managed TLS |
| **Environment & Secrets** | `.env` file (`0600`) or systemd `EnvironmentFile` | Platform secret dashboard | Platform secret dashboard |
| **Custom Domain** | Full DNS control | Supported | Supported |
| **Reverse Proxy / `TRUSTED_PROXY_IPS`** | Known static local IP (`127.0.0.1,::1` or Docker bridge IP) | Edge proxy IPs must be known/validated; if unknown, use `FORCE_SECURE_COOKIES=true` and inspect carefully | Complex / unsuited to file-backed `SessionStore` |
| **Deployment Complexity** | Low–Medium (single container or Node process + Caddy) | Low (with volume attached) | High (requires rewriting `SessionStore` to external Redis/DB) |
| **Backup & Recovery** | Straightforward file/snapshot backup of `/data/sessions` + key | Platform volume snapshots | N/A |
| **GitHub OAuth Compatibility** | Full (`https://<domain>/auth/github/callback`) | Full | Full |

---

## 3. Recommended Architecture

**Recommended:** **Single Node.js Application Deployment behind a TLS Reverse Proxy (Option A: VPS + Caddy/Nginx, or Option B: Managed PaaS with a Persistent Volume)**.

```text
User Browser / Mobile PWA (IndexedDB + App-Shell SW)
        │
        ▼ HTTPS (443)
TLS Reverse Proxy (Caddy / Nginx — loopback 127.0.0.1)
        │
        ▼ HTTP + X-Forwarded-Proto: https (TRUSTED_PROXY_IPS=127.0.0.1,::1)
Digital Arsenal Node.js Server (server/index.mjs, 127.0.0.1:8000)
        ├── Static PWA Shell (index.html, sw.js, assets/, data/)
        ├── AES-256-GCM Encrypted Sessions (SESSION_STORE_DIR=/data/sessions)
        └── GitHub REST API (Private Repository: Digital-Arsenal-Data)
```

### Why This Architecture Fits Digital Arsenal
1. **No unnecessary microservices**: Serving frontend and backend from one origin eliminates CORS issues, keeps `SameSite=Lax` `HttpOnly` cookies simple, and lets the Service Worker exclude `/api/*` and `/auth/*` cleanly.
2. **True persistent session support**: A single persistent directory (`/data/sessions` or `/var/lib/digital-arsenal/sessions`) preserves AES-256-GCM encrypted sessions across deploys and restarts without adding an external database.
3. **Predictable `TRUSTED_PROXY_IPS`**: On a VPS with Caddy/Nginx on the same host, the direct peer IP is deterministically `127.0.0.1` / `::1`, making `TRUSTED_PROXY_IPS` exact and verifiable.
4. **Low resource footprint**: Zero npm runtime dependencies; runs comfortably on a minimal 512 MB – 1 GB RAM instance.

---

## 4. When Ephemeral Platforms Are Disqualified

Do **not** deploy Digital Arsenal as-is to an ephemeral-filesystem platform without attaching a persistent volume:
- `NODE_ENV=production` refuses in-memory fallback.
- Losing the session directory on container recycle forces every user to re-authenticate with GitHub on every scale/restart event.
