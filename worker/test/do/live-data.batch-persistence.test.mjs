import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';

function fixture({ failBatch = false } = {}) {
  let now = Date.parse('2026-11-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const storage = createDurableState();
  const batchCalls = [];
  const trafficApplyCalls = [];
  let shouldFail = failBatch;
  const loader = createWorkerLoader({
    globals: { Date: Clock },
    db: {
      getSettingsByKeys: async () => ({ record_enabled: 'true', record_persist_interval_sec: '120' }),
      getSetting: async () => null,
      setSetting: async () => {},
      listAgentPolicies: async () => [],
      listAlertRules: async () => [],
      listPingTasks: async () => [],
      listPingTaskClientTimeouts: async () => [],
      insertAuditLog: async () => {},
      tryClaimAuditThrottle: async () => true,
      updateClient: async () => {},
      applyTrafficSamples: async (_db, client, samples, from, to) => {
        trafficApplyCalls.push({ client, samples, from, to });
        return { up: 0, down: 0, applied: samples.length };
      },
      persistClientReportsBatch: async (_db, inputs) => {
        batchCalls.push(inputs);
        if (shouldFail) {
          throw new Error('Transient DB error');
        }
        return inputs.map(item => ({
          client: item.client,
          ok: true,
          error: null,
          record_persisted: Boolean(item.record || (item.records && item.records.length > 0)),
          ping_rounds: item.pingRounds?.length || 0,
          traffic: null,
        }));
      },
    },
  });
  const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
  const env = { SUPABASE_URL: 'https://example.supabase.co', SUPABASE_SECRET_KEY: 'sb_secret_test' };
  const object = new LiveDataDO(storage.state, env);
  return {
    object,
    storage,
    batchCalls,
    trafficApplyCalls,
    setShouldFail: value => { shouldFail = value; },
    cold: () => new LiveDataDO(storage.state, env),
    get now() { return now; },
    advance: ms => { now += ms; },
  };
}

test('batches multiple nodes into a single RPC and retries durably across failures and cold restarts', async () => {
  const f = fixture({ failBatch: true });
  const sockA = createSocket({ role: 'agent', clientId: 'node-a', clientName: 'Node A', hidden: false });
  const sockB = createSocket({ role: 'agent', clientId: 'node-b', clientName: 'Node B', hidden: false });
  f.object.registerSession(sockA.ws, sockA.ws.deserializeAttachment());
  f.object.registerSession(sockB.ws, sockB.ws.deserializeAttachment());

  await f.object.webSocketMessage(sockA.ws, JSON.stringify({ type: 'report', data: { timestamp: f.now, cpu: 15 } }));
  f.advance(2000);
  await f.object.webSocketMessage(sockB.ws, JSON.stringify({ type: 'report', data: { timestamp: f.now, cpu: 25 } }));

  // Buffered in DO memory only; no batch RPC or pending-queue storage write yet.
  assert.equal(f.batchCalls.length, 0);
  assert.equal(f.storage.values.has('persist:pending:node-a'), false);
  assert.equal(f.storage.values.has('persist:pending:node-b'), false);

  // Advance past the 10s coalescing window and trigger alarm: 1 batch RPC for both nodes, which fails
  // and persists the retry queue to DO storage.
  f.advance(10_000);
  await f.object.alarm();
  assert.equal(f.batchCalls.length, 1);
  assert.deepEqual(Array.from(f.batchCalls[0], item => item.client).sort(), ['node-a', 'node-b']);
  assert.equal(f.storage.values.has('persist:pending:node-a'), true);
  assert.equal(f.storage.values.has('persist:pending:node-b'), true);

  // Simulate DO cold restart while pending items are still buffered in DO storage.
// Simulate DO cold restart while pending items are still buffered in DO storage.
const coldDo = f.cold();

// Wait for cold-start initialization and pending persistence restoration.
await coldDo.alarm();

f.setShouldFail(false);
f.advance(5_000);

// Retry the buffered batch after the simulated time advance.
await coldDo.alarm();

assert.equal(f.batchCalls.length, 2);
assert.deepEqual(
  Array.from(f.batchCalls[1], item => item.client).sort(),
  ['node-a', 'node-b']
);

  assert.equal(f.batchCalls.length, 2);
  assert.deepEqual(Array.from(f.batchCalls[1], item => item.client).sort(), ['node-a', 'node-b']);
  assert.equal(f.storage.values.has('persist:pending:node-a'), false);
  assert.equal(f.storage.values.has('persist:pending:node-b'), false);
});

test('keeps pending batch in memory without DO storage put/delete when Supabase flush succeeds', async () => {
  const f = fixture({ failBatch: false });
  const pendingPuts = [];
  const pendingDeletes = [];
  const origPut = f.storage.state.storage.put.bind(f.storage.state.storage);
  const origDelete = f.storage.state.storage.delete.bind(f.storage.state.storage);

  f.storage.state.storage.put = async (key, value) => {
    const keys = typeof key === 'object' && key !== null ? Object.keys(key) : [key];
    for (const k of keys) {
      if (String(k).startsWith('persist:pending:')) pendingPuts.push(k);
    }
    return origPut(key, value);
  };
  f.storage.state.storage.delete = async key => {
    const keys = Array.isArray(key) ? key : [key];
    for (const k of keys) {
      if (String(k).startsWith('persist:pending:')) pendingDeletes.push(k);
    }
    return origDelete(key);
  };

  const sockA = createSocket({ role: 'agent', clientId: 'node-a', clientName: 'Node A', hidden: false });
  f.object.registerSession(sockA.ws, sockA.ws.deserializeAttachment());
  await f.object.webSocketMessage(sockA.ws, JSON.stringify({ type: 'report', data: { timestamp: f.now, cpu: 15 } }));

  f.advance(10_000);
  await f.object.alarm();

  assert.equal(f.batchCalls.length, 1);
  assert.deepEqual(pendingPuts, []);
  assert.deepEqual(pendingDeletes, []);
});

test('batches cold-start traffic_sample reports into persistClientReportsBatch without calling applyTrafficSamples', async () => {
  const f = fixture({ failBatch: false });
  const sockA = createSocket({ role: 'agent', clientId: 'node-a', clientName: 'Node A', hidden: false });
  const sockB = createSocket({ role: 'agent', clientId: 'node-b', clientName: 'Node B', hidden: false });
  f.object.registerSession(sockA.ws, sockA.ws.deserializeAttachment());
  f.object.registerSession(sockB.ws, sockB.ws.deserializeAttachment());

  await f.object.webSocketMessage(sockA.ws, JSON.stringify({
    type: 'report',
    data: {
      timestamp: f.now,
      cpu: 10,
      traffic_sample: {
        ts: f.now,
        scope: 'all',
        boot: 1000,
        utc_offset: 0,
        interfaces: { eth0: { up: 100, down: 200 } },
      },
    },
  }));
  await f.object.webSocketMessage(sockB.ws, JSON.stringify({
    type: 'report',
    data: {
      timestamp: f.now,
      cpu: 20,
      traffic_sample: {
        ts: f.now,
        scope: 'all',
        boot: 1000,
        utc_offset: 0,
        interfaces: { eth0: { up: 300, down: 400 } },
      },
    },
  }));

  assert.equal(f.trafficApplyCalls.length, 0);
  assert.equal(f.batchCalls.length, 0);

  f.advance(10_000);
  await f.object.alarm();

  assert.equal(f.trafficApplyCalls.length, 0);
  assert.equal(f.batchCalls.length, 1);
  assert.deepEqual(Array.from(f.batchCalls[0], item => item.client).sort(), ['node-a', 'node-b']);
  for (const item of f.batchCalls[0]) {
    assert.equal(item.trafficSamples.length, 1);
    assert.equal(item.trafficFrom, '2026-11-01');
    assert.equal(item.trafficTo, '2026-11-01');
  }
});
