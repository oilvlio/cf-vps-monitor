import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function fixture(env = {}) {
  const forwarded = [];
  const base = {
    LIVE_DATA: {
      idFromName: name => name,
      get: () => ({ fetch: async request => { forwarded.push(request.url); return new Response('forwarded'); } }),
    },
    JWT_SECRET: 'synthetic-secret-'.repeat(4),
    ...env,
  };
  const loader = createWorkerLoader({
    db: {},
    overrides: { 'worker/src/routes/public.ts': { hasAdminSession: async () => false, invalidatePublicMetadataCache: () => {} } },
  });
  const { wsRoutes } = loader.load('worker/src/routes/websocket.ts');
  return { wsRoutes, env: base, forwarded };
}

const upgrade = ip => ({
  headers: { Upgrade: 'websocket', Connection: 'Upgrade', Origin: 'https://example.com', 'CF-Connecting-IP': ip },
});
const connect = (f, ip) => f.wsRoutes.request('https://example.com/ws', upgrade(ip), f.env);

function recordingBinding(success = true) {
  const keys = [];
  return { keys, limit: async ({ key }) => { keys.push(key); return { success }; } };
}

test('monitor WebSocket connects are counted by the native limiter, shared across isolates', async () => {
  const binding = recordingBinding(true);
  const f = fixture({ RATE_LIMIT_120: binding });
  assert.equal((await connect(f, '8.8.4.4')).status, 200);
  assert.deepEqual(binding.keys, ['monitor-ws:8.8.4.4']);

  const limited = recordingBinding(false);
  const blocked = fixture({ RATE_LIMIT_120: limited });
  const response = await connect(blocked, '8.8.4.4');
  assert.equal(response.status, 429);
  assert.ok(Number(response.headers.get('Retry-After')) >= 1);
  assert.deepEqual(blocked.forwarded, [], 'a limited connect must not reach the Durable Object');
});

test('monitor WebSocket limiter key puts an IPv6 /64 in one bucket', async () => {
  const binding = recordingBinding(true);
  const f = fixture({ RATE_LIMIT_120: binding });
  await connect(f, '2001:db8:1:2:aaaa:bbbb:cccc:dddd');
  await connect(f, '2001:db8:1:2:1111:2222:3333:4444');
  await connect(f, '2001:db8:1:3::1');
  assert.deepEqual(binding.keys, [
    'monitor-ws:2001:db8:1:2::/64',
    'monitor-ws:2001:db8:1:2::/64',
    'monitor-ws:2001:db8:1:3::/64',
  ]);
});

test('without the native binding the local fallback still counts a rotating IPv6 /64 as one client', async () => {
  const f = fixture();
  const statuses = [];
  for (let i = 0; i < 122; i++) {
    statuses.push((await connect(f, `2001:db8:9:9:${(i + 1).toString(16)}::1`)).status);
  }
  assert.equal(statuses.filter(status => status === 200).length, 120);
  assert.deepEqual(statuses.slice(120), [429, 429]);
  // 另一个 /64 不受影响
  assert.equal((await connect(f, '2001:db8:9:a::1')).status, 200);
});

test('viewer token requests are limited per /64 and the token keeps the raw address', async () => {
  const binding = recordingBinding(true);
  const f = fixture({ RATE_LIMIT_120: binding });
  const response = await f.wsRoutes.request('https://example.com/ws/live-token', { headers: { 'CF-Connecting-IP': '2001:db8:1:2:aaaa::1' } }, f.env);
  assert.equal(response.status, 200);
  assert.deepEqual(binding.keys, ['viewer-token:2001:db8:1:2::/64']);
  const limited = fixture({ RATE_LIMIT_120: recordingBinding(false) });
  const blocked = await limited.wsRoutes.request('https://example.com/ws/live-token', { headers: { 'CF-Connecting-IP': '2001:db8:1:2:bbbb::1' } }, limited.env);
  assert.equal(blocked.status, 429);
});

test('native viewer reconnects share the Monitor connection budget before reaching the DO', async () => {
  const binding = recordingBinding(true);
  const f = fixture({ RATE_LIMIT_120: binding });
  const ip = '8.8.4.4';
  const response = await f.wsRoutes.request('https://example.com/ws/live-token', {
    headers: { 'CF-Connecting-IP': ip },
  }, f.env);
  const { token } = await response.json();
  const headers = { ...upgrade(ip).headers, 'Sec-WebSocket-Protocol': `cf-monitor-viewer, ${token}` };
  assert.equal((await f.wsRoutes.request('https://example.com/ws/live', { headers }, f.env)).status, 200);
  assert.equal(binding.keys.at(-1), 'monitor-ws:8.8.4.4');
  const before = f.forwarded.length;
  f.env.RATE_LIMIT_120 = recordingBinding(false);
  assert.equal((await f.wsRoutes.request('https://example.com/ws/live', { headers }, f.env)).status, 429);
  assert.equal(f.forwarded.length, before);
});
