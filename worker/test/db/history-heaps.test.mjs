import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, applyMigration, rpc } from '../../../scripts/test-support/postgres.mjs';

// Supabase 只保留 records / ping_snapshots / traffic_*；clients 在 D1，30 分钟聚合在 ROLLUP_DB。

test('schema and function replay retains heap history and traffic_daily', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`insert into traffic_daily(client,day,up,down) values ('heap-replay',current_date,12,34);`);
    await rpc(db, 'cfm_insert_monitor_record', { input_record: { client: 'heap-replay', cpu: 7 } });
    await applyMigration(db, '1_schema');
    await applyMigration(db, '2_functions');
    assert.equal((await db.query('select up from traffic_daily')).rows[0].up, 12);
    assert.equal((await db.query('select cpu from records')).rows[0].cpu, 7);
    assert.deepEqual((await db.query(`select relkind from pg_class where oid in
      ('records'::regclass,'ping_snapshots'::regclass)`)).rows.map(r=>r.relkind), ['r','r']);
    assert.deepEqual((await db.query(`select to_regclass('public.clients') as clients,
      to_regclass('public.host_rollup') as host_rollup, to_regclass('public.ping_rollup') as ping_rollup`)).rows[0],
      { clients: null, host_rollup: null, ping_rollup: null });
  } finally { await db.close(); }
});

test('heap cleanup caps each table and resumes expired rows', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`insert into records(client,time) select 'heap-cleanup',now()-interval '40 days'+n*interval '1 second' from generate_series(1,5001) n;
      insert into ping_snapshots(client,time) values ('heap-cleanup',now()-interval '40 days');`);
    const first = await rpc(db,'cfm_history_prune',{ input_batch: 5000 });
    assert.equal(first.deleted.records,5000);
    assert.equal(first.deleted.ping_snapshots,1);
    assert.equal(first.deleted_rows,5001);
    assert.equal(Object.hasOwn(first,'pending'),false);
    assert.equal((await db.query('select count(*)::int n from ping_snapshots')).rows[0].n,0);
    const second = await rpc(db,'cfm_history_prune',{ input_batch: 5000 });
    assert.equal(second.deleted_rows,1);
    assert.equal(Object.hasOwn(second,'locked'),false);
    assert.equal((await db.query('select count(*)::int n from records')).rows[0].n,0);
  } finally { await db.close(); }
});

test('idle prune issues no DELETE statements and leaves its status unchanged', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`
      insert into records(client,time) values ('idle-cleanup',now());
      insert into ping_snapshots(client,time) values ('idle-cleanup',now());
      insert into settings(key,value) values ('history_last_prune','{"marker":"unchanged"}')
        on conflict(key) do update set value=excluded.value;
      create function public.reject_idle_history_write() returns trigger language plpgsql as $$
      begin raise exception 'unexpected idle history write'; end $$;
      create trigger reject_idle_delete before delete on records
        for each statement execute function public.reject_idle_history_write();
      create trigger reject_idle_delete before delete on ping_snapshots
        for each statement execute function public.reject_idle_history_write();
      create trigger reject_idle_status before insert or update on settings
        for each statement execute function public.reject_idle_history_write();
    `);
    const result = await rpc(db, 'cfm_history_prune');
    assert.deepEqual(result, { deleted_rows: 0, deleted: { records: 0, ping_snapshots: 0 } });
    assert.equal((await db.query("select value from settings where key='history_last_prune'")).rows[0].value,
      '{"marker":"unchanged"}');
  } finally { await db.close(); }
});
