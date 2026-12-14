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
  assert.deepEqual(await readSecretSettings({ webhook_secret: a }, env), { webhook_secret: plaintext });
  await assert.rejects(readSecretSettings({ webhook_password: a }, env), /could not be decrypted/);
  await assert.rejects(readSecretSettings({ webhook_secret: a }, { SETTINGS_ENCRYPTION_KEY: 'another-test-only-key-12345678901234567890' }), /could not be decrypted/);
  await assert.rejects(readSecretSettings({ webhook_secret: a.slice(0, -4) + 'AAAA' }, env), /could not be decrypted/);
  assert.equal(await encryptSetting('site_title', 'title', {}), 'title');
  assert.equal(await encryptSetting('webhook_secret', '', {}), '');
  await assert.rejects(encryptSetting('webhook_secret', plaintext, {}));
});
