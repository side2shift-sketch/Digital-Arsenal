import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  getGitHubAppConfig,
  validateStartupEnv,
  createGitHubAuthService,
  toPublicSession,
  redactSecrets
} from '../server/github-auth.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('getGitHubAppConfig detects missing Client ID, missing Client Secret, and invalid callback URLs', () => {
  const noId = getGitHubAppConfig({
    GITHUB_APP_CLIENT_SECRET: 'secret_only',
    GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback'
  });
  assert.equal(noId.configured, false);
  assert.ok(noId.errors.some((e) => /GITHUB_APP_CLIENT_ID/.test(e)));
  assert.ok(!JSON.stringify(noId.errors).includes('secret_only'), 'Errors must never leak secret values');

  const noSecret = getGitHubAppConfig({
    GITHUB_APP_CLIENT_ID: 'Iv1.test',
    GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback'
  });
  assert.equal(noSecret.configured, false);
  assert.ok(noSecret.errors.some((e) => /GITHUB_APP_CLIENT_SECRET/.test(e)));

  const badPath = getGitHubAppConfig({
    GITHUB_APP_CLIENT_ID: 'Iv1.test',
    GITHUB_APP_CLIENT_SECRET: 'sec_test',
    GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/wrong/path'
  });
  assert.equal(badPath.configured, false);
  assert.ok(badPath.errors.some((e) => /\/auth\/github\/callback/.test(e)));

  const badProtoProd = getGitHubAppConfig({
    NODE_ENV: 'production',
    GITHUB_APP_CLIENT_ID: 'Iv1.test',
    GITHUB_APP_CLIENT_SECRET: 'sec_test',
    GITHUB_APP_CALLBACK_URL: 'http://example.com/auth/github/callback'
  });
  assert.equal(badProtoProd.configured, false);
  assert.equal(badProtoProd.secureCookie, true);

  const embeddedCreds = getGitHubAppConfig({
    GITHUB_APP_CLIENT_ID: 'Iv1.test',
    GITHUB_APP_CLIENT_SECRET: 'sec_test',
    GITHUB_APP_CALLBACK_URL: 'http://user:pass@127.0.0.1:8000/auth/github/callback'
  });
  assert.equal(embeddedCreds.configured, false);
});

test('validateStartupEnv validates PORT and blocks unset production SESSION_ENCRYPTION_KEY without leaking secrets', () => {
  const res = validateStartupEnv({
    NODE_ENV: 'production',
    PORT: '99999',
    GITHUB_APP_CLIENT_ID: 'Iv1.test',
    GITHUB_APP_CLIENT_SECRET: 'super_secret_do_not_leak',
    GITHUB_APP_CALLBACK_URL: 'https://arsenal.example.com/auth/github/callback'
  });
  assert.equal(res.ok, false);
  assert.ok(res.errors.some((e) => /PORT/.test(e)));
  assert.ok(res.errors.some((e) => /SESSION_ENCRYPTION_KEY/.test(e)));
  assert.ok(!JSON.stringify(res).includes('super_secret_do_not_leak'));
});

test('OAuth flow: state mismatch, callback error, successful auth, session confidentiality, and disconnect', async () => {
  const env = {
    NODE_ENV: 'development',
    GITHUB_APP_CLIENT_ID: 'Iv1.stage41',
    GITHUB_APP_CLIENT_SECRET: 'client_secret_value_41',
    GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback',
    SESSION_TTL_MS: '3600000'
  };
  const fetchFn = async (url) => {
    if (String(url).includes('/login/oauth/access_token')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { access_token: 'ghu_secret_access_token_41', token_type: 'bearer' };
        }
      };
    }
    if (String(url).endsWith('/user')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return { id: 41, login: 'alice', name: 'Alice' };
        }
      };
    }
    return { ok: false, status: 404, async json() { return {}; } };
  };

  const auth = createGitHubAuthService({ env, fetchFn });

  // 1. Start auth
  const started = auth.startAuth({ returnTo: '/#/settings' });
  assert.equal(started.ok, true);
  assert.ok(started.state);

  // 2. State mismatch rejected
  const mismatch = await auth.handleCallback({ code: 'abc', state: 'invalid_state' });
  assert.equal(mismatch.ok, false);
  assert.match(mismatch.redirectTo, /github_error=/);

  // 3. Callback error handled safely
  const started2 = auth.startAuth({ returnTo: '/#/settings' });
  const denied = await auth.handleCallback({ error: 'access_denied', state: started2.state });
  assert.equal(denied.ok, false);
  assert.match(denied.redirectTo, /github_error=/);

  // 4. Successful auth & HttpOnly session creation
  const started3 = auth.startAuth({ returnTo: '/#/settings' });
  const cb = await auth.handleCallback({ code: 'valid_code', state: started3.state });
  assert.equal(cb.ok, true);
  assert.match(cb.setCookie, /HttpOnly/);
  assert.match(cb.setCookie, /SameSite=Lax/);
  assert.ok(!cb.setCookie.includes('ghu_secret_access_token_41'));

  const cookieVal = cb.setCookie.split(';')[0];
  const session = auth.getSessionFromCookie(cookieVal);
  assert.ok(session);
  const pub = toPublicSession(session);
  assert.equal(pub.authenticated, true);
  assert.equal(pub.user.login, 'alice');
  assert.equal(JSON.stringify(pub).includes('ghu_secret_access_token_41'), false);
  assert.equal(JSON.stringify(pub).includes('client_secret_value_41'), false);

  // 5. Disconnect invalidates session & clears cookie
  const out = auth.logout(cookieVal);
  assert.equal(out.ok, true);
  assert.match(out.setCookie, /Max-Age=0/);
  assert.equal(auth.getSessionFromCookie(cookieVal), null);
});

test('Repository access: rejects unauthorized sessions, invalid names, public repos, and read-only repos', async () => {
  const env = {
    NODE_ENV: 'development',
    GITHUB_APP_CLIENT_ID: 'Iv1.stage41',
    GITHUB_APP_CLIENT_SECRET: 'client_secret_value_41',
    GITHUB_APP_CALLBACK_URL: 'http://127.0.0.1:8000/auth/github/callback'
  };
  const fetchFn = async (url) => {
    const u = String(url);
    if (u.includes('/login/oauth/access_token')) {
      return { ok: true, status: 200, async json() { return { access_token: 'ghu_repo_token' }; } };
    }
    if (u.endsWith('/user')) {
      return { ok: true, status: 200, async json() { return { id: 1, login: 'alice' }; } };
    }
    if (u.includes('/repos/alice/public-repo')) {
      return { ok: true, status: 200, async json() { return { full_name: 'alice/public-repo', private: false, permissions: { pull: true, push: true } }; } };
    }
    if (u.includes('/repos/alice/readonly-repo')) {
      return { ok: true, status: 200, async json() { return { full_name: 'alice/readonly-repo', private: true, permissions: { pull: true, push: false } }; } };
    }
    return { ok: false, status: 404, async json() { return { message: 'Not Found' }; } };
  };

  const auth = createGitHubAuthService({ env, fetchFn });

  // Unauthenticated access rejected
  const unauth = await auth.listPrivateRepos(null);
  assert.equal(unauth.ok, false);
  assert.equal(unauth.status, 401);

  const cb = await auth.handleCallback({ code: 'ok', state: auth.startAuth().state });
  const session = auth.getSessionFromCookie(cb.setCookie.split(';')[0]);

  const badFormat = await auth.selectRepository(session, { fullName: '../evil/repo' });
  assert.equal(badFormat.ok, false);
  assert.equal(badFormat.status, 400);

  const pubRepo = await auth.selectRepository(session, { fullName: 'alice/public-repo' });
  assert.equal(pubRepo.ok, false);
  assert.equal(pubRepo.status, 403);

  const roRepo = await auth.selectRepository(session, { fullName: 'alice/readonly-repo' });
  assert.equal(roRepo.ok, false);
  assert.equal(roRepo.status, 403);

  assert.equal(redactSecrets('Bearer ghu_repo_token'), 'Bearer [REDACTED_TOKEN]');
});

test('.gitignore, .env.example, and docs/GITHUB_APP_SETUP.md exist and protect secrets', async () => {
  const gitignore = await fs.readFile(path.join(ROOT_DIR, '.gitignore'), 'utf8');
  assert.match(gitignore, /^\.env$/m);
  assert.match(gitignore, /!\.env\.example/);

  const envExample = await fs.readFile(path.join(ROOT_DIR, '.env.example'), 'utf8');
  for (const key of [
    'NODE_ENV', 'HOST', 'PORT',
    'GITHUB_APP_CLIENT_ID', 'GITHUB_APP_CLIENT_SECRET', 'GITHUB_APP_CALLBACK_URL',
    'SESSION_TTL_MS', 'FORCE_SECURE_COOKIES'
  ]) {
    assert.match(envExample, new RegExp(`^${key}=`, 'm'), `.env.example must document ${key}`);
  }

  const setupDoc = await fs.readFile(path.join(ROOT_DIR, 'docs', 'GITHUB_APP_SETUP.md'), 'utf8');
  assert.match(setupDoc, /Contents.*Read and write/i);
  assert.match(setupDoc, /Metadata.*Read-only/i);
  assert.match(setupDoc, /\/auth\/github\/callback/);
});
