export type SupabaseRpcMode = 'read' | 'write';

/** 单次 RPC 尝试的默认超时；调用方可用 options.timeoutMs 覆盖。 */
export const DEFAULT_SUPABASE_RPC_TIMEOUT_MS = 10_000;

/** 历史维护、汇总构建等批处理允许更长的单次尝试。 */
export const LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS = 25_000;

/** 读 RPC 最多尝试两次（一次原试 + 一次重试）。 */
export const SUPABASE_RPC_READ_ATTEMPTS = 2;

/** 两次读尝试之间的基础退避，第二次尝试翻倍。 */
export const SUPABASE_RPC_RETRY_BASE_DELAY_MS = 150;

const READ_RPC_NAMES = new Set([
  'cfm_admin_clients',
  'cfm_agent_policies',
  'cfm_alert_rules',
  'cfm_alert_states',
  'cfm_audit_logs_paged',
  'cfm_client',
  'cfm_client_create_conflict',
  'cfm_client_ids',
  'cfm_client_token_exists',
  'cfm_client_token_meta',
  'cfm_clients_by_ids',
  'cfm_history_maintenance_status',
  'cfm_home_ping_assignments',
  'cfm_home_ping_rows',
  'cfm_latest_record_times_for_clients',
  'cfm_load_metric_window_stats',
  'cfm_login_rate_limits',
  'cfm_login_user',
  'cfm_ping_task_client_timeouts',
  'cfm_public_settings',
  'cfm_recent_records',
  'cfm_scheduled_clients',
  'cfm_scheduled_clients_by_ids',
  'cfm_settings_by_keys',
  'cfm_traffic_month',
  'cfm_traffic_totals',
  'cfm_user_by_uuid',
  'cfm_users_count',
  'cfm_validate_admin_session',
]);

const READ_RPC_PREFIXES = [
  'cfm_ping_records',
  'cfm_ping_rollup_',
  'cfm_ping_stats_',
  'cfm_public_',
  'cfm_records_range_',
] as const;

export function supabaseRpcMode(functionName: string): SupabaseRpcMode {
  if (READ_RPC_NAMES.has(functionName)) return 'read';
  return READ_RPC_PREFIXES.some(prefix => functionName.startsWith(prefix)) ? 'read' : 'write';
}

const RETRYABLE_READ_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

export function isRetryableReadStatus(status: number): boolean {
  return RETRYABLE_READ_STATUSES.has(status);
}
