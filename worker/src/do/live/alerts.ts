import * as db from '../../db/queries';
import { buildAdminSettings } from '../../settings/schema';
import { bestEffortRecordHealthEvent, type StoredHealthComponent } from '../../utils/observability';
import type { MonitorReportPayload } from '../../utils/monitor-report';
import { doesAlertScopeMatchClient } from '../../policy/resolve';
import { NOTIFICATION_DISPATCH_SETTING_KEYS, dispatchNotification } from '../../utils/notification-dispatch';
import { normalizeOfflineRuleParams, offlineSinceMs } from '../../utils/offline-notification';
import type { JsonObject } from './shared';
import {
  beijingMonthKey,
  beijingMonthStartMs,
  buildLoadNotification,
  buildNodeRecoveryNotification,
  buildOfflineNotification,
  formatNotificationTime,
  formatOfflineDuration,
  type NotificationMessage,
} from '../../utils/notification-templates';

// 连续离线次数只用于告警去重，超过上限后继续累加没有意义。
const MAX_OFFLINE_STREAK = 100;
export const OFFLINE_ALERT_RETRIES_KEY = 'offline:alert-retries:v1';
export const OFFLINE_ALERT_RETRY_MS = 60_000;
const OFFLINE_ALERT_SEND_CONCURRENCY = 4;
export type OfflineAlertRetry = { deadline: number; nextAt: number };

export interface AlertDeps {
  storage: DurableObjectStorage;
  getQueryDatabase(): db.QueryDatabase | null;
  runBackground(component: StoredHealthComponent, promise: Promise<unknown>): void;
  loadPolicies(now: number): Promise<unknown>;
  /** 告警规则尚未加载时返回 null。 */
  cachedAlertRules(): db.AlertRule[] | null;
  scheduleExpiryAlarm(now: number): Promise<void>;
  lastSeenMs(clientId: string): number;
  clientGroupFor(clientId: string): string;
  metadataName(clientId: string): string;
}

export function offlineStreakKey(clientId: string): string {
  return `offline:streak:${clientId}`;
}

/** 离线、恢复和负载告警。 */
export class AlertEvaluator {
  private alertStatesMap = new Map<string, db.AlertState>();
  private alertStatesLoaded = false;
  private alertStatesPending: Promise<void> | null = null;
  private offlineAlertRetries = new Map<string, OfflineAlertRetry>();
  private loadAlertWindows = new Map<string, Array<{ minute: number; samples: number; exceeded: number; sumValue: number }>>();
  private offlineClientsCache: db.ScheduledClientRow[] | null = null;
  private nextOfflineCheckAt: number | null = null;
  private offlineAlertRetryAt = 0;
  private offlineAlertEvalInFlight: Promise<void> | null = null;
  private offlineAlertQueues = new Map<string, Promise<void>>();
  private offlineRecoveryPending = new Set<string>();

  constructor(private deps: AlertDeps) {}

  restoreRetries(stored: [string, OfflineAlertRetry][]): void {
    this.offlineAlertRetries = new Map(stored);
  }

  /** 节点或规则变化后丢弃缓存，下次评估时重新读库。 */
  invalidate(): void {
    this.alertStatesPending = null;
    this.offlineClientsCache = null;
    this.nextOfflineCheckAt = null;
  }

  resetRetryBackoff(): void {
    this.offlineAlertRetryAt = 0;
  }

  isEvaluating(): boolean {
    return this.offlineAlertEvalInFlight !== null;
  }

  /** 重新计算并记住下一次离线检查时间。 */
  refreshNextCheckAt(now: number): number | null {
    this.nextOfflineCheckAt = this.computeOfflineAlertDeadline(now);
    return this.nextOfflineCheckAt;
  }

  /** 由 alarm 调用：到期且没有评估在进行时，启动一轮后台离线评估。 */
  async evaluateOfflineIfDue(now: number): Promise<void> {
    const offlineCheckAt = this.nextOfflineCheckAt ?? this.computeOfflineAlertDeadline(now);
    if (!this.offlineAlertEvalInFlight && now >= this.offlineAlertRetryAt && (
      !this.deps.cachedAlertRules() || (offlineCheckAt !== null && now >= offlineCheckAt)
    )) {
      const evalPromise = this.evaluateOfflineAlertsFromAlarm(now).catch(error => {
        this.offlineAlertRetryAt = Date.now() + OFFLINE_ALERT_RETRY_MS;
        throw error;
      }).finally(async () => {
        this.offlineAlertEvalInFlight = null;
        await this.deps.scheduleExpiryAlarm(Date.now());
      });
      this.offlineAlertEvalInFlight = evalPromise;
      this.deps.runBackground('notification', evalPromise);
      await this.deps.scheduleExpiryAlarm(now);
    }
  }

  private alertStateKey(ruleId: number, clientUuid: string): string {
    return `${ruleId}:${clientUuid}`;
  }

  private async withOfflineAlertLock<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.offlineAlertQueues.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.offlineAlertQueues.set(key, current);
    await previous;
    try {
      return await work();
    } finally {
      release();
      if (this.offlineAlertQueues.get(key) === current) this.offlineAlertQueues.delete(key);
    }
  }

  private getEnabledAlertRules(kind: 'offline' | 'load'): db.AlertRule[] {
    const rules = this.deps.cachedAlertRules() ?? [];
    return rules.filter(rule => rule.enabled && rule.kind === kind);
  }

  private hasEnabledOfflineRules(): boolean {
    return this.getEnabledAlertRules('offline').length > 0;
  }

  hasEnabledReactiveAlertRules(): boolean {
    const rules = this.deps.cachedAlertRules() ?? [];
    return rules.some(rule => rule.enabled && (rule.kind === 'offline' || rule.kind === 'load'));
  }

  private async ensureAlertContextLoaded(database: db.QueryDatabase): Promise<void> {
    if (this.alertStatesLoaded && this.offlineClientsCache !== null) return;
    if (this.alertStatesPending) return this.alertStatesPending;
    const pending = Promise.all([
      this.alertStatesLoaded ? null : db.listAlertStates(database),
      db.listScheduledClientRows(database),
    ]).then(([states, clients]) => {
      if (this.alertStatesPending !== pending) return;
      if (states) {
        for (const s of states) this.alertStatesMap.set(this.alertStateKey(s.rule_id, s.client), s);
        this.alertStatesLoaded = true;
      }
      this.offlineClientsCache = clients;
    });
    this.alertStatesPending = pending;
    try {
      await pending;
    } finally {
      if (this.alertStatesPending === pending) this.alertStatesPending = null;
    }
  }

  private async sendDoNotification(
    database: db.QueryDatabase,
    notification: NotificationMessage,
    onDelivered: () => Promise<boolean>,
    shouldSend?: () => boolean,
  ): Promise<boolean> {
    const rawSettings = await db.getSettingsByKeys(database, [...NOTIFICATION_DISPATCH_SETTING_KEYS]);
    const settings = buildAdminSettings(rawSettings);
    const sent = await dispatchNotification(database, settings, notification, {
      deps: { recordHealth: bestEffortRecordHealthEvent },
      shouldSend,
    });
    return sent && await onDelivered();
  }

  private offlineAlertDeadline(key: string, since: number, afterSec: number): number {
    const deadline = since + afterSec * 1000;
    const retry = this.offlineAlertRetries.get(key);
    return retry?.deadline === deadline ? Math.max(deadline, retry.nextAt) : deadline;
  }

  private computeOfflineAlertDeadline(now: number): number | null {
    if (this.offlineAlertRetryAt > now) return this.offlineAlertRetryAt;
    const rules = this.getEnabledAlertRules('offline');
    if (rules.length === 0) return null;
    const clients = this.offlineClientsCache;
    if (!clients) return now;
    let earliest: number | null = null;
    for (const rule of rules) {
      const { offline_after_sec: afterSec, notify_never_reported: notifyNeverReported } = normalizeOfflineRuleParams(rule.params);
      for (const client of clients) {
        if (!doesAlertScopeMatchClient(rule.scope, client.uuid, client.group || '')) continue;
        const key = this.alertStateKey(rule.id, client.uuid);
        const st = this.alertStatesMap.get(key);
        if (st?.last_notified) continue;
        const since = offlineSinceMs(this.deps.lastSeenMs(client.uuid), client.created_at, notifyNeverReported);
        if (since <= 0) continue;
        const candidate = this.offlineAlertDeadline(key, since, afterSec);
        if (earliest === null || candidate < earliest) earliest = candidate;
      }
    }
    return earliest;
  }

  private async evaluateOfflineAlertsFromAlarm(now: number): Promise<void> {
    const database = this.deps.getQueryDatabase();
    if (!database) return;
    await this.deps.loadPolicies(now);
    if (!this.deps.cachedAlertRules()) throw new Error('Offline alert rules could not be loaded');
    const rules = this.getEnabledAlertRules('offline');
    if (rules.length === 0) return;
    await this.ensureAlertContextLoaded(database);
    const clients = this.offlineClientsCache;
    if (!clients) return;
    now = Date.now();
    const nowDate = new Date(now);
    const nextRetries = new Map<string, OfflineAlertRetry>();
    const deliveries: Array<() => Promise<void>> = [];

    for (const rule of rules) {
      const { offline_after_sec: afterSec, notify_never_reported: notifyNeverReported } = normalizeOfflineRuleParams(rule.params);
      for (const client of clients) {
        if (!doesAlertScopeMatchClient(rule.scope, client.uuid, client.group || '')) continue;
        const key = this.alertStateKey(rule.id, client.uuid);
        const st = this.alertStatesMap.get(key);
        if (st?.last_notified) continue;
        const lastSeenMs = this.deps.lastSeenMs(client.uuid);
        const since = offlineSinceMs(lastSeenMs, client.created_at, notifyNeverReported);
        if (since <= 0) continue;
        const deadline = since + afterSec * 1000;
        if (now < this.offlineAlertDeadline(key, since, afterSec)) {
          const retry = this.offlineAlertRetries.get(key);
          if (retry?.deadline === deadline) nextRetries.set(key, retry);
          continue;
        }
        nextRetries.set(key, { deadline, nextAt: now + OFFLINE_ALERT_RETRY_MS });
        const offlineMinutes = Math.floor((now - since) / 60_000);
        const offlineSince = new Date(since).toISOString();
        const lastSeen = lastSeenMs > 0 ? offlineSince : '从未上报';
        const message = buildOfflineNotification({
          nodeName: client.name || client.uuid,
          offlineMinutes,
          lastSeen,
          createdAt: lastSeenMs > 0 ? undefined : client.created_at,
          eventTime: nowDate,
        });
        const prevState = (st?.state && typeof st.state === 'object') ? st.state : {};
        const nextState = { ...prevState, offline_since: offlineSince };
        const notifiedAt = nowDate.toISOString();
        deliveries.push(() => this.withOfflineAlertLock(key, async () => {
          const shouldSend = () => this.getEnabledAlertRules('offline').includes(rule)
            && this.offlineClientsCache === clients
            && this.deps.lastSeenMs(client.uuid) === lastSeenMs
            && !this.alertStatesMap.get(key)?.last_notified;
          if (!shouldSend()) return;
          const sent = await this.sendDoNotification(database, message, async () => {
            // Once accepted by the channel, record it even if the node reported
            // during delivery. Recovery waits on this same key and follows it.
            await db.upsertAlertState(database, rule.id, client.uuid, notifiedAt, nextState);
            this.alertStatesMap.set(key, {
              rule_id: rule.id,
              client: client.uuid,
              last_notified: notifiedAt,
              state: nextState,
              updated_at: notifiedAt,
            });
            return true;
          }, shouldSend);
          if (!sent) return;
          const lastSeenLabel = lastSeenMs > 0 ? formatNotificationTime(lastSeen) : lastSeen;
          const ruleLabel = rule.name ? `规则#${rule.id} ${rule.name}` : `规则#${rule.id}`;
          await db.insertAuditLog(database, 'system', 'offline_notify', `已发送离线告警 [${ruleLabel}]: ${client.name || client.uuid}，离线 ${offlineMinutes} 分钟，最后上报 ${lastSeenLabel}`);
        }));
      }
    }

    const entries = [...nextRetries];
    if (entries.length !== this.offlineAlertRetries.size ||
        entries.some(([key, value]) => this.offlineAlertRetries.get(key) !== value)) {
      if (entries.length) await this.deps.storage.put(OFFLINE_ALERT_RETRIES_KEY, entries);
      else await this.deps.storage.delete(OFFLINE_ALERT_RETRIES_KEY);
      this.offlineAlertRetries = nextRetries;
    }
    let cursor = 0;
    const failures: unknown[] = [];
    await Promise.all(Array.from({ length: Math.min(OFFLINE_ALERT_SEND_CONCURRENCY, deliveries.length) }, async () => {
      while (cursor < deliveries.length) {
        try {
          await deliveries[cursor++]();
        } catch (error) {
          failures.push(error);
        }
      }
    }));
    if (failures.length) throw failures[0];
  }

  private extractLoadMetricValue(report: MonitorReportPayload, metric: db.LoadNotificationMetric): number | null {
    switch (metric) {
      case 'ram': {
        const total = Number(report.ram_total ?? 0);
        return total > 0 ? (Number(report.ram ?? 0) / total) * 100 : 0;
      }
      case 'load':
        return report.load === null || report.load === undefined ? null : Number(report.load);
      case 'disk': {
        const total = Number(report.disk_total ?? 0);
        if (report.disk === null || report.disk === undefined || total <= 0) return null;
        return (Number(report.disk) / total) * 100;
      }
      case 'temp':
        return report.temp === null || report.temp === undefined ? null : Number(report.temp);
      default:
        return Number(report.cpu ?? 0);
    }
  }

  async evaluateAlertsOnReport(clientId: string, report: MonitorReportPayload, now: number): Promise<void> {
    const database = this.deps.getQueryDatabase();
    if (!database) return;
    if (!this.deps.cachedAlertRules()) await this.deps.loadPolicies(now);
    if (this.hasEnabledOfflineRules()) await this.deps.scheduleExpiryAlarm(Date.now());
    if (!this.hasEnabledReactiveAlertRules()) return;
    await this.ensureAlertContextLoaded(database);
    if (!this.offlineClientsCache) return;
    const client = this.offlineClientsCache?.find(c => c.uuid === clientId);
    const clientGroup = client?.group || this.deps.clientGroupFor(clientId);
    const nodeName = client?.name || this.deps.metadataName(clientId);
    const nowDate = new Date(now);

    // 1. 离线恢复：节点重新上报时立即触发，无需等待定时轮询。
    for (const rule of this.getEnabledAlertRules('offline')) {
      if (!doesAlertScopeMatchClient(rule.scope, clientId, clientGroup)) continue;
      const key = this.alertStateKey(rule.id, clientId);
      if (!this.offlineAlertQueues.has(key) && !this.alertStatesMap.get(key)?.last_notified) continue;
      if (this.offlineRecoveryPending.has(key)) continue;
      this.offlineRecoveryPending.add(key);
      const recovery = this.withOfflineAlertLock(key, async () => {
        const latestState = this.alertStatesMap.get(key);
        if (!latestState?.last_notified) return;

        const currentState = (latestState.state && typeof latestState.state === 'object') ? latestState.state : {};
        const offlineSinceMs = Date.parse(String(currentState.offline_since || latestState.last_notified));
        // A delayed report from an older episode cannot recover a newer one.
        if (Number.isFinite(offlineSinceMs) && now <= offlineSinceMs) return;
        const fullOfflineMs = Number.isFinite(offlineSinceMs) ? Math.max(0, now - offlineSinceMs) : 0;
        const offlineMinutes = Math.max(1, Math.round(fullOfflineMs / 60000));
        const monthKey = beijingMonthKey(nowDate);
        const monthStartMs = beijingMonthStartMs(nowDate);
        const offlineInMonthMs = Number.isFinite(offlineSinceMs)
          ? Math.max(0, now - Math.max(offlineSinceMs, monthStartMs))
          : 0;
        const previousMonthMs = currentState.month_key === monthKey ? Number(currentState.month_offline_ms || 0) : 0;
        const monthOfflineMs = previousMonthMs + offlineInMonthMs;
        const recoveredAt = nowDate.toISOString();

        const message = buildNodeRecoveryNotification({
          nodeName,
          recoveredAt,
          offlineMinutes,
          monthOfflineMs,
          eventTime: nowDate,
        });
        const nextState = {
          offline_since: null,
          month_key: monthKey,
          month_offline_ms: monthOfflineMs,
        };
        const sent = await this.sendDoNotification(database, message, async () => {
          await db.upsertAlertState(database, rule.id, clientId, '', nextState);
          this.alertStatesMap.set(key, {
            rule_id: rule.id,
            client: clientId,
            last_notified: null,
            state: nextState,
            updated_at: recoveredAt,
          });
          return true;
        }, () => this.getEnabledAlertRules('offline').includes(rule));
        if (!sent) return;
        await this.deps.scheduleExpiryAlarm(Date.now());
        await db.insertAuditLog(database, 'system', 'online_notify', `已发送恢复上线: ${nodeName}，离线 ${offlineMinutes} 分钟后恢复上线，本月累计离线 ${formatOfflineDuration(monthOfflineMs)}，最新上报 ${formatNotificationTime(recoveredAt)}`);
      }).finally(() => {
        this.offlineRecoveryPending.delete(key);
      });
      this.deps.runBackground('notification', recovery);
    }

    // 2. 负载告警：基于内存分钟桶滑动窗口，冷却期内直接跳过。
    const metricLabel: Record<string, string> = { cpu: 'CPU', ram: '内存', load: '负载', disk: '磁盘', temp: '温度' };
    const currentMinute = Math.floor(now / 60_000);
    for (const rule of this.getEnabledAlertRules('load')) {
      if (!doesAlertScopeMatchClient(rule.scope, clientId, clientGroup)) continue;
      const intervalMin = Math.max(1, Math.min(180, Number(rule.params?.interval_min ?? 15)));
      const threshold = Number(rule.params?.threshold ?? 80);
      const ratio = Math.max(0, Math.min(1, Number(rule.params?.ratio ?? 0.8)));
      const metric = String(rule.params?.metric || 'cpu') as db.LoadNotificationMetric;
      const value = this.extractLoadMetricValue(report, metric);
      if (value === null || !Number.isFinite(value)) continue;

      const key = this.alertStateKey(rule.id, clientId);
      const minMinute = currentMinute - intervalMin + 1;
      let buckets = this.loadAlertWindows.get(key);
      if (!buckets) {
        buckets = [];
        this.loadAlertWindows.set(key, buckets);
      }
      while (buckets.length > 0 && buckets[0].minute < minMinute) {
        buckets.shift();
      }
      const exceeded = value >= threshold ? 1 : 0;
      const tail = buckets[buckets.length - 1];
      if (tail && tail.minute === currentMinute) {
        tail.samples += 1;
        tail.exceeded += exceeded;
        tail.sumValue += value;
      } else {
        buckets.push({ minute: currentMinute, samples: 1, exceeded, sumValue: value });
      }

      const st = this.alertStatesMap.get(key);
      const lastNotifiedMs = Date.parse(st?.last_notified ?? '');
      if (Number.isFinite(lastNotifiedMs) && now - lastNotifiedMs < intervalMin * 60_000) {
        continue;
      }

      let samples = 0;
      let exceededTotal = 0;
      let sumValue = 0;
      for (const b of buckets) {
        samples += b.samples;
        exceededTotal += b.exceeded;
        sumValue += b.sumValue;
      }
      if (samples < 2) continue;
      const exceedRatio = exceededTotal / samples;
      if (exceedRatio < ratio) continue;

      const label = metricLabel[metric] || metric;
      const message = buildLoadNotification({
        ruleName: rule.name,
        nodeName,
        metricLabel: label,
        avgValue: sumValue / samples,
        threshold,
        exceedRatio,
        requiredRatio: ratio,
        eventTime: nowDate,
      });
      const notifiedAt = nowDate.toISOString();
      const sent = await this.sendDoNotification(database, message, async () => {
        await db.upsertAlertState(database, rule.id, clientId, notifiedAt, {});
        this.alertStatesMap.set(key, {
          rule_id: rule.id,
          client: clientId,
          last_notified: notifiedAt,
          state: {},
          updated_at: notifiedAt,
        });
        return true;
      });
      if (!sent) continue;
      await db.insertAuditLog(database, 'system', 'load_notify', `已发送负载告警: ${nodeName} - ${label}`);
    }
  }

  async evaluateOfflineLiveness(request: Request): Promise<Response> {
    let payload: JsonObject;
    try {
      payload = await request.json() as JsonObject;
    } catch {
      return Response.json({ error: 'Invalid JSON' }, { status: 400 });
    }

    const now = Date.now();
    const items = Array.isArray(payload.clients) ? payload.clients : [];
    const results: Record<string, {
      lastSeen: number | null;
      offline: boolean;
      streak: number;
    }> = {};

    for (const raw of items) {
      if (!raw || typeof raw !== 'object') continue;
      const entry = raw as JsonObject;
      const uuid = typeof entry.uuid === 'string' ? entry.uuid : '';
      if (!uuid) continue;
      const graceMs = Number(entry.graceMs);
      if (!Number.isFinite(graceMs) || graceMs <= 0) continue;

      const lastSeen = this.deps.lastSeenMs(uuid);
      // 调用方可传入数据库侧的最后记录时间，两者取较新——DO 刚重启且 attachment
      // 尚未恢复时，数据库的值可以兜底，避免把在线节点判成离线。
      const fallback = Number(entry.fallbackLastSeen);
      const effective = Math.max(
        lastSeen,
        Number.isFinite(fallback) && fallback > 0 ? fallback : 0,
      );
      const offline = effective <= 0 || now - effective >= graceMs;

      const streakKey = offlineStreakKey(uuid);
      let streak = 0;
      if (offline) {
        const stored = Number(await this.deps.storage.get<number>(streakKey) || 0);
        streak = Math.min((Number.isFinite(stored) ? stored : 0) + 1, MAX_OFFLINE_STREAK);
        await this.deps.storage.put(streakKey, streak);
      } else {
        await this.deps.storage.delete(streakKey);
      }

      results[uuid] = {
        lastSeen: effective > 0 ? effective : null,
        offline,
        streak,
      };
    }

    return Response.json({ ok: true, now, clients: results });
  }
}
