import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, applyMigration, rpc } from '../../../scripts/test-support/postgres.mjs';

test('partitioned upgrade resets only history once; heap replay retains new history', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`insert into clients(uuid) values ('heap-upgrade');
      insert into traffic_daily(client,day,up,down) values ('heap-upgrade',current_date,12,34);
      insert into cfm_internal.rollup_state(family,watermark) values ('host',now());
      drop table records;
      create table records(client text not null,time timestamptz not null,primary key(client,time)) partition by range(time);
      create table records_old partition of records for values from (minvalue) to (maxvalue);
      insert into records values ('heap-upgrade',now());`);
    await applyMigration(db, '1_schema');
    await applyMigration(db, '2_functions');
    assert.equal((await db.query('select count(*)::int n from records')).rows[0].n, 0);
    assert.equal((await db.query('select count(*)::int n from cfm_internal.rollup_state')).rows[0].n, 0);
    assert.equal((await db.query('select count(*)::int n from clients')).rows[0].n, 1);
    assert.equal((await db.query('select up from traffic_daily')).rows[0].up, 12);
    await rpc(db, 'cfm_insert_monitor_record', { input_record: { client: 'heap-upgrade', cpu: 7 } });
    await applyMigration(db, '1_schema');
    await applyMigration(db, '2_functions');
    assert.equal((await db.query('select cpu from records')).rows[0].cpu, 7);
    assert.deepEqual((await db.query(`select relkind from pg_class where oid in
      ('records'::regclass,'ping_snapshots'::regclass,'host_rollup'::regclass,'ping_rollup'::regclass)`)).rows.map(r=>r.relkind), ['r','r','r','r']);
  } finally { await db.close(); }
});

test('heap cleanup caps each table and resumes expired rows without watermark protection', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`insert into clients(uuid) values ('heap-cleanup');
      insert into cfm_internal.rollup_state(family,watermark) values ('host',now());
      insert into records(client,time) select 'heap-cleanup',now()-interval '40 days'+n*interval '1 second' from generate_series(1,5001) n;
      insert into ping_snapshots(client,time) values ('heap-cleanup',now()-interval '40 days');`);
    const first = await rpc(db,'cfm_history_prune');
    assert.equal(first.deleted_rows,5001);
    assert.equal(Object.hasOwn(first,'pending'),false);
    assert.equal((await db.query('select count(*)::int n from ping_snapshots')).rows[0].n,0);
    const second = await rpc(db,'cfm_history_prune');
    assert.equal(second.deleted_rows,1);
    assert.equal(Object.hasOwn(second,'locked'),false);
  } finally { await db.close(); }
});

test('idle prune issues no DELETE statements and leaves its status unchanged', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`
      insert into clients(uuid) values ('idle-cleanup');
      insert into records(client,time) values ('idle-cleanup',now());
      insert into ping_snapshots(client,time) values ('idle-cleanup',now());
      insert into cfm_internal.rollup_state(family,watermark) values ('host',now()),('ping',now());
      insert into settings(key,value) values ('history_last_prune','{"marker":"unchanged"}')
        on conflict(key) do update set value=excluded.value;
      create function public.reject_idle_history_write() returns trigger language plpgsql as $$
      begin raise exception 'unexpected idle history write'; end $$;
      create trigger reject_idle_delete before delete on records
        for each statement execute function public.reject_idle_history_write();
      create trigger reject_idle_delete before delete on ping_snapshots
        for each statement execute function public.reject_idle_history_write();
      create trigger reject_idle_delete before delete on host_rollup
        for each statement execute function public.reject_idle_history_write();
      create trigger reject_idle_delete before delete on ping_rollup
        for each statement execute function public.reject_idle_history_write();
      create trigger reject_idle_status before insert or update on settings
        for each statement execute function public.reject_idle_history_write();
    `);
    const result = await rpc(db, 'cfm_history_prune');
    assert.deepEqual(result, { deleted_rows: 0, deleted: {
      records: 0, ping_snapshots: 0, host_rollup: 0, ping_rollup: 0,
    } });
    assert.equal((await db.query("select value from settings where key='history_last_prune'")).rows[0].value,
      '{"marker":"unchanged"}');
  } finally { await db.close(); }
});
