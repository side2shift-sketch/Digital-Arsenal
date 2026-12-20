# Backup and Recovery Strategy — Digital Arsenal (Stage 4.3)

Digital Arsenal's state spans **three** independent locations. A complete disaster-recovery plan covers all three — **GitHub repository storage alone does not guarantee complete disaster recovery** (for example, it does not hold your `SESSION_ENCRYPTION_KEY`, your server `.env`, or unpushed offline IndexedDB edits).

---

## 1. What Must Be Backed Up

| Asset | Location | Sensitivity | Recovery Impact |
|---|---|---|---|
| **`SESSION_ENCRYPTION_KEY` & `.env`** | Secret manager / offline vault | **Critical secret** | Without the exact 64-hex key, all encrypted `.session.json` backups are permanently undecryptable. |
| **Encrypted Sessions** | `SESSION_STORE_DIR` (e.g. `/data/sessions/*.session.json`) | Encrypted (AES-256-GCM) | Preserves active GitHub logins across host replacement (replaceable by re-signing in with GitHub if lost). |
| **Canonical Cloud Library** | Private GitHub repo (`library/library.json`, `metadata/manifest.json`, `backups/previous-version.json`) | Private user data | Primary cross-device source of truth. |
| **Local Device Library** | Browser IndexedDB + manual JSON exports | User browser | Holds offline edits (`pendingSync`) and local `recoverySnapshot` backups. |

> **Important:** Encrypted session backups are **useless** without the exact `SESSION_ENCRYPTION_KEY` that encrypted them. Always back up the key separately from the session files.

---

## 2. Backup Procedures

### A. Encryption Key & Environment Configuration
- Store `SESSION_ENCRYPTION_KEY`, `GITHUB_APP_CLIENT_ID`, and `GITHUB_APP_CLIENT_SECRET` in an encrypted password manager or cloud secret manager.
- Never store `.env` or keys inside the same archive as session files if stored in untrusted object storage.

### B. Encrypted Session Directory (`SESSION_STORE_DIR`)
Because each session file is written atomically (`renameSync`), you can safely snapshot the directory:

```bash
# Example daily snapshot on Linux/VPS (files are already AES-256-GCM encrypted)
tar -czf /var/backups/digital-arsenal-sessions-$(date +%F).tar.gz -C /var/lib/digital-arsenal sessions
chmod 0600 /var/backups/digital-arsenal-sessions-*.tar.gz
```

### C. Library Data (GitHub + Manual JSON Export)
- Every cloud write automatically rotates the previous cloud version into `backups/previous-version.json` in your private GitHub repository.
- Periodically export a full JSON backup via **Data & Settings → Export Library (JSON)** in the UI as an offline, platform-independent copy.

---

## 3. Storage Corruption Handling

- **Corrupted/tampered session files**: On startup, `createEncryptedFileSessionStore()` automatically detects GCM auth failures or malformed JSON, removes the corrupt file without crashing, and logs `invalidatedOnBoot`. Affected users simply click **Connect GitHub** to create a fresh session.
- **Corrupted local browser storage**: `storage-manager.js` preserves corrupt `localStorage` payloads under `digital_arsenal_corrupt_backup_v1` and creates verified `recoverySnapshot` copies in IndexedDB before any cloud download replacement.
- **Corrupted cloud manifest/library**: `server/cloud-storage.mjs` validates canonical SHA-256 checksums and `metadata/manifest.json` consistency on every read/write and refuses partial/tampered documents.

---

## 4. Recovery & Restore Verification

1. **Restoring the server on a new host**:
   - Restore `.env` (including the exact `SESSION_ENCRYPTION_KEY`).
   - Restore `SESSION_STORE_DIR` with `0700` directory and `0600` file permissions owned by the runtime user (`node`).
   - Start `node server/index.mjs` and verify `GET /api/health`:
     - `status: "ok"`
     - `capabilities.githubAuth.sessionStore.persistent: true`
     - `capabilities.githubAuth.sessionStore.encryptionConfigured: true`
     - `capabilities.githubAuth.sessionStore.invalidatedOnBoot: 0`
2. **Restoring a library from JSON export**:
   - Open **Data & Settings → Import Library**, validate the JSON preview (strict validation blocks partial/corrupt files), and choose **Merge** or **Replace**.
