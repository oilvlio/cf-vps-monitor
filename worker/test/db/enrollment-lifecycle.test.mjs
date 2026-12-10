import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, rpc } from '../../../scripts/test-support/postgres.mjs';
import { hashAgentToken } from '../../src/utils/client.ts';

test('enrollment expires, is single-use, and promotes pending on both auth paths', async t => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const old = await hashAgentToken('old-runtime-token');
  const next = await hashAgentToken('new-runtime-token');
  await db.query('insert into clients(uuid,token_hash) values ($1,$2)', ['node', old]);
  const issue = hash => rpc(db, 'cfm_create_enrollment', { input_uuid: 'node', input_hash: hash });
  const enroll = hash => rpc(db, 'cfm_enroll', { input_hash: hash, input_token_hash: next });
  const auth = hash => rpc(db, 'cfm_agent_client_by_token', { input_token_hash: hash });

  await issue('expired');
  await db.query("update enrollment_tokens set expires_at=now()-interval '1 second'");
  assert.equal(await enroll('expired'), false);

  await issue('superseded');
  await issue('active');
  assert.equal(await enroll('superseded'), false);
  assert.equal(await enroll('active'), true);
  assert.equal(await enroll('active'), false);

  assert.equal((await auth(old)).uuid, 'node');
  assert.equal((await rpc(db, 'cfm_agent_client_identity_by_token', { input_token_hash: next })).uuid, 'node');
  assert.equal(await auth(old), null);
  assert.deepEqual(
    (await db.query("select token,token_hash,pending_token_hash from clients where uuid='node'")).rows[0],
    { token: null, token_hash: next, pending_token_hash: null },
  );

  await issue('second');
  const final = await hashAgentToken('final-runtime-token');
  assert.equal(await rpc(db, 'cfm_enroll', { input_hash: 'second', input_token_hash: final }), true);
  assert.equal((await auth(final)).uuid, 'node');
  assert.equal(await auth(next), null);
});
