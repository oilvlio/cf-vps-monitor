import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../test-support/worker-module.mjs';

test('notification tests never reuse saved credentials at overridden transport destinations', () => {
  const { notificationTestSettings: merge, pickNotificationSettingOverrides: pick } = createWorkerLoader().load('worker/src/utils/notification-dispatch.ts');
  const stored = { email_smtp_host: 'saved.example', email_smtp_username: 'saved-user', email_smtp_password: 'smtp-secret', webhook_url: 'https://saved.example/hook', webhook_password: 'hook-password', webhook_secret: 'hook-secret', webhook_username: 'user', webhook_headers_json: '{"Authorization":"private"}', webhook_body_template: 'private-body' };
  assert.equal(merge(stored, {}).email_smtp_password, 'smtp-secret');
  for (const key of ['email_smtp_host', 'email_smtp_port', 'email_smtp_security', 'email_smtp_username', 'email_smtp_auth_method']) {
    assert.equal(merge(stored, pick({ [key]: 'changed', email_smtp_password: '' })).email_smtp_password, '', key);
  }
  const changed = merge(stored, pick({ webhook_url: 'https://attacker.example', webhook_password: 'abcd********wxyz' }));
  for (const key of ['webhook_password', 'webhook_secret', 'webhook_username', 'webhook_headers_json', 'webhook_body_template']) assert.equal(changed[key], '', key);
  assert.equal(merge(stored, { email_smtp_host: 'new.example', email_smtp_password: 'new-password' }).email_smtp_password, 'new-password');
  assert.equal(merge(stored, { email_smtp_host: 'new.example' }).email_smtp_username, '');
});

test('every newly sensitive write requires MFA, including notification DELETE', () => {
  const { isMfaStepUpProtectedRequest: protectedWrite } = createWorkerLoader().load('worker/src/auth/mfa-policy.ts');
  for (const path of ['test/sendMessage', 'clients/add', 'clients/node/edit', 'clients/node/home-ping', 'clients/reorder', 'clients/batch-hide', 'site-logo', 'site-logo/reset', 'ping/add', 'ping/edit', 'ping/assign', 'ping/reorder', 'ping/delete', 'notification/offline/edit', 'notification/ipchange/edit', 'notification/expiry/edit', 'notification/load/add', 'notification/load/1']) {
    assert.equal(protectedWrite('POST', `/api/admin/${path}`), true, path);
    assert.equal(protectedWrite('GET', `/api/admin/${path}`), false, path);
  }
  assert.equal(protectedWrite('DELETE', '/api/admin/notification/load/1'), true);
  assert.equal(protectedWrite('POST', '/api/admin/account/mfa/step-up'), false);
});

test('login and MFA buckets bind username and canonical IPv6 /64 independently of client address', () => {
  const { loginRateLimitBuckets: buckets, mfaRateLimitBuckets } = createWorkerLoader({ expose: { 'worker/src/routes/public.ts': ['loginRateLimitBuckets'] } }).load('worker/src/routes/public.ts');
  const first = [...buckets('2001:4860:1:2::1', 'Admin')];
  const rotated = [...buckets('2001:4860:0001:0002:ffff::1', 'admin')];
  assert.deepEqual(first, rotated);
  assert.ok(first.includes('login:user:admin'));
  assert.ok([...buckets('8.8.8.8', 'admin')].includes('login:user:admin'));
  assert.deepEqual([...mfaRateLimitBuckets('2001:4860:1:2::1', 'id')], [...mfaRateLimitBuckets('2001:4860:1:2::abc', 'id')]);
});

test('password changes stop repeated old-password verification by user even when IP changes', async () => {
  const states = new Map();
  let verifies = 0;
  const loader = createWorkerLoader({ db: {
    getUserByUsername: async () => ({ uuid: 'user', username: 'admin', passwd: 'saved' }),
    getLoginRateLimitsByBuckets: async (_db, buckets) => new Map(buckets.filter(bucket => states.has(bucket)).map(bucket => [bucket, states.get(bucket)])),
    recordLoginRateLimitFailures: async (_db, buckets, now) => {
      for (const bucket of buckets) {
        const failures = (states.get(bucket)?.failures || 0) + 1;
        states.set(bucket, { bucket, failures, locked_until: failures >= 5 ? new Date(Date.now() + 60000).toISOString() : null, updated_at: now });
      }
    },
  }, overrides: { 'worker/src/auth/password.ts': {
    validateAdminPasswordStrength: () => null,
    verifyPassword: async () => { verifies++; return false; },
  } } });
  const { adminRoutes } = loader.load('worker/src/routes/admin.ts');
  // Route middleware must be registered before routing, so wrap the router.
  const { Hono } = await import('hono');
  const app = new Hono();
  app.use('*', async (c, next) => { c.set('userId', 'user'); c.set('username', 'admin'); return next(); });
  app.route('/', adminRoutes);
  const post = ip => app.request('/account/chpasswd', { method: 'POST', headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip }, body: JSON.stringify({ old_password: 'wrong', new_password: 'Synthetic-Password-123!' }) }, {});
  for (let i = 0; i < 4; i++) assert.equal((await post(`8.8.8.${i + 1}`)).status, 400);
  const limited = await post('9.9.9.9');
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get('Retry-After')) > 0);
  assert.equal((await post('1.1.1.1')).status, 429);
  assert.equal(verifies, 4);
});

test('MFA middleware blocks newly sensitive writes before route side effects', async () => {
  const env = { JWT_SECRET: 'synthetic-security-test-secret-'.repeat(3) };
  const user = { uuid: 'owner', username: 'owner', session_version: 1, totp_enabled_at: '2026-01-01', totp_secret_enc: 'enabled' };
  const loader = createWorkerLoader({ db: { getUserByUuid: async () => user }, expose: { 'worker/src/index.ts': ['app'] } });
  const { app } = loader.load('worker/src/index.ts');
  const { generateToken } = loader.load('worker/src/auth/jwt.ts');
  const token = await generateToken(user.uuid, user.username, 1, env);
  const csrf = 'a'.repeat(32);
  for (const [method, path] of [
    ['POST', 'test/sendMessage'], ['POST', 'ping/add'], ['POST', 'clients/add'], ['POST', 'clients/node/edit'],
    ['POST', 'notification/expiry/edit'], ['DELETE', 'notification/load/1'], ['POST', 'site-logo'],
    ['POST', 'test/%73endMessage'], ['POST', 'ping/%61dd'], ['POST', 'clients/node/%65dit'],
  ]) {
    const response = await app.request(`/api/admin/${path}`, { method, headers: {
      Cookie: `cf_monitor_session=${token}; cf_monitor_csrf=${csrf}`, 'X-CSRF-Token': csrf,
      'Content-Type': 'application/json',
    }, body: '{}' }, env);
    assert.equal(response.status, 428, `${method} ${path}`);
    assert.equal((await response.json()).code, 'MFA_STEP_UP_REQUIRED');
  }
});

test('notification test route passes no saved SMTP secret to a changed server', async () => {
  let dispatched;
  const notification = createWorkerLoader().load('worker/src/utils/notification-dispatch.ts');
  const loader = createWorkerLoader({ db: {
    getSettingsByKeys: async () => ({ notification_method: 'email', email_smtp_host: 'saved.example', email_smtp_password: 'saved-secret', email_smtp_username: 'user', email_smtp_from_address: 'test@example.com', email_smtp_recipients: 'test@example.com' }),
  }, overrides: { 'worker/src/utils/notification-dispatch.ts': { ...notification, dispatchNotification: async (_db, settings) => { dispatched = settings; return true; } } } });
  const { adminRoutes } = loader.load('worker/src/routes/admin.ts');
  const response = await adminRoutes.request('/test/sendMessage', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ channel: 'email', settings: { email_smtp_host: 'attacker.example' } }) }, {});
  assert.equal(response.status, 200);
  assert.equal(dispatched.email_smtp_host, 'attacker.example');
  assert.equal(dispatched.email_smtp_password, '');
  assert.equal(dispatched.email_smtp_username, '');
});

test('Agent WebSocket rejects malformed tokens before lookup and rate limits valid upgrades', async () => {
  let lookups = 0;
  const { clientRoutes } = createWorkerLoader({ db: {
    getClientIdentityByToken: async () => { lookups++; return { uuid: 'node', name: 'Node' }; },
    markClientTokenUsed: async () => ({}),
  } }).load('worker/src/routes/client.ts');
  const env = { RATE_LIMIT_240: { limit: async () => ({ success: true }) }, RATE_LIMIT_30: { limit: async () => ({ success: false }) } };
  const get = token => clientRoutes.request('/report', { headers: { Authorization: `Bearer ${token}`, Upgrade: 'websocket' } }, env);
  assert.equal((await get('invalid')).status, 401);
  assert.equal(lookups, 0);
  assert.equal((await get('a'.repeat(64))).status, 429);
  assert.equal(lookups, 1);
});

test('anonymous database status omits internal diagnostics and project reference', async () => {
  const loader = createWorkerLoader({ db: null, globals: { console: { ...console, error: () => {} } }, expose: { 'worker/src/index.ts': ['databaseStartupErrorResponse'] } });
  const { databaseStartupErrorResponse: respond } = loader.load('worker/src/index.ts');
  for (const path of ['/api/clients', '/']) {
    const response = respond(new Request(`https://test${path}`), new Error('internal-project.supabase.co private_schema secret=hidden'));
    const text = await response.text();
    assert.equal(response.status, 500);
    assert.ok(!text.includes('private_schema') && !text.includes('internal-project') && !text.includes('hidden'));
  }
  const { setupRoutes } = loader.load('worker/src/routes/setup.ts');
  const response = await setupRoutes.request('/database/init', {}, { SUPABASE_URL: 'https://internal-project.supabase.co' });
  const body = await response.json();
  assert.equal(body.ok, true);
  assert.equal(Object.hasOwn(body, 'project_ref'), false);
});

test('theme enable rejects unverified or raw-commit code before saving or probing', async () => {
  let writes = 0;
  const { adminRoutes } = createWorkerLoader({ db: { setSetting: async () => { writes++; } } }).load('worker/src/routes/admin.ts');
  for (const body of [
    { enabled: true, theme_url: 'https://github.com/o/r/releases/tag/v1' },
    { enabled: true, theme_url: `https://github.com/o/r/tree/${'a'.repeat(40)}/dist`, sha256: 'b'.repeat(64) },
  ]) {
    const response = await adminRoutes.request('/third-party-theme', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, {});
    assert.equal(response.status, 400);
  }
  assert.equal(writes, 0);
});

test('legacy third-party theme settings without checksums fall back without any upstream fetch', async () => {
  let fetches = 0;
  const loader = createWorkerLoader({ db: {
    getSetting: async () => JSON.stringify({ enabled: true, theme_url: 'https://github.com/o/r/releases/tag/v1' }),
  }, globals: { fetch: async () => { fetches++; throw new Error('unverified code fetched'); } } });
  const { thirdPartyThemeRoutes } = loader.load('worker/src/routes/third-party-theme.ts');
  const response = await thirdPartyThemeRoutes.request('/', {}, { ASSETS: { fetch: async () => new Response('builtin') } });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('X-Third-Party-Theme'), 'disabled');
  assert.equal(await response.text(), 'builtin');
  assert.equal(fetches, 0);
});
