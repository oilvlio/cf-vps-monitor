import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';

function fixture({ rules = [], clients = [], dispatch, getSettings } = {}) {
  let now = Date.parse('2026-11-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const storage = createDurableState();
  const states = new Map();
  const events = [];
  let alarmAt = null;
  storage.state.storage.setAlarm = async at => { alarmAt = at; };
  storage.state.storage.getAlarm = async () => alarmAt;
  storage.state.storage.deleteAlarm = async () => { alarmAt = null; };
  const loader = createWorkerLoader({
    globals: { Date: Clock },
    overrides: { 'worker/src/utils/notification-dispatch.ts': {
      NOTIFICATION_DISPATCH_SETTING_KEYS: ['notification_method'],
      dispatchNotification: async (_db, _settings, message, options) => {
        if (options.shouldSend && !options.shouldSend()) return false;
        events.push([message.clients, message.event]);
        return dispatch ? dispatch(message) : true;
      },
    } },
    db: {
      getSettingsByKeys: getSettings ?? (async () => ({ record_enabled: 'false' })),
      getSetting: async () => null,
      setSetting: async () => {},
      listAgentPolicies: async () => [],
      listAlertRules: async () => structuredClone(rules),
      listAlertStates: async () => [...states.values()],
      listScheduledClientRows: async () => clients,
      upsertAlertState: async (_db, rule_id, client, at, state) => {
        states.set(`${rule_id}:${client}`, { rule_id, client, last_notified: at || null, state });
      },
      listPingTasks: async () => [],
      insertAuditLog: async () => {},
      updateClient: async () => {},
    },
  });
  const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  return {
    object,
    storage,
    states,
    events,
    cold: () => new LiveDataDO(storage.state, {}),
    get now() { return now; },
    get alarmAt() { return alarmAt; },
    advance: ms => { now += ms; },
    async report(object, uuid = 'node') {
      const response = await object.fetch(new Request('https://do/client-report', {
        method: 'POST', body: JSON.stringify({ uuid, report: { timestamp: now, cpu: 10 } }),
      }));
      assert.equal(response.status, 200);
    },
    async alarm(object) {
      assert.ok(alarmAt !== null && alarmAt <= now, `expected an alarm by ${now}, found ${alarmAt}`);
      alarmAt = null;
      await object.alarm();
    },
  };
}

test('disconnected WebSocket reports retain liveness through the 360s grace period and cold restart', async () => {
  const f = fixture();
  const socket = createSocket({ role: 'agent', clientId: 'node', clientName: 'Node' });
  f.object.registerSession(socket.ws, socket.ws.deserializeAttachment());
  await f.object.webSocketMessage(socket.ws, JSON.stringify({ type: 'report', data: { timestamp: f.now, cpu: 10 } }));
  await f.storage.drain();
  const receivedAt = f.now;
  socket.ws.readyState = 3;
  await f.object.webSocketClose(socket.ws);

  const evaluate = async (object, fallbackLastSeen = 0) => {
    const response = await object.fetch(new Request('https://do/offline-evaluate', {
      method: 'POST',
      body: JSON.stringify({ clients: [{ uuid: 'node', graceMs: 360000, fallbackLastSeen }] }),
    }));
    return (await response.json()).clients.node;
  };

  for (const delta of [1000, 120000, 120000]) {
    f.advance(delta);
    assert.deepEqual(await evaluate(f.object), { lastSeen: receivedAt, offline: false, streak: 0 });
  }
  assert.deepEqual(await evaluate(f.cold(), receivedAt), { lastSeen: receivedAt, offline: false, streak: 0 });
  f.advance(119000);
  assert.deepEqual(await evaluate(f.object), { lastSeen: receivedAt, offline: true, streak: 1 });
  assert.deepEqual(await evaluate(f.object, f.now), { lastSeen: f.now, offline: false, streak: 0 });
});

function offlineRule(after = 30, notifyNeverReported = true) {
  return { id: 1, enabled: true, kind: 'offline', scope: { mode: 'all' }, params: { offline_after_sec: after, notify_never_reported: notifyNeverReported } };
}

function client(uuid = 'node') {
  return { uuid, name: uuid, group: '', created_at: '2026-10-31T00:00:00Z' };
}

test('legacy rule notifies at the equivalent deadline without intermediate confirmations', async () => {
  const rule = { ...offlineRule(), params: { grace_period_sec: 120, confirm_rounds: 3 } };
  const f = fixture({ rules: [rule], clients: [client()] });
  await f.report(f.object);
  await f.storage.drain();
  const lastSeen = f.now;
  for (let round = 1; round <= 3; round += 1) {
    // The HTTP report TTL may also have left an earlier wakeup.
    const deadline = lastSeen + round * 120_000;
    while (f.alarmAt !== null && f.alarmAt <= deadline) {
      f.advance(f.alarmAt - f.now);
      await f.alarm(f.cold());
      await f.storage.drain();
    }
    assert.equal(f.events.length, round === 3 ? 1 : 0);
  }
  assert.deepEqual(f.events, [['node', '离线告警']]);
  assert.equal(f.states.get('1:node').last_notified, new Date(lastSeen + 360_000).toISOString());
});

for (const transport of ['HTTP', 'WebSocket']) {
  test(`cold alarm uses latest ${transport} report even within old 60s checkpoint window`, async () => {
    const f = fixture({ rules: [offlineRule()], clients: [client()] });
    const socket = createSocket({ role: 'agent', clientId: 'node', clientName: 'Node' });
    f.object.registerSession(socket.ws, socket.ws.deserializeAttachment());
    const report = async () => {
      if (transport === 'HTTP') await f.report(f.object);
      else await f.object.webSocketMessage(socket.ws, JSON.stringify({ type: 'report', data: { timestamp: f.now, cpu: 10 } }));
      await f.storage.drain();
    };
    await report();
    f.advance(25_000);
    await report();
    if (transport === 'WebSocket') {
      socket.ws.readyState = 3;
      await f.object.webSocketClose(socket.ws);
    }
    const latest = f.now;
    f.advance(5_000);
    await f.alarm(f.cold());
    await f.storage.drain();
    assert.deepEqual(f.events, []);
    assert.equal(f.alarmAt, latest + 30_000);
    f.advance(25_000);
    await f.alarm(f.cold());
    await f.storage.drain();
    assert.deepEqual(f.events, [['node', '离线告警']]);
    assert.equal(f.states.get('1:node').state.offline_since, new Date(latest).toISOString());
  });
}

test('never-reported nodes use creation time only when the rule opts in', async () => {
  const rule = offlineRule(30, false);
  const clients = [client()];
  const f = fixture({ rules: [rule], clients });
  clients[0].created_at = new Date(f.now).toISOString();
  const refresh = () => f.object.fetch(new Request('https://do/policy-refresh', { method: 'POST' }));
  await refresh();
  f.advance(1_000);
  await f.alarm(f.object);
  await f.storage.drain();
  assert.equal(f.alarmAt, null);
  rule.params.notify_never_reported = true;
  await refresh();
  f.advance(1_000);
  await f.alarm(f.object);
  await f.storage.drain();
  assert.equal(f.alarmAt, Date.parse(clients[0].created_at) + 30_000);
  f.advance(28_000);
  await f.alarm(f.object);
  await f.storage.drain();
  assert.deepEqual(f.events, [['node', '离线告警']]);
  assert.equal(f.states.get('1:node').state.offline_since, clients[0].created_at);
});

test('changing the rule duration recalculates the deadline from the last report', async () => {
  const rule = offlineRule(360);
  const f = fixture({ rules: [rule], clients: [client()] });
  await f.report(f.object);
  await f.storage.drain();
  const lastSeen = f.now;
  f.advance(26_000);
  rule.params.offline_after_sec = 30;
  const response = await f.object.fetch(new Request('https://do/policy-refresh', { method: 'POST' }));
  assert.equal(response.status, 200);
  f.advance(1_000);
  await f.alarm(f.object);
  await f.storage.drain();
  assert.deepEqual(f.events, []);
  assert.equal(f.alarmAt, lastSeen + 30_000);
  f.advance(3_000);
  await f.alarm(f.object);
  await f.storage.drain();
  assert.deepEqual(f.events, [['node', '离线告警']]);
});

test('a report during notification settings lookup suppresses a stale never-reported alert', { timeout: 4000 }, async () => {
  const settingsLookup = Promise.withResolvers();
  const releaseSettings = Promise.withResolvers();
  const f = fixture({
    rules: [offlineRule()], clients: [client()],
    getSettings: async (_db, keys) => {
      if (keys.includes('notification_method')) {
        settingsLookup.resolve();
        await releaseSettings.promise;
      }
      return { record_enabled: 'false' };
    },
  });
  await f.object.fetch(new Request('https://do/policy-refresh', { method: 'POST' }));
  f.advance(1000);
  await f.alarm(f.object);
  await settingsLookup.promise;
  await f.report(f.object);
  releaseSettings.resolve();
  await f.storage.drain();
  assert.deepEqual(f.events, []);
  assert.equal(f.states.size, 0);
});

test('slow accepted offline delivery does not block other nodes or reports and is followed by one recovery', { timeout: 4000 }, async () => {
  const started = Promise.withResolvers();
  const fast = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture({
    rules: [offlineRule()], clients: [client(), client('other')],
    dispatch: async message => {
      if (message.event === '离线告警') {
        if (message.clients === 'node') {
          started.resolve();
          await release.promise;
        } else fast.resolve();
      }
      return true;
    },
  });
  await f.report(f.object);
  await f.report(f.object, 'other');
  await f.storage.drain();
  f.advance(30_000);
  await f.alarm(f.object);
  await Promise.all([started.promise, fast.promise]);
  await f.report(f.object);
  await f.report(f.object);
  release.resolve();
  await f.storage.drain();
  assert.deepEqual(f.events.filter(([uuid]) => uuid === 'node'), [['node', '离线告警'], ['node', '恢复上线']]);
  assert.equal(f.states.get('1:node').last_notified, null);
});

test('failed offline delivery retries without unrelated traffic and does not spin', async () => {
  let attempts = 0;
  const f = fixture({ rules: [offlineRule()], clients: [client()], dispatch: async () => ++attempts > 1 });
  await f.report(f.object);
  await f.storage.drain();
  f.advance(30_000);
  await f.alarm(f.object);
  await f.storage.drain();
  assert.equal(attempts, 1);
  assert.equal(f.states.size, 0);
  assert.equal(f.alarmAt, f.now + 60_000);
  f.advance(60_000);
  await f.alarm(f.cold());
  await f.storage.drain();
  assert.equal(attempts, 2);
  assert.ok(f.states.get('1:node').last_notified);
});
