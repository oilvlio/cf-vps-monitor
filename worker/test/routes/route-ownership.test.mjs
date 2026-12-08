import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('Agent report GET stays a real route: missing token 401, missing Upgrade 400', async () => {
  const env = { LIVE_DATA: { idFromName: value => value, get: () => ({ fetch: async () => Response.json({}) }) } };
  const loader = createWorkerLoader({ db: {
    getClientIdentityByToken: async () => ({ uuid: 'node', name: 'node', hidden: false, token: 'a'.repeat(64) }),
    getClient: async () => ({ uuid: 'node', name: 'node', hidden: false, region: '' }),
    updateClient: async () => {},
    markClientTokenUsed: async () => ({ updated: false, previous_ip: null }),
  } });
  const { clientRoutes } = loader.load('worker/src/routes/client.ts');

  const missing = await clientRoutes.fetch(new Request('https://panel.example.test/report'), env, {});
  assert.equal(missing.status, 401);

  const noUpgrade = await clientRoutes.fetch(new Request('https://panel.example.test/report', {
    headers: { Authorization: `Bearer ${'a'.repeat(64)}` },
  }), env, {});
  assert.equal(noUpgrade.status, 400);
  assert.deepEqual(await noUpgrade.json(), { error: 'WebSocket upgrade required' });
});
