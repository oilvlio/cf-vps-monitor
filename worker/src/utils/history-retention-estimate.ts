export type HistoryRetentionHours = {
  record_preserve_time: number;
  ping_record_preserve_time: number;
  rollup_preserve_time: number;
};

export type HistoryStorageBytes = {
  records: number;
  ping_snapshots: number;
  host_rollup: number;
  ping_rollup: number;
  total: number;
  live_rows: number;
  row_counts: Record<string, number>;
};

export type HistoryRetentionEstimate = {
  current_rows: number;
  projected_rows: number;
  budget_rows: number;
  budget_ratio: number;
  client_count: number;
  per_client_change_rows: number | null;
  capacity_risk: boolean;
  components: { host_raw_rows: number; ping_raw_rows: number; rollup_rows: number };
  current_retention: HistoryRetentionHours;
};

const RAW_HOST_TABLES = ['records'] as const;
const RAW_PING_TABLES = ['ping_snapshots'] as const;
const ROLLUP_TABLES = ['host_rollup', 'ping_rollup'] as const;

function validHours(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 168;
}

function scaledTableBytes(
  bytes: HistoryStorageBytes,
  tables: readonly string[],
  currentHours: number,
  targetHours: number,
): number {
  const sum = tables.reduce((total, name) => total + Math.max(0, Number(bytes[name as keyof HistoryStorageBytes]) || 0), 0);
  return sum * targetHours / currentHours;
}

/** Linear per-node estimate from exact live row counts; not a quota guarantee. */
export function estimateHistoryRetention(
  bytes: HistoryStorageBytes,
  current: HistoryRetentionHours,
  target: HistoryRetentionHours,
  clientCount: number,
  budgetBytes: number,
): HistoryRetentionEstimate {
  const currentBytes = Math.max(0, Number(bytes.live_rows) || 0);
  const counts = { ...bytes.row_counts, total: bytes.live_rows } as unknown as HistoryStorageBytes;
  const components = {
    host_raw_rows: RAW_HOST_TABLES.reduce((sum, name) => sum + Math.max(0, Number(counts[name]) || 0), 0),
    ping_raw_rows: RAW_PING_TABLES.reduce((sum, name) => sum + Math.max(0, Number(counts[name]) || 0), 0),
    rollup_rows: ROLLUP_TABLES.reduce((sum, name) => sum + Math.max(0, Number(counts[name]) || 0), 0),
  };
  const projectedBytes = Math.round(
    scaledTableBytes(counts, RAW_HOST_TABLES, validHours(current.record_preserve_time), validHours(target.record_preserve_time))
      + scaledTableBytes(counts, RAW_PING_TABLES, validHours(current.ping_record_preserve_time), validHours(target.ping_record_preserve_time))
      + scaledTableBytes(counts, ROLLUP_TABLES, validHours(current.rollup_preserve_time), validHours(target.rollup_preserve_time)),
  );
  const nodes = Number.isFinite(clientCount) ? Math.max(0, Math.floor(clientCount)) : 0;
  const safeBudget = Math.max(0, Number(budgetBytes) || 0);
  return {
    current_rows: currentBytes,
    projected_rows: projectedBytes,
    budget_rows: safeBudget,
    budget_ratio: safeBudget > 0 ? projectedBytes / safeBudget : 0,
    client_count: nodes,
    per_client_change_rows: nodes > 0 ? Math.round((projectedBytes - currentBytes) / nodes) : null,
    capacity_risk: safeBudget > 0 && projectedBytes >= safeBudget * 0.8,
    components,
    current_retention: {
      record_preserve_time: validHours(current.record_preserve_time),
      ping_record_preserve_time: validHours(current.ping_record_preserve_time),
      rollup_preserve_time: validHours(current.rollup_preserve_time),
    },
  };
}
