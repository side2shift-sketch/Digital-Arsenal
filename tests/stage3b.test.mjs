import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REPO_NAME,
  getGitHubAppConfig,
  computeCodeChallenge,
  sanitizeReturnTo,
  redactSecrets,
  buildSessionCookie,
  toPublicSession,
  createGitHubAuthService
} from '../server/github-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const TEST_ENV = {
  NODE_ENV: 'development',
  GITHUB_APP_CLIENT_ID: 'Iv1.test_client_id',
  GITHUB_APP_CLIENT_SECRET: 'test_super_secret_value_123',
  GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback',
  SESSION_TTL_MS: '3600000'
};

function mockResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body
  };
}

function createAuthFetchMock({
  tokenStatus = 200,
  tokenBody = { access_token: 'ghu_mock_user_token_99999', expires_in: 3600 },
  userBody = { id: 42, login: 'octodev', name: 'Octo Dev', avatar_url: 'https://avatars.githubusercontent.com/u/42' },
  reposList = [],
  repoDetail = null,
  repoDetailStatus = 200,
  createRepoBody = null,
  createRepoStatus = 201
} = {}) {
  const calls = [];
  const fetchFn = async (url, options = {}) => {
    calls.push({ url, options });
    if (url.endsWith('/login/oauth/access_token')) {
      return mockResponse(tokenStatus, tokenBody);
    }
    if (url.endsWith('/user')) {
      return mockResponse(200, userBody);
    }
    if (url.includes('/user/repos') && options.method === 'POST') {
      return mockResponse(createRepoStatus, createRepoBody);
    }
    if (url.includes('/user/repos')) {
      return mockResponse(200, reposList);
    }
    if (url.includes('/repos/')) {
      return mockResponse(repoDetailStatus, repoDetail);
    }
    return mockResponse(404, { message: 'Unhandled mock URL' });
  };
  return { fetchFn, calls };
}

/* ==================== CONFIG, PKCE, STATE & CALLBACK ==================== */
test('GitHub App auth generates PKCE S256 authorize URL without legacy OAuth repo scope', () => {
  const auth = createGitHubAuthService({ env: TEST_ENV });
  const started = auth.startAuth({ returnTo: '/#/settings' });
  assert.equal(started.ok, true);
  const url = new URL(started.authorizeUrl);
  assert.equal(url.origin, 'https://github.com');
  assert.equal(url.pathname, '/login/oauth/authorize');
  assert.equal(url.searchParams.get('client_id'), TEST_ENV.GITHUB_APP_CLIENT_ID);
  assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(url.searchParams.get('code_challenge')?.length >= 43);
  assert.ok(url.searchParams.get('state')?.length >= 32);
  assert.equal(url.searchParams.get('scope'), null, 'GitHub App must not request legacy OAuth scope=repo');
});

test('requires HTTPS callback URL in production and marks cookies Secure', () => {
  const prodBad = getGitHubAppConfig({
    NODE_ENV: 'production',
    GITHUB_APP_CLIENT_ID: 'Iv1.x',
    GITHUB_APP_CLIENT_SECRET: 'secret',
    GITHUB_APP_CALLBACK_URL: 'http://example.com/auth/github/callback'
  });
  assert.equal(prodBad.configured, false);

  const prodGood = getGitHubAppConfig({
    NODE_ENV: 'production',
    GITHUB_APP_CLIENT_ID: 'Iv1.x',
    GITHUB_APP_CLIENT_SECRET: 'secret',
    GITHUB_APP_CALLBACK_URL: 'https://example.com/auth/github/callback'
  });
  assert.equal(prodGood.configured, true);
  assert.equal(prodGood.secureCookie, true);

  const cookie = buildSessionCookie('opaque-id', { maxAgeSec: 3600, secure: true });
  assert.match(cookie, /HttpOnly/i);
  assert.match(cookie, /SameSite=Lax/i);
  assert.match(cookie, /Secure/i);
});

test('rejects invalid, replayed, and expired OAuth state values', async () => {
  let now = 1_000_000;
  const mock = createAuthFetchMock();
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: mock.fetchFn, nowFn: () => now });

  // Invalid state
  const bad = await auth.handleCallback({ code: 'abc', state: 'wrong-state' });
  assert.equal(bad.ok, false);
  assert.equal(bad.status, 400);

  // Expired state (>10 minutes)
  const startedExpired = auth.startAuth();
  now += 11 * 60 * 1000;
  const exp = await auth.handleCallback({ code: 'abc', state: startedExpired.state });
  assert.equal(exp.ok, false);
  assert.match(exp.error, /expired/i);

  // Single-use replay rejection
  const startedReplay = auth.startAuth();
  const first = await auth.handleCallback({ code: 'abc', state: startedReplay.state });
  assert.equal(first.ok, true);
  const second = await auth.handleCallback({ code: 'abc', state: startedReplay.state });
  assert.equal(second.ok, false);
});

test('handles denied authorization callback cleanly and prevents open redirects', async () => {
  const mock = createAuthFetchMock();
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: mock.fetchFn });
  const started = auth.startAuth({ returnTo: 'https://evil.example/steal' });

  const denied = await auth.handleCallback({ error: 'access_denied', state: started.state });
  assert.equal(denied.ok, false);
  assert.match(denied.redirectTo, /github_error=denied/);

  assert.equal(sanitizeReturnTo('https://evil.com'), '/#/settings');
  assert.equal(sanitizeReturnTo('//evil.com'), '/#/settings');
  assert.equal(sanitizeReturnTo('/#/settings'), '/#/settings');
});

/* ==================== SESSION LIFECYCLE & TOKEN REDACTION ==================== */
test('exchanges code with PKCE code_verifier, creates HttpOnly session without leaking token, expires & logs out', async () => {
  let now = 1_000_000;
  const mock = createAuthFetchMock();
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: mock.fetchFn, nowFn: () => now });

  const started = auth.startAuth();
  const cb = await auth.handleCallback({ code: 'valid-code', state: started.state });
  assert.equal(cb.ok, true);
  assert.match(cb.setCookie, /HttpOnly/i);
  assert.ok(!cb.setCookie.includes('ghu_mock_user_token_99999'));
  assert.ok(!cb.redirectTo.includes('ghu_mock_user_token_99999'));
  assert.ok(!JSON.stringify(cb.session).includes('ghu_mock_user_token_99999'));

  // Confirm PKCE code_verifier matched code_challenge
  const tokenCall = mock.calls.find((c) => c.url.endsWith('/login/oauth/access_token'));
  const sentBody = JSON.parse(tokenCall.options.body);
  const expectedChallenge = new URL(started.authorizeUrl).searchParams.get('code_challenge');
  assert.equal(computeCodeChallenge(sentBody.code_verifier), expectedChallenge);

  // Extract cookie pair for session lookups
  const cookieHeader = cb.setCookie.split(';')[0];
  const sess = auth.getSessionFromCookie(cookieHeader);
  assert.ok(sess);
  assert.equal(sess.user.login, 'octodev');
  assert.ok(!JSON.stringify(toPublicSession(sess)).includes('ghu_mock_user_token_99999'));

  // Logout invalidates server session
  const out = auth.logout(cookieHeader);
  assert.equal(out.ok, true);
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal(auth.getSessionFromCookie(cookieHeader), null);

  // Expiration test
  const s2 = auth.startAuth();
  const cb2 = await auth.handleCallback({ code: 'c2', state: s2.state });
  const cookie2 = cb2.setCookie.split(';')[0];
  now += 2 * 3600 * 1000;
  assert.equal(auth.getSessionFromCookie(cookie2), null);
});

test('redactSecrets masks tokens, client secrets, and auth codes', () => {
  const raw = 'Error Bearer ghu_abcdef1234567890 client_secret=supersecret code=abc123 customSecretXYZ';
  const safe = redactSecrets(raw, ['customSecretXYZ']);
  assert.ok(!safe.includes('ghu_abcdef1234567890'));
  assert.ok(!safe.includes('supersecret'));
  assert.ok(!safe.includes('customSecretXYZ'));
});

/* ==================== PRIVATE REPOSITORY SELECTION & CREATION ==================== */
test('unauthenticated callers cannot list, select, create, or disconnect repositories', async () => {
  const auth = createGitHubAuthService({ env: TEST_ENV });
  assert.equal((await auth.listPrivateRepos(null)).status, 401);
  assert.equal((await auth.selectRepository(null, { fullName: 'octodev/private' })).status, 401);
  assert.equal((await auth.createPrivateRepository(null, { confirm: true })).status, 401);
  assert.equal(auth.disconnectRepository(null).status, 401);
});

test('lists private repos only and rejects public or read-only repo selection', async () => {
  const mock = createAuthFetchMock({
    reposList: [
      { id: 1, full_name: 'octodev/Digital-Arsenal-Data', name: 'Digital-Arsenal-Data', owner: { login: 'octodev' }, private: true, permissions: { pull: true, push: true } },
      { id: 2, full_name: 'octodev/public-blog', name: 'public-blog', owner: { login: 'octodev' }, private: false, permissions: { pull: true, push: true } }
    ],
    repoDetail: { id: 2, full_name: 'octodev/public-blog', owner: { login: 'octodev' }, name: 'public-blog', private: false, permissions: { pull: true, push: true } }
  });
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: mock.fetchFn });
  const cb = await auth.handleCallback({ code: 'ok', state: auth.startAuth().state });
  const session = auth.getSessionFromCookie(cb.setCookie.split(';')[0]);

  const list = await auth.listPrivateRepos(session);
  assert.equal(list.ok, true);
  assert.equal(list.repos.length, 1);
  assert.equal(list.repos[0].fullName, 'octodev/Digital-Arsenal-Data');

  const publicAttempt = await auth.selectRepository(session, { fullName: 'octodev/public-blog' });
  assert.equal(publicAttempt.ok, false);
  assert.equal(publicAttempt.status, 403);
  assert.match(publicAttempt.error, /public/i);
});

test('verifies private read/write permissions before confirming repository selection', async () => {
  // Missing write permission
  const roMock = createAuthFetchMock({
    repoDetail: { id: 9, full_name: 'octodev/ro-private', owner: { login: 'octodev' }, name: 'ro-private', private: true, permissions: { pull: true, push: false } }
  });
  const authRo = createGitHubAuthService({ env: TEST_ENV, fetchFn: roMock.fetchFn });
  const cbRo = await authRo.handleCallback({ code: 'ok', state: authRo.startAuth().state });
  const sessRo = authRo.getSessionFromCookie(cbRo.setCookie.split(';')[0]);
  const roAttempt = await authRo.selectRepository(sessRo, { fullName: 'octodev/ro-private' });
  assert.equal(roAttempt.ok, false);
  assert.equal(roAttempt.status, 403);

  // Valid private R/W repo
  const rwMock = createAuthFetchMock({
    repoDetail: { id: 10, full_name: 'octodev/Digital-Arsenal-Data', owner: { login: 'octodev' }, name: 'Digital-Arsenal-Data', private: true, html_url: 'https://github.com/octodev/Digital-Arsenal-Data', default_branch: 'main', permissions: { pull: true, push: true } }
  });
  const authRw = createGitHubAuthService({ env: TEST_ENV, fetchFn: rwMock.fetchFn });
  const cbRw = await authRw.handleCallback({ code: 'ok', state: authRw.startAuth().state });
  const sessRw = authRw.getSessionFromCookie(cbRw.setCookie.split(';')[0]);
  const okSel = await authRw.selectRepository(sessRw, { fullName: 'octodev/Digital-Arsenal-Data' });
  assert.equal(okSel.ok, true);
  assert.equal(okSel.selectedRepo.private, true);
  assert.equal(okSel.selectedRepo.permissions.write, true);
  assert.ok(!JSON.stringify(okSel).includes('ghu_mock_user_token_99999'));
});

test('repository creation requires explicit confirmation and enforces private visibility', async () => {
  const mock = createAuthFetchMock({
    createRepoBody: {
      id: 77,
      full_name: `octodev/${DEFAULT_REPO_NAME}`,
      owner: { login: 'octodev' },
      name: DEFAULT_REPO_NAME,
      private: true,
      html_url: `https://github.com/octodev/${DEFAULT_REPO_NAME}`,
      default_branch: 'main'
    }
  });
  const auth = createGitHubAuthService({ env: TEST_ENV, fetchFn: mock.fetchFn });
  const cb = await auth.handleCallback({ code: 'ok', state: auth.startAuth().state });
  const session = auth.getSessionFromCookie(cb.setCookie.split(';')[0]);

  // Refuses without explicit confirmation
  const noConfirm = await auth.createPrivateRepository(session, { name: DEFAULT_REPO_NAME, confirm: false });
  assert.equal(noConfirm.ok, false);
  assert.equal(noConfirm.status, 400);

  // Refuses invalid repo name
  const badName = await auth.createPrivateRepository(session, { name: 'bad/name/../evil', confirm: true });
  assert.equal(badName.ok, false);
  assert.equal(badName.status, 400);

  // Succeeds with explicit confirmation
  const created = await auth.createPrivateRepository(session, { name: DEFAULT_REPO_NAME, confirm: true });
  assert.equal(created.ok, true);
  assert.equal(created.status, 201);
  assert.equal(created.selectedRepo.fullName, `octodev/${DEFAULT_REPO_NAME}`);
  assert.equal(created.selectedRepo.private, true);
});

/* ==================== SERVICE WORKER AUTH EXCLUSIONS ==================== */
test('Service Worker strictly excludes all Stage 3B auth and repository API routes', () => {
  const swCode = fs.readFileSync(path.join(rootDir, 'sw.js'), 'utf8');
  const sandbox = {
    URL,
    Set,
    RegExp,
    Promise,
    self: {
      location: { origin: 'http://127.0.0.1:8000' },
      addEventListener: () => {},
      skipWaiting: () => {},
      clients: { claim: () => {} }
    },
    caches: { open: async () => ({ addAll: async () => {}, put: async () => {} }), keys: async () => [], delete: async () => {}, match: async () => undefined },
    fetch: async () => ({ ok: true })
  };
  vm.runInNewContext(swCode, sandbox);
  const shouldCache = (url, method = 'GET') => vm.runInNewContext(`shouldCacheRequest(${JSON.stringify({ url, method })})`, sandbox);

  assert.equal(shouldCache('http://127.0.0.1:8000/auth/github/start'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/auth/github/callback?code=123&state=abc'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/auth/session'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/auth/logout', 'POST'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/github/repos'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/api/github/repos/select', 'POST'), false);
  assert.equal(shouldCache('http://127.0.0.1:8000/assets/js/ui-github.js'), true);
});
