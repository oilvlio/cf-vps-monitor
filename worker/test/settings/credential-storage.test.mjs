import assert from 'node:assert/strict';
import test from 'node:test';
import { createD1Database } from '../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const PREFIX = 'enc:settings:v1:';
const loader = createWorkerLoader({ db: null });
const queries = loader.load('worker/src/db/queries.ts');

function connection(env) {
  const d1 = createD1Database();
  return { database: { env, d1, rollupD1: createD1Database() }, d1 };
}

const ENV = { SETTINGS_ENCRYPTION_KEY: 'test-only-settings-encryption-key-1234567890' };

test('notification credentials are encrypted at rest and returned as plaintext', async t => {
  const { database, d1 } = connection(ENV);
  t.after(() => d1.close());

  await queries.setSettings(database, {
    notification_method: 'webhook',
    webhook_url: 'https://hooks.example.com/secret-path',
    telegram_bot_token: '123456:ABC-secret',
    webhook_body_template: '{"message":"{{message}}","title":"{{title}}"}',
    webhook_retry_count: '2',
  });

  const raw = Object.fromEntries(d1.query('select key, value from settings').map(r => [r.key, r.value]));
  assert.equal(raw.notification_method, 'webhook');
  assert.equal(raw.webhook_retry_count, '2');
  for (const key of ['webhook_url', 'telegram_bot_token', 'webhook_body_template']) {
    assert.ok(raw[key].startsWith(PREFIX), `${key} is stored encrypted`);
  }
  assert.ok(!raw.webhook_url.includes('secret-path'));
  assert.ok(!raw.telegram_bot_token.includes('ABC-secret'));

  const keys = ['notification_method', 'webhook_url', 'telegram_bot_token', 'webhook_body_template'];
  for (const fresh of [true, false]) {
    const read = await queries.getSettingsByKeys(database, keys, fresh);
    assert.equal(read.webhook_url, 'https://hooks.example.com/secret-path');
    assert.equal(read.telegram_bot_token, '123456:ABC-secret');
    assert.equal(read.webhook_body_template, '{"message":"{{message}}","title":"{{title}}"}');
    assert.equal(read.notification_method, 'webhook');
  }
  const all = await queries.getAllSettings(database);
  assert.equal(all.webhook_url, 'https://hooks.example.com/secret-path');
});

test('empty credential values stay empty and already-encrypted values are not encrypted twice', async t => {
  const { database, d1 } = connection(ENV);
  t.after(() => d1.close());

  await queries.setSettings(database, { webhook_secret: 'hmac-secret' });
  const stored = d1.query("select value from settings where key = 'webhook_secret'")[0].value;
  await queries.setSettings(database, { webhook_secret: stored, telegram_bot_token: '' });

  assert.equal(d1.query("select value from settings where key = 'webhook_secret'")[0].value, stored);
  assert.equal(d1.query("select value from settings where key = 'telegram_bot_token'")[0].value, '');
  assert.equal((await queries.getSettingsByKeys(database, ['webhook_secret'], true)).webhook_secret, 'hmac-secret');
});

test('saving credentials without SETTINGS_ENCRYPTION_KEY fails loudly instead of storing plaintext', async t => {
  const { database, d1 } = connection({});
  t.after(() => d1.close());

  await assert.rejects(
    queries.setSettings(database, { telegram_bot_token: '123456:ABC-secret' }),
    /SETTINGS_ENCRYPTION_KEY/,
  );
  // 非凭据设置不需要密钥。
  await queries.setSettings(database, { notification_method: 'none' });
  // 失败的保存没有落任何明文（库里只剩建表时播种的空默认值）。
  const stored = d1.query("select value from settings where key = 'telegram_bot_token'");
  assert.ok(stored.every(row => row.value === ''));
});

test('legacy plaintext values pass through reads unchanged', async t => {
  const { database, d1 } = connection(ENV);
  t.after(() => d1.close());
  const d1Client = loader.load('worker/src/db/d1/client.ts');
  await d1Client.ensureD1Schema(d1);
  d1.exec("insert into settings(key, value) values ('webhook_username', 'legacy-user')");
  assert.equal((await queries.getSettingsByKeys(database, ['webhook_username'], true)).webhook_username, 'legacy-user');
});
