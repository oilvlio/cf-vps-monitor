import type * as db from '../db/queries';
import { sanitizeSetupDiagnosticDetail } from './setup-diagnostics';

type HealthDatabase = db.QueryDatabase;

export type HealthStatus = 'ok' | 'warning' | 'error' | 'disabled';

export interface HealthEvent {
  component: string;
  status: HealthStatus;
  updated_at: string;
  last_success_at?: string;
  last_failure_at?: string;
  detail?: string;
}

export const STORED_HEALTH_COMPONENTS = [
  'do_record_persistence',
  'ping_persistence',
  'agent_policy',
  'do_agent_policy',
  'do_basic_info_sync',
  'do_viewer_expiry',
  'do_live_network_metadata',
  'telegram',
  'webhook',
  'notification',
  'cron_rollup',
  'cron_cleanup',
  'cron_load',
  'cron_offline',
  'cron_expiry',
  'cron_meta_kv',
] as const;

export type StoredHealthComponent = typeof STORED_HEALTH_COMPONENTS[number];

const MAX_DETAIL_LENGTH = 700;

export function errorDetail(error: unknown): string {
  return String(sanitizeSetupDiagnosticDetail(error) ?? '').replace(/\s+/g, ' ').trim().slice(0, MAX_DETAIL_LENGTH);
}

export async function bestEffortRecordHealthEvent(
  _database: HealthDatabase | undefined,
  component: StoredHealthComponent,
  status: HealthStatus,
  detail?: unknown,
  _options: {
    auditAction?: string;
    auditUser?: string;
    auditLevel?: string;
    auditThrottleMs?: number;
    successThrottleMs?: number;
    nowMs?: number;
  } = {},
): Promise<void> {
  if (status === 'error') {
    console.error(`[observability] ${component}:`, errorDetail(detail));
  } else if (status === 'warning') {
    console.warn(`[observability] ${component}:`, errorDetail(detail));
  }
}
