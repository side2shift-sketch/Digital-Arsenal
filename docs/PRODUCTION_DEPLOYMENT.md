# Production Deployment Guide — Digital Arsenal (Stage 4.3)

This guide provides practical steps to deploy Digital Arsenal to production once you choose a hosting provider (see [DEPLOYMENT_ARCHITECTURE.md](DEPLOYMENT_ARCHITECTURE.md)).

---

## 1. Recommended Architecture & Hosting Requirements

- **Architecture**: Single Node.js application (`server/index.mjs`) serving both the PWA frontend and authenticated backend APIs behind a TLS reverse proxy (Caddy/Nginx) or on a managed PaaS with an attached persistent volume.
- **Runtime**: Node.js **20 LTS or 22 LTS** (`>= 20.0.0`). Zero external npm dependencies.
- **Storage**: Persistent POSIX-like filesystem directory (`SESSION_STORE_DIR`) outside the web root with `0700` permissions.

---

## 2. Production Environment Variables

Configure these variables in your server environment or secret manager (**never commit real values**):

```env
NODE_ENV=production
HOST=0.0.0.0
PORT=8000

GITHUB_APP_CLIENT_ID=<production-github-app-client-id>
GITHUB_APP_CLIENT_SECRET=<production-github-app-client-secret>
GITHUB_APP_CALLBACK_URL=https://arsenal.example.com/auth/github/callback

# 64-character hex key (generate with: node -e "console.log(require('crypto').randomBytes(32).toString('hex'))")
SESSION_ENCRYPTION_KEY=<64-char-hex-key>
SESSION_STORE_DIR=/data/sessions
SESSION_PERSISTENCE=auto
SESSION_TTL_MS=28800000

FORCE_SECURE_COOKIES=true
# Set ONLY to your reverse proxy IP/CIDR (e.g. 127.0.0.1,::1). Leave empty if TLS terminates directly in Node.
TRUSTED_PROXY_IPS=127.0.0.1,::1
```

Startup will **refuse to start** in `NODE_ENV=production` if:
- `GITHUB_APP_CLIENT_ID` or `GITHUB_APP_CLIENT_SECRET` is missing.
- `GITHUB_APP_CALLBACK_URL` is not `https://` or does not end with `/auth/github/callback`.
- `SESSION_ENCRYPTION_KEY` is missing or not a valid 64-char hex string.
- `SESSION_PERSISTENCE=memory` is requested.
- `TRUSTED_PROXY_IPS` contains invalid IPs, invalid CIDRs, or `0.0.0.0/0` / `::/0`.

---

## 3. GitHub App Production Callback Configuration

1. Open your GitHub App settings (**Developer settings → GitHub Apps**).
2. Set **Homepage URL** to `https://arsenal.example.com`.
3. Set **Callback URL** to `https://arsenal.example.com/auth/github/callback` (must match `GITHUB_APP_CALLBACK_URL` exactly).
4. Ensure **Contents: Read & write** and **Metadata: Read-only** (plus optional **Administration: Read & write**) are configured.

---

## 4. HTTPS & Reverse Proxy Configuration (Caddy Example)

When running Digital Arsenal on `127.0.0.1:8000` behind Caddy on the same host:

```caddyfile
arsenal.example.com {
    reverse_proxy 127.0.0.1:8000 {
        header_up X-Forwarded-Proto {scheme}
    }
}
```

Set `TRUSTED_PROXY_IPS=127.0.0.1,::1` so Digital Arsenal accepts `X-Forwarded-Proto: https` **only** from local Caddy and ignores spoofed headers from external clients. Leave `TRUSTED_PROXY_IPS` empty if you do not use a reverse proxy.

---

## 5. Deployment Commands (Docker)

```bash
# 1. Build the production image (contains zero secrets)
docker build -t digital-arsenal:4.3.0 .

# 2. Create a persistent volume for AES-256-GCM encrypted sessions
docker volume create digital_arsenal_sessions

# 3. Run with env-file and persistent volume
docker run -d \
  --name digital-arsenal \
  --restart unless-stopped \
  -p 127.0.0.1:8000:8000 \
  -v digital_arsenal_sessions:/data/sessions \
  --env-file /etc/digital-arsenal/production.env \
  digital-arsenal:4.3.0
```

---

## 6. Verification Checklist (Post-Deploy)

1. **Health check**:
   ```bash
   curl -fsS https://arsenal.example.com/api/health
   ```
   Confirm `ok: true`, `status: "ok"`, `environment: "production"`, `capabilities.githubAuth.configured: true`, `sessionStore.persistent: true`, `sessionStore.encryptionConfigured: true`.
2. **Static protection**:
   Confirm `/.env` and `/.sessions/` return `403 Forbidden`.
3. **PWA & Service Worker**:
   Open `https://arsenal.example.com/` in Chrome/Safari, verify Service Worker registers (`active (app shell cached)` in Data & Settings), test **Install App**, and verify `/api/*` and `/auth/*` are not cached.
4. **GitHub OAuth & Restart Persistence**:
   Sign in via **Connect GitHub**, select your private repository, restart the container (`docker restart digital-arsenal`), reload `#/settings`, and confirm you remain signed in.

---

## 7. Backup, Rollback & Troubleshooting

- **Backups**: Follow [BACKUP_AND_RECOVERY.md](BACKUP_AND_RECOVERY.md) to back up `SESSION_ENCRYPTION_KEY`, `SESSION_STORE_DIR`, and periodic JSON library exports.
- **Rollback**: Re-run the previous image tag (`docker run ... digital-arsenal:<previous-tag>`) against the same `digital_arsenal_sessions` volume and `SESSION_ENCRYPTION_KEY`. If frontend assets updated, bump `CACHE_NAME` in `sw.js` so PWA clients refresh cleanly.
- **Troubleshooting**:
  - `HTTPS is required for authentication in production`: Verify `TRUSTED_PROXY_IPS` includes your reverse proxy's exact IP/CIDR and that the proxy sends `X-Forwarded-Proto: https`.
  - `Production startup blocked`: Check container logs (`docker logs digital-arsenal`) for secret-free startup error diagnostics.
