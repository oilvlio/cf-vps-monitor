/**
 * Supabase RPC 调用的超时与重试策略。
 *
 * 普通请求没有 ScheduledBudget，scheduledFetch() 之前会直接透传给 fetch，
 * 于是挂死的 RPC 会一直占住 Worker 请求。这里给每次尝试一个默认上限，并把
 * 调用方的 AbortSignal 透传下去。
 *
 * 读 RPC 是幂等的：超时、网络错误和 429/5xx 可以安全重试一次。写 RPC 不重试，
 * 因为请求可能已经在服务端提交，只是响应丢失；重放会重复插入/重复扣减。
 * 分类采用只读白名单：未登记的 RPC 默认不重试，新增写接口无需额外登记。
 */

export type SupabaseRpcMode = 'read' | 'write';

/** 单次 RPC 尝试的默认超时；调用方可用 options.timeoutMs 覆盖。 */
export const DEFAULT_SUPABASE_RPC_TIMEOUT_MS = 10_000;

/** 历史维护、汇总构建等批处理允许更长的单次尝试。 */
export const LONG_RUNNING_SUPABASE_RPC_TIMEOUT_MS = 25_000;

/** 读 RPC 最多尝试两次（一次原试 + 一次重试）。 */
export const SUPABASE_RPC_READ_ATTEMPTS = 2;

/** 两次读尝试之间的基础退避，第二次尝试翻倍。 */
export const SUPABASE_RPC_RETRY_BASE_DELAY_MS = 150;

// 只有明确登记的只读 RPC 才允许重试；未识别的 RPC 默认按写处理（不重试），
// 这样新增写接口即使忘了登记动词，也不会因为响应丢失而被重放。
const READ_RPC_NAMES = new Set([
  'cfm_admin_clients',
  'cfm_agent_client_by_token',
  'cfm_agent_client_identity_by_token',
  'cfm_audit_logs_paged',
  'cfm_client',
  'cfm_client_capacity_counts',
  'cfm_client_create_conflict',
  'cfm_client_ids',
  'cfm_client_token_exists',
  'cfm_client_token_meta',
  'cfm_clients_by_ids',
  'cfm_expiry_notifications',
  'cfm_history_maintenance_status',
  'cfm_history_storage_bytes',
  'cfm_home_ping_assignments',
  'cfm_home_ping_rows',
  'cfm_ip_change_notification_enabled',
  'cfm_ip_change_notifications',
  'cfm_latest_record_times_for_clients',
  'cfm_load_metric_window_stats',
  'cfm_load_notification',
  'cfm_load_notifications',
  'cfm_login_rate_limits',
  'cfm_login_user',
  'cfm_offline_notifications',
  'cfm_ping_task_client_timeouts',
  'cfm_ping_task_estimate_rows',
  'cfm_public_settings',
  'cfm_recent_records',
  'cfm_scheduled_clients',
  'cfm_scheduled_clients_by_ids',
  'cfm_settings_by_keys',
  'cfm_theme',
  'cfm_theme_asset',
  'cfm_themes',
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

/** 未登记的 RPC 默认不重试；写接口不需要额外登记。 */
export function supabaseRpcMode(functionName: string): SupabaseRpcMode {
  if (READ_RPC_NAMES.has(functionName)) return 'read';
  return READ_RPC_PREFIXES.some(prefix => functionName.startsWith(prefix)) ? 'read' : 'write';
}

// 这些状态说明请求没有被正常处理，且读 RPC 重试不会改变结果。
// 408/425/429 是临时性节流；5xx/52x 是上游或 Cloudflare 的瞬时故障。
const RETRYABLE_READ_STATUSES = new Set([408, 425, 429, 500, 502, 503, 504, 520, 521, 522, 523, 524]);

export function isRetryableReadStatus(status: number): boolean {
  return RETRYABLE_READ_STATUSES.has(status);
}