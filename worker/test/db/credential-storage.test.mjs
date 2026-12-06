import assert from 'node:assert/strict';
import test from 'node:test';
import { createTestDatabase, applyMigration, rpc } from '../../../scripts/test-support/postgres.mjs';
import { hashAgentToken } from '../../src/utils/client.ts';

test('Agent migration hashes legacy tokens; RPCs never authenticate or persist plaintext', async t => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  const token = 'legacy-test-agent-token-123456789';
  await db.query("insert into clients(uuid,token) values ('legacy-token',$1)", [token]);
  assert.equal(await rpc(db, 'cfm_agent_client_by_token', { input_token_hash: 'wrong', input_token: token }), null);
  await applyMigration(db, '2_functions');
  const hash = await hashAgentToken(token);
  assert.deepEqual((await db.query("select token,token_hash from clients where uuid='legacy-token'")).rows[0], { token: null, token_hash: hash });
  assert.equal((await rpc(db, 'cfm_agent_client_identity_by_token', { input_token_hash: hash })).uuid, 'legacy-token');
  assert.equal(await rpc(db, 'cfm_client_token_exists', { input_token_hash: 'wrong', input_token: token }), false);
  const rotated = await rpc(db, 'cfm_rotate_client_token', { input_uuid: 'legacy-token', input_token: token, input_token_hash: 'sha256:rotated' });
  assert.equal(rotated.token, null);
  const created = await rpc(db, 'cfm_create_client', { input_client: { uuid: 'new-token', token, token_hash: hash } });
  assert.equal(created.token, null);
  assert.equal(created.token_hash, hash);
});

test('legacy credential encryption migration does not overwrite a concurrent settings edit', async t => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await db.query("update settings set value='new-secret' where key='turnstile_secret_key'");
  const args = { input_key: 'turnstile_secret_key', input_previous: 'old-secret', input_encrypted: 'enc:settings:v1:iv:data' };
  await rpc(db, 'cfm_encrypt_legacy_setting', args);
  assert.equal((await db.query("select value from settings where key='turnstile_secret_key'")).rows[0].value, 'new-secret');
  await rpc(db, 'cfm_encrypt_legacy_setting', { ...args, input_previous: 'new-secret' });
  assert.equal((await db.query("select value from settings where key='turnstile_secret_key'")).rows[0].value, args.input_encrypted);
});

test('settings RPC rejects plaintext credential writes but permits clearing', async t => {
  const db = await createTestDatabase();
  t.after(() => db.close());
  await assert.rejects(rpc(db, 'cfm_set_settings', { input_settings: { webhook_password: 'plaintext' } }), /encrypted credential update/);
  await rpc(db, 'cfm_set_settings', { input_settings: { webhook_password: '' } });
  assert.equal((await db.query("select value from settings where key='webhook_password'")).rows[0].value, '');
});
