import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { BUNDLED_SUPABASE_MIGRATIONS } from '../../../src/generated/supabase-migrations.ts';
import { applyApplicationMigrations, applyMigration, createTestDatabase, rpc } from '../../../../scripts/test-support/postgres.mjs';

const migration = await readFile(new URL('../../../../supabase/migrations/2_functions.sql', import.meta.url), 'utf8');
const generated = BUNDLED_SUPABASE_MIGRATIONS.find(({ version }) => version === '2_functions')?.sql;
assert.ok(generated);

for (const source of [migration, generated]) {
  assert.match(source, /last_notified\s*=\s*case\s+when\s+excluded\.enable\s*=\s*0\s+then\s+null/i);
  assert.match(source, /set\s+last_notified\s*=\s*nullif\(input_time,\s*''\)::timestamptz/i);
  // 0.0.1 终态迁移不保留历史兼容 DROP 语句。
  assert.equal([...source.matchAll(/drop\s+(?:function|table|index)\s+if\s+exists/gi)].length, 0,
    'clean v0.0.1 migrations must not contain drop ... if exists');
  assert.match(source, /where n\.nspname = 'public' and p\.prokind = 'f'[\s\S]*?revoke all on function %s from public, anon, authenticated[\s\S]*?grant execute on function %s to service_role/i);
}

test('offline marker RPC keeps its effective privileges when the migrations are replayed', async () => {
  const database = await createTestDatabase({ migrate: false });
  try {
    for (let install = 0; install < 2; install++) {
      // First install applies the bundle; a repeat install re-runs only the
      // migration whose checksum changed (`/db-init` skips the rest).
      if (install === 0) await applyApplicationMigrations(database);
      else {
        await applyMigration(database, '1_schema');
        await applyMigration(database, '2_functions');
      }
      const { rows: retiredRows } = await database.query(
        "select to_regprocedure('public.cfm_mark_offline_notification_sent(text,text)') as retired_oid",
      );
      assert.equal(retiredRows[0].retired_oid, null, 'retired offline marker RPC must be dropped');

      const { rows } = await database.query(`select
        has_function_privilege('anon', p.oid, 'execute') as anon_execute,
        has_function_privilege('authenticated', p.oid, 'execute') as authenticated_execute,
        has_function_privilege('service_role', p.oid, 'execute') as service_execute,
        exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))
          where grantee = 0 and privilege_type = 'EXECUTE') as public_execute
        from pg_proc p
        where p.oid = to_regprocedure('public.cfm_record_offline_transition(text,text,text,text,text,bigint)')`);
      assert.deepEqual(rows, [{ anon_execute: false,
        authenticated_execute: false, service_execute: true, public_execute: false }]);
    }
    for (const role of ['anon', 'authenticated']) {
      await database.exec(`set role ${role}`);
      try {
        await assert.rejects(rpc(database, 'cfm_record_offline_transition', {
          input_client: 'offline-gate', input_phase: 'offline', input_time: '',
        }), { code: '42501' });
      } finally { await database.exec('reset role'); }
    }

    await database.exec(`set role service_role;
      insert into clients(uuid, name) values ('offline-gate', 'Synthetic offline node');
      insert into offline_notifications(client, enable, last_notified, offline_since)
        values ('offline-gate', 1, '2026-09-09T00:00:00Z', '2026-09-08T23:54:00Z');`);
    const readState = async () => (await database.query(
      "select last_notified, offline_since, month_key, month_offline_ms from offline_notifications where client = 'offline-gate'")).rows[0];
    await rpc(database, 'cfm_set_offline_notifications', {
      input_items: [{ client: 'offline-gate', enable: false }],
    });
    const disabledState = await readState();
    assert.equal(disabledState.last_notified, null, 'disabling offline notifications clears the prior marker');
    assert.equal(disabledState.offline_since, null, 'disabling offline notifications clears offline_since');
    await rpc(database, 'cfm_set_offline_notifications', {
      input_items: [{ client: 'offline-gate', enable: true }],
    });
    assert.equal(await rpc(database, 'cfm_record_offline_transition', {
      input_client: 'offline-gate',
      input_phase: 'offline',
      input_time: '2026-09-09T00:00:01Z',
      input_since: '2026-09-08T23:54:01Z',
    }), true);
    const offlineState = await readState();
    assert.equal(offlineState.last_notified.toISOString(), '2026-09-09T00:00:01.000Z');
    assert.equal(offlineState.offline_since.toISOString(), '2026-09-08T23:54:01.000Z');
    assert.equal(await rpc(database, 'cfm_record_offline_transition', {
      input_client: 'offline-gate',
      input_phase: 'recovery',
      input_month_key: '2026-09',
      input_month_offline_ms: 360000,
    }), true);
    const recoveredState = await readState();
    assert.equal(recoveredState.last_notified, null,
      'confirmed recovery stores NULL, not an empty timestamp or the old outage marker');
    assert.equal(recoveredState.offline_since, null);
    assert.equal(recoveredState.month_key, '2026-09');
    assert.equal(Number(recoveredState.month_offline_ms), 360000);
  } finally { await database.close(); }
});