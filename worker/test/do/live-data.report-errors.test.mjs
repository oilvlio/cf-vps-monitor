import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';

test('temporary report failure is reported and closes the socket without retry fields', async () => {
  const storage = createDurableState();
  const { LiveDataDO } = createWorkerLoader({ db: { getSettingsByKeys: async () => ({}), getSetting: async () => null } }).load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  await object.stateReady;
  const socket = createSocket({ role: 'agent', clientId: 'fixture' });
  object.handleMessage = async () => { throw new Error('private database diagnostic'); };
  await object.webSocketMessage(socket.ws, JSON.stringify({ type: 'report', data: { cpu: 1 } }));
  assert.equal(socket.messages[0].code, 'REPORT_TEMPORARY_FAILURE');
  assert.equal(Object.hasOwn(socket.messages[0], 'retryable'), false);
  assert.equal(Object.hasOwn(socket.messages[0], 'retry_after_ms'), false);
  assert.doesNotMatch(JSON.stringify(socket.messages), /private database/);
  assert.equal(socket.ws.readyState, 3);
});

test('malformed payload is rejected before server work and flat legacy reports remain valid', async () => {
  const storage = createDurableState();
  const { LiveDataDO } = createWorkerLoader({ db: { getSettingsByKeys: async () => ({}), getSetting: async () => null } }).load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  await object.stateReady;
  const socket = createSocket({ role: 'agent', clientId: 'fixture' });
  let accepted = 0;
  object.handleMessage = async () => { accepted++; };
  for (const raw of ['{', 'null', '{"type":"unknown"}', '{"type":"reports","reports":[]}', '{"type":"report","data":42}']) {
    await object.webSocketMessage(socket.ws, raw);
    assert.equal(socket.messages.at(-1).code, 'REPORT_REJECTED');
    assert.equal(Object.hasOwn(socket.messages.at(-1), 'retryable'), false);
  }
  assert.equal(accepted, 0);
  await object.webSocketMessage(socket.ws, '{"type":"report","cpu":1}');
  assert.equal(accepted, 1);
});
