import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const { checkNativeRateLimit, nativeRateLimiter } =
  createWorkerLoader().load('worker/src/utils/native-rate-limit.ts');

function bindings(overrides = {}) {
  const env = {
    RATE_LIMIT_120: { limit: async ({ key }) => ({ success: true, key }) },
    RATE_LIMIT_30: { limit: async ({ key }) => ({ success: true, key }) },
  };
  Object.assign(env, overrides);
  return env;
}

test('the configured tiers map to their native bindings', () => {
  assert.ok(nativeRateLimiter(bindings()));
  assert.ok(nativeRateLimiter(bindings(), 30));
  assert.equal(nativeRateLimiter({}), null);
  assert.equal(nativeRateLimiter({}, 30), null);
});

test('checks are namespaced by bucket and report the binding outcome', async () => {
  const seen = [];
  const env = bindings({
    RATE_LIMIT_120: {
      limit: async ({ key }) => {
        seen.push(key);
        return { success: seen.length === 1 };
      },
    },
  });

  assert.equal((await checkNativeRateLimit(env, 'history:node-1', '203.0.113.9')).outcome, 'allowed');
  assert.equal((await checkNativeRateLimit(env, 'history:node-1', '203.0.113.9')).outcome, 'limited');
  assert.deepEqual(seen, ['history:node-1:203.0.113.9', 'history:node-1:203.0.113.9']);
});

test('missing or failing bindings fall back instead of failing the request', async () => {
  const env = bindings();
  delete env.RATE_LIMIT_120;
  assert.equal((await checkNativeRateLimit(env, 'metadata', '1.2.3.4')).outcome, 'unavailable');

  env.RATE_LIMIT_120 = { limit: async () => { throw new Error('binding unavailable'); } };
  assert.equal((await checkNativeRateLimit(env, 'metadata', '1.2.3.4')).outcome, 'unavailable');
});

test('Agent NAT guard makes one coarse check while authenticated reports retain per-token buckets', async () => {
  const { enforceAgentAuthAttemptLimit, enforceAgentRateLimit } = createWorkerLoader({
    expose: { 'worker/src/routes/client.ts': ['enforceAgentAuthAttemptLimit', 'enforceAgentRateLimit'] },
  }).load('worker/src/routes/client.ts');
  const seen = [];
  let identity = 'token-a';
  const c = {
    env: {
      RATE_LIMIT_120: { limit: async ({ key }) => { seen.push(key); return { success: true }; } },
    },
    req: { header: () => '8.8.8.8' }, get: () => identity, header() {},
    json: (value, status) => Response.json(value, { status }),
  };
  for (let i = 0; i < 100; i++) assert.equal(await enforceAgentAuthAttemptLimit(c), null);
  assert.equal(seen.length, 0, 'authentication attempts use the isolate-local failure guard');
  await enforceAgentRateLimit(c, 'agent-report', 120);
  identity = 'token-b';
  await enforceAgentRateLimit(c, 'agent-report', 120);
  assert.deepEqual(seen.slice(-2), ['agent-report:token-a', 'agent-report:token-b']);
  c.env = {};
  for (let i = 0; i < 200; i++) assert.equal(await enforceAgentAuthAttemptLimit(c), null);
  assert.equal((await enforceAgentAuthAttemptLimit(c)).status, 429);
});
