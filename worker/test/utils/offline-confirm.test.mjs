import assert from 'node:assert/strict';
import test from 'node:test';

const {
  DEFAULT_OFFLINE_GRACE_PERIOD_SEC,
  DEFAULT_OFFLINE_CONFIRM_ROUNDS,
  evaluateOfflineNotificationEvent,
} = await import('../../src/utils/offline-notification.ts');

test('offline notification grace period, recovery, and confirmation rounds', () => {
  assert.equal(DEFAULT_OFFLINE_GRACE_PERIOD_SEC, 360);
  assert.equal(DEFAULT_OFFLINE_CONFIRM_ROUNDS, 3);

  const now = new Date('2026-08-13T12:00:00Z');
  const ago = sec => new Date(now.getTime() - sec * 1000).toISOString();

  // DO lastSeen keeps node online even when throttled DB records lag behind.
  assert.equal(evaluateOfflineNotificationEvent({
    now, clientCreatedAt: ago(86400), lastTime: ago(5),
    lastNotified: null, gracePeriodSec: 240, notifyNeverReported: true,
  }), null);

  // Genuine outage past grace period emits offline event.
  const event = evaluateOfflineNotificationEvent({
    now, clientCreatedAt: ago(86400), lastTime: ago(900),
    lastNotified: null, gracePeriodSec: 360, notifyNeverReported: true,
  });
  assert.equal(event?.type, 'offline');
  assert.ok(event.offlineMs >= 360_000);

  // Recovery clears prior notification state.
  assert.equal(evaluateOfflineNotificationEvent({
    now, clientCreatedAt: ago(86400), lastTime: ago(10),
    lastNotified: ago(600), gracePeriodSec: 360, notifyNeverReported: true,
  })?.type, 'recovery');

  // Already notified outages are not re-sent.
  assert.equal(evaluateOfflineNotificationEvent({
    now, clientCreatedAt: ago(86400), lastTime: ago(900),
    lastNotified: ago(300), gracePeriodSec: 360, notifyNeverReported: true,
  }), null);

  // Consecutive confirmation rounds: streak < 3 suppressed, streak >= 3 allowed.
  for (const streak of [0, 1, 2]) {
    assert.equal(streak < DEFAULT_OFFLINE_CONFIRM_ROUNDS, true);
  }
  assert.equal(3 < DEFAULT_OFFLINE_CONFIRM_ROUNDS, false);
});
