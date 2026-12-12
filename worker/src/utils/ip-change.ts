import * as db from '../db/queries.ts';
import { doesAlertScopeMatchClient } from '../policy/resolve.ts';
import { buildAdminSettings } from '../settings/schema.ts';
import { isPublicIpAddress } from './request-ip.ts';
import { buildIpChangeNotification } from './notification-templates.ts';
import { NOTIFICATION_DISPATCH_SETTING_KEYS, dispatchNotification } from './notification-dispatch.ts';
import { bestEffortRecordHealthEvent } from './observability.ts';

export async function notifyReportedIpChange(
  database: db.QueryDatabase,
  uuid: string,
  name: string,
  group: string,
  previous: Record<string, unknown>,
  reported: Record<string, unknown>,
): Promise<void> {
  const parts: string[] = [];
  for (const field of ['ipv4', 'ipv6'] as const) {
    const before = String(previous[field] || '').trim();
    const after = String(reported[field] || '').trim();
    if (isPublicIpAddress(before) && isPublicIpAddress(after) && before !== after) {
      parts.push(`${field === 'ipv4' ? 'IPv4' : 'IPv6'}: ${before} → ${after}`);
    }
  }
  if (!parts.length) return;

  const rules = await db.listAlertRules(database).catch(() => []);
  const matchedRules = rules.filter(
    rule => rule.enabled && rule.kind === 'ip_change' && doesAlertScopeMatchClient(rule.scope, uuid, group),
  );
  if (matchedRules.length === 0) return;

  const settings = await db.getSettingsByKeys(database, [...NOTIFICATION_DISPATCH_SETTING_KEYS]);
  await dispatchNotification(database, buildAdminSettings(settings), buildIpChangeNotification({ nodeName: name, parts }), {
    deps: { recordHealth: bestEffortRecordHealthEvent },
  });
  const nowIso = new Date().toISOString();
  await Promise.allSettled(
    matchedRules.map(rule => db.upsertAlertState(database, rule.id, uuid, nowIso, { parts })),
  );
  await db.insertAuditLog(database, 'system', 'ip_change', `IP 变更: ${name} ${parts.join(', ')}`);
}
