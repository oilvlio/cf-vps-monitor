import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, applyApplicationMigrations, applyMigration } from '../../../scripts/test-support/postgres.mjs';

test('bootstrap, maintenance and replay protect partitions despite permissive defaults', async () => {
  const database = await createTestDatabase({ migrate: false });
  try {
    await database.exec('alter default privileges in schema public grant all on tables to anon, authenticated');
    await applyApplicationMigrations(database);
    const verify = async () => {
      const { rows } = await database.query(`select c.oid::regclass::text as name, c.relrowsecurity, c.relforcerowsecurity,
        has_table_privilege('anon', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as anon_access,
        has_table_privilege('authenticated', c.oid, 'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER') as auth_access
        from pg_inherits i join pg_class c on c.oid=i.inhrelid
        where i.inhparent in ('public.records'::regclass,'public.ping_snapshots'::regclass,'public.host_rollup'::regclass,'public.ping_rollup'::regclass)`);
      assert.ok(rows.length > 0);
      for (const row of rows) {
        assert.equal(row.anon_access, false, row.name);
        assert.equal(row.auth_access, false, row.name);
        assert.equal(row.relrowsecurity, true, row.name);
        assert.equal(row.relforcerowsecurity, true, row.name);
      }
      return rows;
    };
    await verify();
    await database.query("select public.cfm_partition_maintain(now() + interval '7 days')");
    const initial = await verify();
    await database.exec(`grant all on table ${initial[0].name} to anon; alter table ${initial[0].name} disable row level security`);
    await applyMigration(database, '1_schema');
    await verify();
  } finally { await database.close(); }
});
