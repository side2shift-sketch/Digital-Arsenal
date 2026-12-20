import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createAppServer } from '../server/index.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function makeTempKey() {
  return crypto.randomBytes(32).toString('hex');
}

async function makeTempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'da-prod-test-'));
  t.after(async () => {
    await fs.rm(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeValidProdEnv(sessionDir) {
  return {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '8080',
    GITHUB_APP_CLIENT_ID: 'Iv1.prod_test_id',
    GITHUB_APP_CLIENT_SECRET: 'prod_secret_never_expose_43',
    GITHUB_APP_CALLBACK_URL: 'https://arsenal.example.com/auth/github/callback',
    SESSION_ENCRYPTION_KEY: makeTempKey(),
    SESSION_STORE_DIR: sessionDir,
    SESSION_TTL_MS: '28800000',
    FORCE_SECURE_COOKIES: 'true',
    TRUSTED_PROXY_IPS: '127.0.0.1,::1'
  };
}

test('production startup blocks missing secrets, invalid callback URL, invalid proxy IPs, and in-memory fallback', async (t) => {
  const dir = await makeTempDir(t);
  const base = makeValidProdEnv(dir);

  // Missing Client ID
  assert.throws(() => createAppServer({ env: { ...base, GITHUB_APP_CLIENT_ID: '' } }), /Production startup blocked/);
  // Missing Client Secret
  assert.throws(() => createAppServer({ env: { ...base, GITHUB_APP_CLIENT_SECRET: '' } }), /Production startup blocked/);
  // Non-HTTPS callback URL in production
  assert.throws(() => createAppServer({ env: { ...base, GITHUB_APP_CALLBACK_URL: 'http://arsenal.example.com/auth/github/callback' } }), /Production startup blocked/);
  // Missing encryption key in production
  assert.throws(() => createAppServer({ env: { ...base, SESSION_ENCRYPTION_KEY: '' } }), /Production startup blocked/);
  // In-memory fallback forbidden in production
  assert.throws(() => createAppServer({ env: { ...base, SESSION_PERSISTENCE: 'memory' } }), /Production startup blocked/);
  // Invalid TRUSTED_PROXY_IPS rejected
  assert.throws(() => createAppServer({ env: { ...base, TRUSTED_PROXY_IPS: '10.0.0.0/0' } }), /Invalid TRUSTED_PROXY_IPS/);
});

test('production server: /api/health secret filtering, static serving, 403 protections, API auth, HTTPS enforcement & graceful shutdown', async (t) => {
  const dir = await makeTempDir(t);
  const env = makeValidProdEnv(dir);
  const app = createAppServer({ env });

  await new Promise((resolve) => app.server.listen(0, '127.0.0.1', resolve));
  const addr = app.server.address();
  const baseUrl = `http://127.0.0.1:${addr.port}`;
  t.after(async () => {
    await app.shutdown('TEST_CLEANUP');
  });

  // 1. Health endpoint reports production readiness without exposing secrets or paths
  const healthResp = await fetch(`${baseUrl}/api/health`);
  assert.equal(healthResp.status, 200);
  const healthText = await healthResp.text();
  assert.equal(healthText.includes(env.GITHUB_APP_CLIENT_SECRET), false);
  assert.equal(healthText.includes(env.SESSION_ENCRYPTION_KEY), false);
  assert.equal(healthText.includes(dir), false, 'Health endpoint must not expose filesystem paths');
  const health = JSON.parse(healthText);
  assert.equal(health.ok, true);
  assert.equal(health.status, 'ok');
  assert.equal(health.environment, 'production');
  assert.equal(health.version, '4.3.0');
  assert.equal(health.capabilities.githubAuth.configured, true);
  assert.equal(health.capabilities.githubAuth.sessionPersistent, true);
  assert.equal(health.capabilities.githubAuth.sessionStore.encryptionConfigured, true);

  // 2. Static asset serving works & sensitive/internal files return 403
  const indexResp = await fetch(`${baseUrl}/`);
  assert.equal(indexResp.status, 200);
  const swResp = await fetch(`${baseUrl}/sw.js`);
  assert.equal(swResp.status, 200);
  assert.equal(swResp.headers.get('service-worker-allowed'), '/');

  for (const forbiddenPath of ['/.env', '/.env.example', '/.sessions/', '/server/index.mjs', '/Dockerfile', '/package.json']) {
    const r = await fetch(`${baseUrl}${forbiddenPath}`);
    assert.equal(r.status, 403, `${forbiddenPath} must return 403 Forbidden`);
  }

  // 3. Unauthenticated API routes return 401
  const cloudResp = await fetch(`${baseUrl}/api/cloud/status`);
  assert.equal(cloudResp.status, 401);
  const syncResp = await fetch(`${baseUrl}/api/sync/status`);
  assert.equal(syncResp.status, 401);

  // 4. Production HTTPS enforcement on /auth/* without trusted HTTPS
  const authNoHttps = await fetch(`${baseUrl}/auth/session`);
  assert.equal(authNoHttps.status, 403);

  // Trusted proxy sending X-Forwarded-Proto: https succeeds
  const authViaTrustedProxy = await fetch(`${baseUrl}/auth/session`, {
    headers: { 'X-Forwarded-Proto': 'https' }
  });
  assert.equal(authViaTrustedProxy.status, 200);

  // 5. Graceful shutdown completes cleanly
  const shutResult = await app.shutdown('SIGTERM');
  assert.equal(shutResult.forced, false);
});

test('deployment artifacts, docs, manifest, service worker, and frontend production readiness', async () => {
  const requiredFiles = [
    'package.json',
    'Dockerfile',
    '.dockerignore',
    '.env.example',
    '.gitignore',
    'docs/DEPLOYMENT_ARCHITECTURE.md',
    'docs/BACKUP_AND_RECOVERY.md',
    'docs/PRODUCTION_DEPLOYMENT.md'
  ];
  for (const rel of requiredFiles) {
    const stat = await fs.stat(path.join(ROOT_DIR, rel));
    assert.ok(stat.isFile(), `${rel} must exist`);
  }

  const dockerfile = await fs.readFile(path.join(ROOT_DIR, 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /NODE_ENV=production/);
  assert.match(dockerfile, /HEALTHCHECK/);
  assert.match(dockerfile, /CMD \["node", "server\/index\.mjs"\]/);

  const dockerignore = await fs.readFile(path.join(ROOT_DIR, '.dockerignore'), 'utf8');
  assert.match(dockerignore, /^\.env$/m);
  assert.match(dockerignore, /^\.sessions$/m);

  // Verify no accidental localhost API URLs in production-facing frontend/manifest/SW
  for (const rel of ['manifest.webmanifest', 'sw.js', 'assets/js/sync-engine.js', 'assets/js/storage-manager.js']) {
    const content = await fs.readFile(path.join(ROOT_DIR, rel), 'utf8');
    assert.equal(/localhost|127\.0\.0\.1/i.test(content), false, `${rel} must not contain localhost references`);
  }

  // Verify SW excludes auth, cloud, sync
  const swText = await fs.readFile(path.join(ROOT_DIR, 'sw.js'), 'utf8');
  assert.match(swText, /\\\/auth/);
  assert.match(swText, /\\\/api\\\/cloud/);
  assert.match(swText, /\\\/api\\\/sync/);
});
