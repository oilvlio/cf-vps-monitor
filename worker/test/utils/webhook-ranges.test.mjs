import assert from 'node:assert/strict';
import test from 'node:test';
import ranges from '../../../agent/blocked-target-cidrs.json' with { type: 'json' };
import { createWorkerLoader } from '../../test-support/worker-module.mjs';
const { validateWebhookUrl } = createWorkerLoader().load('worker/src/utils/webhook.ts');
test('Webhook rejects every range embedded by the Agent', () => {
  for (const range of ranges) {
    const ip = range.split('/')[0];
    const host = ip.includes(':') ? `[${ip}]` : ip;
    assert.equal(validateWebhookUrl(`https://${host}/hook`).ok, false, range);
  }
  for (const host of ['8.8.8.8', '[2606:4700:4700::1111]', 'hooks.example.com']) {
    assert.equal(validateWebhookUrl(`https://${host}/hook`).ok, true, host);
  }
});
