import assert from 'node:assert/strict';
import test from 'node:test';
import { createD1Database } from '../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

// 生产 TS 模块用无扩展名导入，经测试 loader 执行；只替换外部 I/O（这里不需要）。
const loader = createWorkerLoader({ db: null });
const d1 = loader.load('worker/src/db/d1/client.ts');
const { hashAgentToken } = loader.load('worker/src/utils/client.ts');

// 节点凭据与 enrollment 已迁到 D1（DB），Supabase 不再保存 clients。

test('final schema stores hash-only credentials without plaintext token column', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  await d1.ensureD1Schema(db);
  assert.equal(db.query("select 1 from pragma_table_info('clients') where name = 'token'").length, 0);
  const created = await d1.createD1Client(db, { uuid: 'hash-only' });
  assert.equal(Object.hasOwn(created, 'token'), false);
  assert.equal(db.query("select token_hash from clients where uuid = 'hash-only'")[0].token_hash, null);
  assert.ok(!created.token_hash, 'no credential is exposed for a client without a token');
});

test('enrollment expires, is single-use, and promotes pending on both auth paths', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  const old = await hashAgentToken('old-runtime-token');
  const next = await hashAgentToken('new-runtime-token');
  await d1.createD1Client(db, { uuid: 'node', token_hash: old });
  const issue = code => d1.createD1Enrollment(db, 'node', code);
  const enroll = (code, tokenHash) => d1.enrollD1Client(db, code, tokenHash);
  const auth = token => d1.getD1ClientIdentityByToken(db, token);

  assert.equal(await issue('expired'), true);
  db.exec("update enrollment_tokens set expires_at = '2000-01-01T00:00:00.000Z'");
  assert.equal(await enroll('expired', next), false);

  await issue('superseded');
  await issue('active');
  assert.equal(await enroll('superseded', next), false);
  assert.equal(await enroll('active', next), true);
  assert.equal(await enroll('active', next), false);

  assert.equal((await auth('old-runtime-token')).uuid, 'node');
  assert.equal((await auth('new-runtime-token')).uuid, 'node');
  assert.equal(await auth('old-runtime-token'), null);
  assert.deepEqual(
    db.query("select token_hash, pending_token_hash from clients where uuid = 'node'")[0],
    { token_hash: next, pending_token_hash: null },
  );

  await issue('second');
  const final = await hashAgentToken('final-runtime-token');
  assert.equal(await enroll('second', final), true);
  assert.equal((await auth('final-runtime-token')).uuid, 'node');
  assert.equal(await auth('new-runtime-token'), null);
});
