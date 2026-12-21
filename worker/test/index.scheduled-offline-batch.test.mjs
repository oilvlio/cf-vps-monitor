import assert from 'node:assert/strict';
import test from 'node:test';
import * as sba from '../src/db/supabase-api/client.ts';
import * as dispatch from '../src/utils/notification-dispatch.ts';
import * as offline from '../src/utils/offline-notification.ts';
import * as templates from '../src/utils/notification-templates.ts';
import { doesAlertScopeMatchClient } from '../src/policy/resolve.ts';
import { buildAdminSettings } from '../src/settings/schema.ts';
import { encryptSettingsForStorage, readSecretSettings } from '../src/settings/secrets.ts';
import { liveDataStub } from '../src/utils/live-data-object.ts';
import { createD1Database } from '../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../test-support/worker-module.mjs';
import { loadTypeScriptFunctions } from '../../scripts/test-support/typescript.mjs';

test('runScheduled no longer triggers cron-based offline notifications', async () => {
  // 业务元数据（clients/alert_*/settings）在 D1；这里用 SQLite 替身运行生产的 D1 访问层。
  const database = createD1Database();
  const rollupDatabase = createD1Database();
  const d1 = createWorkerLoader({ db: null }).load('worker/src/db/d1/client.ts');
  const rollupD1 = createWorkerLoader({ db: null }).load('worker/src/db/d1/rollup-client.ts');
  const originalFetch = globalThis.fetch;
  const base = Date.parse('2026-12-01T00:00:00Z');
  const attempted = new Set();
  const supabaseRpcCalls = [];
  class ClockDate extends Date {
    constructor(value) { super(value === undefined ? base : value); }
    static now() { return base; }
  }
  const env = {
    SETTINGS_ENCRYPTION_KEY: 'synthetic-scheduled-settings-encryption-123456789',
    SUPABASE_URL: 'https://synthetic.supabase.test',
    SUPABASE_SECRET_KEY: 'sb_secret_synthetic',
    LIVE_DATA: {
      idFromName: value => value,
      idFromString: value => value,
      get: () => ({
        fetch: async (_url, init) => {
          const items = JSON.parse(init.body).clients;
          return Response.json({
            ok: true,
            clients: Object.fromEntries(items.map(item => [
              item.uuid,
              { lastSeen: base - 86_400_000, offline: true, streak: 3 },
            ])),
          });
        },
      }),
    },
  };
  const queries = await loadTypeScriptFunctions(new URL('../src/db/queries.ts', import.meta.url), null, {
    sba,
    d1,
    rollupD1,
    redactDatabaseSecrets: value => value,
    encryptSettingsForStorage,
    readSecretSettings,
  });
  const connection = { env, d1: database, rollupD1: rollupDatabase };
  const health = async (db, component, status) => {
    await queries.getSetting(db, `health:${component}`);
    await queries.setSetting(db, `health:${component}`, JSON.stringify({ status }));
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    if (url.hostname === 'synthetic.supabase.test') {
      // Supabase 只剩时序/流量 RPC；本测试不关心其结果，只记录调用。
      const name = url.pathname.split('/').at(-1);
      supabaseRpcCalls.push(name);
      // 所有节点都从未上报过记录：最近记录时间为空数组。
      if (name === 'cfm_latest_record_times_for_clients' || name === 'cfm_records_range_aggregated_raw') return Response.json([]);
      return new Response(null, { status: 204 });
    }
    if (url.hostname === 'notify.example.com') {
      const message = JSON.parse(init.body).message;
      const node = message.match(/Node \d+/)?.[0];
      assert.ok(node, 'each notification identifies its alert target');
      attempted.add(node);
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected external request in synthetic test: ${url.hostname}`);
  };

  try {
    await d1.ensureD1Schema(database);
    for (const [key, value] of [
      ['maintenance_last_cleanup_at', new Date(base).toISOString()],
      ['notification_method', 'webhook'],
      ['webhook_url', 'https://notify.example.com/hook'],
      ['webhook_retry_count', '1'],
    ]) {
      database.exec(`insert into settings(key,value) values ('${key}','${value}')
        on conflict(key) do update set value=excluded.value`);
    }
    database.exec(`
      with recursive n(n) as (select 1 union all select n+1 from n where n < 10)
      insert into clients(uuid,name,created_at) select 'node-'||n,'Node '||n,'2026-01-01' from n;
      insert into alert_rules(kind,name,enabled,scope,params)
        values ('offline','Batch Offline',1,'{"mode":"all","ids":[]}','{"grace_period_sec":30,"confirm_rounds":1,"notify_never_reported":true}');
    `);
    const functions = await loadTypeScriptFunctions(new URL('../src/index.ts', import.meta.url), null, {
      ...dispatch,
      ...offline,
      ...templates,
      doesAlertScopeMatchClient,
      Date: ClockDate,
      db: queries,
      getDatabase: () => connection,
      buildAdminSettings,
      refreshPublicClientsD1: async () => {},
      refreshMetricsMetaD1: async () => {},
      liveDataStub,
      bestEffortRecordHealthEvent: health,
      errorDetail: error => String(error),
      SCHEDULED_SETTING_KEYS: [
        ...dispatch.NOTIFICATION_DISPATCH_SETTING_KEYS,
        'maintenance_last_cleanup_at',
        'record_preserve_time',
        'ping_record_preserve_time',
      ],
      RECORD_CLEANUP_LAST_RUN_KEY: 'maintenance_last_cleanup_at',
      RECORD_CLEANUP_INTERVAL_MS: 86_400_000,
    });

    await functions.runScheduled(env);

    assert.equal(attempted.size, 0, 'offline notifications are event-driven and must not be sent by runScheduled');
    const notifiedCount = database.query(
      'select count(*) as count from alert_state where last_notified is not null',
    )[0].count;
    assert.equal(notifiedCount, 0, 'runScheduled must not advance offline alert_state rows');
  } finally {
    globalThis.fetch = originalFetch;
    database.close();
    rollupDatabase.close();
  }
});
