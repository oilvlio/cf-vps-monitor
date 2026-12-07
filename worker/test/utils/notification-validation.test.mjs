import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';
import { sendWebhookMessage } from '../../src/utils/webhook.ts';
import { isValidTelegramBotToken, sendTelegramMessage } from '../../src/utils/telegram.ts';
import { normalizeSettingValue } from '../../src/settings/schema.ts';
import { dispatchNotification } from '../../src/utils/notification-dispatch.ts';
import * as notificationDispatch from '../../src/utils/notification-dispatch.ts';

const token = `1234567890:${'Ab_c-9'.repeat(6)}`;
const notification = { subject: 'test', body: 'test' };

test('all webhook formats stop on permanent HTTP failures and retain transient retries', async () => {
  for (const format of ['generic', 'custom', 'slack', 'discord', 'feishu', 'dingtalk', 'wecom']) {
    for (const status of [301, 400, 401, 403, 404, 422, 408, 429, 500, 503]) {
      let attempts = 0;
      const result = await sendWebhookMessage({
        url: 'https://hooks.example.com/hook', format, retryCount: 3,
      }, notification, { fetch: async () => { attempts++; return new Response('', { status }); } });
      assert.equal(result.ok, false, `${format}:${status}`);
      assert.equal(result.status, status);
      assert.equal(attempts, status >= 500 || status === 408 || status === 429 ? 3 : 1, `${format}:${status}`);
    }
  }
});

test('Telegram token validation accepts URL-safe credentials and rejects malformed URL input', async () => {
  assert.equal(isValidTelegramBotToken(token), true);
  assert.deepEqual(normalizeSettingValue('telegram_bot_token', ` ${token} `), { ok: true, value: token });
  assert.equal(normalizeSettingValue('telegram_bot_token', '').ok, true, 'explicit clearing remains supported');
  for (const bad of ['123:ABC', 'invalid', `bot${token}`, token.replace(':', '/'),
    `${token}/other`, `${token}?query`, `${token}#fragment`, `${token}\n`, `abc:${'a'.repeat(35)}`,
    `123:${'a'.repeat(260)}`]) {
    assert.equal(isValidTelegramBotToken(bad), false, bad);
    // Settings deliberately trim surrounding whitespace before validation.
    if (bad !== `${token}\n`) assert.equal(normalizeSettingValue('telegram_bot_token', bad).ok, false, bad);
  }
  await assert.rejects(sendTelegramMessage('not-a-token', { chat_id: '1', text: 'x', parse_mode: 'HTML' }), /Token/);
  let calls = 0;
  assert.equal(await dispatchNotification(undefined, { telegram_bot_token: 'invalid', telegram_chat_id: '1' }, notification, {
    deps: { sendTelegram: async () => { calls++; return new Response(); } },
  }), false);
  assert.equal(calls, 0, 'invalid stored tokens never reach the sender');
});

test('saving and testing malformed Telegram tokens returns 400 before side effects', async () => {
  let writes = 0;
  let sends = 0;
  const loader = createWorkerLoader({
    db: { getSettingsByKeys: async () => ({}), setSettings: async () => { writes++; } },
    overrides: { 'worker/src/utils/notification-dispatch.ts': {
      ...notificationDispatch,
      dispatchNotification: async () => { sends++; return true; },
    } },
  });
  const { adminRoutes } = loader.load('worker/src/routes/admin.ts');
  for (const path of ['/settings', '/test/sendMessage']) {
    const settings = { telegram_bot_token: '123:bad/path' };
    const response = await adminRoutes.request(`https://monitor.example${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(path === '/settings' ? settings : { settings }),
    }, {});
    assert.equal(response.status, 400, path);
    assert.match(JSON.stringify(await response.json()), /Token/);
  }
  assert.equal(writes, 0);
  assert.equal(sends, 0);
});
