import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('single-client read hides secrets and legacy token read never rotates', async () => {
  let client = { uuid: 'node', name: 'Node', token: 'secret', token_hash: 'hash' };
  const { adminRoutes } = createWorkerLoader({ db: {
    getClient: async () => client,
    getClientTokenMeta: async () => client,
  } }).load('worker/src/routes/admin.ts');
  const read = () => adminRoutes.request('/clients/node', {}, {});
  const token = () => adminRoutes.request('/clients/node/token', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }, {});
  assert.deepEqual(await (await read()).json(), { uuid: 'node', name: 'Node' });
  for (let i = 0; i < 2; i++) assert.deepEqual(await (await token()).json(), { token: 'secret' });
  client = { uuid: 'node', token_hash: 'hash' };
  assert.equal((await token()).status, 409);
  client = null;
  assert.equal((await token()).status, 404);
  assert.equal((await read()).status, 404);
});

test('theme manifest exposes builtin and uploaded public configuration', async () => {
  const { publicThemeRoutes } = createWorkerLoader({ db: {
    getTheme: async (_db, short) => short === 'custom' ? {
      short, manifest_json: '{"name":"Custom","short":"custom","style":"style.css"}', config_json: '{"color":"blue"}',
    } : null,
  } }).load('worker/src/routes/theme.ts');
  assert.equal((await publicThemeRoutes.request('/manifest/monitor', {}, {})).status, 200);
  const custom = await publicThemeRoutes.request('/manifest/custom', {}, {});
  const value = await custom.json();
  assert.equal(value.short, 'custom');
  assert.equal(value.manifest.name, 'Custom');
  assert.equal(value.manifest.style, 'style.css');
  assert.deepEqual(value.config, { color: 'blue' });
  assert.equal((await publicThemeRoutes.request('/manifest/unknown', {}, {})).status, 404);
});

test('setup status remains a minimal public probe after initialization', async () => {
  const { setupRoutes } = createWorkerLoader({ db: { countUsers: async () => 1 } }).load('worker/src/routes/setup.ts');
  const response = await setupRoutes.request('/status', {}, {});
  assert.equal(response.status, 200);
  const value = await response.json();
  assert.equal(value.setup_complete, true);
  assert.doesNotMatch(JSON.stringify(value), /secret|password|token/i);
});

test('recent history and Ping stats preserve external read contracts', async () => {
  const calls = [];
  const loader = createWorkerLoader({ db: {
    getSettingsByKeys: async () => ({}),
    getRecentRecords: async (_db, uuid, limit) => { calls.push([uuid, limit]); return [{ cpu: 12 }]; },
    getPingStatsForTasksRange: async () => ({ 1: { samples: 4, success_count: 3 } }),
  }, overrides: {
    'worker/src/auth/jwt.ts': { verifyAdminToken: async () => ({ userId: 'admin', sessionVersion: 1 }) },
    'worker/src/auth/admin-session.ts': { validateAdminSession: async () => ({ uuid: 'admin' }) },
  } });
  const { publicRoutes } = loader.load('worker/src/routes/public.ts');
  const options = { headers: { Cookie: 'cf_monitor_session=fixture' } };
  for (const [query, limit] of [['', 30], ['&limit=999', 150]]) {
    const response = await publicRoutes.request(`/recent/node?include_hidden=1${query}`, options, {});
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), [{ cpu: 12 }]);
    assert.deepEqual(calls.at(-1), ['node', limit]);
  }
  assert.equal((await publicRoutes.request('/records/ping/stats', options, {})).status, 400);
  const end = new Date().toISOString();
  const start = new Date(Date.now() - 3600000).toISOString();
  const query = new URLSearchParams({ uuid: 'node', task_ids: '1', start, end, include_hidden: '1' });
  const response = await publicRoutes.request(`/records/ping/stats?${query}`, options, {});
  assert.equal(response.status, 200);
  assert.equal((await response.json())[1].samples, 4);
});
