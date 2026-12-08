import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function createScheduledHealthFixture({ failLoad = false } = {}) {
  const now = Date.parse('2026-09-06T12:00:00.000Z');
  class FixedDate extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const settings = new Map([['maintenance_last_cleanup_at', new FixedDate().toISOString()]]);
  const errors = [];
  const audits = [];
  const rollupFamilies = [];
  const historyMaintenanceStatus = {
    checked_at: '2026-09-06T12:00:00.000Z',
    rollups: { host: { watermark: null, lag_seconds: null } },
    retention: { records: '2026-08-07T12:00:00.000Z', ping_snapshots: '2026-08-30T12:00:00.000Z', rollups: '2026-06-08T12:00:00.000Z' },
    last_prune: { checked_at: '2026-09-06T11:59:00.000Z', deleted_rows: 3, deleted: { records: 3 } },
  };
  const loader = createWorkerLoader({
    globals: { Date: FixedDate, console: { ...console, error: (...args) => errors.push(args.join(' ')) } },
    db: {
      getSetting: async (_database, key) => settings.get(key) ?? null,
      getSettingsByKeys: async (_database, keys) => Object.fromEntries(
        keys.filter(key => settings.has(key)).map(key => [key, settings.get(key)]),
      ),
      setSetting: async (_database, key, value) => { settings.set(key, value); },
      listLoadNotifications: async () => {
        if (failLoad) throw new Error('synthetic load query failure');
        return [];
      },
      listOfflineNotifications: async () => [],
      listExpiryNotifications: async () => [],
      listClients: async () => [],
      getHistoryMaintenanceStatus: async () => historyMaintenanceStatus,
      maintainHistory: async () => ({ deleted_rows: 0, deleted: {} }),
      deleteOldAuditLogs: async () => ({ audit_logs: 0, has_more: false }),
      buildRollup: async (_database, family) => { rollupFamilies.push(family); return {}; },
      tryClaimAuditThrottle: async () => true,
      insertAuditLog: async (_database, user, action, detail, level) => { audits.push({ user, action, detail, level }); },
    },
  });
  const env = {
    JWT_SECRET: 'synthetic-health-secret-at-least-32-bytes',
    SUPABASE_SECRET_KEY: 'sb_secret_synthetic_health',
    LIVE_DATA: { idFromName: name => name, get: () => ({ fetch: async request => {
      assert.equal(new URL(request.url).pathname, '/live');
      return Response.json({ online: [], count: 0, clients: [], data: {}, timestamp: now });
    } }) },
    RATE_LIMIT: { idFromName: name => name, get: () => ({ fetch: async request => {
      assert.equal(request.method, 'GET');
      assert.equal(new URL(request.url).pathname, '/health');
      return Response.json({ ok: true });
    } }) },
  };
  return {
    loader, settings, errors, audits, rollupFamilies,
    run: () => loader.load('worker/src/index.ts').default.scheduled({}, env, {}),
    health: () => loader.load('worker/src/routes/admin.ts').adminRoutes.fetch(
      new Request('https://health.example.test/health?deep=1'), env,
    ),
    writtenComponents: () => [...settings.keys()]
      .filter(key => key.startsWith('health:') && !key.startsWith('health:audit:'))
      .map(key => key.slice('health:'.length)),
  };
}

const scheduledHealth = createScheduledHealthFixture();

before(async () => {
  await scheduledHealth.run();
});

test('正式定时阶段写入的健康状态完整出现在健康接口', async () => {
  assert.deepEqual(scheduledHealth.errors, [], '定时阶段必须真实执行成功，不能把测试环境错误当成正常写入');
  assert.deepEqual(scheduledHealth.rollupFamilies, ['host', 'ping'], 'the default 720h host window no longer needs a rollup builder');
  const written = scheduledHealth.writtenComponents().sort();
  assert.ok(written.length > 0, '定时任务必须实际写入健康状态');
  const response = await scheduledHealth.health();
  const body = await response.json();
  assert.equal(response.status, 200, JSON.stringify(body));
  assert.equal(body.ok, true);
  assert.ok(body.history_maintenance.checked_at);
  assert.deepEqual(body.history_maintenance.rollups.host, { watermark: null, lag_seconds: null });
  for (const component of written) {
    const stored = JSON.parse(scheduledHealth.settings.get(`health:${component}`));
    assert.equal(stored.component, component);
    assert.equal(stored.status, 'ok');
    assert.equal(stored.last_success_at, '2026-09-06T12:00:00.000Z');
    assert.deepEqual(body.components[component], stored, `${component} 写入后必须能从健康接口读回`);
  }
});

test('定时阶段失败的实际写入使健康接口报告异常', async () => {
  const fixture = createScheduledHealthFixture({ failLoad: true });
  await fixture.run();
  const response = await fixture.health();
  const body = await response.json();
  assert.equal(response.status, 503);
  assert.equal(body.ok, false);
  assert.equal(body.components.cron_load?.status, 'error');
  assert.equal(body.components.cron_load?.last_failure_at, '2026-09-06T12:00:00.000Z');
  assert.match(body.components.cron_load?.detail ?? '', /synthetic load query failure/);
  assert.equal(fixture.errors.length, 1, JSON.stringify(fixture.errors));
  assert.equal(fixture.audits.length, 1);
  assert.equal(fixture.audits[0].action, 'cron_load_error');
});
