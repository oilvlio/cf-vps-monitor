import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, rpc } from '../../../../scripts/test-support/postgres.mjs';

// Relation bytes are diagnostic; capacity protection uses live row counts.
test('storage reports heap allocation and capacity uses live rows', async () => {
  const database = await createTestDatabase();
  try {
    await database.exec(`insert into clients(uuid) values ('synthetic-node')`);
    const before = await rpc(database, 'cfm_history_storage_bytes');
    await database.exec(`
      insert into records(client,time) select 'synthetic-node', now() - n * interval '1 second'
        from generate_series(1,20000) n;
      insert into ping_snapshots(client,time,values_json)
        values ('synthetic-node', now(), '{"7":10}');
      insert into ping_rollup(client,task_id,bucket_start,sample_count,success_count,loss_count,sum_latency,sumsq_latency)
        values ('synthetic-node',7,date_trunc('hour',now()),1,1,0,10,100);
      insert into host_rollup(client,bucket_start,sample_count,first_time,last_time)
        values ('synthetic-node',date_trunc('hour',now()),1,now(),now());
    `);
    const after = await rpc(database, 'cfm_history_storage_bytes');
    assert.ok(after.records > before.records, 'records bytes grow with retained rows');
    assert.equal(after.total,
      after.records + after.ping_snapshots + after.host_rollup + after.ping_rollup,
      'total is the sum of the live history relations');
    assert.equal(Object.hasOwn(after, 'gpu_records'), false);
    assert.equal(Object.hasOwn(after, 'ping_records'), false);
    assert.equal(after.live_rows, 20003);
    assert.equal(after.allocated_bytes, after.total);

    const { evaluateHistoryCapacity } = await import('../../../src/utils/history-capacity.ts');
    const usage = { live_rows: after.live_rows };
    assert.equal(evaluateHistoryCapacity(usage, {
      rowLimit: after.live_rows,
    }).blocked, true, 'byte limit blocks');
    assert.equal(evaluateHistoryCapacity(usage, {
      rowLimit: after.live_rows * 2,
    }).blocked, false);
    assert.equal(evaluateHistoryCapacity({ live_rows: after.live_rows * 0.5 }, {
      rowLimit: after.live_rows, wasBlocked: true,
    }).blocked, false, 'recovery below the 80% low-water mark clears the fuse');
  } finally { await database.close(); }
});
