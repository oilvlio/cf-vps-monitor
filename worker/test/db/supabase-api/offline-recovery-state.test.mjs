import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { BUNDLED_SUPABASE_MIGRATIONS } from '../../../src/generated/supabase-migrations.ts';
import { applyApplicationMigrations, applyMigration, createTestDatabase, rpc } from '../../../../scripts/test-support/postgres.mjs';
import { createD1Database } from '../../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../../test-support/worker-module.mjs';

const migration = await readFile(new URL('../../../../supabase/migrations/2_functions.sql', import.meta.url), 'utf8');
const generated = BUNDLED_SUPABASE_MIGRATIONS.find(({ version }) => version === '2_functions')?.sql;
assert.ok(generated);

for (const source of [migration, generated]) {
  // 告警状态已迁到 D1：Supabase 函数里不应再有 alert_state 相关逻辑。
  assert.doesNotMatch(source, /alert_state|alert_rules/i);
  assert.deepEqual([...source.matchAll(/drop\s+(?:function|table|index)\s+if\s+exists\s+([^;]+);/gi)], []);
  assert.match(source, /where n\.nspname = 'public' and p\.prokind = 'f'[\s\S]*?revoke all on function %s from public, anon, authenticated[\s\S]*?grant execute on function %s to service_role/i);
}
assert.equal(generated.replace(/\r\n/g, '\n').trim(), migration.replace(/\r\n/g, '\n').replace(/^\s*begin\s*;\s*/i, '').replace(/\s*commit\s*;\s*$/i, '').trim(),
  'bundled 2_functions must match supabase/migrations/2_functions.sql (run npm run build:migrations)');

const loader = createWorkerLoader({ db: null });
const d1 = loader.load('worker/src/db/d1/client.ts');

test('alert_state upsert keeps last_notified unless given and clears it on recovery', async t => {
  const database = createD1Database();
  t.after(() => database.close());
  await d1.createD1Client(database, { uuid: 'offline-gate', name: 'Synthetic offline node' });
  const rule = await d1.createD1AlertRule(database, {
    kind: 'offline',
    name: 'Synthetic offline rule',
    enabled: true,
    scope: { mode: 'all', ids: [] },
    params: { offline_after_sec: 300, notify_never_reported: true },
  });
  const readState = () => {
    const [row] = database.query("select last_notified, state from alert_state where rule_id = ? and client = 'offline-gate'", rule.id);
    return { last_notified: row.last_notified, state: JSON.parse(row.state) };
  };

  await d1.upsertD1AlertState(database, rule.id, 'offline-gate', '2026-09-09T00:00:01Z', { offline_since: '2026-09-08T23:54:01Z' });
  const offlineState = readState();
  assert.equal(offlineState.last_notified, '2026-09-09T00:00:01Z');
  assert.equal(offlineState.state.offline_since, '2026-09-08T23:54:01Z');

  // 不传 last_notified（undefined）时保留已有时间戳。
  await d1.upsertD1AlertState(database, rule.id, 'offline-gate', undefined, { offline_since: '2026-09-08T23:54:01Z', streak: 2 });
  const preservedState = readState();
  assert.equal(preservedState.last_notified, '2026-09-09T00:00:01Z');
  assert.equal(preservedState.state.streak, 2);

  // 传空字符串表示确认恢复：last_notified 清为 NULL。
  await d1.upsertD1AlertState(database, rule.id, 'offline-gate', '', { month_key: '2026-09', month_offline_ms: 360000 });
  const recoveredState = readState();
  assert.equal(recoveredState.last_notified, null,
    'confirmed recovery stores NULL, not an empty timestamp or the old outage marker');
  assert.equal(recoveredState.state.month_key, '2026-09');
  assert.equal(Number(recoveredState.state.month_offline_ms), 360000);

  // 传 null 也表示清空 last_notified（与 '' 相同，区别于 undefined）。
  await d1.upsertD1AlertState(database, rule.id, 'offline-gate', '2026-09-10T00:00:01Z', { offline_since: '2026-09-10T00:00:00Z' });
  assert.equal(readState().last_notified, '2026-09-10T00:00:01Z');
  await d1.upsertD1AlertState(database, rule.id, 'offline-gate', null, { month_key: '2026-09', month_offline_ms: 360000 });
  assert.equal(readState().last_notified, null);
});

test('Supabase RPCs keep their effective privileges across migration replay', async () => {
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
        where p.oid = to_regprocedure('public.cfm_history_prune(timestamptz,integer)')`);
      assert.deepEqual(rows, [{
        anon_execute: false,
        authenticated_execute: false,
        service_execute: true,
        public_execute: false,
      }]);
    }

    assert.equal((await database.query(
      "select to_regprocedure('public.cfm_upsert_alert_state(bigint,text,text,jsonb)') as fn")).rows[0].fn, null);

    for (const role of ['anon', 'authenticated']) {
      await database.exec(`set role ${role}`);
      try {
        await assert.rejects(rpc(database, 'cfm_history_prune'), { code: '42501' });
      } finally { await database.exec('reset role'); }
    }
  } finally { await database.close(); }
});
