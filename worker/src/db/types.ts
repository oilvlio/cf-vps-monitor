export interface Client {
  uuid: string;
  token: string;
  token_hash: string;
  token_last_used_at: string | null;
  token_last_used_ip: string;
  token_rotated_at: string | null;
  name: string;
  cpu_name: string;
  virtualization: string;
  arch: string;
  cpu_cores: number;
  os: string;
  kernel_version: string;
  gpu_name: string;
  ipv4: string;
  ipv6: string;
  region: string;
  remark: string;
  public_remark: string;
  mem_total: number;
  swap_total: number;
  disk_total: number;
  version: string;
  price: number;
  billing_cycle: number;
  auto_renewal: boolean;
  currency: string;
  expired_at: string | null;
  group: string;
  tags: string;
  hidden: boolean;
  /** 流量配额（字节），具体口径见 traffic_limit_type。 */
  traffic_limit: number;
  traffic_limit_type: string;
  // 每月流量重置日（1~31）。服务端据此计算聚合周期，并经 agent policy 下发。
  traffic_reset_day: number;
  sort_order?: number;
  created_at: string;
  updated_at: string;
}

/** cfm_public_clients 的显式投影；新增管理字段不会自动扩散到公开模型。 */
export type PublicClientRow = Pick<Client,
  | 'uuid' | 'name' | 'cpu_name' | 'virtualization' | 'arch' | 'cpu_cores' | 'os'
  | 'kernel_version' | 'gpu_name' | 'ipv4' | 'ipv6' | 'region' | 'public_remark'
  | 'mem_total' | 'swap_total' | 'disk_total' | 'version' | 'price' | 'billing_cycle'
  | 'auto_renewal' | 'currency' | 'expired_at' | 'group' | 'tags' | 'hidden'
  | 'traffic_limit' | 'traffic_limit_type' | 'traffic_reset_day' | 'sort_order'
  | 'created_at' | 'updated_at'
>;

export type ScheduledClientRow = Pick<Client, 'uuid' | 'name' | 'created_at' | 'expired_at' | 'group'>;
export type ClientTokenMeta = Pick<Client, 'uuid' | 'token' | 'token_hash' | 'name'>;
export type ClientIdentity = Pick<Client, 'uuid' | 'token' | 'token_last_used_ip' | 'token_rotated_at' | 'created_at' | 'name' | 'hidden'>;

export interface MonitorRecord {
  id?: number;
  client: string;
  time: string;
  cpu: number;
  // null = 探针检测到 GPU 但读不到利用率，不是 0%。
  gpu: number | null;
  ram: number;
  ram_total: number;
  swap: number;
  swap_total: number;
  // null = 本机负载不可取信（容器内 /proc/loadavg 透传宿主机），不是 0。
  load: number | null;
  // load5/load15 与 load 同语义：显式 null = 不可用，缺字段 = 0（老探针兼容）。
  load5: number | null;
  load15: number | null;
  temp: number | null;
  disk: number | null;
  disk_total: number | null;
  /** 网络速率为字节/秒；net_total_* 为当前计费周期累计字节。 */
  net_in: number;
  net_out: number;
  net_total_up: number;
  net_total_down: number;
  process_count: number;
  connections: number;
  connections_udp: number;
  uptime: number | null;
}

export interface MonitorMetricsBucket {
  ts: number;
  samples: number;
  minutes: number;
  cpu: number;
  cpu_max: number;
  mem_used: number;
  disk_used: number | null;
  net_rx: number;
  net_tx: number;
  net_rx_max: number;
  net_tx_max: number;
  swap_used: number;
  tcp: number;
  udp: number;
  procs: number;
}

export interface MonitorTrafficTotals {
  day_rx: number;
  day_tx: number;
  total_rx: number;
  total_tx: number;
}

export interface MonitorTrafficMonth {
  rx: number;
  tx: number;
}

export interface PagedResult<T> {
  data: T[];
  total: number;
  page: number;
  limit: number;
  has_more: boolean;
  next_cursor?: string;
}

export type LoadNotificationMetric = 'cpu' | 'ram' | 'load' | 'disk' | 'temp';

export interface LoadMetricWindowStats {
  samples: number;
  exceeded: number;
  avg_value: number;
}

export type DeleteOldRowsOptions = {
  maxBatches?: number;
};

export type HistoryMaintenanceResult = {
  deleted_rows: number;
  deleted: Record<string, number>;
};

export type HistoryDeleteCounts = {
  records: number;
  ping_snapshots: number;
  ping_rollup: number;
  host_rollup: number;
};

export type DeleteClientsResult = {
  removed: number;
  deleted_records: Pick<HistoryDeleteCounts, 'host_rollup' | 'ping_rollup'>;
};

export interface GPUInfo {
  device_index: number;
  device_name: string;
  mem_total: number | null;
  mem_used: number | null;
  utilization: number | null;
  temperature: number | null;
}

export interface User {
  uuid: string;
  username: string;
  passwd: string;
  session_version: number;
  password_changed_at: string | null;
  totp_secret_enc: string | null;
  totp_enabled_at: string | null;
  totp_last_used_step: number;
  recovery_code_hashes: string[];
  created_at: string;
  updated_at: string;
}

export interface LoginRateLimit {
  bucket: string;
  failure_revision: string;
  failures: number;
  first_failed_at: string;
  last_failed_at: string;
  locked_until: string | null;
}

export interface AuditLogEntry {
  id?: number;
  time: string;
  user: string;
  action: string;
  detail: string;
  level: string;
}

export interface AuditLogsPage {
  logs: AuditLogEntry[];
  total: number;
  has_more: boolean;
  actions?: string[];
}

export interface AuditLogsFilter {
  action?: string;
  search?: string;
}

export interface PingTask {
  id?: number;
  name: string;
  clients: string[];
  all_clients: boolean;
  type: string;
  target: string;
  interval_sec: number;
  timeout_ms: number;
  client_timeouts?: Record<string, number>;
  sort_order?: number;
}

export interface PingTaskClientTimeout {
  task_id: number;
  client: string;
  timeout_ms: number;
}

export type ClientPingAssignmentResult =
  | { ok: true; tasks: PingTask[]; timeouts: number }
  | { ok: false; status: 400 | 404; error: string };

export interface PingHistoryRecord {
  id?: number;
  client: string;
  task_id: number;
  time: string;
  value: number;
  sample_count?: number;
  success_count?: number;
  loss_count?: number;
  avg_latency?: number | null;
  min_latency?: number | null;
  max_latency?: number | null;
  p50_latency?: number | null;
  p75_latency?: number | null;
}

export interface PingTaskStats {
  samples: number;
  success_count: number;
  loss_count: number;
  loss_rate: number | null;
  avg_latency: number | null;
  min_latency: number | null;
  max_latency: number | null;
  p50_latency: number | null;
  p75_latency: number | null;
  jitter: number | null;
}

export interface PingSnapshotInput {
  taskId: number;
  value: number;
}


export type PolicyScope = 'global' | 'server';

export interface AgentPolicyRow {
  scope: PolicyScope;
  scope_id: string;
  patch: Record<string, unknown>;
  updated_at: string;
}

export type AlertKind = 'offline' | 'expiry' | 'load' | 'ip_change';

export interface AlertScope {
  mode: 'all' | 'groups' | 'servers';
  ids: string[];
}

export interface AlertRule {
  id: number;
  kind: AlertKind;
  name: string;
  enabled: boolean;
  scope: AlertScope;
  params: Record<string, unknown>;
  created_at: string;
  updated_at: string;
}

export interface AlertRuleInput {
  kind?: AlertKind;
  name?: string;
  enabled?: boolean;
  scope?: AlertScope;
  params?: Record<string, unknown>;
}

export interface AlertState {
  rule_id: number;
  client: string;
  last_notified: string | null;
  state: Record<string, unknown>;
  updated_at: string;
}

export interface ClientReferenceCleanupResult {
  ping_tasks_updated: number;
  alert_rules_updated: number;
  agent_policy_deleted: number;
}

export interface OrphanClientDataCleanupResult extends ClientReferenceCleanupResult {
  host_rollup_deleted: number;
  ping_rollup_deleted: number;
}

export interface HistoryMaintenanceStatus {
  checked_at: string;
  rollups: Record<string, {
    watermark: string | null;
    lag_seconds: number | null;
  }>;
  retention: Record<string, string>;
  last_prune: (HistoryMaintenanceResult & { checked_at: string }) | null;
}
