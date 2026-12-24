import assert from 'node:assert/strict';
import test from 'node:test';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

const DEFAULT_TEMPLATE = '{"message":"{{message}}","title":"{{title}}"}';
const TOKEN = '123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw';

function setup({ stored = {}, failSave } = {}) {
  const saved = [];
  const audits = [];
  const jobs = [];
  const loader = createWorkerLoader({
    db: {
      getSettingsByKeys: async () => stored,
      setSettings: async (_database, settings) => {
        if (failSave) throw failSave;
        saved.push(settings);
      },
      insertAuditLog: async (_database, _user, action, detail) => { audits.push({ action, detail }); },
    },
  });
  const { adminRoutes } = loader.load('worker/src/routes/admin.ts');
  const put = async body => {
    const response = await adminRoutes.request('https://monitor.example/alert-channels', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }, {}, { waitUntil: job => jobs.push(job), passThroughOnException() {} });
    await Promise.all(jobs);
    return { response, json: await response.json() };
  };
  return { put, saved, audits };
}

// 浏览器 GET /alert-channels 得到的就是这份（敏感键已脱敏），页面原样回传整个表单。
const redactedForm = overrides => ({
  notification_method: 'telegram',
  webhook_format: 'generic',
  webhook_method: 'POST',
  webhook_content_type: 'application/json',
  webhook_body_template: DEFAULT_TEMPLATE,
  webhook_username: '',
  webhook_retry_count: '1',
  telegram_bot_token_set: 'false',
  telegram_bot_token_preview: '',
  webhook_url_set: 'false',
  webhook_url_host: '',
  ...overrides,
});

test('switching notifications off saves only the changed key (regression: used to return 500)', async () => {
  const { put, saved, audits } = setup();
  const { response, json } = await put(redactedForm({ notification_method: 'none' }));
  assert.equal(response.status, 200);
  assert.deepEqual(json, { success: true, changed: 1, noop: false });
  assert.deepEqual(saved, [{ notification_method: 'none' }]);
  assert.deepEqual(audits, [{ action: 'settings_edit', detail: '修改通知渠道: notification_method' }]);
});

test('saving the unchanged form is a no-op and writes nothing', async () => {
  const { put, saved } = setup();
  const { response, json } = await put(redactedForm());
  assert.equal(response.status, 200);
  assert.equal(json.noop, true);
  assert.deepEqual(saved, []);
});

test('typed credentials are saved; blank or masked credential fields mean "unchanged"', async () => {
  const { put, saved, audits } = setup();
  const { response } = await put(redactedForm({
    telegram_bot_token: TOKEN,
    telegram_chat_id: '-1001234567890',
    webhook_secret: '',
    webhook_password: '********',
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(saved, [{ telegram_bot_token: TOKEN, telegram_chat_id: '-1001234567890' }]);
  // 审计只记键名，不含凭据值。
  assert.ok(!audits[0].detail.includes(TOKEN));
});

test('an explicit *_clear flag removes a stored credential', async () => {
  const { put, saved } = setup({ stored: { telegram_bot_token: TOKEN } });
  const { response } = await put(redactedForm({ telegram_bot_token: '', telegram_bot_token_clear: true }));
  assert.equal(response.status, 200);
  assert.deepEqual(saved, [{ telegram_bot_token: '' }]);
});

test('a missing encryption key yields an actionable error instead of a bare 500', async () => {
  const { put } = setup({ failSave: new Error('SETTINGS_ENCRYPTION_KEY must be at least 32 bytes') });
  const { response, json } = await put(redactedForm({ notification_method: 'none' }));
  assert.equal(response.status, 500);
  assert.match(json.error, /SETTINGS_ENCRYPTION_KEY/);
});

test('invalid values are still rejected with details', async () => {
  const { put, saved } = setup();
  const { response } = await put(redactedForm({ webhook_retry_count: '9' }));
  assert.equal(response.status, 400);
  assert.deepEqual(saved, []);
});
