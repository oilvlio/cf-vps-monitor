import assert from 'node:assert/strict';
import test from 'node:test';
import { createDurableState, createSocket, createWorkerLoader } from '../../test-support/worker-module.mjs';

// 固定时钟：1_800_000_000_000 ms = 2027-01-15T08:00:00Z。
const NOW = 1_800_000_000_000;

function fixture({ resetDay, totals, applyImpl, importImpl } = {}) {
  const node = { uuid: 'node', name: 'Managed node', hidden: false, sort_order: 1, ...(resetDay ? { traffic_reset_day: resetDay } : {}) };
  const calls = { apply: [], import: [], order: [] };
  class Clock extends Date {
    constructor(...args) { super(...(args.length ? args : [NOW])); }
    static now() { return NOW; }
  }
  const storage = createDurableState([['admin-clients:snapshot', { clients: [node], complete: true, updatedAt: NOW - 1, removed: [] }]], []);
  storage.state.getWebSockets = () => storage.sockets.filter(socket => socket.readyState === 1);
  const loader = createWorkerLoader({ globals: { Date: Clock }, db: {
    getSettingsByKeys: async () => ({ record_enabled: 'false' }),
    listPublicClientRows: async () => [structuredClone(node)],
    getSetting: async () => null, setSetting: async () => {}, updateClient: async () => {},
    listPingTasks: async () => [], insertAuditLog: async () => {}, tryClaimAuditThrottle: async () => true,
    applyTrafficSamples: async (_database, client, samples, from, to) => {
      calls.order.push('apply');
      calls.apply.push({ client, samples: structuredClone(samples), from, to });
      if (applyImpl) return applyImpl(samples, from, to);
      return totals ?? { up: 10_000, down: 20_000, applied: samples.length };
    },
    importTrafficHistory: async (_database, client, days, baseline) => {
      calls.order.push('import');
      calls.import.push({ client, days: structuredClone(days), baseline: structuredClone(baseline) });
      if (importImpl) return importImpl();
      return days.length;
    },
  } });
  const { LiveDataDO } = loader.load('worker/src/do/live-data.ts');
  const object = new LiveDataDO(storage.state, {});
  return {
    object, storage, calls,
    agent() {
      const socket = createSocket({ role: 'agent', clientId: 'node', clientName: 'Agent supplied name', hidden: false });
      object.registerSession(socket.ws, socket.ws.deserializeAttachment());
      storage.sockets.push(socket.ws);
      return socket;
    },
    // 落盘快照对只有指标变化的上报会节流；这些用例关心的是对外展示的最新值，
    // 内存里的 lastKnownClients 与落盘快照经过同一份 compactLiveReport，形状一致。
    storedReport: () => (object.lastKnownClients.get('node') ?? storage.values.get('http-live:node')).lastReport,
  };
}

const send = (f, reports) => f.object.fetch(new Request('https://do/client-report', {
  method: 'POST',
  body: JSON.stringify({ uuid: 'node', name: 'Agent supplied name', ttl_ms: 180000, reports }),
}));

async function post(f, reports) {
  const response = await send(f, reports);
  await f.storage.drain();
  return response;
}

const nic = (up, down) => ({ eth0: { up, down } });
const sampleAt = (ts, up = 1000, down = 2000, extra = {}) => ({
  timestamp: ts,
  cpu: 17,
  net_total_up: 111, // Agent 自己的「开机以来累计」；合成成功后会被覆盖
  net_total_down: 222,
  traffic_sample: { boot: 1780000000, scope: 'scope-a', utc_offset: 0, interfaces: nic(up, down), ...extra },
});
const T0 = NOW - 600_000;

test('the first sample is applied inline and the period total replaces the agent\'s raw net_total', async () => {
  const f = fixture(); // 默认重置日 1
  const response = await post(f, [{ ...sampleAt(T0), traffic_period_start: '2099-12-31' }]);
  assert.equal(response.status, 200);
  assert.equal(f.calls.apply.length, 1);
  const call = f.calls.apply[0];
  assert.equal(call.client, 'node');
  assert.equal(call.from, '2027-01-01', 'period start follows the server-side reset day');
  assert.equal(call.to, '2027-01-15');
  assert.deepEqual(call.samples.map(sample => [sample.ts, sample.scope, sample.interfaces.eth0.up]), [[T0, 'scope-a', 1000]]);
  const stored = f.storedReport();
  assert.equal(stored.net_total_up, 10_000);
  assert.equal(stored.net_total_down, 20_000);
  assert.equal('traffic_sample' in stored, false, 'the wire-only field must not leak into live state');
  assert.equal('traffic_import' in stored, false);
  assert.equal('traffic_imported' in (await response.json()), false);
  const snapshot = await (await f.object.fetch(new Request('https://do/live'))).json();
  assert.equal(snapshot.data.node.traffic_period_start, '2027-01-01', 'the monitor period comes from accepted server-side aggregation, not the Agent field');
});

test('between applies the cached total is shown; a new apply happens about every two minutes', async () => {
  let version = 0;
  const f = fixture({ applyImpl: samples => ({ up: 10_000 + 1000 * ++version, down: 0, applied: samples.length }) });
  await post(f, [sampleAt(T0)]);
  assert.equal(f.storedReport().net_total_up, 11_000);

  await post(f, [sampleAt(T0 + 3_000)]); // 3 秒后：没到间隔，不查库，沿用缓存
  await post(f, [sampleAt(T0 + 60_000)]);
  assert.equal(f.calls.apply.length, 1);
  assert.equal(f.storedReport().net_total_up, 11_000);

  await post(f, [sampleAt(T0 + 130_000)]); // 超过 100 秒：后台落库（不拖慢这份 report）
  assert.equal(f.calls.apply.length, 2);
  assert.deepEqual(f.calls.apply[1].samples.map(sample => sample.ts), [T0 + 130_000]);
  await post(f, [sampleAt(T0 + 133_000)]);
  assert.equal(f.storedReport().net_total_up, 12_000, 'the background result is picked up by the next report');
});

test('a batch is applied in order, thinned to ~2 minutes; skipped samples lose nothing (counters are cumulative)', async () => {
  const f = fixture();
  const batch = Array.from({ length: 6 }, (_, index) => sampleAt(T0 + index * 60_000, 1000 + index * 100));
  await post(f, batch);
  assert.equal(f.calls.apply.length, 1, 'one RPC for the whole envelope');
  assert.deepEqual(f.calls.apply[0].samples.map(sample => sample.ts), [T0, T0 + 120_000, T0 + 240_000]);
  assert.deepEqual(f.calls.apply[0].samples.map(sample => sample.interfaces.eth0.up), [1000, 1200, 1400]);
});

test('an idle agent (one sample every 120 s) has every sample applied', async () => {
  const f = fixture();
  await post(f, [sampleAt(T0), sampleAt(T0 + 120_000), sampleAt(T0 + 239_000)]);
  assert.equal(f.calls.apply[0].samples.length, 3);
});

test('the reset day is applied on the server', async () => {
  const f = fixture({ resetDay: 20 });
  await post(f, [sampleAt(T0)]);
  assert.equal(f.calls.apply[0].from, '2026-12-20');
  assert.equal(f.calls.apply[0].to, '2027-01-15');
});

test('the date range uses the agent\'s local date (UTC offset), not the server\'s', async () => {
  const f = fixture({ resetDay: 1 });
  // NOW 是 UTC 08:00；UTC-12 的本地时间是前一天 20:00。
  await post(f, [sampleAt(NOW - 1000, 1000, 2000, { utc_offset: -12 * 3600 })]);
  assert.equal(f.calls.apply[0].to, '2027-01-14');
});

test('the aggregation period survives snapshots, offline retention and cold start at short-month and timezone boundaries', async () => {
  const f = fixture({ resetDay: 31 });
  const sampleTime = Date.parse('2026-03-01T01:00:00Z');
  await post(f, [sampleAt(sampleTime, 1000, 2000, { utc_offset: -12 * 3600 })]);
  assert.equal(f.calls.apply[0].to, '2026-02-28');
  assert.equal(f.calls.apply[0].from, '2026-01-31');
  assert.equal(f.storedReport().traffic_period_start, '2026-01-31');
  const snapshot = await (await f.object.fetch(new Request('https://do/live'))).json();
  assert.equal(snapshot.data.node.traffic_period_start, '2026-01-31');
  const { LiveDataDO } = createWorkerLoader().load('worker/src/do/live-data.ts');
  const cold = new LiveDataDO(f.storage.state, {});
  await cold.httpClientsReady;
  const restored = await (await cold.fetch(new Request('https://do/live'))).json();
  assert.equal((restored.data.node ?? restored.last_known.node).traffic_period_start, '2026-01-31');
});

test('crossing a billing-period boundary refreshes the total immediately, with an empty (read-only) call', async () => {
  const f = fixture({ resetDay: 15, applyImpl: (samples, from) => ({ up: from === '2027-01-15' ? 0 : 5_000, down: 0, applied: samples.length }) });
  // 第一份：本地日期 01-14（重置日 15 → 周期从 12-15 开始）
  await post(f, [sampleAt(Date.UTC(2027, 0, 14, 23, 59) , 1000)]);
  assert.equal(f.calls.apply[0].from, '2026-12-15');
  assert.equal(f.storedReport().net_total_up, 5_000);
  // 3 秒后跨过零点 → 新周期从 01-15 开始；样本没到间隔，但合计必须立刻刷新。
  await post(f, [sampleAt(Date.UTC(2027, 0, 15, 0, 0, 2), 1000)]);
  assert.equal(f.calls.apply.length, 2);
  assert.equal(f.calls.apply[1].from, '2027-01-15');
  assert.deepEqual(f.calls.apply[1].samples, [], 'no new samples are due: this call only reads the total');
  assert.equal(f.storedReport().net_total_up, 0);
  // 只读刷新不算「已落库一个样本」：距上一次真正落库（23:59:00）已超过间隔，下一个样本（00:01:30）必须照常落库。
  await post(f, [sampleAt(Date.UTC(2027, 0, 15, 0, 1, 30), 1500)]);
  assert.equal(f.calls.apply.length, 3);
  assert.deepEqual(f.calls.apply[2].samples.map(sample => sample.interfaces.eth0.up), [1500]);
});

test('a failing apply never rejects the report; the agent\'s own value stays and the next report recovers', async () => {
  let fail = true;
  const f = fixture({ applyImpl: samples => {
    if (fail) throw new Error('database unavailable');
    return { up: 777, down: 888, applied: samples.length };
  } });
  const response = await post(f, [sampleAt(T0)]);
  assert.equal(response.status, 200, 'CPU/RAM monitoring must not go offline because traffic accounting is unhealthy');
  assert.equal(f.storedReport().net_total_up, 111, 'with no total available, the agent\'s raw value is left alone rather than invented');
  fail = false;
  await post(f, [sampleAt(T0 + 3_000)]);
  assert.equal(f.calls.apply.length, 2, 'the failed sample was never marked as applied, so it is retried');
  assert.equal(f.storedReport().net_total_up, 777);
});

test('only one apply per node is in flight at a time', async () => {
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  let calls = 0;
  const f = fixture({ applyImpl: async samples => {
    calls += 1;
    if (calls === 2) await gate;
    return { up: 1000 * calls, down: 0, applied: samples.length };
  } });
  await post(f, [sampleAt(T0)]);
  await send(f, [sampleAt(T0 + 130_000)]); // 第二次落库在后台挂起（这里不能 drain，否则会等它）
  await send(f, [sampleAt(T0 + 260_000)]); // 前一次还没结束：不能叠加第二个
  assert.equal(f.calls.apply.length, 2);
  release();
  await f.storage.drain();
  await post(f, [sampleAt(T0 + 262_000)]);
  assert.equal(f.calls.apply.length, 3, 'once finished, the next due sample goes through');
});

test('legacy history is imported before the first sample is applied, and acknowledged', async () => {
  const f = fixture();
  const legacy = {
    days: [{ date: '2027-01-10', up: 500, down: 600 }],
    baseline: { scope: 'scope-a', boot: 1780000000, interfaces: nic(900, 1900) },
  };
  const response = await post(f, [{ ...sampleAt(T0), traffic_import: legacy }]);
  assert.deepEqual(f.calls.order, ['import', 'apply'], 'the baseline must exist before the first live sample is processed');
  assert.deepEqual(f.calls.import[0].days, legacy.days);
  assert.deepEqual(f.calls.import[0].baseline, legacy.baseline);
  assert.equal((await response.json()).traffic_imported, true);
});

test('a failed legacy import is not acknowledged, so the agent keeps its old state file and retries', async () => {
  const f = fixture({ importImpl: () => { throw new Error('database unavailable'); } });
  const response = await post(f, [{ ...sampleAt(T0), traffic_import: { days: [{ date: '2027-01-10', up: 1, down: 1 }] } }]);
  assert.equal(response.status, 200);
  assert.equal('traffic_imported' in (await response.json()), false);
  assert.equal(f.calls.apply.length, 1, 'live accounting continues regardless');
});

test('legacy agents without traffic fields pass through untouched and never reach the traffic RPCs', async () => {
  const f = fixture();
  await post(f, [{ timestamp: T0, cpu: 5, net_total_up: 123_456, net_total_down: 654_321, traffic_period_start: '2099-01-01' }]);
  assert.deepEqual(f.calls.order, []);
  assert.equal(f.storedReport().net_total_up, 123_456);
  assert.equal(f.storedReport().net_total_down, 654_321);
  assert.equal(f.storedReport().traffic_period_start, undefined, 'legacy Agent fields cannot forge a server aggregation period');
});

test('a malformed sample is dropped and the report is accepted as before', async () => {
  const f = fixture();
  const response = await post(f, [{ timestamp: T0, cpu: 5, net_total_up: 5, net_total_down: 6, traffic_sample: { scope: '', interfaces: {} } }]);
  assert.equal(response.status, 200);
  assert.deepEqual(f.calls.order, []);
  assert.equal(f.storedReport().net_total_up, 5);
  assert.equal('traffic_sample' in f.storedReport(), false);
});

test('websocket: the ack confirms a legacy import and otherwise stays exactly as before', async () => {
  const f = fixture();
  const agent = f.agent();
  await f.object.webSocketMessage(agent.ws, JSON.stringify({ type: 'report', data: { ...sampleAt(T0), traffic_import: { days: [{ date: '2027-01-10', up: 1, down: 1 }] } } }));
  await f.storage.drain();
  const first = agent.messages.find(message => message.type === 'ack');
  assert.equal(first.traffic_imported, true);
  assert.equal(f.storedReport === undefined, false);

  const g = fixture();
  const plain = g.agent();
  await g.object.webSocketMessage(plain.ws, JSON.stringify({ type: 'report', data: sampleAt(T0) }));
  await g.storage.drain();
  const ack = plain.messages.find(message => message.type === 'ack');
  assert.deepEqual(Object.keys(ack).sort(), ['timestamp', 'type']);
  assert.equal(g.calls.apply.length, 1);
});

test('between applies the total keeps moving with every report (committed total + not-yet-applied delta)', async () => {
  const f = fixture({ totals: { up: 10_000, down: 20_000, applied: 1 } });
  await post(f, [sampleAt(T0, 1000, 2000)]); // 落库，基线 = 1000/2000
  assert.equal(f.storedReport().net_total_up, 10_000);

  await post(f, [sampleAt(T0 + 3_000, 1300, 2500)]); // 没到落库间隔：不查库，但合计跟着走
  assert.equal(f.calls.apply.length, 1);
  assert.equal(f.storedReport().net_total_up, 10_300);
  assert.equal(f.storedReport().net_total_down, 20_500);

  await post(f, [sampleAt(T0 + 6_000, 1350, 2600)]);
  assert.equal(f.calls.apply.length, 1);
  assert.equal(f.storedReport().net_total_up, 10_350);
  assert.equal(f.storedReport().net_total_down, 20_600);
});

test('after the next apply the database total takes over and the estimate restarts from the new baseline', async () => {
  // 数据库返回的合计 = 已记到该样本为止；这里模拟「到 T0+130s 时库里记了 +400 / +700」。
  let call = 0;
  const f = fixture({ applyImpl: samples => ({ up: call++ === 0 ? 10_000 : 10_400, down: call === 1 ? 20_000 : 20_700, applied: samples.length }) });
  await post(f, [sampleAt(T0, 1000, 2000)]);
  await post(f, [sampleAt(T0 + 130_000, 1400, 2700)]); // 后台落库，本份 report 仍用旧合计 + 增量
  assert.equal(f.storedReport().net_total_up, 10_400, 'old committed 10_000 + (1400 - 1000)');
  await post(f, [sampleAt(T0 + 133_000, 1450, 2800)]); // 新合计 10_400 已到位，基线 = 1400/2700
  assert.equal(f.calls.apply.length, 2);
  assert.equal(f.storedReport().net_total_up, 10_450, 'no double counting across the handover');
  assert.equal(f.storedReport().net_total_down, 20_800);
});

test('a reboot or counter reset between applies is shown as the fresh counter value, like the database will record it', async () => {
  const f = fixture({ totals: { up: 10_000, down: 20_000, applied: 1 } });
  await post(f, [sampleAt(T0, 1000, 2000)]);
  await post(f, [sampleAt(T0 + 3_000, 40, 70, { boot: 1790000000 })]);
  assert.equal(f.storedReport().net_total_up, 10_040);
  assert.equal(f.storedReport().net_total_down, 20_070);
});

test('no estimate is added when the baseline is still in the previous billing period', async () => {
  const f = fixture({ resetDay: 15, totals: { up: 0, down: 0, applied: 0 } });
  await post(f, [sampleAt(Date.UTC(2027, 0, 14, 23, 59), 1000)]); // 周期 12-15 起
  await post(f, [sampleAt(Date.UTC(2027, 0, 15, 0, 0, 2), 1500)]); // 跨周期，只读刷新，基线仍是 01-14
  assert.equal(f.storedReport().net_total_up, 0, 'the 500 bytes mostly belong to the old period; wait for the next apply');
});

test('a failed apply never shows an invented estimate', async () => {
  const f = fixture({ applyImpl: () => { throw new Error('database unavailable'); } });
  await post(f, [sampleAt(T0, 1000)]);
  await post(f, [sampleAt(T0 + 3_000, 1500)]);
  assert.equal(f.storedReport().net_total_up, 111, 'the agent raw value stays; there is no baseline to estimate from');
});
