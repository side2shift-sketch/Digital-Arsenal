# Digital Arsenal

> Your personal resource library — a dense, pure-black developer command centre for organising, understanding, discovering, and revisiting technical resources.

Digital Arsenal is **not** a conventional bookmark manager. It solves three common problems:
1. Saving interesting links and eventually forgetting about them.
2. Being unable to find the right resource when you actually need it.
3. Collecting tools, repositories, and guides without ever exploring or using them.

Built in **Phase 1 (Stage 1 Stabilised + Stage 2 Bulk Capture & Resource Intelligence + Stage 3A Cloud-Ready Foundation & PWA)** with semantic HTML5, modular CSS3, and framework-free Vanilla JavaScript (ES Modules), plus an optional zero-dependency Node.js backend (`server/index.mjs`).

---

## Project Structure

```
digital-arsenal/
├── index.html
├── manifest.webmanifest      # Installable PWA manifest (#050505 dark theme)
├── sw.js                     # Offline app-shell Service Worker (API/auth/sync excluded)
├── assets/
│   ├── css/
│   │   ├── variables.css     # Colour tokens, typography, radii, motion
│   │   ├── layout.css        # App shell, collapsible sidebar, topbar, grids
│   │   ├── components.css    # Cards, list rows, detail view, modals, forms
│   │   └── responsive.css    # Responsive breakpoints (4 → 3 → 2 → 1 col)
│   ├── js/
│   │   ├── icons.js          # Lightweight inline SVG icon library
│   │   ├── url-utils.js      # Safe URL validation, GitHub subpath parser, canonicalisation, taxonomy suggestions
│   │   ├── metadata.js       # GitHub REST API + Website metadata adapters & concurrency runner
│   │   ├── intelligence.js   # Provider-independent Resource Intelligence schema & client
│   │   ├── resources.js      # Domain schema, archive/restore logic, duplicate detection, relations
│   │   ├── storage.js        # JSON seed loader, integrity guard, strict import, ID-mapped merge, localStorage fallback
│   │   ├── storage-idb.js    # IndexedDB persistence adapter (digital_arsenal_db)
│   │   ├── storage-manager.js # Unified async storage interface, migration & concurrent save queue
│   │   ├── search.js         # Multi-field weighted search engine
│   │   ├── filters.js        # Combined filtering, sorting, live stats & slices
│   │   ├── ui-stage2.js      # Bulk Capture, Review Cards, and Detail Intelligence renderers
│   │   ├── ui-github.js      # Stage 3B GitHub Connection card (zero tokens in browser)
│   │   ├── ui.js             # Pure HTML template renderers
│   │   └── app.js            # Central state, routing, shortcuts, SW registration & event delegation
│   └── icons/
│       ├── favicon.svg
│       ├── icon-192.png
│       ├── icon-512.png
│       └── icon-512-maskable.png
├── server/                   # Optional zero-dependency Node.js backend (Stage 2 + 3B + 3C.1)
│   ├── index.mjs             # Static server + /auth/*, /api/github/repos*, /api/cloud/*, metadata & AI endpoints
│   ├── github-auth.mjs       # GitHub App PKCE user auth, token refresh, HttpOnly sessions & private repo verifier
│   ├── cloud-storage.mjs     # Server-mediated GitHub Cloud Storage engine (SHA concurrency, read-back, backups)
│   ├── security.mjs          # SSRF IP/DNS guard, rate limiter & HTML sanitizer
│   ├── website-fetcher.mjs   # Safe website metadata/content extractor (robots-aware)
│   └── providers/
│       └── ai-provider.mjs   # Server-side AI adapter (openai-compatible | anthropic)
├── data/
│   ├── resources.json        # 32 sample resources across all 5 types
│   ├── collections.json      # 11 sample collections
│   └── tags.json             # 12 sample tags
├── tests/
│   ├── domain.test.mjs       # Stage 1 tests (node:test)
│   ├── stage2.test.mjs       # Stage 2 URL, metadata, intelligence, bulk & SSRF tests
│   ├── stage3a.test.mjs      # Stage 3A async storage, IndexedDB, migration & PWA tests
│   ├── stage3b.test.mjs      # Stage 3B GitHub App PKCE auth, sessions & private repo tests
│   └── stage3c1.test.mjs     # Stage 3C.1 cloud schema, upload/download, SHA conflict & recovery tests
├── extension/
│   └── chrome/
│       └── README.md         # Reserved for future quick-capture extension
├── .env.example              # Environment variable template (no real secrets)
└── README.md
```

---

## Running Locally

### Option 1: Stage 2 Full Mode (Frontend + Optional SSRF-Guarded Node Backend)
Requires Node.js 18+. Zero `npm install` needed:
```bash
node server/index.mjs
```
Then open `http://127.0.0.1:8000`.

### Option 2: Static Frontend Only (GitHub Pages Compatible)
```bash
python -m http.server 8000
```
Open `http://localhost:8000` (or use `npx serve .` / VS Code Live Server).
In static mode, public GitHub API + README extraction works directly, while server-side website retrieval and AI analysis degrade honestly to metadata-only/manual mode.

## Optional Stage 2 Environment Variables

See `.env.example` (never commit real secrets or place API keys in frontend JS):

- `HOST` / `PORT` — server bind address (defaults: `127.0.0.1:8000`)
- `GITHUB_TOKEN` — optional server-side token for higher public GitHub API rate limits
- `AI_PROVIDER` — `openai-compatible` or `anthropic`
- `AI_API_KEY` — provider API key (server-side only)
- `AI_BASE_URL` — optional custom endpoint for `openai-compatible` (e.g., OpenRouter, local Ollama)
- `AI_MODEL` — model identifier

When `AI_PROVIDER` / `AI_API_KEY` are not set, `/api/intelligence/analyze` returns HTTP `503` honestly and Digital Arsenal **never** fabricates fake AI explanations.

## Running Automated Tests

Run all Stage 1, Stage 2, Stage 3A, Stage 3B, and Stage 3C.1 built-in Node test suites (zero external dependencies):

```bash
node --test tests/domain.test.mjs tests/stage2.test.mjs tests/stage3a.test.mjs tests/stage3b.test.mjs tests/stage3c1.test.mjs
```

---

## Deploying to GitHub Pages

Digital Arsenal is a 100% static frontend with relative asset paths (`./assets/...`, `./data/...`), so it deploys cleanly to GitHub Pages with no build step:

1. Push the project folder to a GitHub repository.
2. In the repository on GitHub, open **Settings → Pages**.
3. Under **Build and deployment**, set **Source** to **Deploy from a branch**.
4. Select your default branch (`main`) and folder (`/ (root)`), then click **Save**.
5. Wait ~1 minute and open the published `https://<username>.github.io/<repo>/` URL.

> **Important Note on Static Hosting & Persistence:**  
> GitHub Pages serves static files only. In Phase 1, edits, statuses, collections, tags, and personal notes are saved in your browser's `localStorage` — **they do not write back to the GitHub repository automatically**. Use **Data & Settings → Export JSON Backup** to save snapshots, and never put GitHub Personal Access Tokens or secrets into frontend JavaScript. The storage module (`assets/js/storage.js`) is structured behind a clean adapter interface so a future Phase 2 `GitHubStorageAdapter` (e.g., runtime user-supplied token or proxy) can be plugged in cleanly.

---

## Implemented Features (Phase 1)

- **Library-First Default Homepage**: Opens directly into **All Resources** (Library) showing all non-archived items by default, with archived resources accessible via the explicit `Archived` status tab/filter. Dashboard remains accessible from the sidebar (`#/dashboard`).
- **StarDash-Inspired Command Centre UI**: Pure black palette (`#050505` / `#080808` / `#101010` / `#151515`), crisp `#242424` borders, restrained `#8BCF9A` accent, Inter + monospace typography, zero decorative bloat.
- **Collapsible Fixed Sidebar**: Brand header, main navigation (`All Resources`, `Dashboard`, `Recently Viewed`, `Inbox`, `Discover`), live-calculated counts for all views, collections (create, rename, delete), and tags (create, rename, delete). Collapses to an icon rail on desktop and a slide-over drawer on mobile.
- **Top Navigation Bar**: Global search (`Ctrl + K` to focus, `Escape` to clear/close, updates in place without dropping focus), type filter, status filter, sort selector, grid/list layout toggle, and `Add Resource` action.
- **Dashboard**: 6 dynamic clickable KPI cards (`Total Resources`, `GitHub Repos`, `Websites`, `To Explore`, `Explored`, `Useful`), quick actions (`Add Resource`, `Browse Library`, `Explore Random Resource`, `Open Inbox`), `Continue Exploring`, `Recently Added`, `Recently Viewed`, top collections breakdown, and lifecycle distribution bars.
- **5 Resource Types**:
  - GitHub Repository (`owner`, `language`, `stars`, `forks`, `repoUpdatedAt`, `topics`, etc.)
  - Website (`domain`, `category`)
  - Developer Tool (`category`, `supportedTechnologies`)
  - API (`category`, `authType`, `supportedTechnologies`)
  - Knowledge Resource (`category`, `relatedTechnologies`, `whyMatters`)
- **Resource Cards & List View**: Consistent compact card geometry with type-specific metadata, external link, edit, archive/restore, inline status switcher (stopping accidental card navigation), and responsive list table with clean ellipsis truncation.
- **Detailed Resource View** (`#/resource/<id>`): Header, Reference Overview (strictly separated from personal notes), Problem It Solves, When Should I Use It?, Getting Started snippet with Copy button, Why I Saved This, editable Personal Notes (`Ctrl + S` to save, never overwritten automatically), Related Resources (auto-suggested + bidirectional manual link/unlink), Metadata sidebar (including `Restores To` for archived items), and Activity timeline.
- **Add / Edit Resource System**: Quick Capture mode (URL + type + optional note → auto-saves to `Inbox` with local GitHub/domain parsing) and Detailed Mode (full type-specific fields, collections, tags, inline tag creation). Validates URLs/required fields and detects probable duplicates.
- **Multi-Field Search, Combined Filters & Sorting**: Matches name, owner, domain, language, technology, topics, category, tags, description, use cases, why saved, problem solved, and personal notes. Combines type, status, collection, language, and multiple tags simultaneously with live match counts, tailored empty states, and `Clear Filters`.
- **Discovery Page**: Real `Random Resource` spotlight with shuffle/open/mark-explored actions, related connections, Unexplored Resources, Not Visited Recently, and Recently Archived.
- **Status-Preserving Archive & Restore**: Archiving stores `statusBeforeArchive`, updates `updatedAt`, and logs the transition. Restoring brings the resource back to its original status (falling back to `to-explore` for legacy records lacking `statusBeforeArchive`), clears the temporary field, and records the restoration event.
- **Strict Import Validation & ID-Mapped Merge**: Validates JSON syntax, root shape, required fields, field types, unique IDs, URLs, collection/tag references, and cross-resource `relatedIds` (blocking partial imports and providing a downloadable error report). Merge maps duplicate imported IDs/URLs to existing canonical IDs, remaps relationships bidirectionally, prevents self-references/broken links, skips duplicate taxonomy entries, and never overwrites existing personal notes. Both Merge and Replace require explicit confirmation.
- **Reliable Persistence & Recovery**: Seed JSON separation + `localStorage` persistence behind a pluggable adapter interface. Corrupt stored data is preserved under `digital_arsenal_state_v1_corrupt` rather than silently overwritten, and write/quota errors display a visible warning banner with backup export instead of claiming success.

---

## Stage 2 Functionality (Bulk Capture & Resource Intelligence)

- **Bulk Capture (`#/bulk-capture`)**: Paste multiple URLs (up to 150 per batch, mixed types) with an optional common context note. Rejects unsafe schemes (`javascript:`, `data:`, `file:`, `ftp:`) and malformed URLs separately without silently discarding them.
- **URL Identification & GitHub Subpaths**: Identifies `github`, `website`, `tool`, `api`, `documentation`, and `knowledge`. Supports GitHub `/tree/`, `/blob/`, `/issues/`, and `/releases/` URLs, preserving the original submitted URL while tracking canonical parent repository identity for duplicate detection.
- **Metadata Adapters & Concurrency**:
  - **GitHub REST API adapter** fetches repo details (`name`, `owner`, `description`, `language`, `stars`, `forks`, `topics`, `defaultBranch`, `license`, dates) + public README, handling 404s, rate limits, and network errors honestly.
  - **Website metadata adapter** calls the SSRF-guarded backend (`POST /api/metadata/website`) when active, or degrades honestly in static mode due to CORS.
  - Controlled concurrency (`concurrency: 3`), retry for transient errors, timeouts, cancellation (`AbortController`), progress bar, and partial batch recovery.
- **Resource Intelligence Engine**: Provider-independent 10-section explanation schema (`overview`, `problemSolved`, `howItWorks`, `whenToUse`, `practicalExamples`, `technologies`, `targetAudience`, `limitations`, `alternatives`, `whyUsefulToMe`, `sources`, `evidenceNotes`, `status`: `verified` / `partial` / `needs-review` / `failed`). Never fabricates AI explanations when no AI provider is configured, never treats AI output as personal exploration, and never overwrites `personalNotes`.
- **Intelligent Import Preview**: Summary stats, expandable review cards, inline edit/skip/retry/select/deselect, collection & reusable tag suggestions (reusing existing collections), duplicate comparison notices, and import strictly into **Inbox** status.
- **Resource Detail Enhancements**: Adds the **Resource Intelligence** section with `Explain This Resource` (`Simple`, `Developer`, `Example` modes) and side-by-side comparison with another saved resource.
- **Backend Security (`server/security.mjs`)**: Blocks private/loopback/link-local/metadata IPv4 & IPv6 ranges (including DNS resolution checks and redirect hop validation), restricts outbound protocols to `http:`/`https:`, respects `robots.txt` `Disallow`, enforces request timeouts, response size limits (`1 MB`), per-IP rate limiting, HTML script/style/comment stripping, and treats retrieved web content strictly as untrusted data.

## Stage 3A — Async Storage, IndexedDB Migration & PWA

- **Asynchronous Storage Manager (`assets/js/storage-manager.js`)**: Unified cloud-ready async interface (`load`, `save`, `reset`, `export`, `import`, `getStatus`) with serialized promise-queue saving and monotonic revision coalescing so concurrent saves never overwrite newer local changes.
- **IndexedDB Primary Cache (`assets/js/storage-idb.js`)**: Stores the full library (`resources`, `collections`, `tags`, notes, statuses, archive metadata, activity, and `intelligence`) in `digital_arsenal_db` (`library` + `meta` object stores).
- **Safe Idempotent Migration**: On first launch after upgrading from Stage 1/2, existing `localStorage` data (`digital_arsenal_state_v1`) is validated, copied to IndexedDB, read back and verified by signature/counts, and recorded in `meta.migration`. The original `localStorage` key is **never deleted** and stays as a recovery backup. Repeated launches never duplicate or corrupt data. If IndexedDB is unavailable or migration fails, the app falls back seamlessly to `localStorage`.
- **Sync Status Indicator (honest Stage 3A states)**: Displays only `Local only`, `Local changes saved`, `Offline`, or `Preparing cloud connection` — **never** `"Synced"`, because cloud sync is not yet implemented.
- **Installable PWA (`manifest.webmanifest` + `sw.js`)**: Dark `#050505` theme/background, SVG + PNG icons (`192x192`, `512x512`, `512x512` maskable), `beforeinstallprompt` install button in Data & Settings, and Service Worker precaching the app shell for offline launch after first visit.
- **Strict Service Worker Cache Exclusions**: Never caches non-GET requests, `/api/*`, `/auth/*`, `/oauth`, `/sync/*`, or external API hosts (`api.github.com`, `github.com`, `api.openai.com`, `api.anthropic.com`, `openrouter.ai`).
- **Stage 3B Requirements (not yet implemented)**: GitHub OAuth / user-supplied fine-grained auth flow, private GitHub repository storage adapter plugged into `storage-manager.js`, conflict resolution, and cross-device sync.

### PWA Installation
1. Serve the app over `http://127.0.0.1:8000` (or HTTPS on GitHub Pages).
2. Visit once while online so the Service Worker caches the app shell.
3. Click the browser's **Install** icon in the address bar (or **Data & Settings → Install App** when prompted).

## Stage 3B — GitHub App Authentication & Private Repository Connection

> **Scope note:** Stage 3B handles secure authentication and private repository connection **only**. No library data is uploaded or synchronised yet (reserved for Stage 3C), and the sync indicator remains honestly `Local only` / `Local changes saved` / `Offline`.

### 1. Creating the GitHub App
1. On GitHub, open **Settings → Developer settings → GitHub Apps → New GitHub App**.
2. Set **GitHub App name** (e.g. `Digital Arsenal`).
3. Set **Homepage URL** (`http://127.0.0.1:8000` locally, or your production HTTPS URL).
4. Set **Callback URL**:
   - Local development: `http://127.0.0.1:8000/auth/github/callback`
   - Production: `https://<your-domain>/auth/github/callback` (HTTPS is required when `NODE_ENV=production`)
5. Generate a **Client secret** and store both **Client ID** and **Client secret** strictly as server-side environment variables (never commit them).

### 2. Required Fine-Grained Permissions (Least Privilege)
GitHub Apps use fine-grained permissions rather than legacy OAuth `scope=repo`:
- **Repository permissions → Metadata**: `Read-only` (required automatically)
- **Repository permissions → Contents**: `Read and write` (for reading/writing library JSON in Stage 3C)
- **Repository permissions → Administration**: `Read and write` *(optional — only needed if using **Create Private "Digital-Arsenal-Data"** inside the app; otherwise create it manually on GitHub and select it)*
- **Account permissions**: None required.

### 3. Environment Variables (server-side only — see `.env.example`)
```bash
NODE_ENV=development
FORCE_SECURE_COOKIES=false
GITHUB_APP_CLIENT_ID=your_client_id
GITHUB_APP_CLIENT_SECRET=your_client_secret
GITHUB_APP_CALLBACK_URL=http://127.0.0.1:8000/auth/github/callback
SESSION_TTL_MS=28800000
```

### 4. Session & Repository Security
- Uses **PKCE (`S256`)** and single-use cryptographic `state` (validated via `crypto.timingSafeEqual`) to prevent CSRF and code interception.
- Authorization codes are exchanged **only on the server**; client secrets and access tokens never reach browser JS, `localStorage`, `IndexedDB`, URL params, or logs.
- Sessions use an opaque `HttpOnly; SameSite=Lax` cookie (`da_session`), adding `; Secure` in production or when `FORCE_SECURE_COOKIES=true`.
- All `/auth/*` and `/api/github/repos*` endpoints return `Cache-Control: no-store, no-cache, must-revalidate` and are strictly excluded from the Service Worker cache.
- Public repositories and read-only repositories are strictly refused (`403`); repository creation requires explicit user confirmation (`confirm: true`).
- **Disconnect GitHub** clears the selected repo and invalidates the server session cookie without deleting either your local library or your GitHub repository.

### Stage 3C Limitations (Not Yet Implemented)
- Cloud library upload/download, conflict resolution, and cross-device synchronisation belong to **Stage 3C**.
- The in-memory server session store suits single-instance local use; multi-instance production deployments should use an encrypted persistent session store.

## Stage 3C.1 — GitHub Cloud Storage Engine & Safe Library Migration

> **Scope note:** Stage 3C.1 implements manual, verified cloud **Initialisation**, **Upload**, and **Download** via your private GitHub repository. Automatic background sync, offline sync queues, and continuous cross-device conflict resolution belong to **Stage 3C.2**.

### 1. Cloud Storage Architecture & Repository Layout
- All GitHub API calls are **server-mediated** (`server/cloud-storage.mjs`); browser JS never handles GitHub access tokens.
- Repository structure inside your private repo (e.g. `Digital-Arsenal-Data`):
  - `library/library.json` — Canonical versioned document (`app`, `schemaVersion`, `documentId`, `revision`, `createdAt`, `updatedAt`, `integrity` with counts & SHA-256 checksum, `resources`, `collections`, `tags`, `settings`). Preserves compatible unknown fields and strips forbidden secret keys.
  - `metadata/manifest.json` — Lightweight manifest tracking `revision`, `librarySha`, `previousSha`, and `integrity`.
  - `backups/previous-version.json` — Single rotating backup of the prior cloud `library.json` written and verified before any cloud overwrite.

### 2. Cloud Operations & Safety Guarantees
- **Initialisation (`POST /api/cloud/initialize`)**: Checks that `library/library.json` does not already exist (`409` if present), requires explicit user confirmation, uploads, **reads back** from GitHub, and verifies SHA + integrity before marking initialised.
- **Upload (`PUT /api/cloud/library`)**: Compares the remote SHA with `expectedSha`. Refuses with `409 SHA_CONFLICT` if the remote file changed unexpectedly (never blindly retries with the new SHA). Backs up the previous cloud version to `backups/previous-version.json`, uploads, and reads back to verify SHA + integrity.
- **Download (`GET /api/cloud/library`)**: Retrieves, decodes (supporting `>1 MB` files via Git Blob API fallback), and validates `schemaVersion`, integrity checksum, IDs, and `relatedIds`. Displays a preview modal with counts and `updatedAt`, creates and verifies a **local recovery snapshot** in IndexedDB (`recoverySnapshot`) before replacing local data, and rolls back automatically if local replacement fails.
- **Token Lifecycle**: Automatically refreshes expiring GitHub App user tokens when `refreshToken` is available, invalidates expired/revoked sessions (`401`), and exposes a pluggable `SessionStore` interface + AES-256-GCM payload helpers (`encryptSessionPayload` / `decryptSessionPayload`). Default server sessions remain in-memory (do not survive server restarts).

### 3. Stage 3C.2 Requirements (Not Yet Implemented)
- Automatic background sync, offline mutation queues, three-way merge / per-resource conflict resolution, and cross-device live updates.

### Stage 3C.1 Automated Tests (`node --test tests/domain.test.mjs tests/stage2.test.mjs tests/stage3a.test.mjs tests/stage3b.test.mjs tests/stage3c1.test.mjs`)
- **63 / 63 passing** (`0` failures, `~282 ms` — 16 Stage 1 + 16 Stage 2 + 10 Stage 3A + 11 Stage 3B + 10 Stage 3C.1).

## Stage 3C.1.1 & Stage 3C.2 — Automatic Cloud Synchronisation & Cross-Device Consistency

Stage 3C.2 adds **local-first automatic bidirectional synchronisation** across devices using your private GitHub repository as the canonical shared store, mediated strictly by the backend.

### 1. Local-First Automatic Sync Architecture
- **Local save first**: Every library mutation (add/edit resource, personal notes, status, archive/restore, collections, tags, settings, imports, Bulk Capture) persists immediately to IndexedDB (`storage-manager.js`) without waiting on the network.
- **Debounced change detection**: `storageManager.onLocalMutation` schedules a debounced sync (~2 seconds default) via `assets/js/sync-engine.js`, coalescing rapid successive edits into a single complete canonical snapshot push.
- **Loop prevention**: Remote pulls pass `{ fromRemoteSync: true }`, updating IndexedDB and `lastSyncedLocalRevision` without re-marking `pendingSync` or triggering an upload loop.

### 2. Durable Offline Queue
- Sync metadata (`deviceId`, `localRevision`, `lastSyncedLocalRevision`, `lastObservedRemoteSha`, `lastObservedRemoteRevision`, `lastSuccessfulSyncAt`, `pendingSync`, `conflict`, `baseSnapshot`) is persisted in IndexedDB (`syncMeta` store key, with `localStorage` fallback).
- Edits made while offline survive page refreshes, browser restarts, and device restarts, and flush automatically when connectivity returns (`online` event) or when the app becomes active again (`visibilitychange` / `focus`).

### 3. Lightweight Remote Change Detection & Polling
- `GET /api/sync/changes` inspects `metadata/manifest.json` (and supports `If-None-Match` / `304 Not Modified` plus `knownSha` comparisons) without downloading `library/library.json` when nothing has changed.
- Polling runs only while the page is visible, online, authenticated, and free of conflicts, with exponential backoff on transient failures and immediate stop on `401` (`Authentication required`).
- **Browser lifecycle limitation**: Mobile and desktop browsers suspend background timers when tabs/PWAs are hidden. Digital Arsenal uses `visibilitychange`, `focus`, `online`, and optional Service Worker `sync` triggers to resume cleanly when active rather than claiming continuous background sync while suspended.

### 4. Conflict Detection & Resolution (`assets/js/sync-conflict.js`)
- Uses SHA-based optimistic concurrency (`POST /api/sync/push` -> `409` on SHA mismatch) plus 3-way comparison against the last verified `baseSnapshot` by stable `id`.
- **Safe auto-merge**: Disjoint additions (e.g. Device A adds resource X while Device B adds resource Y) and non-conflicting single-side edits merge automatically.
- **No silent last-write-wins**: Concurrent edits to the same resource (especially `personalNotes`) enter explicit conflict resolution with three choices:
  1. **Keep Cloud Version** (creates a verified local recovery snapshot before applying).
  2. **Keep Local Version** (explicit confirmation before overwriting remote).
  3. **Apply Manual Resolutions** (per-item **Keep Local**, **Keep Cloud**, or **Merge Both Notes**).

### 5. Sync Statuses
- `Local only`, `Connecting`, `Syncing`, `Synced` (only shown after local and remote snapshots are verified equivalent), `Offline`, `Pending changes`, `Conflict`, `Sync failed`, `Authentication required`.

### 6. Multi-Device Setup & Auth Recovery
1. Follow [docs/GITHUB_APP_SETUP.md](docs/GITHUB_APP_SETUP.md) to create and configure your GitHub App (`Contents: Read & write`, `Metadata: Read-only`, optional `Administration: Read & write` for repo creation, webhooks disabled).
2. Sign in with GitHub on Device A, select/create your private `Digital-Arsenal-Data` repository, and confirm **Initialise Cloud Library**.
2. Sign in with the same GitHub account on Device B and select the same private repository; Device B detects the cloud library and pulls it cleanly (or enters conflict review if Device B already has independent local edits).
3. If a GitHub token expires or is revoked, the sync engine preserves all local data and `pendingSync`, shows **Authentication required**, stops retrying, and resumes automatically once you reconnect.

### Full Automated Test Suite (`node --test tests/domain.test.mjs tests/stage2.test.mjs tests/stage3a.test.mjs tests/stage3b.test.mjs tests/stage3c1.test.mjs tests/stage3c1_1.test.mjs tests/stage3c2.test.mjs`)
- **78 / 78 passing** (`0` failures — 16 Stage 1 + 16 Stage 2 + 10 Stage 3A + 11 Stage 3B + 10 Stage 3C.1 + 7 Stage 3C.1.1 + 8 Stage 3C.2).

## Known Limitations

- **Real-device end-to-end GitHub sync**: Automated and simulated browser tests use mocked GitHub API responses when `GITHUB_APP_CLIENT_ID` / `GITHUB_APP_CLIENT_SECRET` are not configured. Live cross-device testing requires configuring a GitHub App and private repository.
- **Persistent encrypted sessions (Stage 4.2)**: Configure `SESSION_ENCRYPTION_KEY` (64-char hex) to persist AES-256-GCM encrypted sessions across server restarts (mandatory in `NODE_ENV=production`; in-memory fallback is explicit in development only). See [docs/SESSION_SECURITY.md](docs/SESSION_SECURITY.md).
- **Website metadata requires optional Node backend**: Run `node server/index.mjs` for SSRF-guarded website retrieval; pure static GitHub Pages hosting degrades honestly due to browser CORS.
- **AI explanations require external credentials**: Set `AI_PROVIDER` and `AI_API_KEY` server-side to enable AI-generated 10-section explanations. Without credentials, Digital Arsenal retrieves source metadata only and never fabricates AI prose.
- **No browser extension yet**: `extension/chrome/` is reserved for a future stage.

---

## Data Model Summary

Every resource in `data/resources.json` conforms to:

```json
{
  "id": "res-gh-astral-uv",
  "type": "github | website | tool | api | documentation | knowledge",
  "name": "uv",
  "url": "https://github.com/astral-sh/uv",
  "description": "...",
  "problemSolves": "...",
  "whySaved": "...",
  "useCases": ["..."],
  "gettingStarted": "...",
  "personalNotes": "...",
  "collections": ["python-development"],
  "tags": ["python", "cli", "open-source"],
  "status": "inbox | to-explore | explored | useful | archived",
  "relatedIds": ["res-gh-ruff"],
  "createdAt": "ISO-8601",
  "updatedAt": "ISO-8601",
  "lastViewedAt": "ISO-8601 | null",
  "lastExploredAt": "ISO-8601 | null",
  "activity": [{ "type": "status", "message": "...", "timestamp": "ISO-8601" }]
}
```

---

## Testing Summary (Stage 1)

### Stage 3B Automated Tests (`node --test tests/domain.test.mjs tests/stage2.test.mjs tests/stage3a.test.mjs tests/stage3b.test.mjs`)
- **53 / 53 passing** (`0` failures, `~248 ms` — 16 Stage 1 + 16 Stage 2 + 10 Stage 3A + 11 Stage 3B):
  - GitHub App PKCE (`S256`) authorize URL verification (no legacy OAuth `scope=repo`).
  - HTTPS callback enforcement in production and `Secure; HttpOnly; SameSite=Lax` cookie attributes.
  - OAuth `state` validation (invalid, expired, and single-use replay rejection), denied callback handling, and open-redirect sanitization.
  - Server-side PKCE code exchange, opaque session creation, zero token leakage, session expiration, and logout invalidation.
  - Secret redaction (`redactSecrets`), unauthenticated repo endpoint rejection (`401`), private-only repo filtering, public/read-only rejection (`403`), explicit repo-creation confirmation (`confirm: true`), and Service Worker exclusion of all `/auth/*` and `/api/github/repos*` endpoints.

### Live Stage 3B Endpoint & Browser QA (`http://127.0.0.1:8000`)
- Verified `GET /auth/session` (`200`, `no-store`), `GET /auth/github/start` (`503`, `no-store`, honest missing-credential error), `GET /api/github/repos` (`401`, `no-store`), and `GET /api/health` (`200`, zero secrets leaked).
- Verified `#/settings` **GitHub Connection (Stage 3B)** card (`Not connected`, permissions listed, token storage server-side only, `Connect GitHub` honestly disabled, `Refresh Status` clean), sidebar sync status `Local only`, `#/library` (`31 active · 1 archived`), `#/bulk-capture`, and zero console errors.
- Bumped Service Worker cache name to `digital-arsenal-shell-v2` so returning PWA users pick up the Stage 3B app shell cleanly.

### Stage 3A Automated Tests (`node --test tests/domain.test.mjs tests/stage2.test.mjs tests/stage3a.test.mjs`)
- **42 / 42 passing** (`0` failures, `~238 ms` — 16 Stage 1 + 16 Stage 2 + 10 Stage 3A):
  - IndexedDB adapter save/load preserving notes and `intelligence`.
  - `storageManager` async interface (`load`, `save`, `reset`, `export`, `import`, `getStatus`), never reporting `"synced"`.
  - Idempotent `localStorage` → IndexedDB migration preserving legacy `localStorage` copy untouched, repeated-launch no-duplication check, failed-migration verification fallback, corrupt payload preservation, and missing-IndexedDB fallback.
  - Concurrent save protection: rapid parallel saves coalesce stale revisions so older writes never overwrite newer snapshots.
  - Full `export` / `import` round-trip compatibility.
  - PWA `manifest.webmanifest` validity (dark `#050505` theme/background, `standalone`, existing `192x192` & `512x512` icons) and `sw.js` asset verification + strict cache exclusions (`/api/*`, `/auth/*`, `/oauth`, `/sync/*`, external API hosts, non-GET).

### Live Stage 3A Browser & PWA QA (`http://127.0.0.1:8000`)
- Verified `manifest.webmanifest` (`200`), `sw.js` (`200`), and live Service Worker status `active (app shell cached)`.
- Verified real browser migration in `#/settings`: `Active Storage Backend: indexedDB`, `Migration Status: migrated (legacy copy kept)` → `already-migrated (legacy copy kept)` on reload, `Local Revision: rev 1` → `rev 3`.
- Verified honest sync status transitions (`Local only` ↔ `Preparing cloud connection`, `Local changes saved` after saving notes, never `"Synced"`).
- Verified IndexedDB note persistence across reload (`[idb-ok]`), `#/bulk-capture` & `#/dashboard` intact, reset to demo data (`31 active · 1 archived`), mobile `390×844` zero horizontal overflow, and zero console errors.

### Stage 2 Automated Tests (`node --test tests/domain.test.mjs tests/stage2.test.mjs`)
- **32 / 32 passing** (`0` failures, `~256 ms` — 16 Stage 1 + 16 Stage 2):
  - URL validation, unsafe-scheme rejection (`javascript:`, `data:`, `file:`, `ftp:`, embedded credentials), GitHub `/tree/`, `/blob/`, `/issues/`, `/releases/` parsing, tracking-param stripping, canonical duplicate checks without conflating different repos, and batch separation of invalid lines.
  - GitHub API adapter: metadata + README retrieval, `404` missing/private handling, `403`/`429` rate-limit handling, and missing README partial result.
  - Website adapter honest static-mode CORS degradation + `runWithConcurrency` bounded parallelism and partial batch recovery.
  - Resource Intelligence: honest unconfigured-AI metadata-only baseline, strict AI JSON output validator, Stage 1 backward-compatible schema validation, and taxonomy suggestion reuse.
  - Security: SSRF blocking of `localhost`, `127.0.0.1`, `10.x`, `172.16.x`, `192.168.x`, `169.254.169.254`, `::1`, `::ffff:127.0.0.1`, integer IP tricks, DNS-resolved private IPs, HTML script/style/comment stripping, and unconfigured AI server refusal.

### Live Stage 2 Server & Browser Verification (`http://127.0.0.1:8000`)
- Verified `GET /api/health` exposes only non-secret capability flags, `POST /api/metadata/website` blocks `http://127.0.0.1:8000/` with HTTP `403` (`blocked: true`), and `POST /api/intelligence/analyze` returns HTTP `503` (`available: false`) when no AI provider is configured.
- Verified `#/bulk-capture` honest capability strip, mixed-URL validation (`javascript:alert(1)` and `not-a-valid-url` separated), `/blob/main/README.md` duplicate detection against existing `astral-sh/uv`, live GitHub API + README retrieval for `codecrafters-io/build-your-own-x`, expandable 10-section explanation cards with source links, and selective import straight into **Inbox**.
- Verified Detail View **Resource Intelligence** section (`Simple` / `Developer` / `Example` modes), `Explain This Resource` preserving `Personal Notes`, side-by-side comparison (`astral-sh/uv` vs `astral-sh/ruff`), reset back to clean demo state, and zero uncaught JS exceptions.

### Stage 1 Automated Tests (`node --test tests/domain.test.mjs`)
- **16 / 16 passing** (`0` failures, `~131 ms`):
  - Archive & restore status preservation (`useful`, `explored`, `to-explore`, `inbox`), legacy fallback to `to-explore`, idempotent guards, activity log entries, and `transitionResourceStatus` metadata cleanup.
  - Strict JSON import validation: valid seed backup round-trip, invalid root/missing `resources`, blocking partial valid imports (`data === null`), invalid types/statuses, duplicate IDs, bad URLs, self-references, unknown `relatedIds`, missing collection/tag references, and plain-array normalization warnings with duplicate counts.
  - ID-mapped merge: skips ID/URL duplicates, remaps `imported_001 → res_001`, removes broken/self refs, enforces bidirectional links, preserves existing personal notes & status, and avoids duplicate collections/tags.
  - Storage reliability: save/load round-trip with notes and `statusBeforeArchive`, preserving corrupt raw payloads under `digital_arsenal_state_v1_corrupt` without silent deletion, and throwing cleanly on write/quota failure without destroying stored data.
  - Library-first filtering: default Library hides archived items; explicit `status: 'archived'` surfaces them cleanly; `getRelatedResources` excludes self and prioritizes manual links.

### Syntax & Live Browser Regression QA (`http://127.0.0.1:8765`)
- `node --check` passed cleanly on all 7 JS ES modules.
- **Zero console errors or uncaught exceptions** across all flows.
- Verified default launch opens `#/library` (`All Resources`, `31 of 31 matching · 1 archived`), explicit routes (`#/dashboard`, `#/inbox`, `#/recent`, `#/discover`, `#/collection/ai-agents`), and brand logo / `All Resources` returning cleanly from collections to `#/library`.
- Verified `uv` archive → `Restores To: Useful` → reload persistence → restore back to `useful` with activity entries logged.
- Verified in-place search (`ruff` retains focus, narrows to `1 of 31 matching`) and clean List view ellipsis truncation.
- Verified strict blocked Import Preview modal (`2` found / `1` valid / `1` invalid, both `Merge` & `Replace` disabled, `Download Error Report` shown) and valid ID-mapped Merge confirmation (`1` added, `1` skipped, `1` link remapped, existing personal notes untouched).
- Verified responsive grid across all 4 viewports with zero horizontal overflow: `1440px` (4 cols), `1280px` (3 cols), `768px` (2 cols), and `390px` (1 col).


---

## Production Deployment & Infrastructure Readiness (Stage 4.3)

- [docs/DEPLOYMENT_ARCHITECTURE.md](docs/DEPLOYMENT_ARCHITECTURE.md) — Hosting evaluation and recommended single-Node + persistent-volume + TLS reverse-proxy architecture.
- [docs/PRODUCTION_DEPLOYMENT.md](docs/PRODUCTION_DEPLOYMENT.md) — Executable production deployment, Docker, health-check, PWA, and rollback instructions.
- [docs/BACKUP_AND_RECOVERY.md](docs/BACKUP_AND_RECOVERY.md) — Backup and disaster-recovery procedures for `SESSION_ENCRYPTION_KEY`, encrypted session files, GitHub cloud data, and IndexedDB exports.
- [docs/SESSION_SECURITY.md](docs/SESSION_SECURITY.md) — AES-256-GCM persistent session encryption and `TRUSTED_PROXY_IPS` validation.
