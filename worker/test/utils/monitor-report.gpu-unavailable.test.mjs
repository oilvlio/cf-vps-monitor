import assert from 'node:assert/strict';

const { normalizeMonitorReport } = await import('../../src/utils/monitor-report.ts');

// ── GPU 逐卡指标「不可用」的线路契约 ──
// nvidia-smi 在虚拟 GPU、部分消费卡上会对显存、利用率、温度输出 [N/A]。
// 探针据此显式上报 null；服务端必须原样保留，不能补成 0——
// 0 会被主题显示成 0% 利用率或 0°C，与真实测得的 0 无法区分。

const report = normalizeMonitorReport({
  gpus: [
    { device_index: 0, device_name: 'vGPU', mem_total: null, mem_used: null, utilization: null, temperature: null },
    { device_index: 1, device_name: 'RTX', mem_total: 1000, mem_used: 100, utilization: 0, temperature: 41 },
  ],
});
assert.equal(report.gpus.length, 2, '字段不可用的卡不能被丢掉');
assert.deepEqual(
  [report.gpus[0].mem_total, report.gpus[0].mem_used, report.gpus[0].utilization, report.gpus[0].temperature],
  [null, null, null, null],
  '显式 null 必须保留为 null',
);
assert.equal(report.gpus[1].utilization, 0, '真实测得的 0 仍然是 0');
assert.equal(report.gpus[1].temperature, 41);
assert.equal(report.gpus[1].mem_used, 100);

// 显存用量不能超过显存总量；总量不可用时退回通用上界
assert.equal(normalizeMonitorReport({ gpus: [{ mem_total: 1000, mem_used: 5000 }] }).gpus[0].mem_used, 1000);
assert.equal(normalizeMonitorReport({ gpus: [{ mem_total: null, mem_used: 5000 }] }).gpus[0].mem_used, 5000);

// 缺字段同样视为不可用，而不是 0
assert.equal(normalizeMonitorReport({ gpus: [{ device_name: 'x' }] }).gpus[0].utilization, null);

// 越界值仍然收敛，不是 null
assert.equal(normalizeMonitorReport({ gpus: [{ utilization: 500 }] }).gpus[0].utilization, 100);
assert.equal(normalizeMonitorReport({ gpus: [{ utilization: -3 }] }).gpus[0].utilization, 0);

// ── 顶层 gpu（平均利用率）──
// 探针检测到 GPU 但一张卡都读不到利用率时显式上报 null；缺字段（旧探针、没有 GPU）仍然按 0。
{
  const { toMonitorRecord } = await import('../../src/utils/monitor-report.ts');
  assert.equal(normalizeMonitorReport({ gpu: null, gpus: [{ utilization: null }] }).gpu, null);
  assert.equal(normalizeMonitorReport({ gpu: 0 }).gpu, 0, '真实测得的 0 仍然是 0');
  assert.equal(normalizeMonitorReport({ gpu: 42.5 }).gpu, 42.5);
  assert.equal(normalizeMonitorReport({}).gpu, 0, '旧探针缺字段按 0，行为不变');
  assert.equal(normalizeMonitorReport({ gpu: 500 }).gpu, 100);
  assert.equal(toMonitorRecord('node', '2026-10-01T00:00:00Z', { gpu: null }).gpu, null, '落库记录保留 null');
  assert.equal(toMonitorRecord('node', '2026-10-01T00:00:00Z', { gpu: 12 }).gpu, 12);
  assert.equal(toMonitorRecord('node', '2026-10-01T00:00:00Z', {}).gpu, 0);
}
