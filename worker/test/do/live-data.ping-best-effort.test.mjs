import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createWorkerLoader } from '../../test-support/worker-module.mjs';

function fixture({ overrides = {} } = {}) {
  let now = Date.parse('2027-01-15T00:00:00.000Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }
  const state = createDurableState();
  const inserts = [];
  const db = {
    getSettingsByKeys: async () => ({ record_enabled: 'true', ping_record_persist_interval_sec: '120' }),
    getHistoryStorageBytes: async () => ({ live_rows: 0, allocated_bytes: 0, total: 0 }),
    listPingTasks: async () => [{
      id: 1, name: 'Task 1', type: 'tcp', target: 'example.test:443',
      all_clients: true, clients: [], interval_sec: 120,
    }],
    insertPingSnapshot: async (_database, client, time, results) => {
      inserts.push({ client, time, results });
    },
    getSetting: async () => null,
    setSetting: async () => {},
    tryClaimAuditThrottle: async () => true,
    insertAuditLog: async () => {},
    ...overrides,
  };
  const loader = createWorkerLoader({
    db,
    globals: { Date: Clock },
  });
  const module = loader.load('worker/src/do/live-data.ts');
  const object = new module.LiveDataDO(state.state, {});
  return {
    object, state, inserts, module,
    get now() { return now; },
    advance(ms) { now += ms; },
  };
}

function batch(value, stamp) {
  return [{ report: { ping_results: [{ task_id: 1, value, timestamp: stamp }] }, reportTime: stamp }];
}

test('a failed Ping batch is not retained or replayed after recovery, alarms or cold start', async () => {
  let failing = true;
  let attempts = 0;
  const f = fixture({ overrides: {
    insertPingSnapshot: async (_database, client, time, results) => {
      attempts++;
      if (failing) throw new Error('synthetic database outage');
      f.inserts.push({ client, time, results });
    },
  } });
  await f.object.httpClientsReady;
  const first = f.now;
  await assert.rejects(f.object.persistPingResultsFromReports('node-a', batch(41, first), first));
  assert.equal(attempts, 1);
  assert.ok(![...f.state.values.keys()].some(key => key.startsWith('ping-')));
  failing = false;
  f.advance(15_000);
  await f.object.alarm();
  await f.state.drain();
  assert.equal(attempts, 1, 'alarm never retries failed Ping SQL');
  const restored = new f.module.LiveDataDO(f.state.state, {});
  await restored.httpClientsReady;
  await restored.alarm();
  await f.state.drain();
  assert.equal(attempts, 1, 'cold start never replays old Ping batches');
  await restored.persistPingResultsFromReports('node-a', batch(42, f.now), f.now);
  assert.deepEqual(f.inserts.map(row => row.results[0].value), [42]);
});

test('every valid observed Ping is saved without interval thinning or per-task DO state', async () => {
  const f = fixture();
  await f.object.httpClientsReady;
  const stamp = f.now;
  await f.object.persistPingResultsFromReports('node-a', [
    ...batch(40, stamp), ...batch(41, stamp + 1000), ...batch(42, stamp + 2000),
  ], stamp + 2000);
  assert.deepEqual(f.inserts.map(row => row.results[0].value), [40, 41, 42]);
  assert.deepEqual(f.inserts.map(row => Date.parse(row.time)), [stamp, stamp + 1000, stamp + 2000]);
  assert.ok(![...f.state.values.keys()].some(key => key.startsWith('ping-')), 'no interval or retry records');
  const restored = new f.module.LiveDataDO(f.state.state, {});
  await restored.httpClientsReady;
  await restored.persistPingResultsFromReports('node-a', batch(43, stamp + 3000), stamp + 3000);
  assert.equal(f.inserts.at(-1).results[0].value, 43);
});

test('old retry records are ignored rather than replayed after upgrading', async () => {
  const f = fixture();
  await f.object.httpClientsReady;
  f.state.values.set('ping-retry:node-a', { attempts: 0, nextAttemptAt: f.now, receivedAt: f.now,
    rounds: [{ reportTime: f.now, results: [{ task_id: 1, value: 99 }] }] });
  const restored = new f.module.LiveDataDO(f.state.state, {});
  await restored.httpClientsReady;
  await restored.alarm();
  await f.state.drain();
  assert.equal(f.inserts.length, 0);
});

test('waiting SQL serializes one client without thinning new samples or blocking another client', async () => {
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const f = fixture({ overrides: {
    insertPingSnapshot: async (_database, client, time, results) => {
      if (client === 'node-a' && results[0].value === 41) {
        entered.resolve();
        await release.promise;
      }
      f.inserts.push({ client, time, results });
    },
  } });
  await f.object.httpClientsReady;
  const first = f.object.persistPingResultsFromReports('node-a', batch(41, f.now), f.now);
  await entered.promise;
  const second = f.object.persistPingResultsFromReports('node-a', batch(42, f.now + 1), f.now + 1);
  try {
    await f.object.persistPingResultsFromReports('node-b', batch(43, f.now), f.now);
    assert.deepEqual(f.inserts.map(row => row.client), ['node-b']);
  } finally {
    release.resolve();
  }
  await Promise.all([first, second]);
  assert.deepEqual(f.inserts.filter(row => row.client === 'node-a').map(row => row.results[0].value), [41, 42]);
});

test('format and task ownership checks remain despite removing interval decisions', async () => {
  const f = fixture({ overrides: { listPingTasks: async () => [
    { id: 1, all_clients: false, clients: ['node-a'], interval_sec: 120 },
  ] } });
  await f.object.httpClientsReady;
  await f.object.persistPingResultsFromReports('node-b', batch(41, f.now), f.now);
  await f.object.persistPingResultsFromReports('node-a', batch(-2, f.now), f.now);
  assert.equal(f.inserts.length, 0);
  await f.object.persistPingResultsFromReports('node-a', batch(-1, f.now), f.now);
  assert.equal(f.inserts.length, 1, 'loss samples remain valid');
});
