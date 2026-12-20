import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function createFakeD1() {
  const store = new Map();
  const sessionConstraints = [];
  const makeStatement = (sql, params = []) => ({
    bind(...values) {
      return makeStatement(sql, values);
    },
    async first() {
      if (sql.includes('SELECT value, updated_at, expires_at FROM meta_cache WHERE key = ?')) {
        return store.get(params[0]) ?? null;
      }
      return null;
    },
    async all() {
      return { results: [], success: true };
    },
    async run() {
      if (sql.includes('INSERT INTO meta_cache')) {
        const [key, value, updated_at, expires_at] = params;
        store.set(key, { value, updated_at, expires_at });
        return { success: true, meta: { changes: 1 } };
      }
      if (sql.includes('DELETE FROM meta_cache WHERE key IN')) {
        let changes = 0;
        for (const key of params) {
          if (store.delete(key)) changes += 1;
        }
        return { success: true, meta: { changes } };
      }
      return { success: true, meta: { changes: 0 } };
    },
  });
  return {
    store,
    sessionConstraints,
    prepare(sql) {
      return makeStatement(sql);
    },
    withSession(constraint) {
      sessionConstraints.push(constraint);
      return {
        prepare(sql) {
          return makeStatement(sql);
        },
      };
    },
  };
}

test('meta-d1 requires binding, reads/writes, checks expiry, and invalidates', async () => {
  const loader = createWorkerLoader({ db: null });
  const { META_CACHE_KEYS, readMetaD1, writeMetaD1, deleteMetaD1 } = loader.load('worker/src/monitor/cache/meta-d1.ts');

  await assert.rejects(readMetaD1(undefined, META_CACHE_KEYS.publicClients, 60_000), /DB binding is required/);
  await assert.rejects(writeMetaD1(undefined, META_CACHE_KEYS.publicClients, [{ uuid: 'a' }], 300), /DB binding is required/);
  await assert.rejects(deleteMetaD1(undefined, [META_CACHE_KEYS.publicClients]), /DB binding is required/);

  const fakeD1 = createFakeD1();

  await writeMetaD1(fakeD1, META_CACHE_KEYS.pingTasks, [{ id: 1 }], 300);
  const loaded = await readMetaD1(fakeD1, META_CACHE_KEYS.pingTasks, 60_000);
  assert.deepEqual(loaded, [{ id: 1 }]);

  // Stale logical age returns null
  assert.equal(await readMetaD1(fakeD1, META_CACHE_KEYS.pingTasks, -1), null);

  // Expired TTL returns null
  const entry = fakeD1.store.get(META_CACHE_KEYS.pingTasks);
  fakeD1.store.set(META_CACHE_KEYS.pingTasks, { ...entry, expires_at: Date.now() - 1 });
  assert.equal(await readMetaD1(fakeD1, META_CACHE_KEYS.pingTasks, 60_000), null);

  await deleteMetaD1(fakeD1, [META_CACHE_KEYS.pingTasks]);
  assert.equal(await readMetaD1(fakeD1, META_CACHE_KEYS.pingTasks, 60_000), null);

  // Only reads use first-unconstrained sessions (writes and deletes stay on primary)
  assert.deepEqual(fakeD1.sessionConstraints, [
    'first-unconstrained',
    'first-unconstrained',
    'first-unconstrained',
    'first-unconstrained',
  ]);
});
