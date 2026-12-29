import assert from 'node:assert/strict';
import test from 'node:test';
import { createD1Database } from '../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';
import { validateAlertRuleInput } from '../../src/utils/notification.ts';
import { normalizeOfflineRuleParams } from '../../src/utils/offline-notification.ts';

test('offline rules ignore legacy params and fall back to the default duration', () => {
  assert.deepEqual(normalizeOfflineRuleParams({ grace_period_sec: 150, confirm_rounds: 2 }), {
    offline_after_sec: 600, notify_never_reported: true,
  });
  assert.deepEqual(normalizeOfflineRuleParams({ grace_period_sec: 360, confirm_rounds: 3, notify_never_reported: false }), {
    offline_after_sec: 600, notify_never_reported: false,
  });
  assert.deepEqual(normalizeOfflineRuleParams(), { offline_after_sec: 600, notify_never_reported: true });
  assert.deepEqual(normalizeOfflineRuleParams({ offline_after_sec: 42, notify_never_reported: false }), {
    offline_after_sec: 42, notify_never_reported: false,
  });
  assert.deepEqual(normalizeOfflineRuleParams({ offline_after_sec: 29 }), {
    offline_after_sec: 600, notify_never_reported: true,
  });
});

test('offline rules save one integer duration with a separate never-reported flag', () => {
  const rule = { kind: 'offline', name: 'Offline' };
  assert.equal(validateAlertRuleInput(rule).rule.params.offline_after_sec, 600);
  for (const seconds of [30, 270, 87480]) {
    const result = validateAlertRuleInput({ ...rule, params: { offline_after_sec: seconds, notify_never_reported: false } });
    assert.deepEqual(result.rule.params, { offline_after_sec: seconds, notify_never_reported: false });
  }
  for (const value of [29, 30.5, 87481, null, '', [], 'invalid']) {
    assert.equal(validateAlertRuleInput({ ...rule, params: { offline_after_sec: value } }).ok, false);
  }
});

test('D1 reads stored offline rules with canonical params without rewriting them', async () => {
  const d1 = createD1Database();
  const db = createWorkerLoader({ db: null }).load('worker/src/db/d1/client.ts');
  try {
    await db.ensureD1Schema(d1);
    const stored = { offline_after_sec: 270, notify_never_reported: false };
    await d1.prepare('INSERT INTO alert_rules (kind, name, params) VALUES (?, ?, ?)')
      .bind('offline', 'Stored', JSON.stringify(stored)).run();
    const [rule] = await db.listD1AlertRules(d1);
    assert.deepEqual({ ...rule.params }, stored);
    assert.deepEqual(JSON.parse(d1.query('SELECT params FROM alert_rules')[0].params), stored);
    await db.updateD1AlertRule(d1, rule.id, { params: { offline_after_sec: 300, notify_never_reported: false } });
    assert.deepEqual(JSON.parse(d1.query('SELECT params FROM alert_rules')[0].params), {
      offline_after_sec: 300, notify_never_reported: false,
    });
  } finally {
    d1.close();
  }
});
