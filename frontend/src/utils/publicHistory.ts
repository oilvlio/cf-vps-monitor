export interface PublicMonitorRecord {
  time: string;
  cpu: number;
  cpu_max: number | null;
  ram: number;
  ram_total: number;
  disk: number | null;
  disk_total: number | null;
  net_in: number;
  net_out: number;
  process_count: number;
  connections: number;
  connections_udp: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function numberField(record: Record<string, unknown>, key: string): number | null {
  if (!(key in record) || record[key] === undefined) return 0;
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function allNumbers<K extends string>(values: Record<K, number | null>): values is Record<K, number> {
  return Object.values(values).every((value): value is number => value !== null);
}

function optionalMetric(record: Record<string, unknown>, key: string): number | null {
  const value = record[key];
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

export function monitorNumericId(uuid: string): number {
  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  for (let index = 0; index < uuid.length; index++) {
    const code = uuid.charCodeAt(index);
    h1 = Math.imul(h1 ^ code, 16777619) >>> 0;
    h2 = Math.imul(h2 ^ (code + index), 2246822519) >>> 0;
  }
  const value = (h1 & 0x1fffff) * 4294967296 + h2;
  return value > 0 ? value : 1;
}

export function normalizeMonitorMetricsRecords(payload: unknown): PublicMonitorRecord[] {
  const root = asRecord(payload);
  const metrics = Array.isArray(root?.metrics) ? root.metrics : [];
  return metrics.flatMap((item) => {
    const row = asRecord(item);
    if (!row) return [];
    const ts = typeof row.ts === 'number' && Number.isFinite(row.ts) && row.ts > 0 ? row.ts : null;
    if (ts === null) return [];
    const values = {
      cpu: numberField(row, 'cpu'),
      ram: numberField(row, 'mem_used'),
      net_in: numberField(row, 'net_rx'),
      net_out: numberField(row, 'net_tx'),
      process_count: numberField(row, 'procs'),
      connections: numberField(row, 'tcp'),
      connections_udp: numberField(row, 'udp'),
    };
    if (!allNumbers(values)) return [];
    return [{
      time: new Date(ts * 1000).toISOString(),
      cpu: values.cpu,
      cpu_max: optionalMetric(row, 'cpu_max'),
      ram: values.ram,
      ram_total: 0,
      disk: optionalMetric(row, 'disk_used'),
      disk_total: null,
      net_in: values.net_in,
      net_out: values.net_out,
      process_count: values.process_count,
      connections: values.connections,
      connections_udp: values.connections_udp,
    }];
  });
}
