import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

test('an isolate keeps auth local for at most one minute after token rotation', async () => {
  let now = Date.parse('2026-12-01T00:00:00Z');
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  }

  const token = 'a'.repeat(64);
  let dbHasClient = true;
  const client = { uuid: 'node', name: 'Node', hidden: false, token, token_hash: 'a'.repeat(64) };
  const db = {
    getClientByToken: async () => (dbHasClient ? { ...client } : null),
    getClientIdentityByToken: async () => (dbHasClient ? { ...client } : null),
    markClientTokenUsed: async () => ({ updated: false }),
  };
  const loaderA = createWorkerLoader({ globals: { Date: Clock }, db });
  const loaderB = createWorkerLoader({ globals: { Date: Clock }, db });
  const isolateA = loaderA.load('worker/src/routes/client.ts');
  const isolateB = loaderB.load('worker/src/routes/client.ts');

  assert.equal((await isolateA.getAgentClientByToken(loaderA.database, token)).uuid, 'node');
  assert.equal((await isolateB.getAgentClientByToken(loaderB.database, token)).uuid, 'node');

  // Admin rotates the token in the database; each isolate's cache is stale only
  // until its local TTL elapses (no per-request epoch or DO lookup).
  dbHasClient = false;

  assert.equal((await isolateB.getAgentClientByToken(loaderB.database, token)).uuid, 'node');

  now += 60_001;
  assert.equal(await isolateB.getAgentClientByToken(loaderB.database, token), null);
  assert.equal(await isolateB.getAgentClientIdentityByToken(loaderB.database, token), null);
  assert.equal(await isolateA.getAgentClientByToken(loaderA.database, token), null);
});
