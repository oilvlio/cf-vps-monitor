import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('load notifications update and delete by ID, rejecting removed aliases before database work', async () => {
  const calls = [];
  let changed = true;
  const { adminRoutes } = createWorkerLoader({ db: {
    getLoadNotification: async (_db, id) => ({ id }),
    updateLoadNotification: async (_db, id, data) => { calls.push(['update', id, data]); const result = changed; changed = false; return result; },
    deleteLoadNotification: async (_db, id) => { calls.push(['delete', id]); },
  } }).load('worker/src/routes/admin.ts');
  const payload = { name: 'rule', all_clients: true, clients: [], metric: 'cpu', threshold: 80, ratio: 0.8, interval_min: 5 };
  const request = (path, method = 'POST', body = payload) => adminRoutes.request(path, {
    method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? JSON.stringify(body) : undefined,
  }, {});
  for (const expected of [{ success: true, changed: 1, noop: false }, { success: true, changed: 0, noop: true }]) {
    assert.deepEqual(await (await request('/notification/load/12')).json(), expected);
    assert.equal(calls.at(-1)[1], 12);
  }
  assert.deepEqual(await (await request('/notification/load/12', 'DELETE')).json(), { success: true });
  assert.deepEqual(calls.at(-1), ['delete', 12]);
  const count = calls.length;
  // The existing /:id route treats edit/delete as invalid IDs; neither alias executes.
  for (const id of ['0', 'not-a-number', 'edit', 'delete']) {
    assert.equal((await request(`/notification/load/${id}`)).status, 400);
  }
  assert.equal(calls.length, count);
});
