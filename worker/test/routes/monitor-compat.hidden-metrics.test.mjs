import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const PUBLIC = { uuid: 'pub', name: 'PUBLIC', hidden: false };
const SECRET = { uuid: 'sec', name: 'SECRET', hidden: true };

function fixture() {
  let now = Date.parse('2026-12-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const entries = new Map();
  const state = { limiterCalls: 0, rows: [PUBLIC, SECRET], snapshots: [] };
  const caches = { default: {
    match: async request => entries.get(request.url)?.clone(),
    put: async (request, response) => { entries.set(request.url, response.clone()); },
  } };
  let numericId;
  const publicRows = () => state.rows.filter(client => !client.hidden);
  const loader = createWorkerLoader({
    globals: { Date: Clock, caches },
    db: { listClients: async () => structuredClone(state.rows) },
    overrides: {
      'worker/src/routes/public.ts': {
        // snapshots 用来模拟 isolate 快照与数据库之间的短暂不一致。
        getPublicClientsSnapshot: async () => ({ clients: state.snapshots.shift() ?? publicRows() }),
        guardMonitorMetrics: async () => { state.limiterCalls += 1; return null; },
        guardPublicMetadata: async () => null,
        hasAdminSession: async c => c.req.header('Cookie') === 'admin=1',
      },
      'worker/src/monitor/services/metrics.ts': {
        findMonitorClient: (clients, id) => clients.find(client => String(numericId(client.uuid)) === id),
        loadMonitorMetricsMeta: async () => ({}),
        loadMonitorMetrics: async (_database, uuid) => ({
          payload: { metrics: [{ uuid }], ping: [], step: 60, probes: {}, loss: {} },
          metaMs: 0, queryMs: 0, metaCacheHit: false,
        }),
        clearMetricsMetaCache: () => {},
      },
    },
  });
  const { monitorCompatRoutes } = loader.load('worker/src/routes/monitor-compat.ts');
  numericId = loader.load('worker/src/monitor/contract.ts').monitorNumericId;

  async function get(client, admin) {
    const jobs = [];
    const response = await monitorCompatRoutes.request(
      `/nodes/${numericId(client.uuid)}/metrics?hours=1`,
      { headers: admin ? { Cookie: 'admin=1' } : {} },
      { DB: {} },
      { waitUntil: job => jobs.push(job), passThroughOnException: () => {} },
    );
    const body = await response.json();
    await Promise.all(jobs);
    return { body, cacheControl: response.headers.get('Cache-Control') };
  }
  const cachedText = async () => (await Promise.all([...entries.values()].map(r => r.clone().text()))).join('\n');
  return { state, entries, get, cachedText, advance: ms => { now += ms; } };
}

test('admins keep using the shared cache for public nodes', async () => {
  const f = fixture();
  await f.get(PUBLIC, true);
  await f.get(PUBLIC, true);
  assert.equal(f.state.limiterCalls, 1);
  assert.equal(f.entries.size, 1);
});

test('hidden node metrics reach admins only and are never cached', async () => {
  const f = fixture();
  const admin = await f.get(SECRET, true);
  assert.deepEqual(admin.body.metrics, [{ uuid: 'sec' }]);
  assert.equal(admin.cacheControl, 'private, no-store');
  assert.equal(f.state.limiterCalls, 0);
  assert.equal(f.entries.size, 0);
  assert.deepEqual((await f.get(SECRET, false)).body.metrics, []);
});

test('a background revalidation started by an admin never caches hidden data', async () => {
  const f = fixture();
  f.state.rows = [PUBLIC, { ...SECRET, hidden: false }];
  await f.get(SECRET, false);
  f.state.rows = [PUBLIC, SECRET];
  f.state.snapshots = [[{ ...SECRET, hidden: false }]]; // 身份判断时快照还是旧的
  f.advance(11_000);
  await f.get(SECRET, true);
  assert.ok(!(await f.cachedText()).includes('"sec"'));
  assert.deepEqual((await f.get(SECRET, false)).body.metrics, []);
});
