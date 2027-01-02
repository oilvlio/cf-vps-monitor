import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizeLivePollConfig } from '../../../frontend/src/contexts/livePolling.ts';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';
import { validatePolicyPatch } from '../../src/policy/schema.ts';

test('active policy and HTTP polling accept half-second steps, with a 3s default', () => {
  for (const seconds of [1, 1.5, 3, 299.5, 300]) {
    const patch = { 'report.activeIntervalSec': seconds };
    assert.deepEqual(validatePolicyPatch(patch, 'global'), { ok: true, patch });
    assert.equal(normalizeLivePollConfig({ live_poll_active_interval_sec: String(seconds) }).activeIntervalMs, seconds * 1000);
  }
  for (const seconds of [0.5, 1.25, 300.5, NaN]) {
    assert.equal(validatePolicyPatch({ 'report.activeIntervalSec': seconds }, 'global').ok, false);
    assert.equal(normalizeLivePollConfig({ live_poll_active_interval_sec: seconds }).activeIntervalMs, 3000);
  }
  assert.equal(normalizeLivePollConfig({}).activeIntervalMs, 3000);
  assert.equal(validatePolicyPatch({ 'report.activeIntervalSec': 1.5 }, 'server').ok, false);
});

for (const intervalMs of [1000, 1500]) {
  test(`monitor updates coalesce on the ${intervalMs}ms Agent tick without postponing a due frame`, async () => {
    const start = Date.parse('2026-11-01T00:00:00Z');
    let now = start;
    let alarmAt = null;
    class Clock extends Date { static now() { return now; } }
    const storage = createDurableState();
    storage.state.storage.setAlarm = async at => { alarmAt = at; };
    storage.state.storage.getAlarm = async () => alarmAt;
    storage.state.storage.deleteAlarm = async () => { alarmAt = null; };
    const loader = createWorkerLoader({ globals: { Date: Clock }, db: {
      listClients: async () => [{ uuid: 'node', name: 'Node', hidden: false }],
      getTrafficSnapshot: async () => ({ totals: {}, monthTotals: {} }),
      getSettingsByKeys: async () => ({ record_enabled: 'false' }),
      listAgentPolicies: async () => [{ scope: 'global', scope_id: '', patch: { 'report.activeIntervalSec': intervalMs / 1000 } }],
      listAlertRules: async () => [],
      listPingTasks: async () => [],
      updateClient: async () => {},
    } });
    const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
    const object = new LiveDataDO(storage.state, {});
    const httpPolicy = async () => (await object.fetch(new Request('https://do/agent-policy?uuid=node'))).json();
    const idle = await httpPolicy();
    assert.equal(idle.mode, 'idle');
    assert.equal(idle.sample_interval_ms, 120_000);
    assert.equal(idle.report_interval_ms, 120_000);
    const viewer = createSocket({ role: 'monitor', clientId: 'viewer', clientName: 'viewer' });
    object.registerSession(viewer.ws, viewer.ws.deserializeAttachment());
    await object.readyMonitorData();
    await object.sendMonitorFrame(viewer.ws);
    object.monitorFrameAt = now;
    assert.equal((await httpPolicy()).report_interval_ms, 120_000, 'HTTP-only agents still receive idle cadence');
    assert.equal(object.persistence.recordPersistIntervalMs, 120_000);

    const agent = createSocket({ role: 'agent', clientId: 'node', clientName: 'Node' });
    object.registerSession(agent.ws, agent.ws.deserializeAttachment());
    const report = async cpu => {
      await object.webSocketMessage(agent.ws, JSON.stringify({ type: 'report', data: { timestamp: now, cpu } }));
      await storage.drain();
    };
    const alarm = async () => {
      assert.equal(alarmAt, now);
      alarmAt = null;
      await object.alarm();
      await storage.drain();
    };
    assert.equal(viewer.messages.length, 1);
    now = start + 100;
    await report(10);
    const wsPolicy = agent.messages.find(message => message.type === 'policy');
    assert.equal(wsPolicy.mode, 'active');
    assert.equal(wsPolicy.sample_interval_ms, intervalMs);
    assert.equal(wsPolicy.report_interval_ms, intervalMs);
    now = start + 300;
    await report(20);
    assert.equal(viewer.messages.length, 1);
    assert.equal(alarmAt, start + intervalMs);
    now = start + intervalMs;
    await report(30);
    assert.equal(viewer.messages.length, 1);
    await alarm();
    assert.equal(viewer.messages.length, 2);
    assert.equal(viewer.messages[1].nodes[0].metrics.cpu, 30);

    now += 50;
    await report(40);
    now = start + intervalMs * 2;
    await alarm();
    assert.equal(viewer.messages.length, 3);
    assert.equal(viewer.messages[2].nodes[0].metrics.cpu, 40);
    now += 15_000;
    await alarm();
    assert.equal(viewer.messages.length, 4);
    assert.equal(viewer.messages[3].nodes[0].metrics.cpu, 40);
  });
}
