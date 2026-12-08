import assert from 'node:assert/strict';
import test from 'node:test';
import { createRuntimeFixture, eventually } from '../test-support/runtime-fixture.mjs';
import { hashAgentToken } from '../src/utils/client.ts';

function receipt(ws, envelope) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { ws.removeEventListener('message', listener); reject(new Error('Missing delivery result')); }, 8000);
    const listener = event => {
      const value = JSON.parse(event.data);
      if (!['ack', 'error'].includes(value.type)) return;
      clearTimeout(timer); ws.removeEventListener('message', listener); resolve(value);
    };
    ws.addEventListener('message', listener);
    ws.send(JSON.stringify(envelope));
  });
}

test('basic-information sync is best-effort on HTTP and retried on a later WebSocket report', { timeout: 90000 }, async t => {
  let failUpdate = true;
  const f = await createRuntimeFixture({ rpcHook: ({ name, phase }) => {
    if (name === 'cfm_update_client' && phase === 'before' && failUpdate) {
      return Response.json({ code: 'SYNTHETIC_UNAVAILABLE', message: 'Synthetic metadata SQL outage' }, { status: 503 });
    }
  } });
  t.after(() => f.close());
  const token = 'synthetic-basic-info-token-'.padEnd(64, '0');
  await f.database.query("insert into clients(uuid,name,token,token_hash,os) values ('basic-info-node','Synthetic basic info',null,$1,'before')", [await hashAgentToken(token)]);
  const storedOs = async () => (await f.database.query("select os from clients where uuid='basic-info-node'")).rows[0].os;
  const post = (path, body) => f.fetch(path, { method: 'POST', headers: {
    'Content-Type': 'application/json', Authorization: `Bearer ${token}`,
  }, body: JSON.stringify(body) });
  t.beforeEach(async () => {
    failUpdate = true;
    await f.database.query("update clients set os='before' where uuid='basic-info-node'");
  });

  await t.test('HTTP report remains live during SQL failure and saves metadata on a later report', async () => {
    const path = '/api/clients/report';
    const basic = { os: 'confirmed-report' };
    const body = { cpu: 21, basic_info: basic };
    const rejected = await post(path, body);
    assert.equal(rejected.status, 200, 'Metadata SQL is outside the HTTP receipt path');
    assert.equal(await storedOs(), 'before');
    failUpdate = false;
    const accepted = await post(path, body);
    assert.equal(accepted.status, 200, await accepted.clone().text());
    await eventually(async () => await storedOs() === basic.os);
  });

  for (const type of ['report', 'reports']) {
    await t.test(`WebSocket ${type} retries basic info on a later report after an error`, async () => {
      const namespace = await f.mf.getDurableObjectNamespace('LIVE_DATA');
      const stub = namespace.get(namespace.idFromName(`basic-info-${type}`));
      const connect = async () => {
        const upgraded = await stub.fetch('https://do/?role=agent&id=basic-info-node&name=Synthetic', {
          headers: { Upgrade: 'websocket' },
        });
        assert.equal(upgraded.status, 101);
        const ws = upgraded.webSocket;
        ws.accept();
        t.after(() => { try { ws.close(); } catch {} });
        return ws;
      };
      const report = { cpu: 22, timestamp: Date.now(), basic_info: { os: `confirmed-${type}` } };
      const envelope = type === 'report' ? { type, data: report } : { type, reports: [report] };
      const rejected = await receipt(await connect(), envelope);
      assert.equal(rejected.type, 'error');
      assert.equal(rejected.code, 'REPORT_TEMPORARY_FAILURE');
      assert.equal(Object.hasOwn(rejected, 'retryable'), false);
      assert.equal(await storedOs(), 'before');
      failUpdate = false;
      assert.equal((await receipt(await connect(), envelope)).type, 'ack');
      assert.equal(await storedOs(), report.basic_info.os);
    });
  }
});
