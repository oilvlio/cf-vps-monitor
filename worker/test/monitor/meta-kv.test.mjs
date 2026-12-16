import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('meta-kv requires binding, reads/writes, and invalidates', async () => {
  const loader = createWorkerLoader({ db: null });
  const { META_KV_KEYS, readMetaKv, writeMetaKv, deleteMetaKv } = loader.load('worker/src/monitor/cache/meta-kv.ts');

  await assert.rejects(readMetaKv(undefined, META_KV_KEYS.publicClients, 60_000, 60), /META_KV binding is required/);
  await assert.rejects(writeMetaKv(undefined, META_KV_KEYS.publicClients, [{ uuid: 'a' }], 300), /META_KV binding is required/);
  await assert.rejects(deleteMetaKv(undefined, [META_KV_KEYS.publicClients]), /META_KV binding is required/);

  const store = new Map();
  const fakeKv = {
    async get(key) {
      const raw = store.get(key);
      return raw ? JSON.parse(raw) : null;
    },
    async put(key, value) {
      store.set(key, value);
    },
    async delete(key) {
      store.delete(key);
    },
  };

  await writeMetaKv(fakeKv, META_KV_KEYS.pingTasks, [{ id: 1 }], 300);
  const loaded = await readMetaKv(fakeKv, META_KV_KEYS.pingTasks, 60_000, 60);
  assert.deepEqual(loaded, [{ id: 1 }]);

  // Stale logical age returns null
  assert.equal(await readMetaKv(fakeKv, META_KV_KEYS.pingTasks, -1, 60), null);

  await deleteMetaKv(fakeKv, [META_KV_KEYS.pingTasks]);
  assert.equal(await readMetaKv(fakeKv, META_KV_KEYS.pingTasks, 60_000, 60), null);
});
