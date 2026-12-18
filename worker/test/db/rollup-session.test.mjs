import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function createTrackingD1({ withSessionEnabled = true } = {}) {
  const sessionCalls = [];
  const primaryQueries = [];
  const sessionQueries = [];

  const makePrepare = (target) => (sql) => {
    const stmt = {
      bind: () => stmt,
      first: async () => null,
      all: async () => {
        target.push(sql);
        return { results: [], success: true, meta: { changes: 0 } };
      },
      run: async () => {
        target.push(sql);
        return { results: [], success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  };

  const batchCalls = [];
  const d1 = {
    prepare: makePrepare(primaryQueries),
    batch: async (statements) => {
      batchCalls.push(statements.length);
      return Promise.all(statements.map((stmt) => stmt.run()));
    },
  };

  if (withSessionEnabled) {
    d1.withSession = (constraintOrBookmark) => {
      sessionCalls.push(constraintOrBookmark);
      return {
        prepare: makePrepare(sessionQueries),
        getBookmark: () => null,
      };
    };
  }

  return { d1, sessionCalls, primaryQueries, sessionQueries, batchCalls };
}

test('rollup read queries use first-unconstrained D1 session while schema init stays on primary', async () => {
  const { d1, sessionCalls, primaryQueries, sessionQueries } = createTrackingD1();
  const rollupClient = createWorkerLoader({ db: null }).load('worker/src/db/d1/rollup-client.ts');

  await rollupClient.queryHostRollupAggregated(
    d1,
    'node-1',
    '2026-09-01T00:00:00.000Z',
    '2026-09-02T00:00:00.000Z',
    1800,
    100,
  );
  await rollupClient.queryPingRollupRangeWithStats(
    d1,
    'node-1',
    [1, 2],
    '2026-09-01T00:00:00.000Z',
    '2026-09-02T00:00:00.000Z',
    1800,
    100,
  );
  await rollupClient.getRollupD1Watermarks(d1, Date.parse('2026-09-02T00:00:00.000Z'));

  assert.deepEqual(sessionCalls, [
    'first-unconstrained',
    'first-unconstrained',
    'first-unconstrained',
  ]);
  assert.equal(primaryQueries.filter((sql) => sql.startsWith('CREATE TABLE')).length, 0);
  assert.equal(sessionQueries.length, 4);
  assert.ok(sessionQueries[0].includes('FROM sqlite_master'));
  assert.ok(sessionQueries[1].includes('FROM host_rollup'));
  assert.ok(sessionQueries[2].includes('FROM ping_rollup'));
  assert.ok(sessionQueries[3].includes('FROM rollup_state'));
});

test('rollup write paths and build watermark read stay on primary binding', async () => {
  const { d1, sessionCalls } = createTrackingD1();
  const rollupClient = createWorkerLoader({ db: null }).load('worker/src/db/d1/rollup-client.ts');

  await rollupClient.getRollupWatermark(d1, 'host');
  await rollupClient.setRollupWatermark(d1, 'host', '2026-09-01T00:00:00.000Z', '2026-09-01T00:05:00.000Z');
  await rollupClient.upsertHostRollupBuckets(d1, 'node-1', []);
  await rollupClient.upsertPingRollupBuckets(d1, 'node-1', {});
  await rollupClient.pruneRollupD1(d1, '2026-09-02T00:00:00.000Z', 750);
  await rollupClient.deleteRollupForClients(d1, ['node-1']);
  await rollupClient.deleteRollupForPingTask(d1, 1);

  assert.deepEqual(sessionCalls, []);
});

test('rollup read queries fall back to primary when withSession is unavailable', async () => {
  const { d1, primaryQueries } = createTrackingD1({ withSessionEnabled: false });
  const rollupClient = createWorkerLoader({ db: null }).load('worker/src/db/d1/rollup-client.ts');

  const watermarks = await rollupClient.getRollupD1Watermarks(d1, Date.parse('2026-09-02T00:00:00.000Z'));

  assert.equal(watermarks.host.watermark, null);
  assert.equal(watermarks.ping.watermark, null);
  assert.ok(primaryQueries.some((sql) => sql.includes('FROM rollup_state')));
});

test('rollup read queries initialize schema and retry once on no such table error', async () => {
  let schemaReady = false;
  const primaryQueries = [];
  const sessionQueries = [];

  const makePrepare = (target, isSession) => (sql) => {
    const stmt = {
      bind: () => stmt,
      first: async () => {
        if (!schemaReady && sql.includes('FROM rollup_state')) {
          throw new Error('D1_ERROR: no such table: rollup_state');
        }
        target.push(sql);
        return null;
      },
      all: async () => {
        if (isSession && !schemaReady && /FROM (host_rollup|ping_rollup|rollup_state)/.test(sql)) {
          throw new Error('D1_ERROR: no such table');
        }
        target.push(sql);
        return { results: [], success: true, meta: { changes: 0 } };
      },
      run: async () => {
        if (sql.startsWith('CREATE TABLE')) schemaReady = true;
        target.push(sql);
        return { results: [], success: true, meta: { changes: 0 } };
      },
    };
    return stmt;
  };

  const d1 = {
    prepare: makePrepare(primaryQueries, false),
    withSession: () => ({
      prepare: makePrepare(sessionQueries, true),
      getBookmark: () => null,
    }),
  };

  const rollupClient = createWorkerLoader({ db: null }).load('worker/src/db/d1/rollup-client.ts');
  const hostRows = await rollupClient.queryHostRollupAggregated(
    d1,
    'node-1',
    '2026-09-01T00:00:00.000Z',
    '2026-09-02T00:00:00.000Z',
    1800,
    100,
  );
  const pingResult = await rollupClient.queryPingRollupRangeWithStats(
    d1,
    'node-1',
    [1],
    '2026-09-01T00:00:00.000Z',
    '2026-09-02T00:00:00.000Z',
    1800,
    100,
  );
  const watermarks = await rollupClient.getRollupD1Watermarks(d1, Date.parse('2026-09-02T00:00:00.000Z'));

  assert.deepEqual(hostRows, []);
  assert.deepEqual(JSON.parse(JSON.stringify(pingResult)), { series: {}, stats: {} });
  assert.equal(watermarks.host.watermark, null);
  assert.equal(watermarks.ping.watermark, null);
  assert.equal(primaryQueries.filter((sql) => sql.startsWith('CREATE TABLE')).length, 3);
  assert.equal(sessionQueries.length, 4);
  assert.ok(sessionQueries[0].includes('FROM sqlite_master'));
});

test('rollup upserts execute via chunked d1.batch instead of per-row run()', async () => {
  const { d1, batchCalls } = createTrackingD1();
  const rollupClient = createWorkerLoader({ db: null }).load('worker/src/db/d1/rollup-client.ts');

  const hostBuckets = Array.from({ length: 120 }, (_, i) => ({
    ts: 1700000000 + i * 360,
    samples: 1,
    minutes: 6,
    cpu: 10,
    cpu_max: 20,
    mem_used: 100,
    disk_used: null,
    net_rx: 1,
    net_tx: 2,
    net_rx_max: 3,
    net_tx_max: 4,
    swap_used: 0,
    tcp: 10,
    udp: 1,
    procs: 50,
  }));
  const hostCount = await rollupClient.upsertHostRollupBuckets(d1, 'node-1', hostBuckets);
  const pingCount = await rollupClient.upsertPingRollupBuckets(d1, 'node-1', {
    1: [
      { client: 'node-1', task_id: 1, time: '2026-09-01T00:00:00.000Z', value: 12, sample_count: 1, success_count: 1, loss_count: 0, min_latency: 12, max_latency: 12 },
      { client: 'node-1', task_id: 1, time: '2026-09-01T00:06:00.000Z', value: 15, sample_count: 1, success_count: 1, loss_count: 0, min_latency: 15, max_latency: 15 },
    ],
  });

  assert.equal(hostCount, 120);
  assert.equal(pingCount, 2);
  assert.deepEqual(batchCalls, [100, 20, 2]);
});
