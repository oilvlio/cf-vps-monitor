import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';

function fixture() {
  let now = Date.parse('2026-11-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const storage = createDurableState();
  const loader = createWorkerLoader({
    globals: { Date: Clock },
    db: {
      getSettingsByKeys: async () => ({ record_enabled: 'false' }),
      getSetting: async () => null,
      setSetting: async () => {},
      listAgentPolicies: async () => [],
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
    cold: () => new LiveDataDO(storage.state, {}),
    get now() { return now; },
    advance: ms => { now += ms; },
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

test('offline alarm does not persist stale offline state when a report arrives during delivery', async () => {
  let now = Date.parse('2026-11-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  let release;
  let onDelivery;
  const deliveryStarted = new Promise(resolve => { onDelivery = resolve; });
  const pendingDelivery = new Promise(resolve => { release = resolve; });
  const writes = [];
  const rule = { id: 1, enabled: true, kind: 'offline', scope: { mode: 'all' }, params: { grace_period_sec: 30, confirm_rounds: 1 } };
  const client = { uuid: 'node', name: 'Node', group: '', created_at: new Date(now - 60000).toISOString() };
  const loader = createWorkerLoader({
    globals: { Date: Clock },
    overrides: { 'worker/src/utils/notification-dispatch.ts': {
      NOTIFICATION_DISPATCH_SETTING_KEYS: [],
      dispatchNotification: async () => { onDelivery(); await pendingDelivery; return true; },
    } },
    db: {
      getSettingsByKeys: async () => ({}), getSetting: async () => null, setSetting: async () => {},
      listAgentPolicies: async () => [], listAlertRules: async () => [rule], listPingTasks: async () => [],
      listAlertStates: async () => [], listScheduledClientRows: async () => [client],
      upsertAlertState: async (...args) => { writes.push(args); }, insertAuditLog: async () => {}, updateClient: async () => {},
    },
  });
  const storage = createDurableState();
  const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  await object.stateReady;
  // Seed liveness and alert context directly to isolate the delivery race.
  object.lastSeenAt.set('node', now - 31000);
  object.agentPoliciesCache = { policies: [], alertRules: [rule], expiresAt: now + 60000 };
  object.alertStatesLoaded = true;
  object.offlineClientsCache = [client];
  now += 1000;

  const evaluation = object.evaluateOfflineAlertsFromAlarm(now);
  await deliveryStarted;
  object.lastSeenAt.set('node', now);
  release();
  await evaluation;

  assert.equal(writes.some(([, , , , state]) => state?.offline_since), false);
});
