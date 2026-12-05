import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader, createDurableState, createSocket } from '../test-support/worker-module.mjs';
import { loadTypeScriptFunctions } from '../../scripts/test-support/typescript.mjs';

test('expiry reminders run at 7/3/1 days and once after expiration', async () => {
  const { shouldSendExpiryNotification: decide } = await loadTypeScriptFunctions(new URL('../src/index.ts', import.meta.url), ['shouldSendExpiryNotification'], {});
  const expiredAt = '2026-12-20T00:00:00Z';
  let lastNotified;
  for (const [date, days] of [['2026-12-12', null], ['2026-12-13', 7], ['2026-12-14', null], ['2026-12-17', 3], ['2026-12-18', null], ['2026-12-19', 1], ['2026-12-20', 0], ['2026-12-21', null]]) {
    const now = new Date(`${date}T00:00:00Z`);
    const result = decide({ now, expiredAt, advanceDays: 7, lastNotified });
    assert.equal(result?.daysLeft ?? null, days, date);
    if (result) lastNotified = now.toISOString();
  }
  assert.equal(decide({ now: new Date('2026-12-25'), expiredAt, advanceDays: 7, lastNotified: null }).daysLeft, 0);
});

test('Ping SQL waits do not delay live state or acknowledgement', async () => {
  const storage = createDurableState();
  const loader = createWorkerLoader({ db: {
    getSettingsByKeys: async () => ({ record_enabled: 'false' }),
    getSetting: async () => null, listPingTasks: async () => [],
  } });
  const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  const gate = Promise.withResolvers();
  let started = 0;
  object.persistPingResultsFromReports = async () => { started++; await gate.promise; };
  const socket = createSocket({ role: 'agent', clientId: 'node', clientName: 'Node', hidden: false });
  object.registerSession(socket.ws, socket.ws.deserializeAttachment());
  try {
    await object.webSocketMessage(socket.ws, JSON.stringify({ type: 'report', data: { cpu: 23, ping_results: [{ task_id: 1, value: 20 }] } }));
    assert.ok(socket.messages.some(message => message.type === 'ack'));
    const response = await object.fetch(new Request('https://do/client-report', { method: 'POST', body: JSON.stringify({ uuid: 'http-node', report: { cpu: 42 } }) }));
    assert.equal(response.status, 200);
    const live = await (await object.fetch(new Request('https://do/live'))).json();
    assert.equal(live.data.node.cpu, 23);
    assert.equal(live.data['http-node'].cpu, 42);
    assert.equal(started, 2);
  } finally { gate.resolve(); await storage.drain(); }
});

test('removal invalidates deferred report writes even after the receipt completes', async () => {
  const storage = createDurableState();
  const { LiveDataDO } = createWorkerLoader().load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  await object.fetch(new Request('https://do/live'));
  const gate = Promise.withResolvers();
  let lifecycle;
  let stale = false;
  await object.runClientReport('node', async current => {
    lifecycle = current;
    object.runReportBackground('node', async () => {
      await gate.promise;
      stale = !object.isReportCurrent(current);
    });
  });
  try {
    assert.equal(object.isReportCurrent(lifecycle), true);
    await object.fetch(new Request('https://do/client-remove', { method: 'POST', body: JSON.stringify({ uuid: 'node' }) }));
    assert.equal(object.isReportCurrent(lifecycle), false);
  } finally { gate.resolve(); await storage.drain(); }
  assert.equal(stale, true);
  assert.equal(object.clientRemovalVersions.size, 0);
});

test('viewer IPv6 keys canonicalize addresses and IPv4-mapped clients', () => {
  const { normalizeViewerIp } = createWorkerLoader().load('worker/src/do/live-data.ts');
  assert.equal(normalizeViewerIp('2001:4860:1:2::abcd'), normalizeViewerIp('2001:4860:0001:0002:1234::1'));
  assert.equal(normalizeViewerIp('::ffff:192.0.2.1'), '192.0.2.1');
  assert.equal(normalizeViewerIp(normalizeViewerIp('2001:4860::1')), normalizeViewerIp('2001:4860::1'));
});

test('anonymous _fresh cannot bypass metadata cache and site logo is cached and rate limited', async () => {
  const entries = new Map();
  let reads = 0;
  let allow = true;
  const loader = createWorkerLoader({ db: {
    getSettingsByKeys: async () => { reads++; return { site_logo_data: 'aGk=', site_logo_type: 'image/png' }; },
  }, globals: { caches: { default: {
    match: async request => entries.get(request.url)?.clone(),
    put: async (request, response) => { entries.set(request.url, response.clone()); },
  } } }, expose: { 'worker/src/routes/public.ts': ['isFreshPublicMetadataRequest'] } });
  const { publicRoutes, isFreshPublicMetadataRequest } = loader.load('worker/src/routes/public.ts');
  assert.equal(await isFreshPublicMetadataRequest({ req: { query: () => '1', header: () => undefined, raw: new Request('https://test/public?_fresh=1') }, env: {} }), false);
  const env = { RATE_LIMIT_120: { limit: async () => ({ success: allow }) } };
  const waits = [];
  const get = url => publicRoutes.fetch(new Request(url), env, { waitUntil: task => waits.push(task) });
  assert.equal((await get('https://test/site-logo?v=1')).status, 200);
  await Promise.all(waits);
  const cached = await get('https://test/site-logo?v=random&_fresh=1');
  assert.equal(cached.status, 200);
  assert.equal(await cached.text(), 'hi');
  assert.equal(reads, 1);
  allow = false;
  assert.equal((await get('https://test/site-logo')).status, 429);
});

test('public metadata limiter keys an IPv6 /64 as one client, in the native binding and in the local fallback', async () => {
  const keys = [];
  const loader = createWorkerLoader({ db: {
    getSettingsByKeys: async () => ({ site_logo_data: 'aGk=', site_logo_type: 'image/png' }),
  }, globals: { caches: { default: { match: async () => undefined, put: async () => {} } } } });
  const { publicRoutes } = loader.load('worker/src/routes/public.ts');
  const env = { RATE_LIMIT_120: { limit: async ({ key }) => { keys.push(key); return { success: true }; } } };
  const get = (ip, withEnv = env) => publicRoutes.fetch(
    new Request('https://test/site-logo', { headers: { 'CF-Connecting-IP': ip } }), withEnv, { waitUntil: () => {} },
  );
  await get('2001:db8:1:2:aaaa::1');
  await get('2001:db8:1:2:bbbb::9');
  assert.deepEqual(keys, ['metadata:site-logo:2001:db8:1:2::/64', 'metadata:site-logo:2001:db8:1:2::/64']);

  // 没有原生绑定时走本地计数：同一个 /64 内轮换地址不能绕过额度
  const statuses = [];
  for (let i = 0; i < 125; i++) statuses.push((await get(`2001:db8:7:7:${(i + 1).toString(16)}::1`, {})).status);
  assert.equal(statuses.filter(status => status === 429).length >= 1, true, 'rotating inside one /64 must hit the limit');
});
