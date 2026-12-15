import assert from 'node:assert/strict';
import test from 'node:test';
import { verifyLoginTurnstile } from '../../src/auth/turnstile.ts';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const settings = { turnstile_enabled: 'true', turnstile_site_key: 'site', turnstile_secret_key: 'secret' };
test('Turnstile checks success, hostname and login action and fails closed', async () => {
  const failFetch = async () => assert.fail('must not fetch');
  assert.equal(await verifyLoginTurnstile({}, undefined, 'monitor.example', '8.8.8.8', failFetch), true);
  assert.equal(await verifyLoginTurnstile(settings, '', 'monitor.example', '8.8.8.8', failFetch), false);
  for (const [result, expected] of [
    [{ success: true, hostname: 'monitor.example', action: 'login' }, true],
    [{ success: false, hostname: 'monitor.example', action: 'login' }, false],
    [{ success: true, hostname: 'other.example', action: 'login' }, false],
    [{ success: true, hostname: 'monitor.example', action: 'other' }, false],
  ]) {
    assert.equal(await verifyLoginTurnstile(settings, 'challenge', 'monitor.example', '8.8.8.8', async (url, options) => {
      assert.equal(url, 'https://challenges.cloudflare.com/turnstile/v0/siteverify');
      assert.equal(options.body.get('secret'), 'secret');
      assert.equal(options.body.get('response'), 'challenge');
      return Response.json(result);
    }), expected);
  }
  assert.equal(await verifyLoginTurnstile(settings, 'challenge', 'monitor.example', '8.8.8.8', async () => { throw new Error('offline'); }), false);
});

test('login rejects missing Turnstile challenge before user lookup or password verification', async () => {
  let failures = 0;
  const loader = createWorkerLoader({ db: {
    getSettingsByKeys: async () => settings,
    getUserByUsername: async () => assert.fail('password lookup must not run'),
  } });
  const { publicRoutes } = loader.load('worker/src/routes/public.ts');
  const rateLimitBinding = {
    idFromName: name => name,
    get: () => ({
      fetch: async (input) => {
        const url = new URL(typeof input === 'string' ? input : input.url);
        if (url.pathname === '/lockout/fail') failures++;
        return Response.json({});
      },
    }),
  };
  const jobs = [];
  const response = await publicRoutes.fetch(new Request('https://monitor.example/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: 'admin', password: 'valid-length-password' }),
  }), { RATE_LIMIT: rateLimitBinding }, { waitUntil: job => jobs.push(job) });
  await Promise.all(jobs);
  assert.equal(response.status, 403);
  assert.equal((await response.json()).code, 'TURNSTILE_FAILED');
  assert.equal(failures, 1);
});

test('Turnstile cannot be enabled without both keys and secret is never public', async () => {
  const loader = createWorkerLoader({ db: { getSettingsByKeys: async () => ({}) } });
  const { adminRoutes } = loader.load('worker/src/routes/admin.ts');
  const response = await adminRoutes.request('https://monitor.example/settings', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ turnstile_enabled: 'true', turnstile_site_key: 'site' }),
  }, {});
  assert.equal(response.status, 400);
  const { buildPublicSettings } = loader.load('worker/src/settings/schema.ts');
  assert.equal(Object.hasOwn(buildPublicSettings(settings), 'turnstile_secret_key'), false);
});

test('login uses one source bucket regardless of username and isolates other sources', () => {
  const loader = createWorkerLoader({ expose: { 'worker/src/routes/public.ts': ['loginRateLimitBuckets'] } });
  const { loginRateLimitBuckets } = loader.load('worker/src/routes/public.ts');
  assert.deepEqual([...loginRateLimitBuckets('8.8.8.8', 'admin')], ['login:ip:8.8.8.8']);
  assert.deepEqual([...loginRateLimitBuckets('8.8.8.8', 'other')], ['login:ip:8.8.8.8']);
  assert.notDeepEqual([...loginRateLimitBuckets('1.1.1.1', 'admin')], ['login:ip:8.8.8.8']);
});
