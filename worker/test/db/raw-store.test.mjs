import assert from 'node:assert/strict';
import test from 'node:test';
import { createD1Database } from '../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('resolveRawBackend and getDatabase pick the RawStore implementation once', () => {
  const main = createD1Database();
  const rollup = createD1Database();
  const rawDb = createD1Database();
  const hyperdrive = { connectionString: 'postgres://synthetic.local/db' };
  const loader = createWorkerLoader({ db: null });
  const provider = loader.load('worker/src/db/provider.ts');
  const rawStoreMod = loader.load('worker/src/db/raw-store.ts');

  try {
    assert.equal(rawStoreMod.resolveRawBackend({ RAW_DB: rawDb, HYPERDRIVE: hyperdrive }), 'd1');
    assert.equal(rawStoreMod.resolveRawBackend({ RAW_STORAGE_BACKEND: 'supabase', RAW_DB: rawDb, HYPERDRIVE: hyperdrive }), 'supabase');
    assert.equal(rawStoreMod.resolveRawBackend({ RAW_STORAGE_BACKEND: 'd1', RAW_DB: rawDb }), 'd1');
    assert.equal(rawStoreMod.resolveRawBackend({ HYPERDRIVE: hyperdrive }), 'supabase');

    const d1App = provider.getDatabase({ DB: main, ROLLUP_DB: rollup, RAW_DB: rawDb, RAW_STORAGE_BACKEND: 'd1' });
    assert.equal(d1App.raw.backend, 'd1');

    const sbApp = provider.getDatabase({ DB: main, ROLLUP_DB: rollup, RAW_DB: rawDb, HYPERDRIVE: hyperdrive, RAW_STORAGE_BACKEND: 'supabase' });
    assert.equal(sbApp.raw.backend, 'supabase');
  } finally {
    main.close();
    rollup.close();
    rawDb.close();
  }
});

test('D1RawStore supports write, query, cleanup, and status through the shared interface', async () => {
  const rawDb = createD1Database();
  const loader = createWorkerLoader({ db: null });
  const { createD1RawStore } = loader.load('worker/src/db/d1/raw-store.ts');
  const store = createD1RawStore(rawDb);

  try {
    const nowMs = Date.now();
    const recordTime = new Date(nowMs - 60_000).toISOString();
    const startIso = new Date(nowMs - 3_600_000).toISOString();
    const endIso = new Date(nowMs + 60_000).toISOString();

    const written = await store.persistClientReportsBatch([
      {
        client: 'node-1',
        record: {
          client: 'node-1',
          time: recordTime,
          cpu: 25,
          gpu: null,
          ram: 1024,
          ram_total: 4096,
          swap: 0,
          swap_total: 0,
          load: 0.5,
          load5: null,
          load15: null,
          temp: null,
          disk: 2048,
          disk_total: 8192,
          net_in: 100,
          net_out: 200,
          net_total_up: 1000,
          net_total_down: 2000,
          process_count: 42,
          connections: 10,
          connections_udp: 2,
          uptime: 3600,
        },
        pingRounds: [{ time: recordTime, results: [{ taskId: 1, value: 18 }] }],
      },
    ], { recordHours: 168, pingHours: 168 });

    assert.equal(written.length, 1);
    assert.equal(written[0].ok, true);
    assert.equal(written[0].record_persisted, true);
    assert.equal(written[0].ping_rounds, 1);

    await store.syncRetentionSettings({ record_preserve_time: '168' });

    const latest = await store.getLatestRecordsForClients(['node-1']);
    assert.equal(latest['node-1'].cpu, 25);

    const agg = await store.getRecordsByTimeRangeAggregated('node-1', startIso, endIso, 60, 100, 60);
    assert.equal(agg.length, 1);
    assert.equal(agg[0].cpu, 25);

    const aggBatch = await store.getRecordsBatchAggregated(['node-1'], startIso, endIso, 60, 100, 60);
    assert.equal(aggBatch.get('node-1')?.length, 1);

    const pings = await store.getPingRecordsForTasksRange('node-1', [1], startIso, endIso, 100);
    assert.equal(pings['1'].length, 1);
    assert.equal(pings['1'][0].value, 18);

    const pingBucketed = await store.getPingRecordsForTasksRangeBucketed('node-1', [1], startIso, endIso, 60, 100);
    assert.equal(pingBucketed['1'].length, 1);

    const pingBatch = await store.getPingRecordsBatchBucketed(['node-1'], [1], startIso, endIso, 60, 100);
    assert.equal(pingBatch.get('node-1')?.['1'].length, 1);

    const pingStats = await store.getPingStatsForTasksRange('node-1', [1], startIso, endIso);
    assert.equal(pingStats['1'].samples, 1);
    assert.equal(pingStats['1'].success_count, 1);

    const status = await store.getMaintenanceStatus({ recordHours: 168, pingHours: 168, rollupHours: 750 });
    assert.ok(status.retention.records);
    assert.ok(status.retention.ping_snapshots);

    const maint = await store.maintainHistory(new Date(nowMs).toISOString(), { recordHours: 168, pingHours: 168 });
    assert.equal(maint.deleted_rows, 0);

    await store.deleteClients(['node-1']);
    const afterDelete = await store.getLatestRecordsForClients(['node-1']);
    assert.equal(afterDelete['node-1'], undefined);
  } finally {
    rawDb.close();
  }
});

test('SupabaseRawStore delegates write, query, cleanup, and status to supabase-api/client', async () => {
  const calls = [];
  const mockSupabase = {
    isSupabaseApiConfigured: () => true,
    persistSupabaseClientReportsBatch: async (_env, inputs) => {
      calls.push(['persist', inputs.length]);
      return inputs.map(i => ({ client: i.client, ok: true, record_persisted: true, ping_rounds: 0, traffic: null }));
    },
    setSupabaseSettings: async (_env, settings) => {
      calls.push(['settings', Object.keys(settings)]);
    },
    getSupabaseRecordsByTimeRangeAggregatedRaw: async (_env, client) => {
      calls.push(['records', client]);
      return [{ ts: 1, samples: 1, minutes: 1, cpu: 10, cpu_max: 10, mem_used: 1, disk_used: null, net_rx: 0, net_tx: 0, net_rx_max: 0, net_tx_max: 0, swap_used: 0, tcp: 0, udp: 0, procs: 0 }];
    },
    getSupabasePingRecordsForTasksRange: async (_env, client) => {
      calls.push(['ping', client]);
      return { '1': [] };
    },
    getSupabasePingRecordsForTasksRangeBucketed: async (_env, client) => {
      calls.push(['pingBucketed', client]);
      return { '1': [{ client, task_id: 1, time: '2026-01-01T00:00:00.000Z', value: 12 }] };
    },
    getSupabasePingStatsForTasksRange: async (_env, client) => {
      calls.push(['pingStats', client]);
      return { '1': { samples: 1, success_count: 1, loss_count: 0 } };
    },
    deleteSupabaseClients: async (_env, uuids) => {
      calls.push(['delete', uuids.length]);
      return { removed: uuids.length };
    },
    maintainSupabaseHistory: async (_env, now) => {
      calls.push(['maintain', now]);
      return { deleted_rows: 3, deleted: { records: 3 } };
    },
    getSupabaseHistoryMaintenanceStatus: async () => {
      calls.push(['status']);
      return { checked_at: '2026-01-01T00:00:00.000Z', retention: {}, last_prune: null };
    },
  };

  const loader = createWorkerLoader({
    db: null,
    overrides: { 'worker/src/db/supabase-api/client.ts': mockSupabase },
  });
  const { createSupabaseRawStore } = loader.load('worker/src/db/supabase-api/raw-store.ts');
  const store = createSupabaseRawStore({ HYPERDRIVE: {} });

  assert.equal(store.backend, 'supabase');
  await store.persistClientReportsBatch([{ client: 'n1' }]);
  await store.syncRetentionSettings({ record_preserve_time: '72' });
  assert.equal(await store.getLatestRecordsForClients(['n1']), null);
  assert.equal((await store.getRecordsBatchAggregated(['n1', 'n2'], 'a', 'b', 60)).size, 2);
  await store.getPingRecordsForTasksRange('n1', [1], undefined, undefined, 10);
  assert.equal((await store.getPingRecordsBatchBucketed(['n1'], [1], 'a', 'b', 60, 10)).size, 1);
  await store.getPingStatsForTasksRange('n1', [1], undefined, undefined);
  await store.deleteClients(['n1']);
  const maint = await store.maintainHistory('2026-01-01T00:00:00.000Z');
  assert.equal(maint.deleted_rows, 3);
  await store.getMaintenanceStatus();

  assert.deepEqual(calls.map(c => c[0]), [
    'persist',
    'settings',
    'records',
    'records',
    'ping',
    'pingBucketed',
    'pingStats',
    'delete',
    'maintain',
    'status',
  ]);
});

// 以下用例走 getDatabase + queries 层，两个后端同时绑定。
function boundDatabases(backend, { hyperdriveSession, supabase = {} } = {}) {
  const calls = [];
  const loader = createWorkerLoader({
    db: null,
    overrides: {
      'worker/src/db/supabase-api/client.ts': {
        isSupabaseApiConfigured: env => Boolean(env.HYPERDRIVE),
        deleteSupabaseClients: async (_env, uuids, session) => {
          calls.push(['delete', session]);
          return { removed: uuids.length };
        },
        persistSupabaseClientReportsBatch: async (_env, inputs) => {
          calls.push(['persist']);
          return inputs.map(i => ({ client: i.client, ok: true, record_persisted: true, ping_rounds: 0, traffic: null }));
        },
        getSupabaseHistoryMaintenanceStatus: async () => {
          calls.push(['status']);
          return { checked_at: '2026-01-01T00:00:00.000Z', retention: {}, last_prune: null };
        },
        ...supabase,
      },
    },
  });
  const [main, rollup, rawDb] = [createD1Database(), createD1Database(), createD1Database()];
  const env = { DB: main, ROLLUP_DB: rollup, RAW_DB: rawDb, HYPERDRIVE: {}, RAW_STORAGE_BACKEND: backend };
  const { getDatabase } = loader.load('worker/src/db/provider.ts');
  return {
    env,
    main,
    calls,
    getDatabase,
    queries: loader.load('worker/src/db/queries.ts'),
    database: getDatabase(env, { hyperdriveSession }),
    seedD1: () => loader.load('worker/src/db/d1/raw-store.ts').createD1RawStore(rawDb).persistClientReportsBatch([
      { client: 'node-1', record: { client: 'node-1', time: new Date(Date.now() - 60_000).toISOString(), cpu: 1 } },
    ]),
    d1Rows: () => loader.load('worker/src/db/d1/raw-store.ts').createD1RawStore(rawDb).getLatestRecordsForClients(['node-1']),
    close: () => { main.close(); rollup.close(); rawDb.close(); },
  };
}

for (const backend of ['d1', 'supabase']) {
  test(`deleteClients clears both bound raw backends when ${backend} is active`, async t => {
    const session = { query: async () => ({}) };
    const ctx = boundDatabases(backend, { hyperdriveSession: session });
    t.after(ctx.close);
    await ctx.seedD1();
    assert.ok((await ctx.d1Rows())['node-1']);

    await ctx.queries.deleteClients(ctx.database, ['node-1']);

    assert.equal((await ctx.d1Rows())['node-1'], undefined);
    assert.equal(ctx.calls.length, 1);
    assert.equal(ctx.calls[0][0], 'delete');
    assert.equal(ctx.calls[0][1], session, 'request session reaches the Supabase store');
  });
}

test('a failing raw backend does not block cleanup of the other one', async t => {
  const ctx = boundDatabases('supabase', {
    supabase: { deleteSupabaseClients: async () => { throw new Error('synthetic outage'); } },
  });
  t.after(ctx.close);
  t.mock.method(console, 'warn', () => {});
  await ctx.seedD1();
  await ctx.queries.deleteClients(ctx.database, ['node-1']);
  assert.equal((await ctx.d1Rows())['node-1'], undefined);
});

test('deleteClients skips Supabase when HYPERDRIVE is not bound', async t => {
  const ctx = boundDatabases('d1');
  t.after(ctx.close);
  const database = ctx.getDatabase({ ...ctx.env, HYPERDRIVE: undefined });
  await ctx.queries.deleteClients(database, ['node-1']);
  assert.deepEqual(ctx.calls, []);
});

test('Supabase write and status paths do not depend on main D1 settings', async t => {
  const ctx = boundDatabases('supabase');
  t.after(ctx.close);
  let settingsReads = 0;
  const guard = session => ({
    ...session,
    prepare(sql) {
      if (/SELECT key, value FROM settings/.test(sql)) {
        settingsReads += 1;
        throw new Error('synthetic settings outage');
      }
      return session.prepare(sql);
    },
  });
  const failing = {
    ...ctx.main,
    prepare: guard(ctx.main).prepare,
    ...(ctx.main.withSession ? { withSession: mode => guard(ctx.main.withSession(mode)) } : {}),
  };
  const database = ctx.getDatabase({ ...ctx.env, DB: failing });

  await ctx.queries.persistClientReportsBatch(database, [{ client: 'node-1', pingRounds: [] }]);
  await ctx.queries.getHistoryMaintenanceStatus(database);

  assert.equal(settingsReads, 0);
  assert.deepEqual(ctx.calls.map(c => c[0]), ['persist', 'status']);
});
