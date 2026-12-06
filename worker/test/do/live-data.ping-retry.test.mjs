import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createWorkerLoader } from '../../test-support/worker-module.mjs';

const RETRY_PREFIX = 'ping-retry:';
const BASE_DELAY_MS = 15_000;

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
    expose: { 'worker/src/do/live-data.ts': ['PING_RETRY_MAX_ATTEMPTS', 'PING_RETRY_MAX_RESULTS'] },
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

test('a failed Ping batch is retried from storage without blocking later rounds', async () => {
  let failing = true;
  const f = fixture({ overrides: {
    insertPingSnapshot: async (_database, client, time, results) => {
      if (failing) throw new Error('synthetic database outage');
      f.inserts.push({ client, time, results });
    },
  } });
  await f.object.httpClientsReady;
  const first = f.now;
  const second = first + 120_000;
  await assert.rejects(
    f.object.persistPingResultsFromReports('node-a', batch(41, first), first),
    /synthetic database outage/,
  );
  const queued = await f.state.state.storage.get(`${RETRY_PREFIX}node-a`);
  assert.equal(queued.rounds.length, 1, 'the acknowledged batch is retained');
  assert.equal(queued.attempts, 0);
  assert.equal(queued.nextAttemptAt, f.now + BASE_DELAY_MS, 'retry is delayed instead of hammering the database');

  // The database is healthy again: a new observation persists straight away
  // instead of waiting behind the queued retry.
  failing = false;
  await f.object.persistPingResultsFromReports('node-a', batch(42, second), second);
  assert.equal(f.inserts.length, 1, 'new rounds are not blocked by the pending retry');
  assert.deepEqual(f.inserts.map(row => row.results[0].value), [42]);

  f.advance(BASE_DELAY_MS);
  await f.object.alarm();
  await f.state.drain();

  const rows = f.inserts.map(row => ({ at: new Date(row.time).getTime(), value: row.results[0].value }));
  rows.sort((a, b) => a.at - b.at);
  assert.deepEqual(rows, [{ at: first, value: 41 }, { at: second, value: 42 }]);
  assert.equal(await f.state.state.storage.get(`${RETRY_PREFIX}node-a`), undefined);
});

test('Ping retries stop after the bounded attempt budget', async () => {
  let attempts = 0;
  const f = fixture({ overrides: {
    insertPingSnapshot: async () => { attempts += 1; throw new Error('synthetic database outage'); },
  } });
  await f.object.httpClientsReady;
  const stamp = f.now;
  await assert.rejects(f.object.persistPingResultsFromReports('node-b', batch(41, stamp), stamp));

  for (let index = 0; index < 10; index += 1) {
    const queued = await f.state.state.storage.get(`${RETRY_PREFIX}node-b`);
    if (!queued) break;
    f.advance(Math.max(1, queued.nextAttemptAt - f.now));
    await f.object.alarm();
    await f.state.drain();
  }

  assert.equal(await f.state.state.storage.get(`${RETRY_PREFIX}node-b`), undefined);
  assert.equal(attempts, f.module.PING_RETRY_MAX_ATTEMPTS + 1, 'only the bounded number of retries ran');
});

test('the retry queue keeps only the newest bounded number of Ping samples', async () => {
  const f = fixture({ overrides: {
    insertPingSnapshot: async () => { throw new Error('synthetic database outage'); },
  } });
  await f.object.httpClientsReady;
  const stamp = f.now;
  const raw = Array.from({ length: 50 }, (_, index) => ({ task_id: 1, value: 10 + index, timestamp: stamp }));

  await assert.rejects(f.object.persistPingResultsFromReports(
    'node-c', [{ report: { ping_results: raw }, reportTime: stamp }], stamp,
  ));
  for (let index = 1; index < 12; index += 1) {
    await assert.rejects(f.object.persistPingResultsFromReports(
      'node-c', [{ report: { ping_results: raw }, reportTime: stamp + index }], stamp + index,
    ));
  }

  const queued = await f.state.state.storage.get(`${RETRY_PREFIX}node-c`);
  const total = queued.rounds.reduce((count, round) => count + round.results.length, 0);
  assert.ok(total <= f.module.PING_RETRY_MAX_RESULTS, `queued ${total} results`);
  assert.equal(queued.rounds.at(-1).reportTime, stamp + 11, 'the newest batch is kept');
  assert.ok(queued.rounds[0].reportTime > stamp, 'the oldest batches are trimmed first');
});
