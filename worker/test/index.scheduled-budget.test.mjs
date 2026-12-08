import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import test from 'node:test';
import * as sba from '../src/db/supabase-api/client.ts';
import * as dispatch from '../src/utils/notification-dispatch.ts';
import * as offline from '../src/utils/offline-notification.ts';
import * as templates from '../src/utils/notification-templates.ts';
import { buildAdminSettings } from '../src/settings/schema.ts';
import { liveDataStub } from '../src/utils/live-data-object.ts';
import { createTestDatabase, rpc } from '../../scripts/test-support/postgres.mjs';
import { loadTypeScriptFunctions } from '../../scripts/test-support/typescript.mjs';

const budgetUrl = new URL('../src/utils/scheduled-budget.ts', import.meta.url);
const budgets = existsSync(budgetUrl) ? await import(budgetUrl) : {};

async function harness({ offlineCount = 0, webhookFails = false, loadRules = 0 } = {}) {
  const database = await createTestDatabase();
  const originalFetch = globalThis.fetch;
  const base = Date.parse('2026-12-01T00:00:00Z');
  let clock = base;
  let requests = 0;
  const attempted = new Set();
  const rollupFamilies = [];
  class ClockDate extends Date {
    constructor(value) { super(value === undefined ? clock : value); }
    static now() { return clock; }
  }
  const env = { SETTINGS_ENCRYPTION_KEY: 'synthetic-scheduled-settings-encryption-123456789', SUPABASE_URL: 'https://synthetic.supabase.test', SUPABASE_SECRET_KEY: 'sb_secret_synthetic',
    LIVE_DATA: { idFromName: value => value, get: () => ({ fetch: async (_url, init) => {
      const items = JSON.parse(init.body).clients;
      return Response.json({ ok: true, clients: Object.fromEntries(items.map(item => [item.uuid, { lastSeen: base - 86_400_000, offline: true, streak: 3 }])) });
    } }) } };
  const queries = await loadTypeScriptFunctions(new URL('../src/db/queries.ts', import.meta.url), null, { sba, redactDatabaseSecrets: value => value });
  const connection = { provider: 'supabase-api', env };
  const health = async (database, component, status) => {
    await queries.getSetting(database, `health:${component}`);
    await queries.setSetting(database, `health:${component}`, JSON.stringify({ status }));
    if (status === 'error') {
      const claimed = await queries.tryClaimAuditThrottle(database, `test:${component}`, new ClockDate().toISOString(), 60_000);
      if (claimed) await queries.insertAuditLog(database, 'system', 'test_health', 'synthetic failure');
    }
  };
  globalThis.fetch = async (input, init = {}) => {
    requests += 1;
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    if (url.hostname === 'synthetic.supabase.test') {
      const name = url.pathname.split('/').at(-1);
      const body = JSON.parse(init.body);
      if (name === 'cfm_build_rollup') rollupFamilies.push(body.input_family);
      const value = name === 'cfm_settings_by_keys'
        ? (await database.query('select cfm_settings_by_keys($1::text[]) as value', [body.input_keys])).rows[0].value
        : await rpc(database, name, body);
      return value === undefined ? new Response(null, { status: 204 }) : Response.json(value);
    }
    if (url.hostname === 'notify.example.com') {
      const message = JSON.parse(init.body).message;
      const node = message.match(/Node \d+/)?.[0];
      assert.ok(node, 'each notification identifies its alert target');
      attempted.add(node);
      return new Response(null, { status: webhookFails ? 503 : 200 });
    }
    throw new Error(`Unexpected external request in synthetic test: ${url.hostname}`);
  };
  await database.query("insert into settings(key,value) values ('maintenance_last_cleanup_at',$1),('notification_method',$2),('webhook_url','https://notify.example.com/hook'),('webhook_retry_count','3'),('offline_confirm_rounds','1') on conflict(key) do update set value=excluded.value", [new Date(base).toISOString(), offlineCount ? 'webhook' : 'none']);
  if (offlineCount) {
    await database.exec(`insert into clients(uuid,name,created_at) select 'node-'||n,'Node '||n,'2026-01-01' from generate_series(1,${offlineCount}) n;
      insert into offline_notifications(client,enable,grace_period) select uuid,1,30 from clients;`);
    if (loadRules) {
      await database.exec(`insert into load_notifications(name,metric,threshold,ratio,interval_min)
        select 'Rule '||n,'cpu',50+n,0.8,15 from generate_series(1,${loadRules}) n;
        insert into records(client,time,cpu) select uuid,'2026-12-01T00:00:00Z'::timestamptz - (g - 1) * interval '1 second',99 from clients cross join generate_series(1,2) g;`);
    }
  }
  const functions = await loadTypeScriptFunctions(new URL('../src/index.ts', import.meta.url), null, {
    ...dispatch, ...offline, ...templates, ...budgets,
    ...(budgets.ScheduledBudget ? { ScheduledBudget: class extends budgets.ScheduledBudget { constructor() { super({ now: () => clock }); } } } : {}),
    Date: ClockDate, db: queries, getDatabase: () => connection, buildAdminSettings, liveDataStub,
    bestEffortRecordHealthEvent: health, errorDetail: error => String(error),
    SCHEDULED_SETTING_KEYS: [...dispatch.NOTIFICATION_DISPATCH_SETTING_KEYS, 'maintenance_last_cleanup_at', 'record_preserve_time', 'ping_record_preserve_time', 'offline_confirm_rounds'],
    RECORD_CLEANUP_LAST_RUN_KEY: 'maintenance_last_cleanup_at', RECORD_CLEANUP_INTERVAL_MS: 86_400_000,
  });
  return {
    database, attempted, rollupFamilies,
    run: async () => {
      requests = 0;
      const started = clock;
      await functions.runScheduled(env);
      const result = { requests, elapsed: clock - started };
      clock += 120_000;
      return result;
    },
    runLoadOnly: async () => {
      requests = 0;
      // v2 raw rows use (client, time) as the primary key, so keep the two
      // samples per client one second apart instead of collapsing them.
      await database.query(`
        update records r
        set time = $1::timestamptz - (s.rn - 1) * interval '1 second'
        from (
          select ctid, row_number() over (partition by client order by time) as rn
          from records
        ) s
        where r.ctid = s.ctid
      `, [new Date(clock - 60_000).toISOString()]);
      const budget = new budgets.ScheduledBudget({ now: () => clock });
      await budgets.withScheduledBudget(budget, async () => {
        const context = functions.createScheduledRunContext(env, budget);
        try { await functions.runLoadCheck(context, new ClockDate()); }
        catch (error) { if (!(error instanceof budgets.ScheduledBudgetExceeded)) throw error; }
        finally { await budget.complete(async () => {}); }
      });
      clock += 600_000; // Same modulo as a five-stage Cron: exposes phase-locked group rotation.
      return requests;
    },
    close: async () => { globalThis.fetch = originalFetch; await database.close(); },
  };
}

test('Cron builds both families at every retention setting', async () => {
  const h = await harness();
  try {
    await h.run();
    assert.deepEqual(h.rollupFamilies, ['host', 'ping']);
    h.rollupFamilies.length = 0;
    await h.database.exec("update settings set value='168' where key='record_preserve_time'");
    await h.run();
    assert.deepEqual(h.rollupFamilies, ['host', 'ping']);
  } finally { await h.close(); }
});

test('AUD-14 offline failures share one budget and rotate across distinct alert targets', async () => {
  const h = await harness({ offlineCount: 60, webhookFails: true });
  try {
    for (let round = 0; round < 70 && h.attempted.size < 60; round += 1) {
      const run = await h.run();
      assert.ok(run.requests <= 50, `notification invocation issued ${run.requests} external requests`);
    }
    assert.ok(h.attempted.size >= 60, 'repeated failures at the beginning cannot starve later alert targets');
    assert.equal((await h.database.query('select count(*)::integer as count from offline_notifications where last_notified is not null')).rows[0].count, 0);
  } finally { await h.close(); }
});

test('AUD-14 repeated partial load stages cannot phase-lock onto one of five rule groups', async () => {
  const h = await harness({ offlineCount: 60, loadRules: 5 });
  try {
    for (let round = 0; round < 10; round += 1) assert.ok(await h.runLoadOnly() <= 44);
    const visited = (await h.database.query('select count(*)::integer as count from load_notifications where last_notified is not null')).rows[0].count;
    assert.equal(visited, 5, 'all rule groups must get work even when the stage receives time on the same Cron phase');
  } finally { await h.close(); }
});
