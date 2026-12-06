import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createTestDatabase, rpc } from '../../../scripts/test-support/postgres.mjs';
import { createRealPostgresDatabase, hasRealPostgres } from '../../../scripts/test-support/real-postgres.mjs';

test('host aggregate delegates only windows covered by raw retention', async () => {
  const db = await createTestDatabase();
  try {
    await db.exec(`update settings set value='48' where key='record_preserve_time';
      insert into clients(uuid) values ('raw-window');
      insert into records(client,time,cpu,ram,disk) values
        ('raw-window',now()-interval '2 hours',10,100,null),
        ('raw-window',now()-interval '1 hour',30,300,200);`);
    const end = new Date().toISOString();
    const start = new Date(Date.now() - 24 * 3600000).toISOString();
    await db.query('insert into records(client,time,cpu) values ($1,$2,5)', ['raw-window', new Date(Date.parse(start) + 120_000).toISOString()]);
    const args = { input_client: 'raw-window', input_start: start, input_end: end,
      input_bucket_sec: 3600, input_limit: 20, input_sample_sec: 120 };
    const expected = await rpc(db, 'cfm_records_range_aggregated_raw', args);
    assert.ok(expected.length > 0);
    assert.deepEqual(await rpc(db, 'cfm_records_range_aggregated', args), expected);
    // A throwing delegate proves the fast path is taken, rather than merely
    // producing the same output through the UNION plan.
    await db.exec(`create or replace function public.cfm_records_range_aggregated_raw(
      input_client text,input_start text,input_end text,input_bucket_sec integer default 60,
      input_limit integer default 2000,input_sample_sec integer default 60)
      returns jsonb language plpgsql stable as $$ begin raise exception 'raw delegate reached'; end $$;`);
    await assert.rejects(rpc(db, 'cfm_records_range_aggregated', args), /raw delegate reached/);
    assert.ok(Array.isArray(await rpc(db, 'cfm_records_range_aggregated', {
      ...args, input_start: new Date(Date.now() - 72 * 3600000).toISOString(),
    })));
  } finally { await db.close(); }
});

for (const engine of ['PGlite', 'Postgres']) {
  test(`${engine}: extending host raw retention keeps older rollup history visible`, { skip: engine === 'Postgres' && !hasRealPostgres() }, async t => {
    const db = engine === 'Postgres' ? await createRealPostgresDatabase() : await createTestDatabase();
    if (engine === 'Postgres') db.exec = sql => db.query(sql);
    t.after(() => db.close());
    const old = Math.floor((Date.now() - 20 * 86400_000) / 1800_000) * 1800_000;
    await db.exec("insert into clients(uuid) values ('extended-window'); update settings set value='48' where key='record_preserve_time'");
    await db.query("insert into records(client,time,cpu) values ('extended-window',$1,10),('extended-window',now()-interval '1 hour',30)", [new Date(old + 60_000).toISOString()]);
    await db.query("select cfm_internal.rollup_range('host',$1::timestamptz,$2::timestamptz)", [new Date(old).toISOString(), new Date(old + 1800_000).toISOString()]);
    await db.exec("delete from records where time < now()-interval '48 hours'; update settings set value='720' where key='record_preserve_time'");
    const args = { input_client: 'extended-window', input_start: new Date(old).toISOString(), input_end: new Date().toISOString(), input_bucket_sec: 1800, input_limit: 2000, input_sample_sec: 120 };
    const raw = await rpc(db, 'cfm_records_range_aggregated_raw', args);
    const mixed = await rpc(db, 'cfm_records_range_aggregated', args);
    assert.equal(raw.length, 1);
    assert.equal(mixed.length, 2);
    assert.deepEqual(mixed.map(row => row.cpu), [10, 30]);
    assert.equal(mixed.reduce((sum, row) => sum + row.samples, 0), 2);
    const points = await rpc(db, 'cfm_records_range_bucketed', {
      input_client: args.input_client, input_start: args.input_start, input_end: args.input_end,
      input_bucket_sec: args.input_bucket_sec, input_limit: args.input_limit,
    });
    assert.deepEqual(points.map(row => row.cpu), [10, 30], '/records/load also preserves retained rollups');
  });
}

test('deployment settings opt in idempotently without shortening longer rollup retention', async () => {
  const db = await createTestDatabase();
  try {
    const sql = await readFile(new URL('../../../scripts/host-raw-window-settings.sql', import.meta.url), 'utf8');
    await db.exec(`update settings set value='360' where key='record_preserve_time';
      update settings set value='720' where key='rollup_preserve_time';`);
    await db.exec(sql);
    await db.exec(sql);
    assert.deepEqual((await db.query(`select key,value from settings
      where key in ('record_preserve_time','ping_record_preserve_time','rollup_preserve_time') order by key`)).rows,
    [{ key: 'ping_record_preserve_time', value: '168' },
      { key: 'record_preserve_time', value: '720' }, { key: 'rollup_preserve_time', value: '744' }]);
    await db.exec("update settings set value='2160' where key='rollup_preserve_time'");
    await db.exec(sql);
    assert.equal((await db.query("select value from settings where key='rollup_preserve_time'")).rows[0].value, '2160');
  } finally { await db.close(); }
});
