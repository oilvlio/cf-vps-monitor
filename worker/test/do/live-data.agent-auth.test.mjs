import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createWorkerLoader } from '../../test-support/worker-module.mjs';

test('rotating an auth snapshot revokes the old hash and removal revokes the new hash', async () => {
  const storage = createDurableState();
  const { LiveDataDO } = createWorkerLoader().load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  const post = (path, body) => object.fetch(new Request(`https://do${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const epoch = async () => (await (await object.fetch(new Request('https://do/agent-auth/epoch'))).json()).epoch;
  const initialEpoch = await epoch();
  const client = { uuid: 'node', name: 'node', hidden: false, token_hash: 'old' };
  await post('/agent-auth', { client });
  const upsertEpoch = await epoch();
  assert.ok(upsertEpoch > initialEpoch, 'control-plane auth writes must advance the cache epoch');
  await post('/agent-auth', { client: { ...client, token_hash: 'new' } });
  assert.equal((await post('/agent-auth/lookup', { token_hash: 'old' })).status, 404);
  assert.equal((await post('/agent-auth/lookup', { token_hash: 'new' })).status, 200);
  // Old deployments may already contain orphaned snapshots: reject and clean them.
  storage.values.set('agent-auth:orphan', { ...client, token_hash: 'orphan' });
  assert.equal((await post('/agent-auth/lookup', { token_hash: 'orphan' })).status, 404);
  assert.equal(storage.values.has('agent-auth:orphan'), false);
  await post('/agent-auth/remove', { uuid: 'node' });
  assert.equal((await post('/agent-auth/lookup', { token_hash: 'new' })).status, 404);
  assert.ok(await epoch() > upsertEpoch, 'removal must advance the cache epoch');
});
