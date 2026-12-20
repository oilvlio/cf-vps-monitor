import assert from 'node:assert/strict';
import test from 'node:test';
import { normalizePublicClient, mergePublicClientPatch } from './publicClients.ts';
import { normalizePingRecord, pingPlotValue, getPingSeriesP75, getPingTaskSummary, fetchPingTaskWindow } from './pingChart.ts';
import { normalizeMonitorMetricsRecords } from './publicHistory.ts';
import { buildMonitorChartData } from './monitorChartData.ts';
import { getExpiryInfo, getExpiryRemaining } from './billing.ts';

test('public client snapshots and patches preserve billing fields and nullable expiry', () => {
  const client = normalizePublicClient({ uuid: 'node', traffic_reset_day: 23, auto_renewal: 1, expired_at: null });
  assert.equal(client.traffic_reset_day, 23);
  assert.equal(client.auto_renewal, true);
  assert.equal(client.expired_at, null);
  const [renamed] = mergePublicClientPatch([client], { clients: { upsert: [{ uuid: 'node', name: 'Renamed' }] } });
  assert.equal(renamed.traffic_reset_day, 23);
  assert.equal(renamed.auto_renewal, true);
  assert.equal(renamed.expired_at, null);
  const [updated] = mergePublicClientPatch([renamed], { clients: { upsert: [{ uuid: 'node', traffic_reset_day: 31, auto_renewal: false, expired_at: '2027-01-01' }] } });
  assert.equal(updated.traffic_reset_day, 31);
  assert.equal(updated.auto_renewal, false);
  assert.equal(updated.expired_at, '2027-01-01');
  const [cleared] = mergePublicClientPatch([updated], { clients: { upsert: [{ uuid: 'node', expired_at: null }] } });
  assert.equal(cleared.expired_at, null);
  assert.equal(cleared.traffic_reset_day, 31);
  assert.equal(normalizePublicClient({ uuid: 'legacy' }).traffic_reset_day, 1);
  assert.equal(getExpiryInfo(null).color, 'gray');
  assert.equal(getExpiryRemaining(null).color, 'gray');
});

test('Ping nullable latency survives normalization and never becomes a zero-ms sample', () => {
  const fields = ['min_latency', 'max_latency'];
  const loss = normalizePingRecord({ time: '2026-01-01T00:00:00Z', value: -1,
    ...Object.fromEntries(fields.map(key => [key, null])) });
  for (const field of fields) assert.equal(loss[field], null);
  assert.equal(pingPlotValue(loss), -1);
  assert.equal(getPingSeriesP75([loss]), null);
  assert.equal(getPingTaskSummary([loss]).p75, null);
  const success = { ...loss, value: 42 };
  assert.equal(pingPlotValue(success), 42, 'missing percentile falls back to the measured value');
  assert.equal(getPingSeriesP75([loss, success]), 42);
  assert.equal(pingPlotValue({ ...success, value: 0 }), 0, 'real zero is preserved');
  assert.equal(getPingSeriesP75([{ ...success, value: 0 }]), 0);
  const invalid = normalizePingRecord({ time: loss.time, value: 20, min_latency: Infinity, max_latency: '0' });
  for (const field of fields) assert.equal(Object.hasOwn(invalid, field), false, field);
});

test('Monitor CPU peak reaches the chart without fabricating unavailable history fields', () => {
  const records = normalizeMonitorMetricsRecords({ metrics: [{ ts: 1700000000, cpu: 20, cpu_max: 87, mem_used: 50, disk_used: null }] });
  const [point] = buildMonitorChartData(records.map(record => ({ ...record, ram_total: 100 })));
  assert.equal(point.cpu_max, 87);
  assert.equal(point.ram, 50);
  assert.equal(point.disk, null);
  for (const field of ['temp', 'load', 'net_total_up', 'uptime']) assert.equal(Object.hasOwn(records[0], field), false);
});

test('Monitor loss uses whole-window values, omitted zero loss, and band extrema', async t => {
  t.mock.method(globalThis, 'fetch', async () => new Response(JSON.stringify({
    step: 60, probes: { 1: 'Partial', 2: 'Success', 3: 'Empty' }, loss: { 1: 12.5 },
    ping: [{ task_id: 1, ts: 1700000000, latency: 40, band: [10, 90] },
      { task_id: 1, ts: 1700003600, latency: null, loss: 100 },
      { task_id: 2, ts: 1700000000, latency: 0 }],
  }), { headers: { 'Content-Type': 'application/json' } }));
  const { series, stats } = await fetchPingTaskWindow('contract-node');
  assert.equal(stats['1'].lossRate, 12.5);
  assert.equal(stats['1'].min, 10);
  assert.equal(stats['1'].max, 90);
  assert.equal(stats['2'].lossRate, 0);
  assert.equal(stats['3'].lossRate, null);
  assert.equal(series[0].records[1].value, -1);
});
