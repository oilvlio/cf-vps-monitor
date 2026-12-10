import assert from 'node:assert/strict';
import test from 'node:test';
import { encryptSetting, readSecretSettings } from '../../src/settings/secrets.ts';

const env = { SETTINGS_ENCRYPTION_KEY: 'test-only-settings-encryption-key-1234567890' };
test('notification settings use randomized authenticated encryption bound to each key', async () => {
  const plaintext = 'private-webhook-credential';
  const a = await encryptSetting('webhook_secret', plaintext, env);
  const b = await encryptSetting('webhook_secret', plaintext, env);
  assert.notEqual(a, b);
  assert.ok(!a.includes(plaintext));
  const noMigration = async () => assert.fail('ciphertext needs no migration');
  assert.deepEqual(await readSecretSettings({ webhook_secret: a }, env, noMigration), { webhook_secret: plaintext });
  await assert.rejects(readSecretSettings({ webhook_password: a }, env, noMigration), /could not be decrypted/);
  await assert.rejects(readSecretSettings({ webhook_secret: a }, { SETTINGS_ENCRYPTION_KEY: 'another-test-only-key-12345678901234567890' }, noMigration), /could not be decrypted/);
  await assert.rejects(readSecretSettings({ webhook_secret: a.slice(0, -4) + 'AAAA' }, env, noMigration), /could not be decrypted/);
  assert.equal(await encryptSetting('site_title', 'title', {}), 'title');
  assert.equal(await encryptSetting('webhook_secret', '', {}), '');
  await assert.rejects(encryptSetting('webhook_secret', plaintext, {}));
});

test('legacy notification values migrate conditionally and return plaintext only to internal callers', async () => {
  const stored = { telegram_bot_token: 'legacy-bot-token', webhook_password: 'legacy-password', site_title: 'title' };
  const migrated = {};
  const result = await readSecretSettings(stored, env, async (name, previous, encrypted) => {
    assert.equal(previous, stored[name]);
    migrated[name] = encrypted;
  });
  assert.deepEqual(result, stored);
  assert.ok(migrated.telegram_bot_token.startsWith('enc:settings:v1:'));
  assert.ok(migrated.webhook_password.startsWith('enc:settings:v1:'));
  assert.equal(Object.hasOwn(migrated, 'site_title'), false);
  assert.deepEqual(await readSecretSettings({ webhook_password: 'old' }, {}, async () => {
    assert.fail('migration must be deferred without encryption key');
  }), { webhook_password: 'old' });
});
