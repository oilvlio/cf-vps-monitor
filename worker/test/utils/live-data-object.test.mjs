import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

function load() {
  return createWorkerLoader({}).load('worker/src/utils/live-data-object.ts');
}

function namespace({ validIds = [] } = {}) {
  const calls = [];
  return {
    calls,
    idFromName: name => { calls.push(['name', name]); return `name:${name}`; },
    idFromString: id => {
      calls.push(['string', id]);
      if (!validIds.includes(id)) throw new Error('Invalid Durable Object ID');
      return `id:${id}`;
    },
    get: (id, options) => { calls.push(['get', id, options]); return { id }; },
  };
}

test('uses the configured object id when LIVE_DATA_OBJECT_ID is set', async () => {
  const { liveDataStub } = load();
  const ns = namespace({ validIds: ['abc'] });
  const stub = await liveDataStub({ LIVE_DATA: ns, LIVE_DATA_OBJECT_ID: ' abc ' });
  assert.equal(stub.id, 'id:abc');
  assert.ok(!ns.calls.some(c => c[0] === 'name'));
});

test('falls back to the fixed named object when no id is configured', async () => {
  const { liveDataStub } = load();
  const ns = namespace();
  const stub = await liveDataStub({ LIVE_DATA: ns });
  assert.equal(stub.id, 'name:global');
});

test('throws instead of silently switching objects when the configured id is invalid', async () => {
  const { liveDataStub } = load();
  await assert.rejects(
    liveDataStub({ LIVE_DATA: namespace(), LIVE_DATA_OBJECT_ID: 'someone-elses-id' }),
    /not a valid Durable Object ID/,
  );
});
