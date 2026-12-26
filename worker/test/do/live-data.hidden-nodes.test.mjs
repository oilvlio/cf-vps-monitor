import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';

const row = (uuid, name, hidden, sort) => ({ uuid, name, hidden, sort_order: sort, group: '', tags: '' });
const PUBLIC = row('pub', 'PUBLIC', false, 1);
const SECRET = row('sec', 'SECRET', true, 2);

function fixture(listClients) {
  const data = { rows: [PUBLIC, SECRET] };
  const storage = createDurableState();
  const loader = createWorkerLoader({ db: {
    listClients: listClients ?? (async () => structuredClone(data.rows)),
    getTrafficSnapshot: async () => ({ totals: {}, monthTotals: {} }),
    getSettingsByKeys: async () => ({ record_enabled: 'false' }),
    getSetting: async () => null,
    setSetting: async () => {},
    listAgentPolicies: async () => [],
    listPingTasks: async () => [],
    listAlertRules: async () => [],
    insertAuditLog: async () => {},
    insertHealthEvent: async () => {},
    updateClient: async () => {},
  } });
  const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  return { object, storage, data };
}

const post = (object, path, body) => object.fetch(new Request(`https://do${path}`, {
  method: 'POST', body: body ? JSON.stringify(body) : undefined,
}));

async function view(object, admin) {
  const response = await object.fetch(new Request(`https://do/monitor-nodes?admin=${admin ? 1 : 0}`));
  if (!response.ok) return response.status;
  return (await response.json()).nodes.map(node => `${node.name}:${node.public}`);
}

async function report({ object, storage }, client, basicInfo) {
  const socket = createSocket({ role: 'agent', clientId: client.uuid, clientName: client.name });
  object.registerSession(socket.ws, socket.ws.deserializeAttachment());
  await object.webSocketMessage(socket.ws, JSON.stringify({
    type: 'report', data: { timestamp: Date.now(), cpu: 1, basic_info: basicInfo },
  }));
  await storage.drain();
}

async function assertHiddenStaysPrivate(object) {
  assert.deepEqual(await view(object, false), ['PUBLIC:true']);
  assert.deepEqual(await view(object, true), ['PUBLIC:true', 'SECRET:false']);
}

test('cold DO: an Agent report before any viewer does not expose a hidden node', async () => {
  const f = fixture();
  await report(f, SECRET, { version: '1.2.3' });
  await assertHiddenStaysPrivate(f.object);
});

test('a basic info change after metadata-refresh does not expose a hidden node', async () => {
  const f = fixture();
  await view(f.object, false);
  await post(f.object, '/metadata-refresh');
  await report(f, SECRET, { version: '9.9.9' });
  await assertHiddenStaysPrivate(f.object);
});

test('a single admin push on a cold DO still loads every node', async () => {
  const f = fixture();
  await post(f.object, '/client-meta', { uuid: SECRET.uuid, client: SECRET });
  await assertHiddenStaysPrivate(f.object);
});

test('a node missing from loaded metadata is reloaded from the database', async () => {
  const f = fixture();
  f.data.rows = [PUBLIC];
  assert.deepEqual(await view(f.object, true), ['PUBLIC:true']);
  f.data.rows = [PUBLIC, SECRET];
  await report(f, SECRET, { version: '1.0.0' });
  await assertHiddenStaysPrivate(f.object);
});

test('a load invalidated while in flight is discarded', async () => {
  let release;
  let calls = 0;
  const f = fixture(async () => {
    calls += 1;
    if (calls > 1) return structuredClone([PUBLIC, SECRET]);
    await new Promise(resolve => { release = resolve; });
    return structuredClone([PUBLIC, { ...SECRET, hidden: false }]);
  });
  const pending = view(f.object, false);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await post(f.object, '/metadata-refresh');
  release();
  assert.deepEqual(await pending, ['PUBLIC:true']);
  await assertHiddenStaysPrivate(f.object);
});

test('Agent reports during a load do not force it to run again', async () => {
  let release;
  let calls = 0;
  const f = fixture(async () => {
    calls += 1;
    if (calls === 1) await new Promise(resolve => { release = resolve; });
    return structuredClone([PUBLIC, SECRET]);
  });
  const pending = view(f.object, false);
  while (!release) await new Promise(resolve => setImmediate(resolve));
  await post(f.object, '/client-meta', { uuid: SECRET.uuid, source: 'agent', client: { version: '2.0.0' } });
  release();
  assert.deepEqual(await pending, ['PUBLIC:true']);
  assert.equal(calls, 1);
});

test('a failed load publishes nothing instead of a partial list', async () => {
  const f = fixture(async () => { throw new Error('D1 unavailable'); });
  await report(f, SECRET, { version: '1.0.0' });
  assert.equal(await view(f.object, false), 503);
});

test('a row without the hidden flag is treated as hidden', async () => {
  const f = fixture(async () => [{ uuid: 'unknown', name: 'UNKNOWN' }]);
  assert.deepEqual(await view(f.object, false), []);
});
