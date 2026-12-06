import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('unused API routes are no longer registered', async () => {
  const loader = createWorkerLoader();
  for (const [module, name, method, paths] of [
    ['public', 'publicRoutes', 'GET', ['/recent/node', '/records/ping/stats']],
    ['setup', 'setupRoutes', 'GET', ['/status']],
    ['theme', 'publicThemeRoutes', 'GET', ['/manifest/monitor']],
    ['admin', 'adminRoutes', 'GET', ['/clients/node']],
    ['admin', 'adminRoutes', 'POST', ['/clients/node/token']],
  ]) {
    const routes = loader.load(`worker/src/routes/${module}.ts`)[name];
    for (const path of paths) assert.equal((await routes.request(path, { method }, {})).status, 404, `${method} ${path}`);
  }
});

test('install Token endpoint never returns stored legacy plaintext', async () => {
  let client = { token: 'synthetic-token' };
  const { adminRoutes } = createWorkerLoader({ db: {
    getClientTokenMeta: async () => client,
  } }).load('worker/src/routes/admin.ts');
  const request = () => adminRoutes.request('/clients/node/token/install', { method: 'POST' }, {});
  for (let i = 0; i < 2; i++) {
    const response = await request();
    assert.equal(response.status, 409);
    assert.ok(!JSON.stringify(await response.json()).includes('synthetic-token'));
  }
  client = { token_hash: 'hash' };
  assert.equal((await request()).status, 409);
  client = null;
  assert.equal((await request()).status, 404);
});
