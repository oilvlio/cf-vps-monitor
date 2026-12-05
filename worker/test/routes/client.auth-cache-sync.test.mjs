import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createWorkerLoader } from '../../test-support/worker-module.mjs';

test('an isolate drops its local auth cache when another isolate rotates the token', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  const token = 'a'.repeat(64);
  const storage = createDurableState();
  const doLoader = createWorkerLoader({ globals: { Date: Clock } });
  const { LiveDataDO } = doLoader.load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  const post = (path, body) => object.fetch(new Request(`https://do${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
  const tokenHash = await doLoader.load('worker/src/utils/client.ts').hashAgentToken(token);
  const client = { uuid: 'node', name: 'Node', hidden: false, token: '', token_hash: tokenHash };
  await post('/agent-auth', { client });

  const env = { LIVE_DATA: { idFromName: value => value, get: () => ({ fetch: request => object.fetch(request) }) } };
  let dbHasClient = true;
  const db = {
    getClientByToken: async () => (dbHasClient ? { ...client, token } : null),
    getClientIdentityByToken: async () => (dbHasClient ? { ...client, token } : null),
    markClientTokenUsed: async () => ({ updated: false }),
  };
  const loaderA = createWorkerLoader({ globals: { Date: Clock }, db });
  const loaderB = createWorkerLoader({ globals: { Date: Clock }, db });
  const isolateA = loaderA.load('worker/src/routes/client.ts');
  const isolateB = loaderB.load('worker/src/routes/client.ts');

  assert.equal((await isolateA.getAgentClientByToken(loaderA.database, token, env)).uuid, 'node');
  assert.equal((await isolateB.getAgentClientByToken(loaderB.database, token, env)).uuid, 'node');

  // Admin rotates the token through the shared DO (a different "isolate").
  await post('/agent-auth', { client: { ...client, token_hash: 'b'.repeat(64) } });
  dbHasClient = false;

  // Staleness is bounded: the local cache may answer until the next epoch check.
  assert.equal((await isolateB.getAgentClientByToken(loaderB.database, token, env)).uuid, 'node');

  now += 5_001;
  assert.equal(await isolateB.getAgentClientByToken(loaderB.database, token, env), null);
  assert.equal(await isolateB.getAgentClientIdentityByToken(loaderB.database, token, env), null);
});
