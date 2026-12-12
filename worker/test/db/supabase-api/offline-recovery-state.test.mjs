import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { BUNDLED_SUPABASE_MIGRATIONS } from '../../../src/generated/supabase-migrations.ts';
import { applyApplicationMigrations, applyMigration, createTestDatabase, rpc } from '../../../../scripts/test-support/postgres.mjs';

const migration = await readFile(new URL('../../../../supabase/migrations/2_functions.sql', import.meta.url), 'utf8');
const generated = BUNDLED_SUPABASE_MIGRATIONS.find(({ version }) => version === '2_functions')?.sql;
assert.ok(generated);

for (const source of [migration, generated]) {
  assert.match(
    source,
    /last_notified\s*=\s*case\s+when\s+input_last_notified\s+is\s+null\s+then\s+alert_state\.last_notified\s+else\s+nullif\(input_last_notified,\s*''\)::timestamptz\s+end/i,
  );
  // 0.0.1 终态迁移不保留历史兼容 DROP 语句。
  assert.equal([...source.matchAll(/drop\s+(?:function|table|index)\s+if\s+exists/gi)].length, 0,
    'clean v0.0.1 migrations must not contain drop ... if exists');
  assert.match(source, /where n\.nspname = 'public' and p\.prokind = 'f'[\s\S]*?revoke all on function %s from public, anon, authenticated[\s\S]*?grant execute on function %s to service_role/i);
}

test('alert_state upsert RPC keeps its effective privileges and clears last_notified on recovery', async () => {
  const database = await createTestDatabase({ migrate: false });
  try {
    for (let install = 0; install < 2; install++) {
      if (install === 0) await applyApplicationMigrations(database);
      else {
        await applyMigration(database, '1_schema');
        await applyMigration(database, '2_functions');
      }

      const { rows } = await database.query(`select
        has_function_privilege('anon', p.oid, 'execute') as anon_execute,
        has_function_privilege('authenticated', p.oid, 'execute') as authenticated_execute,
        has_function_privilege('service_role', p.oid, 'execute') as service_execute,
        exists (select 1 from aclexplode(coalesce(p.proacl, acldefault('f', p.proowner)))
          where grantee = 0 and privilege_type = 'EXECUTE') as public_execute
        from pg_proc p
        where p.oid = to_regprocedure('public.cfm_upsert_alert_state(bigint,text,text,jsonb)')`);
      assert.deepEqual(rows, [{
        anon_execute: false,
        authenticated_execute: false,
        service_execute: true,
        public_execute: false,
      }]);
    }

    for (const role of ['anon', 'authenticated']) {
      await database.exec(`set role ${role}`);
      try {
        await assert.rejects(rpc(database, 'cfm_upsert_alert_state', {
          input_rule_id: 1,
          input_client: 'offline-gate',
          input_last_notified: '',
          input_state: {},
        }), { code: '42501' });
      } finally { await database.exec('reset role'); }
    }

    await database.exec(`set role service_role;
      insert into clients(uuid, name) values ('offline-gate', 'Synthetic offline node');
      insert into alert_rules(kind, name, enabled, scope, params)
        values ('offline', 'Synthetic offline rule', 1, '{"mode":"all","ids":[]}'::jsonb, '{"grace_period_sec":300}'::jsonb);`);
    const ruleId = Number((await database.query("select id from alert_rules where name = 'Synthetic offline rule'")).rows[0].id);

    const readState = async () => (await database.query(
      "select last_notified, state from alert_state where rule_id = $1 and client = 'offline-gate'",
      [ruleId],
    )).rows[0];

    await rpc(database, 'cfm_upsert_alert_state', {
      input_rule_id: ruleId,
      input_client: 'offline-gate',
      input_last_notified: '2026-09-09T00:00:01Z',
      input_state: { offline_since: '2026-09-08T23:54:01Z' },
    });
    const offlineState = await readState();
    assert.equal(offlineState.last_notified.toISOString(), '2026-09-09T00:00:01.000Z');
    assert.equal(offlineState.state.offline_since, '2026-09-08T23:54:01Z');

    // Passing null for input_last_notified preserves the existing timestamp.
    await rpc(database, 'cfm_upsert_alert_state', {
      input_rule_id: ruleId,
      input_client: 'offline-gate',
      input_last_notified: null,
      input_state: { offline_since: '2026-09-08T23:54:01Z', streak: 2 },
    });
    const preservedState = await readState();
    assert.equal(preservedState.last_notified.toISOString(), '2026-09-09T00:00:01.000Z');
    assert.equal(preservedState.state.streak, 2);

    // Passing empty string clears last_notified to NULL upon recovery.
    await rpc(database, 'cfm_upsert_alert_state', {
      input_rule_id: ruleId,
      input_client: 'offline-gate',
      input_last_notified: '',
      input_state: { month_key: '2026-09', month_offline_ms: 360000 },
    });
    const recoveredState = await readState();
    assert.equal(recoveredState.last_notified, null,
      'confirmed recovery stores NULL, not an empty timestamp or the old outage marker');
    assert.equal(recoveredState.state.month_key, '2026-09');
    assert.equal(Number(recoveredState.state.month_offline_ms), 360000);
  } finally { await database.close(); }
});