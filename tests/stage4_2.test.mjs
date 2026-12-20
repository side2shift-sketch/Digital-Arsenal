import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  validateSessionEncryptionKey,
  encryptSessionRecord,
  decryptSessionRecord,
  createEncryptedFileSessionStore,
  createConfiguredSessionStore
} from '../server/session-store.mjs';
import { createGitHubAuthService, validateStartupEnv, toPublicSession } from '../server/github-auth.mjs';
import { createCloudStorageService } from '../server/cloud-storage.mjs';
import {
  parseTrustedProxySpec,
  parseForwardedProtoHeader,
  detectHttpsRequest
} from '../server/security.mjs';

function makeTempKey() {
  return crypto.randomBytes(32).toString('hex');
}

async function makeTempSessionDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'da-sessions-test-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

/* ==================== SESSION PERSISTENCE & ENCRYPTION ==================== */

test('persistent store: create, restart/recreate, update, and delete session', async (t) => {
  const dir = await makeTempSessionDir(t);
  const key = makeTempKey();
  const now = Date.now();
  const sid = 'sess_valid_identifier_123456';

  const store1 = createEncryptedFileSessionStore({ dir, encryptionKey: key, nowFn: () => now });
  assert.equal(store1.isPersistent, true);
  assert.equal(store1.encryptionValid, true);

  store1.set(sid, {
    id: sid,
    user: { id: 10, login: 'alice', name: 'Alice' },
    accessToken: 'ghu_super_secret_token_999',
    refreshToken: 'ghr_refresh_999',
    selectedRepo: null,
    createdAt: now,
    expiresAt: now + 60_000
  });

  // Verify zero plaintext secrets on disk
  const files = await fs.readdir(dir);
  assert.equal(files.length, 1);
  assert.ok(!files[0].includes(sid), 'Filename must not expose raw session ID');
  const rawDisk = await fs.readFile(path.join(dir, files[0]), 'utf8');
  assert.equal(rawDisk.includes('ghu_super_secret_token_999'), false);
  assert.equal(rawDisk.includes('ghr_refresh_999'), false);
  assert.equal(rawDisk.includes('alice'), false);

  // Recreate store (simulated backend restart)
  const store2 = createEncryptedFileSessionStore({ dir, encryptionKey: key, nowFn: () => now + 1000 });
  const loaded = store2.get(sid);
  assert.ok(loaded);
  assert.equal(loaded.accessToken, 'ghu_super_secret_token_999');
  assert.equal(loaded.user.login, 'alice');

  // Update session & verify persistence across another restart
  loaded.selectedRepo = { fullName: 'alice/Digital-Arsenal-Data', private: true };
  store2.set(sid, loaded);

  const store3 = createEncryptedFileSessionStore({ dir, encryptionKey: key, nowFn: () => now + 2000 });
  const loaded3 = store3.get(sid);
  assert.equal(loaded3.selectedRepo.fullName, 'alice/Digital-Arsenal-Data');

  // Delete session & verify it cannot be retrieved
  store3.delete(sid);
  assert.equal(store3.get(sid), null);
  const store4 = createEncryptedFileSessionStore({ dir, encryptionKey: key, nowFn: () => now + 3000 });
  assert.equal(store4.get(sid), null);
});

test('encryption: rejects wrong key, tampered ciphertext, and invalid key configurations', async (t) => {
  const key1 = makeTempKey();
  const key2 = makeTempKey();
  const k1Buf = validateSessionEncryptionKey(key1).keyBuffer;
  const k2Buf = validateSessionEncryptionKey(key2).keyBuffer;

  const env = encryptSessionRecord({ id: 'sess_1234567890abcdef', secret: 'tok' }, k1Buf, 'aad1');
  assert.deepEqual(decryptSessionRecord(env, k1Buf, 'aad1'), { id: 'sess_1234567890abcdef', secret: 'tok' });

  // Wrong key rejected
  assert.throws(() => decryptSessionRecord(env, k2Buf, 'aad1'));

  // Wrong AAD rejected
  assert.throws(() => decryptSessionRecord(env, k1Buf, 'wrong-aad'));

  // Tampered ciphertext rejected
  const tampered = { ...env, ciphertext: env.ciphertext.slice(0, -2) + 'AA' };
  assert.throws(() => decryptSessionRecord(tampered, k1Buf, 'aad1'));

  // Invalid key formats rejected
  assert.equal(validateSessionEncryptionKey('').valid, false);
  assert.equal(validateSessionEncryptionKey('short').valid, false);
  assert.equal(validateSessionEncryptionKey('0'.repeat(64)).valid, false);
  assert.equal(validateSessionEncryptionKey('z'.repeat(64)).valid, false);

  const dir = await makeTempSessionDir(t);
  assert.throws(() => createEncryptedFileSessionStore({ dir, encryptionKey: 'bad-key' }));
});

test('security & lifecycle: expiration, cleanup, invalid IDs, and corrupted files never crash server', async (t) => {
  const dir = await makeTempSessionDir(t);
  const key = makeTempKey();
  let now = 1_000_000;

  const store = createEncryptedFileSessionStore({ dir, encryptionKey: key, nowFn: () => now });
  const sid1 = 'sess_expiring_record_1234';
  store.set(sid1, { id: sid1, accessToken: 'tok1', expiresAt: now + 5000 });

  // Invalid session IDs rejected
  assert.equal(store.get('../etc/passwd'), null);
  assert.equal(store.get('short'), null);
  assert.throws(() => store.set('../bad/id', { id: '../bad/id' }));

  // Advance clock past expiration
  now += 10_000;
  assert.equal(store.get(sid1), null);
  const remaining = await fs.readdir(dir);
  assert.equal(remaining.length, 0, 'Expired session file must be cleaned up');

  // Write corrupted JSON and wrong-key session file on disk -> server boot must not crash
  await fs.writeFile(path.join(dir, `${'a'.repeat(64)}.session.json`), '{corrupt json', 'utf8');
  const otherKeyEnv = encryptSessionRecord({ id: 'sess_other_key_123456', expiresAt: now + 99_999 }, validateSessionEncryptionKey(makeTempKey()).keyBuffer, 'b'.repeat(64));
  await fs.writeFile(path.join(dir, `${'b'.repeat(64)}.session.json`), JSON.stringify(otherKeyEnv), 'utf8');

  const rebooted = createEncryptedFileSessionStore({ dir, encryptionKey: key, nowFn: () => now });
  assert.equal(rebooted.getDiagnostics().invalidatedOnBoot, 2);
  assert.equal(rebooted.getDiagnostics().operational, true);
  assert.equal((await fs.readdir(dir)).length, 0, 'Undecryptable/corrupted records must be safely removed');
});

test('production mode refuses insecure in-memory fallback when SESSION_ENCRYPTION_KEY is missing or invalid', async (t) => {
  const dir = await makeTempSessionDir(t);

  assert.throws(() => createConfiguredSessionStore({
    env: { NODE_ENV: 'production' },
    defaultDir: dir
  }), /Production startup blocked/);

  assert.throws(() => createConfiguredSessionStore({
    env: { NODE_ENV: 'production', SESSION_ENCRYPTION_KEY: 'invalid' },
    defaultDir: dir
  }), /Production startup blocked/);

  assert.throws(() => createConfiguredSessionStore({
    env: { NODE_ENV: 'production', SESSION_ENCRYPTION_KEY: makeTempKey(), SESSION_PERSISTENCE: 'memory' },
    defaultDir: dir
  }), /forbidden in production/);

  // Valid production config succeeds with encrypted persistent store
  const prodStore = createConfiguredSessionStore({
    env: { NODE_ENV: 'production', SESSION_ENCRYPTION_KEY: makeTempKey() },
    defaultDir: dir
  });
  assert.equal(prodStore.isPersistent, true);
  assert.equal(prodStore.encryptionValid, true);
});

/* ==================== INTEGRATION WITH GITHUB AUTH & CLOUD STORAGE ==================== */

test('integration: GitHub OAuth, repo selection, logout, and cloud auth survive simulated backend restart', async (t) => {
  const dir = await makeTempSessionDir(t);
  const key = makeTempKey();
  const env = {
    NODE_ENV: 'production',
    GITHUB_APP_CLIENT_ID: 'Iv1.stage42',
    GITHUB_APP_CLIENT_SECRET: 'client_secret_42',
    GITHUB_APP_CALLBACK_URL: 'https://arsenal.example.com/auth/github/callback',
    SESSION_ENCRYPTION_KEY: key,
    SESSION_TTL_MS: '3600000'
  };

  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes('/login/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        async json() { return { access_token: 'ghu_persisted_token_42', refresh_token: 'ghr_persisted_42' }; }
      };
    }
    if (u.endsWith('/user')) {
      return { ok: true, status: 200, async json() { return { id: 42, login: 'alice', name: 'Alice' }; } };
    }
    if (u.includes('/repos/alice/Digital-Arsenal-Data')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            id: 9001,
            full_name: 'alice/Digital-Arsenal-Data',
            name: 'Digital-Arsenal-Data',
            owner: { login: 'alice' },
            private: true,
            html_url: 'https://github.com/alice/Digital-Arsenal-Data',
            default_branch: 'main',
            permissions: { pull: true, push: true }
          };
        }
      };
    }
    return { ok: false, status: 404, async json() { return { message: 'Not Found' }; } };
  };

  // Boot #1: authenticate & select private repository
  const store1 = createConfiguredSessionStore({ env, defaultDir: dir });
  const auth1 = createGitHubAuthService({ env, fetchFn, sessionStore: store1 });
  const started = auth1.startAuth({ returnTo: '/#/settings' });
  const cb = await auth1.handleCallback({ code: 'auth_code_42', state: started.state });
  assert.equal(cb.ok, true);
  assert.match(cb.setCookie, /Secure/);
  assert.match(cb.setCookie, /HttpOnly/);

  const cookieHeader = cb.setCookie.split(';')[0];
  const session1 = auth1.getSessionFromCookie(cookieHeader);
  assert.ok(session1);

  const sel = await auth1.selectRepository(session1, { fullName: 'alice/Digital-Arsenal-Data' });
  assert.equal(sel.ok, true);

  // Public session never leaks token or session ID
  const pub = toPublicSession(session1);
  assert.equal(JSON.stringify(pub).includes('ghu_persisted_token_42'), false);
  assert.equal(JSON.stringify(pub).includes(session1.id), false);

  // Boot #2: simulated backend restart with new SessionStore + GitHubAuthService
  const store2 = createConfiguredSessionStore({ env, defaultDir: dir });
  const auth2 = createGitHubAuthService({ env, fetchFn, sessionStore: store2 });
  const restoredSession = auth2.getSessionFromCookie(cookieHeader);
  assert.ok(restoredSession, 'User session must survive backend restart');
  assert.equal(restoredSession.user.login, 'alice');
  assert.equal(restoredSession.selectedRepo.fullName, 'alice/Digital-Arsenal-Data');
  assert.equal(restoredSession.accessToken, 'ghu_persisted_token_42');

  // Unauthenticated cloud storage remains rejected
  const cloud2 = createCloudStorageService({ authService: auth2 });
  const unauthCloud = await cloud2.getCloudStatus(null);
  assert.equal(unauthCloud.ok, false);
  assert.equal(unauthCloud.status, 401);

  // Logout deletes persisted session across restarts
  const logoutRes = auth2.logout(cookieHeader);
  assert.equal(logoutRes.ok, true);
  assert.equal(auth2.getSessionFromCookie(cookieHeader), null);

  const store3 = createConfiguredSessionStore({ env, defaultDir: dir });
  const auth3 = createGitHubAuthService({ env, fetchFn, sessionStore: store3 });
  assert.equal(auth3.getSessionFromCookie(cookieHeader), null, 'Logged-out session must remain invalid after restart');
});

/* ==================== STAGE 4.2 HARDENING: TRUSTED REVERSE PROXY TESTS ==================== */

test('trusted proxy spec validation: accepts valid IPv4/IPv6/CIDRs and rejects invalid IPs, bad CIDRs, and 0/0 wildcards', () => {
  const valid = parseTrustedProxySpec('127.0.0.1, ::1, 10.0.0.0/8, fd00::/8');
  assert.equal(valid.valid, true);
  assert.equal(valid.entries.length, 4);

  const empty = parseTrustedProxySpec('');
  assert.equal(empty.valid, true);
  assert.equal(empty.entries.length, 0);

  assert.equal(parseTrustedProxySpec('not-an-ip').valid, false);
  assert.equal(parseTrustedProxySpec('10.0.0.1/33').valid, false);
  assert.equal(parseTrustedProxySpec('fd00::/129').valid, false);
  assert.equal(parseTrustedProxySpec('0.0.0.0/0').valid, false);
  assert.equal(parseTrustedProxySpec('::/0').valid, false);
  assert.equal(parseTrustedProxySpec('10.0.0.1/abc').valid, false);

  const startupBad = validateStartupEnv({
    NODE_ENV: 'development',
    TRUSTED_PROXY_IPS: '999.999.999.999'
  });
  assert.equal(startupBad.ok, false);
  assert.ok(startupBad.errors.some((e) => /TRUSTED_PROXY_IPS/.test(e)));
});

test('HTTPS detection: direct TLS, direct HTTP, trusted proxy, untrusted client, and missing config', () => {
  // 1. Direct HTTPS recognised as secure without forwarded headers
  assert.deepEqual(
    detectHttpsRequest({ socket: { encrypted: true, remoteAddress: '203.0.113.5' }, headers: {} }, { env: {} }),
    { isHttps: true, reason: 'direct-tls' }
  );

  // 2. Direct HTTP without proxy is not HTTPS
  assert.deepEqual(
    detectHttpsRequest({ socket: { encrypted: false, remoteAddress: '203.0.113.5' }, headers: {} }, { env: {} }),
    { isHttps: false, reason: 'no-trusted-proxies' }
  );

  // 3. Missing TRUSTED_PROXY_IPS even with TRUST_PROXY=true does NOT enable blanket trust
  assert.equal(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: '203.0.113.5' }, headers: { 'x-forwarded-proto': 'https' } },
      { env: { TRUST_PROXY: 'true' } }
    ).isHttps,
    false
  );

  // 4. Trusted proxy (IPv4, IPv4-mapped IPv6, IPv6, CIDR) with X-Forwarded-Proto: https -> secure
  const envWithProxy = { TRUSTED_PROXY_IPS: '127.0.0.1, ::1, 10.10.0.0/16, fd00::/8' };
  assert.equal(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-proto': 'https' } },
      { env: envWithProxy }
    ).isHttps,
    true
  );
  assert.equal(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: '10.10.5.20' }, headers: { 'x-forwarded-proto': 'https' } },
      { env: envWithProxy }
    ).isHttps,
    true
  );
  assert.equal(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: 'fd00::42' }, headers: { 'x-forwarded-proto': 'https' } },
      { env: envWithProxy }
    ).isHttps,
    true
  );

  // 5. Trusted proxy with X-Forwarded-Proto: http -> not secure
  assert.equal(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'http' } },
      { env: envWithProxy }
    ).isHttps,
    false
  );

  // 6. Untrusted client spoofing X-Forwarded-Proto: https -> ignored!
  assert.deepEqual(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: '198.51.100.99' }, headers: { 'x-forwarded-proto': 'https' } },
      { env: envWithProxy }
    ),
    { isHttps: false, reason: 'untrusted-client' }
  );
});

test('forwarded protocol parsing: rejects malformed and ambiguous multi-value headers', () => {
  assert.deepEqual(parseForwardedProtoHeader('https'), { valid: true, ambiguous: false, proto: 'https' });
  assert.deepEqual(parseForwardedProtoHeader('https, https'), { valid: true, ambiguous: false, proto: 'https' });
  assert.deepEqual(parseForwardedProtoHeader('https, http'), { valid: false, ambiguous: true, proto: null });
  assert.deepEqual(parseForwardedProtoHeader('http, https'), { valid: false, ambiguous: true, proto: null });
  assert.deepEqual(parseForwardedProtoHeader('javascript'), { valid: false, ambiguous: false, proto: null });
  assert.deepEqual(parseForwardedProtoHeader('https;foo=bar'), { valid: false, ambiguous: false, proto: null });

  const env = { TRUSTED_PROXY_IPS: '127.0.0.1' };
  assert.equal(
    detectHttpsRequest(
      { socket: { encrypted: false, remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'https, http' } },
      { env }
    ).isHttps,
    false
  );
});

test('secure-cookie behaviour uses verified HTTPS state and blocks spoofed forwarded headers', async () => {
  const env = {
    NODE_ENV: 'development',
    GITHUB_APP_CLIENT_ID: 'Iv1.proxytest',
    GITHUB_APP_CLIENT_SECRET: 'secret_proxytest',
    GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback',
    TRUSTED_PROXY_IPS: '127.0.0.1'
  };
  const fetchFn = async (url) => {
    if (String(url).includes('/login/oauth/access_token')) {
      return { ok: true, status: 200, async json() { return { access_token: 'ghu_cookie_test' }; } };
    }
    return { ok: true, status: 200, async json() { return { id: 1, login: 'alice' }; } };
  };
  const auth = createGitHubAuthService({ env, fetchFn });

  // Untrusted client spoofing X-Forwarded-Proto: https -> verified isHttps is false -> no Secure flag in dev
  const untrustedHttps = detectHttpsRequest(
    { socket: { encrypted: false, remoteAddress: '198.51.100.77' }, headers: { 'x-forwarded-proto': 'https' } },
    { env }
  ).isHttps;
  assert.equal(untrustedHttps, false);
  const cbUntrusted = await auth.handleCallback({ code: 'c1', state: auth.startAuth().state, isHttps: untrustedHttps });
  assert.equal(cbUntrusted.ok, true);
  assert.doesNotMatch(cbUntrusted.setCookie, /;\s*Secure/);

  // Trusted proxy sending X-Forwarded-Proto: https -> verified isHttps is true -> Secure flag IS set
  const trustedHttps = detectHttpsRequest(
    { socket: { encrypted: false, remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-proto': 'https' } },
    { env }
  ).isHttps;
  assert.equal(trustedHttps, true);
  const cbTrusted = await auth.handleCallback({ code: 'c2', state: auth.startAuth().state, isHttps: trustedHttps });
  assert.equal(cbTrusted.ok, true);
  assert.match(cbTrusted.setCookie, /;\s*Secure/);
  assert.match(cbTrusted.setCookie, /HttpOnly/);
  assert.match(cbTrusted.setCookie, /SameSite=Lax/);
});
