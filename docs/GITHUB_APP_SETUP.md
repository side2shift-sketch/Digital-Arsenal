# GitHub App Setup Guide — Digital Arsenal (Stage 4.1)

This guide explains how to create and configure a **GitHub App** for Digital Arsenal's user-to-server OAuth + PKCE authentication and private repository cloud sync.

---

## 1. Creating a GitHub App

1. Sign in to GitHub and open **Settings → Developer settings → GitHub Apps → New GitHub App** (`https://github.com/settings/apps/new`).
2. Fill in **Basic settings**:
   - **GitHub App name**: `Digital Arsenal` (or `Digital Arsenal Local <username>` if `Digital Arsenal` is already taken globally).
   - **Homepage URL**:
     - Development: `http://127.0.0.1:8000`
     - Production: `https://your-domain.example`
3. **Webhook**:
   - **Uncheck "Active"** (disable webhooks).
   - **Why:** Digital Arsenal uses client-initiated, manifest-based remote change detection (`GET /api/sync/changes`) and GitHub REST API SHA optimistic concurrency rather than inbound webhook receivers. Leaving webhooks disabled avoids exposing an unnecessary public webhook endpoint.

---

## 2. Configuring the Callback URL & User Authorization

1. Under **Identifying and authorizing users**:
   - **Callback URL**:
     - Development: `http://127.0.0.1:8000/auth/github/callback`
     - Production: `https://your-domain.example/auth/github/callback`
   - Ensure **Expire user authorization tokens** is enabled (recommended) — `server/github-auth.mjs` automatically refreshes expiring user tokens when `refresh_token` is issued.
   - Leave **Request user authorization (OAuth) during installation** unchecked unless you want single-step installation + authorization.
2. **Exact match requirement**: `GITHUB_APP_CALLBACK_URL` in your server environment **must match** the Callback URL in GitHub App settings character-for-character (including protocol, host, port, and `/auth/github/callback` path).

---

## 3. Configuring Repository Permissions

Under **Permissions → Repository permissions**, grant **only** the minimum permissions required by `server/cloud-storage.mjs` and `server/github-auth.mjs`:

| Permission | Access | Why It Is Required |
|---|---|---|
| **Contents** | **Read and write** | Reads, writes, backs up, and verifies `library/library.json`, `metadata/manifest.json`, and `backups/previous-version.json` in your private storage repository. |
| **Metadata** | **Read-only** | Mandatory baseline permission for listing your accessible private repositories and verifying repository ownership/permissions (`GET /user/repos`, `GET /repos/{owner}/{repo}`). |
| **Administration** *(Optional)* | **Read and write** | Only required if you want Digital Arsenal to create a new private `Digital-Arsenal-Data` repository from the Settings UI (`POST /user/repos`). If you create the private repository manually on GitHub, you can leave Administration at **No access**. |

Do **not** grant organization permissions, account permissions beyond default read-only user identity, or `repo`-wide legacy OAuth scopes.

Under **Where can this GitHub App be installed?**:
- Select **Only on this account** for personal use.

Click **Create GitHub App**.

---

## 4. Obtaining Client ID and Client Secret

1. On your newly created GitHub App's **General** settings page:
   - Copy the **Client ID** (starts with `Iv1.` or `Iv23li...`).
   - Under **Client secrets**, click **Generate a new client secret** and copy the secret immediately.
2. **Install the App** on your own account (**Install App** tab in the left sidebar of the GitHub App settings) and grant access to your private storage repository (e.g. `Digital-Arsenal-Data`), or **All repositories** if you plan to create it from the UI.

---

## 5. Setting Environment Variables

Copy `.env.example` to `.env` (already ignored by `.gitignore`) or export the variables in your shell. **Never commit real secrets.**

### Development Example (HTTP localhost)

```env
NODE_ENV=development
HOST=127.0.0.1
PORT=8000
FORCE_SECURE_COOKIES=false

GITHUB_APP_CLIENT_ID=<your-github-app-client-id>
GITHUB_APP_CLIENT_SECRET=<your-github-app-client-secret>
GITHUB_APP_CALLBACK_URL=http://127.0.0.1:8000/auth/github/callback
SESSION_TTL_MS=28800000
```

### Production Example (HTTPS required)

```env
NODE_ENV=production
HOST=0.0.0.0
PORT=8000
FORCE_SECURE_COOKIES=true

GITHUB_APP_CLIENT_ID=<your-production-github-app-client-id>
GITHUB_APP_CLIENT_SECRET=<your-production-github-app-client-secret>
GITHUB_APP_CALLBACK_URL=https://arsenal.example.com/auth/github/callback
SESSION_TTL_MS=28800000
SESSION_ENCRYPTION_KEY=<32-byte-hex-or-base64-secret>
```

---

## 6. Running the Application Locally

Start the backend server with your environment variables loaded:

```powershell
# PowerShell example (session-only env vars)
$env:GITHUB_APP_CLIENT_ID="<your-client-id>"
$env:GITHUB_APP_CLIENT_SECRET="<your-client-secret>"
$env:GITHUB_APP_CALLBACK_URL="http://127.0.0.1:8000/auth/github/callback"
node server/index.mjs
```

Verify the startup log shows:
```text
GitHub App Auth (4.1)    : configured
```
Open `http://127.0.0.1:8000/`.

---

## 7. Connecting a GitHub Account

1. Open **Data & Settings** (`#/settings`).
2. Confirm **GitHub App Config** reads `Ready`.
3. Click **Connect GitHub** (`GET /auth/github/start?returnTo=/%23/settings`).
4. Authorize Digital Arsenal on GitHub.
5. GitHub redirects back to `/auth/github/callback`, where the backend validates the single-use CSRF `state`, exchanges the authorization `code` + PKCE `code_verifier` server-side, and sets an `HttpOnly`, `SameSite=Lax` session cookie (`da_session`).
6. No tokens are ever stored in `localStorage`, IndexedDB, or frontend JavaScript.

---

## 8. Selecting a Repository

Authentication and repository selection are separate actions:
1. After signing in, choose an existing **private** repository from the dropdown and click **Verify & Connect** (`POST /api/github/repos/select`), **or** click **Create Private "Digital-Arsenal-Data"** (`POST /api/github/repos/create`) and confirm.
2. Public repositories and read-only repositories are rejected server-side.
3. Nothing is uploaded automatically upon selection — click **Initialise Cloud Library** and confirm to perform the initial verified upload (or pull/reconcile if the repository already contains a Digital Arsenal library).

---

## 9. Disconnecting an Account

- Click **Disconnect GitHub** in **Data & Settings** (`POST /auth/logout`).
- The backend invalidates the server-side session, clears the `da_session` cookie, stops sync polling, and keeps your local IndexedDB library intact in **Local only** mode.

---

## 10. Troubleshooting Common OAuth Errors

| Symptom / Error | Likely Cause | Fix |
|---|---|---|
| **Connect GitHub button is disabled** | Missing `GITHUB_APP_CLIENT_ID`, missing `GITHUB_APP_CLIENT_SECRET`, or invalid `GITHUB_APP_CALLBACK_URL`. | Check the **GitHub App Config** diagnostic row in `#/settings` or server startup logs. |
| **`redirect_uri_mismatch` on GitHub** | `GITHUB_APP_CALLBACK_URL` does not match the Callback URL in GitHub App settings. | Ensure both use the exact same URL (e.g. `http://127.0.0.1:8000/auth/github/callback` vs `localhost`). |
| **`OAuth state expired or invalid`** | Browser waited >10 minutes on GitHub, cookies were blocked, or state was replayed. | Return to `#/settings` and click **Connect GitHub** again. |
| **No private repositories appear** | GitHub App is not installed on your account or has no repository access granted. | Open your GitHub App's **Install App** page and grant access to your private storage repository. |
| **`403` / `Insufficient permissions`** | App lacks **Contents: Read and write** (or **Administration: Read and write** for repo creation). | Update repository permissions in GitHub App settings and accept the permission update on GitHub. |
| **`Authentication required` after server restart** | Default server session store is in-memory. | Sign in again via **Connect GitHub** (pending local changes in IndexedDB are preserved and resume automatically). |

---

## 11. Production Configuration Considerations

- **HTTPS required**: When `NODE_ENV=production`, `server/index.mjs` rejects non-HTTPS auth requests (`403`), requires `https://` for `GITHUB_APP_CALLBACK_URL`, and sets `Secure` on session cookies.
- **Reverse proxy**: If terminating TLS at Nginx/Caddy/Cloudflare, forward `X-Forwarded-Proto: https`.
- **Persistent sessions**: When `SESSION_ENCRYPTION_KEY` (64-character hex) is configured, sessions are encrypted with AES-256-GCM and persisted across restarts (`server/session-store.mjs`). In `NODE_ENV=production`, persistent encrypted sessions are mandatory. See [docs/SESSION_SECURITY.md](SESSION_SECURITY.md) for full details on key generation, `TRUST_PROXY`, and lifecycle security.
