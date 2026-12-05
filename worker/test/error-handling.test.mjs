import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader, createDurableState, createSocket } from '../test-support/worker-module.mjs';

function capturedConsole() {
  const logs = [];
  return { logs, console: { ...console, error: (...args) => logs.push(args.join(' ')), warn: (...args) => logs.push(args.join(' ')) } };
}

test('global onError returns JSON without exposing exception details or request secrets', async () => {
  const capture = capturedConsole();
  const { app } = createWorkerLoader({ globals: { console: capture.console }, db: {
    getSettingsByKeys: async () => { throw new Error('synthetic backend failure password=hidden-password'); },
  }, expose: { 'worker/src/index.ts': ['app'] } }).load('worker/src/index.ts');
  const response = await app.request('/api/site-logo?token=must-not-log', {}, {});
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Internal Server Error' });
  assert.equal(response.headers.get('Cache-Control'), 'no-store');
  assert.equal(response.headers.get('X-Content-Type-Options'), 'nosniff');
  assert.ok(capture.logs.some(line => line.includes('GET /api/site-logo') && line.includes('synthetic backend failure')));
  assert.ok(capture.logs.every(line => !line.includes('must-not-log')));
  assert.ok(capture.logs.every(line => !line.includes('hidden-password')));
});

test('theme config keeps authentication configuration failures at 500', async () => {
  const capture = capturedConsole();
  const { app } = createWorkerLoader({ globals: { console: capture.console }, expose: { 'worker/src/index.ts': ['app'] } }).load('worker/src/index.ts');
  const response = await app.request('/api/themes/example/config', {
    method: 'PUT', headers: { Cookie: 'cf_monitor_session=a.b.c' }, body: '{}',
  }, {});
  assert.equal(response.status, 500);
  assert.deepEqual(await response.json(), { error: 'Server authentication is not configured' });
});

test('theme config MFA middleware converts malformed JWT cookies to 401 before database work', async () => {
  const { app } = createWorkerLoader({ db: null, expose: { 'worker/src/index.ts': ['app'] } }).load('worker/src/index.ts');
  for (const cookie of ['bad', 'a.%%%.b', 'e30.e30.invalid']) {
    const response = await app.request('/api/themes/example/config', {
      method: 'PUT', headers: { Cookie: `cf_monitor_session=${cookie}`, 'Content-Type': 'application/json' }, body: '{}',
    }, { JWT_SECRET: 'synthetic-secret-'.repeat(4) });
    assert.equal(response.status, 401, cookie);
    assert.deepEqual(await response.json(), { error: 'Unauthorized' });
  }
});

for (const [path, methodName, message] of [
  ['/clients/node/remove', 'deleteClient', '删除客户端失败'],
  ['/clients/node/token/rotate', 'getClientTokenMeta', '重置客户端 Token 失败'],
  ['/ping/reorder', 'reorderPingTasks', '排序失败'],
]) {
  test(`administrative server failure returns 500 and logs context: ${path}`, async () => {
    const capture = capturedConsole();
    const { adminRoutes } = createWorkerLoader({ globals: { console: capture.console }, db: {
      [methodName]: async () => { throw new Error('synthetic database failure'); },
    } }).load('worker/src/routes/admin.ts');
    const response = await adminRoutes.request(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ids: [1] }) }, {});
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: message });
    assert.ok(capture.logs.some(line => line.includes('synthetic database failure')));
  });
}

test('client reorder: a database failure is a 500 with context, validation failures stay 400', async () => {
  const capture = capturedConsole();
  const { adminRoutes } = createWorkerLoader({ globals: { console: capture.console }, db: {
    getClientsByIds: async () => { throw new Error('synthetic database failure'); },
  } }).load('worker/src/routes/admin.ts');
  const post = body => adminRoutes.request('/clients/reorder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, {});
  const failed = await post({ uuids: ['node-a', 'node-b'] });
  assert.equal(failed.status, 500);
  assert.deepEqual(await failed.json(), { error: '排序失败' });
  assert.ok(capture.logs.some(line => line.includes('synthetic database failure')));
  for (const body of [{ uuids: [] }, { uuids: ['node-a', 'node-a'] }]) {
    assert.equal((await post(body)).status, 400, JSON.stringify(body));
  }
});

test('Ping reorder keeps validation failures at 400 without database calls', async () => {
  const { adminRoutes } = createWorkerLoader({ db: { reorderPingTasks: async () => { assert.fail('invalid input reached database'); } } }).load('worker/src/routes/admin.ts');
  for (const body of [{ ids: [] }, { ids: [1, 1] }]) {
    assert.equal((await adminRoutes.request('/ping/reorder', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, {})).status, 400);
  }
});

test('DO HTTP, WebSocket and background failures are logged even if health storage is unavailable', async () => {
  const capture = capturedConsole();
  const storage = createDurableState();
  const { LiveDataDO } = createWorkerLoader({ globals: { console: capture.console } }).load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  await object.fetch(new Request('https://do/live'));
  object.resolveReportClientControl = async () => { throw new Error('synthetic live state failure'); };
  const response = await object.fetch(new Request('https://do/client-report', { method: 'POST', body: JSON.stringify({ uuid: 'node', report: { cpu: 1 } }) }));
  assert.equal(response.status, 503);
  const socket = createSocket({ role: 'agent', clientId: 'node', clientName: 'Node', reportRetry: true });
  object.registerSession(socket.ws, socket.ws.deserializeAttachment());
  await object.webSocketMessage(socket.ws, JSON.stringify({ type: 'report', data: { cpu: 2 } }));
  assert.ok(socket.messages.some(value => value.code === 'REPORT_TEMPORARY_FAILURE'));
  object.getQueryDatabase = () => null;
  object.runBackground('do_record_persistence', Promise.reject(new Error('synthetic background failure')));
  await storage.drain();
  for (const prefix of ['HTTP report failed', 'WebSocket report failed', 'background task failed']) {
    assert.ok(capture.logs.some(line => line.includes(prefix)), prefix);
  }
});
