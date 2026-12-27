import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, rpc } from '../../../scripts/test-support/postgres.mjs';
import { createD1Database } from '../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

/**
 * 历史汇总生命周期门禁。
 *
 * 原始 records 在 Supabase（PGlite），6 分钟汇总在 D1 ROLLUP_DB，水位线也存 D1。
 * 这里运行生产的 buildRollup / D1 汇总层：Supabase 侧用真实的
 * cfm_records_range_aggregated_raw RPC，D1 侧用 SQLite 替身。
 * 所有断言都用显式 `now`，不依赖墙钟；PGlite 会话时区固定为 UTC。
 */

const CLIENT = 'lifecycle-node';
const WATERMARK_START = '2026-09-01T00:00:00.000Z';

async function setup() {
  const pg = await createTestDatabase();
  const main = createD1Database();
  const rollup = createD1Database();
  const supabase = {
    getSupabaseRecordsByTimeRangeAggregatedRaw: (_env, client, start, end, bucketSec, limit, sampleSec) =>
      rpc(pg, 'cfm_records_range_aggregated_raw', {
        input_client: client, input_start: start, input_end: end,
        input_bucket_sec: bucketSec, input_limit: limit, input_sample_sec: sampleSec,
      }),
  };
  const loader = createWorkerLoader({
    db: null,
    overrides: { 'worker/src/db/supabase-api/client.ts': supabase },
  });
  const queries = loader.load('worker/src/db/queries.ts');
  const d1 = loader.load('worker/src/db/d1/client.ts');
  const rollupClient = loader.load('worker/src/db/d1/rollup-client.ts');
  const { createSupabaseRawStore } = loader.load('worker/src/db/supabase-api/raw-store.ts');
  const database = { env: {}, d1: main, rollupD1: rollup, raw: createSupabaseRawStore({}) };

  await d1.createD1Client(main, { uuid: CLIENT, name: 'Lifecycle' });
  // 首次运行只会把水位线设为「当前桶的上一个桶」，这里显式铺到测试起点。
  await rollupClient.setRollupWatermark(rollup, 'host', WATERMARK_START, WATERMARK_START);

  return {
    database,
    rollup,
    build: (now) => queries.buildRollup(database, 'host', now, 48),
    insertRecord: (time, cpu) => pg.exec(
      `insert into records (client, time, cpu, ram, disk, swap, net_in, net_out, connections, connections_udp, process_count)
       values ('${CLIENT}', '${time}', ${cpu}, 1000, 2000, 10, 100, 200, 5, 2, 50)`,
    ),
    rows: () => rollup.query('select * from host_rollup where client = ? order by ts', CLIENT),
    close: () => pg.close(),
  };
}

const iso = (seconds) => new Date(seconds * 1000).toISOString();

test('host rollup stores mergeable 6-minute statistics', async () => {
  const env = await setup();
  try {
    await env.insertRecord('2026-09-01T00:00:00Z', 10);
    await env.insertRecord('2026-09-01T00:03:00Z', 20);
    await env.insertRecord('2026-09-01T00:31:00Z', 30);

    const built = await env.build('2026-09-01T01:00:00Z');
    assert.equal(built.family, 'host');
    assert.equal(built.has_more, false);
    assert.equal(built.failed_buckets, 0);

    const rows = env.rows();
    assert.equal(rows.length, 2, 'empty buckets are not written');
    const [first, second] = rows;
    assert.equal(iso(first.ts), '2026-09-01T00:00:00.000Z');
    assert.equal(first.samples, 2);
    assert.equal(first.cpu, 15, 'bucket stores the mean so buckets can be re-weighted by samples');
    assert.equal(first.cpu_max, 20);
    assert.equal(first.mem_used, 1000);
    assert.equal(iso(second.ts), '2026-09-01T00:30:00.000Z');
    assert.equal(second.samples, 1);
    assert.equal(second.cpu_max, 30);

    // 再次运行不会重复写入，也不改变已有统计。
    await env.build('2026-09-01T01:30:00Z');
    assert.equal(env.rows().length, 2);
  } finally {
    await env.close();
  }
});

test('the watermark advances through a cron gap and leaves later arrivals in raw history', async () => {
  const env = await setup();
  try {
    await env.insertRecord('2026-09-01T00:05:00Z', 10);
    await env.insertRecord('2026-09-01T06:05:00Z', 60);

    const first = await env.build('2026-09-01T07:00:00Z');
    assert.equal(first.has_more, true, '7h at 6-minute grain exceeds one 48-bucket batch');
    assert.equal(first.buckets, 48);
    const built = await env.build('2026-09-01T07:00:00Z');
    assert.equal(built.has_more, false);
    assert.equal(first.buckets + built.buckets, 70, 'all closed buckets since the watermark are processed');
    assert.deepEqual(env.rows().map(row => iso(row.ts)), ['2026-09-01T00:00:00.000Z', '2026-09-01T06:00:00.000Z']);

    // 迟到样本落在已经越过的空档桶里。
    await env.insertRecord('2026-09-01T03:05:00Z', 30);
    const late = await env.build('2026-09-01T07:30:00Z');
    assert.equal(late.failed_buckets, 0);
    assert.equal(
      env.rows().filter(row => iso(row.ts) === '2026-09-01T03:00:00.000Z').length,
      0,
      'completed buckets are not revisited',
    );
  } finally {
    await env.close();
  }
});

test('late samples cannot change a completed host bucket', async () => {
  const env = await setup();
  try {
    await env.insertRecord('2026-09-01T00:05:00Z', 10);
    await env.build('2026-09-01T01:00:00Z');

    await env.insertRecord('2026-09-01T00:04:00Z', 30);
    const built = await env.build('2026-09-01T01:30:00Z');
    assert.equal(built.failed_buckets, 0);

    assert.deepEqual(
      env.rows().map(({ samples, cpu, cpu_max }) => ({ samples, cpu, cpu_max })),
      [{ samples: 1, cpu: 10, cpu_max: 10 }],
    );
  } finally {
    await env.close();
  }
});
