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

  const d1 = {
    prepare: makePrepare(primaryQueries),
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

  return { d1, sessionCalls, primaryQueries, sessionQueries };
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
  assert.equal(primaryQueries.filter((sql) => sql.startsWith('CREATE TABLE')).length, 3);
  assert.equal(sessionQueries.length, 3);
  assert.ok(sessionQueries[0].includes('FROM host_rollup'));
  assert.ok(sessionQueries[1].includes('FROM ping_rollup'));
  assert.ok(sessionQueries[2].includes('FROM rollup_state'));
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
