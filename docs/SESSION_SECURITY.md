# Persistent Encrypted Session Architecture & Security — Digital Arsenal (Stage 4.2)

This document describes Digital Arsenal's server-side persistent encrypted session architecture implemented in `server/session-store.mjs`, `server/github-auth.mjs`, and `server/index.mjs`.

---

## 1. Session Architecture

- **Opaque Cookie Only in Browser**: The browser receives only `da_session=<opaque-id>` with `HttpOnly`, `SameSite=Lax`, and `Secure` (in production or when `FORCE_SECURE_COOKIES=true`).
- **Server-Side Token Storage**: GitHub OAuth `accessToken`, `refreshToken`, `user`, `selectedRepo`, and `cloudMeta` reside strictly on the server inside the `SessionStore`.
- **Frontend Minimalism**: `/auth/session` returns only `authenticated`, `user` (`id`, `login`, `name`, `avatarUrl`), `selectedRepo`, and `expiresAt` via `toPublicSession()`.

---

## 2. Persistent `SessionStore` Implementation

`server/session-store.mjs` implements `createEncryptedFileSessionStore()` and `createConfiguredSessionStore()`:

- **Storage Location**: Defaults to `.sessions/` at the repository root (or `SESSION_STORE_DIR`), outside `assets/` and `data/`, explicitly blocked by `serveStatic()` in `server/index.mjs`, and ignored by `.gitignore`.
- **Hashed Filenames**: Each session file is named `<sha256(sessionId)>.session.json` so raw session identifiers are never exposed in directory listings and path traversal is impossible.
- **Atomic Writes**: Writes go to a temporary file (`*.tmp.<pid>.<counter>`) with mode `0600` and are atomically moved into place via `fs.renameSync()`.
- **Restricted Permissions**: Session directory is created with mode `0700` and session files with mode `0600` (where supported by the host OS).

---

## 3. Encryption Approach

- **Algorithm**: Authenticated **AES-256-GCM** using Node.js built-in `node:crypto`.
- **Per-Write Nonce**: Every encryption operation generates a fresh cryptographically random 12-byte IV (`crypto.randomBytes(12)`).
- **Authentication Tag & AAD**: Every record stores a 16-byte GCM authentication tag and binds Additional Authenticated Data (`AAD`) to the SHA-256 hash of the session ID, preventing ciphertext tampering or file-swapping.
- **Zero Plaintext Secrets**: No plaintext GitHub tokens, user records, or session IDs are written to disk.

---

## 4. Encryption Key Generation

`SESSION_ENCRYPTION_KEY` must be a **64-character hexadecimal string** (32 bytes / 256 bits) and must not be all zeros.

Generate a key safely in PowerShell using Node.js built-in `crypto`:

```powershell
node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
```

Never generate a new random key automatically at server startup (which would silently invalidate all sessions on every restart).

---

## 5. Environment Configuration

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `SESSION_ENCRYPTION_KEY` | **Production: Yes** / Dev: Optional | *(unset)* | 64-char hex AES-256-GCM key |
| `SESSION_STORE_DIR` | No | `./.sessions` | Filesystem directory for encrypted session files |
| `SESSION_PERSISTENCE` | No | `auto` | `auto` \| `file` \| `memory` (`memory` forbidden in production) |
| `SESSION_TTL_MS` | No | `28800000` (8h) | Session lifetime in milliseconds (min `60000`) |
| `FORCE_SECURE_COOKIES` | No | `false` | Force `Secure` cookie attribute (`true` enforced in production) |
| `TRUSTED_PROXY_IPS` | No | *(empty)* | Comma-separated IPv4, IPv6, or CIDR ranges of trusted reverse proxies allowed to supply `X-Forwarded-Proto` |

---

## 6. Session Lifecycle

1. **Login**: GitHub OAuth + PKCE callback exchanges code server-side, creates a session, encrypts and persists it atomically to disk, and sets the `da_session` cookie.
2. **Backend Restart**: On startup, `createEncryptedFileSessionStore()` hydrates all valid, non-expired encrypted session files into memory; authenticated users remain signed in seamlessly.
3. **Session Updates**: Repository selection, disconnection, token refresh, and cloud metadata updates persist immediately via `sessions.set()`.
4. **Logout**: `POST /auth/logout` deletes the in-memory and on-disk session record and clears `da_session` (`Max-Age=0`).

---

## 7. Expiration & Cleanup

- `purgeExpired()` and `cleanupExpired()` reject and delete expired sessions (`expiresAt <= now`) on lookup, on auth operations, and during startup hydration.
- Corrupted, truncated, tampered, or undecryptable session files are safely discarded on startup without crashing the server.

---

## 8. Development vs Production

- **Development (`NODE_ENV=development`)**:
  - If `SESSION_ENCRYPTION_KEY` is set (valid 64-hex), persistent encrypted sessions are enabled.
  - If `SESSION_ENCRYPTION_KEY` is unset, the server uses an explicit in-memory fallback (`createMemorySessionStore()`).
  - If `SESSION_ENCRYPTION_KEY` is set to an *invalid* value, startup fails immediately.
- **Production (`NODE_ENV=production`)**:
  - Persistent encrypted sessions are **mandatory**.
  - Missing or invalid `SESSION_ENCRYPTION_KEY` (or `SESSION_PERSISTENCE=memory`) blocks startup. The server **never** silently falls back to in-memory sessions.

---

## 9. Backup & Recovery

- Back up `SESSION_ENCRYPTION_KEY` in your secret manager separately from `.sessions/`.
- Note that session files only hold replaceable OAuth session state — your actual Digital Arsenal library lives in IndexedDB and your private GitHub repository (`library/library.json`).

---

## 10. Key Rotation Limitations

- Rotating `SESSION_ENCRYPTION_KEY` invalidates existing encrypted session files (they fail GCM authentication on startup and are safely removed). Users simply click **Connect GitHub** to start a new session. Multi-key keyring rotation is not implemented in Stage 4.2.

---

## 11. Troubleshooting

| Symptom | Cause | Resolution |
|---|---|---|
| Startup fails: `SESSION_ENCRYPTION_KEY is missing` | `NODE_ENV=production` without key | Generate a 64-hex key and set `SESSION_ENCRYPTION_KEY`. |
| Startup fails: `must be a 64-character hexadecimal string` | Key wrong length or non-hex | Regenerate with `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`. |
| Sessions lost on dev restart | `SESSION_ENCRYPTION_KEY` unset (dev memory fallback) | Set `SESSION_ENCRYPTION_KEY` in `.env` or shell. |
| `HTTPS is required` in production behind Nginx/Caddy | Reverse proxy IP not in `TRUSTED_PROXY_IPS` | Set `TRUSTED_PROXY_IPS` to your proxy's IP/CIDR (e.g. `127.0.0.1,::1`) and configure your proxy to send `X-Forwarded-Proto: https`. |

---

## 12. Trusted Reverse Proxy & HTTPS Detection

- **Case A — Direct HTTPS**: If `req.socket.encrypted === true`, the request is recognised as HTTPS without requiring forwarded headers.
- **Case B — Trusted Reverse Proxy**: `X-Forwarded-Proto` is accepted **only** when `req.socket.remoteAddress` matches an explicit IPv4, IPv6, or validated CIDR entry in `TRUSTED_PROXY_IPS` (blanket wildcards like `0.0.0.0/0` or `::/0` and malformed IPs/CIDRs are rejected at startup). Multi-value headers are validated conservatively: mixed/ambiguous values (`https, http`) and malformed values are rejected.
- **Case C — Untrusted Client / Empty Config**: If `TRUSTED_PROXY_IPS` is empty or the direct peer is not listed, `X-Forwarded-Proto` is ignored completely so a client cannot spoof HTTPS over an insecure HTTP connection.
- **Cookie Integration**: Verified HTTPS state is passed into `handleCallback()` and `logout()` so `Secure` cookies follow verified TLS termination as well as `NODE_ENV=production` / `FORCE_SECURE_COOKIES=true`.

## 13. Security Considerations

- `/api/health` exposes only non-sensitive diagnostics (`storeType`, `persistent`, `encryptionConfigured`, `operational`) — never keys, session IDs, or session contents.
- For multi-instance horizontal scaling, replace the single-host encrypted file store with a shared encrypted Redis/database `SessionStore` implementing the same interface.
