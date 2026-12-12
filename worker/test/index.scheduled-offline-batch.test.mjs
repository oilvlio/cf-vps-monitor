import assert from 'node:assert/strict';
import test from 'node:test';
import * as sba from '../src/db/supabase-api/client.ts';
import * as dispatch from '../src/utils/notification-dispatch.ts';
import * as offline from '../src/utils/offline-notification.ts';
import * as templates from '../src/utils/notification-templates.ts';
import { doesAlertScopeMatchClient } from '../src/policy/resolve.ts';
import { buildAdminSettings } from '../src/settings/schema.ts';
import { liveDataStub } from '../src/utils/live-data-object.ts';
import { createTestDatabase, rpc } from '../../scripts/test-support/postgres.mjs';
import { loadTypeScriptFunctions } from '../../scripts/test-support/typescript.mjs';

test('single runScheduled invocation processes 10 simultaneous offline nodes', async () => {
  const database = await createTestDatabase();
  const originalFetch = globalThis.fetch;
  const base = Date.parse('2026-12-01T00:00:00Z');
  const attempted = new Set();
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
    redactDatabaseSecrets: value => value,
  });
  const connection = { provider: 'supabase-api', env };
  const health = async (db, component, status) => {
    await queries.getSetting(db, `health:${component}`);
    await queries.setSetting(db, `health:${component}`, JSON.stringify({ status }));
  };
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(typeof input === 'string' ? input : input.url ?? String(input));
    if (url.hostname === 'synthetic.supabase.test') {
      const name = url.pathname.split('/').at(-1);
      const body = JSON.parse(init.body);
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
      return new Response(null, { status: 200 });
    }
    throw new Error(`Unexpected external request in synthetic test: ${url.hostname}`);
  };

  try {
    await database.query(
      "insert into settings(key,value) values ('maintenance_last_cleanup_at',$1),('notification_method','webhook'),('webhook_url','https://notify.example.com/hook'),('webhook_retry_count','1') on conflict(key) do update set value=excluded.value",
      [new Date(base).toISOString()],
    );
    await database.exec(`
      insert into clients(uuid,name,created_at)
        select 'node-'||n,'Node '||n,'2026-01-01' from generate_series(1,10) n;
      insert into alert_rules(kind,name,enabled,scope,params)
        values ('offline','Batch Offline',1,'{"mode":"all","ids":[]}'::jsonb,'{"grace_period_sec":30,"confirm_rounds":1,"notify_never_reported":true}'::jsonb);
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

    assert.equal(attempted.size, 10, 'all 10 offline nodes must be notified in one runScheduled call');
    const notifiedCount = (await database.query(
      'select count(*)::integer as count from alert_state where last_notified is not null',
    )).rows[0].count;
    assert.equal(notifiedCount, 10, 'all 10 alert_state rows must advance last_notified');
  } finally {
    globalThis.fetch = originalFetch;
    await database.close();
  }
});
