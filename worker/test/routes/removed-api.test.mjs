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

test('enrollment endpoint issues a code; legacy install Token route is removed', async () => {
  let exists = true;
  const { adminRoutes } = createWorkerLoader({ db: {
    createEnrollment: async (_db, uuid, code) => {
      assert.equal(uuid, 'node');
      assert.match(code, /^[a-f0-9]{64}$/);
      return exists;
    },
  } }).load('worker/src/routes/admin.ts');
  assert.equal((await adminRoutes.request('/clients/node/token/install', { method: 'POST' }, {})).status, 404);
  const request = () => adminRoutes.request('/clients/node/enrollment', { method: 'POST' }, {});
  const response = await request();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).expires_in, 600);
  exists = false;
  assert.equal((await request()).status, 404);
});
