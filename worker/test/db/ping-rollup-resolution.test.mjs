import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase as createEmbeddedDatabase, rpc, applyMigration } from '../../../scripts/test-support/postgres.mjs';
import { createRealPostgresDatabase, hasRealPostgres } from '../../../scripts/test-support/real-postgres.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

async function createTestDatabase() {
  if (!hasRealPostgres()) return createEmbeddedDatabase();
  const db = await createRealPostgresDatabase();
  return { query: (...args) => db.client.query(...args), exec: sql => db.client.query(sql), close: () => db.close() };
}

test('resolution planning uses six-minute summaries without a seven-day cutoff', () => {
  const { resolveHistoryWindow } = createWorkerLoader().load('worker/src/utils/history-bucket.ts');
  const { monitorStep } = createWorkerLoader().load('worker/src/monitor/contract.ts');
  const end = Date.parse('2026-12-06T12:00:00Z');
  for (const [hours, source, step] of [[4, 'raw', 60], [24, 'raw', 120], [72, 'rollup', 360], [168, 'rollup', 1080], [360, 'rollup', 1800], [720, 'rollup', 3600]]) {
    const result = resolveHistoryWindow(hours * 3600000, monitorStep(hours, 720), 168, end, end);
    assert.equal(result.plan.source, source);
    assert.equal(result.plan.stepSec, step);
  }
});

test('summary reads fill missing and dirty buckets from raw without double counting', async () => {
  const database = await createTestDatabase();
  try {
    await database.exec(`
      insert into clients(uuid) values ('gap');
      insert into ping_tasks(id,name,target) values(1,'probe','example.com');
      insert into ping_snapshots(client,time,values_json)
      select 'gap','2026-09-01T00:00:00Z'::timestamptz+i*interval '1 minute',jsonb_build_object('1',10+i)
      from generate_series(0,17)i;
      select cfm_internal.rollup_range('ping','2026-09-01T00:00:00Z','2026-09-01T00:18:00Z');
      insert into cfm_internal.rollup_state(family,watermark)values('ping','2026-09-01T03:00:00Z');
      delete from ping_rollup where bucket_start='2026-09-01T00:06:00Z';
      update ping_rollup set sum_latency=99999 where bucket_start='2026-09-01T00:12:00Z';
      insert into cfm_internal.rollup_dirty(family,client,task_id,bucket_start)
      values('ping','gap',1,'2026-09-01T00:12:00Z');
    `);
    const args = { input_client: 'gap', input_task_ids: [1], input_start: '2026-09-01T00:00:00Z', input_end: '2026-09-01T00:18:00Z' };
    const chart = await rpc(database, 'cfm_ping_rollup_range', { ...args, input_step_sec: 360 });
    assert.deepEqual(chart['1'].map(r => r.sample_count), [6, 6, 6]);
    assert.deepEqual(chart['1'].map(r => r.avg_latency), [12.5, 18.5, 24.5]);
    assert.deepEqual(chart['1'].map(r => r.p50_latency), [12.5, 18.5, 24.5]);
    const stats = await rpc(database, 'cfm_ping_stats_from_rollup', args);
    assert.equal(stats['1'].samples, 18);
    assert.equal(stats['1'].avg_latency, 18.5);
    // Removing all raw still leaves the valid completed summary readable.
    await database.exec('delete from ping_snapshots');
    const retained = await rpc(database, 'cfm_ping_rollup_range', { ...args, input_step_sec: 360 });
    assert.equal(retained['1'].length, 1);
    assert.equal(retained['1'][0].sample_count, 6);
  } finally {
    await database.close();
  }
});

test('old half-hour summaries survive partial rebuild and convert only with complete raw coverage', async () => {
  const database = await createTestDatabase();
  try {
    await database.exec(`
      insert into clients(uuid)values('legacy');
      insert into ping_tasks(id,name,target)values(1,'probe','example.com');
      insert into ping_rollup(client,task_id,bucket_start,bucket_sec,sample_count,success_count,loss_count,sum_latency,sumsq_latency)
      values('legacy',1,'2026-09-01T00:00:00Z',1800,30,30,0,300,3000);
      insert into ping_snapshots(client,time,values_json)
      select 'legacy','2026-09-01T00:15:00Z'::timestamptz+i*interval '1 minute','{"1":10}'::jsonb from generate_series(0,14)i;
      select cfm_internal.rollup_range('ping','2026-09-01T00:00:00Z','2026-09-01T00:30:00Z');
    `);
    assert.deepEqual((await database.query('select bucket_sec,sample_count from ping_rollup')).rows, [{ bucket_sec: 1800, sample_count: 30 }]);
    await database.exec(`
      insert into ping_snapshots(client,time,values_json)
      select 'legacy','2026-09-01T00:00:00Z'::timestamptz+i*interval '1 minute','{"1":10}'::jsonb from generate_series(0,14)i;
      select cfm_internal.rollup_range('ping','2026-09-01T00:00:00Z','2026-09-01T00:30:00Z');
    `);
    assert.equal((await database.query('select count(*)::int n from ping_rollup where bucket_sec=360')).rows[0].n, 5);
    assert.equal((await database.query('select sum(sample_count)::int n from ping_rollup')).rows[0].n, 30);
  } finally {
    await database.close();
  }
});

test('upgrade tags old summaries, resets only Ping state and preserves history on replay', async () => {
  const database = await createTestDatabase();
  try {
    await database.exec(`
      alter table ping_rollup drop column bucket_sec;
      insert into clients(uuid)values('upgrade');
      insert into ping_rollup(client,task_id,bucket_start,sample_count,success_count,loss_count,sum_latency,sumsq_latency)
      values('upgrade',1,'2026-09-01T00:00:00Z',15,15,0,150,1500);
      insert into cfm_internal.rollup_state(family,watermark)values('ping','2026-09-01T03:00:00Z'),('host','2026-09-01T03:00:00Z');
    `);
    await applyMigration(database, '1_schema');
    assert.deepEqual((await database.query('select bucket_sec,sample_count from ping_rollup')).rows, [{ bucket_sec: 1800, sample_count: 15 }]);
    assert.deepEqual((await database.query('select family from cfm_internal.rollup_state')).rows, [{ family: 'host' }]);
    const marker = (await database.query("select value from settings where key='ping_rollup_legacy_until'")).rows[0].value;
    assert.equal(Date.parse(marker), Date.parse('2026-09-01T00:30:00Z'));
    await applyMigration(database, '1_schema');
    assert.equal((await database.query('select count(*)::int n from ping_rollup')).rows[0].n, 1);
  } finally {
    await database.close();
  }
});
