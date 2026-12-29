/**
 * LiveDataDO - Durable Object 用于 WebSocket 实时数据推送
 *
 * 功能:
 * 1. 维护所有在线客户端的 WebSocket 连接
 * 2. 缓存最新的监控数据（内存缓存，避免频繁查询数据库）
 * 3. 广播数据更新给所有连接的前端客户端
 * 4. 使用 Alarm 定时清理过期连接
 */

import { normalizeMonitorReport, toMonitorRecord, type MonitorReportPayload } from '../utils/monitor-report';
import * as db from '../db/queries';
import { getDatabase, type DatabaseProviderEnv } from '../db/provider';
import { validatePingResults } from '../utils/ping-result';
import {
  PING_RAW_RETENTION_DEFAULT_HOURS,
  PING_RAW_RETENTION_MAX_HOURS,
  RAW_RETENTION_MIN_HOURS,
  buildAdminSettings,
  isRecordPersistenceEnabled as normalizeRecordPersistenceEnabled,
} from '../settings/schema';
import { bestEffortRecordHealthEvent, errorDetail, type StoredHealthComponent } from '../utils/observability';
import { isPublicIpAddress } from '../utils/request-ip';
import { unwrapMonitorReportEnvelope } from '../utils/report-envelope';
import {
  collectTrafficSamples, estimateTrafficDelta, localDateKey, nextTrafficBase, normalizeResetDay,
  parseTrafficSample, selectDueSamples, TRAFFIC_APPLY_MIN_GAP_MS, trafficPeriodStart, type TrafficSample,
} from '../utils/traffic-samples';
import { isRecordPersistDue } from '../utils/record-persist';
import { toPublicReport } from '../utils/public-report';
import { projectAgentClientMetadata } from '../utils/client-metadata';
import { notifyReportedIpChange } from '../utils/ip-change';
import { compactLiveReport, serializedBytes } from '../utils/live-report-state';
import { buildMonitorNodeFromStatic, buildMonitorStaticNodesFromClients, monitorNaturalMonthWindow, monitorTrafficWithTotals, type MonitorNodeStatic } from '../monitor/contract';
import { buildAgentPolicyWirePayload, resolvePolicy } from '../policy/resolve';
import { normalizePolicyValue, POLICY_DEFAULTS, reportIntervalMs } from '../policy/schema';
import { verifyAdminToken } from '../auth/jwt';
import { validateAdminSession } from '../auth/admin-session';
import { doesAlertScopeMatchClient } from '../policy/resolve';
import { NOTIFICATION_DISPATCH_SETTING_KEYS, dispatchNotification } from '../utils/notification-dispatch';
import {
  beijingMonthKey,
  beijingMonthStartMs,
  buildLoadNotification,
  buildNodeRecoveryNotification,
  buildOfflineNotification,
  formatNotificationTime,
  formatOfflineDuration,
  type NotificationMessage,
} from '../utils/notification-templates';
import { normalizeOfflineRuleParams, offlineSinceMs } from '../utils/offline-notification';

type FflateModule = typeof import('fflate');
let fflateModulePromise: Promise<FflateModule> | null = null;

function loadFflate(): Promise<FflateModule> {
  if (!fflateModulePromise) {
    fflateModulePromise = import('fflate').catch((error) => {
      fflateModulePromise = null;
      throw error;
    });
  }
  return fflateModulePromise;
}

// 客户端状态
interface ClientState {
  uuid: string;
  name: string;
  lastReportTime: number; // 服务端接收时间，用于判活；不采用 Agent 时钟。
  lastReport: MonitorReportPayload; // timestamp 保留采样时间，历史记录使用它。
  expiresAt?: number;
}

interface ReportLifecycle {
  clientId: string;
  receivedAt: number;
  removalVersion: number;
}

interface PendingClientPersist {
  client: string;
  records: db.MonitorRecord[];
  recordTimesMs: number[];
  pingRounds: db.PersistClientReportPingRound[];
  trafficSamples: db.TrafficSamplePayload[];
  trafficFrom: string | null;
  trafficTo: string | null;
}

const RECORD_PERSIST_INTERVAL_MS = 120_000;
const MIN_RECORD_PERSIST_INTERVAL_MS = 60_000;
const MAX_RECORD_PERSIST_INTERVAL_MS = 3_600_000;
// 按用户配置的原始 Ping 保留期留一整天安全余量，避免接收超出保留边界的迟到样本。
const DEFAULT_PING_OBSERVED_MAX_AGE_MS = (PING_RAW_RETENTION_DEFAULT_HOURS - 24) * 60 * 60 * 1000;
const RECORD_SETTING_CACHE_MS = 10 * 60_000;
const POLICY_SETTING_CACHE_MS = 10 * 60_000;
const PING_TASK_CACHE_MS = 10 * 60_000;
const DO_MANUAL_NETWORK_OVERRIDES_KEY = 'do:manual-network-overrides:v1';
const DEFAULT_GEOIP_LOOKUP_URL = POLICY_DEFAULTS['geoip.url'];
const RECORD_PERSISTENCE_SETTING_KEYS = [
  'record_enabled',
  'ping_record_preserve_time',
];
const DO_SETTING_KEYS = [...RECORD_PERSISTENCE_SETTING_KEYS];
const HTTP_CLIENT_MIN_TTL_MS = 30_000;
const HTTP_CLIENT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const HTTP_CLIENT_REPORT_MAX_BODY_BYTES = 512 * 1024;
const HTTP_CLIENT_META_MAX_BODY_BYTES = 16 * 1024;
// 连续离线次数只用于告警去重，超过上限后继续累加没有意义。
const MAX_OFFLINE_STREAK = 100;
const OFFLINE_ALERT_RETRIES_KEY = 'offline:alert-retries:v1';
const OFFLINE_ALERT_RETRY_MS = 60_000;
const OFFLINE_ALERT_SEND_CONCURRENCY = 4;
type OfflineAlertRetry = { deadline: number; nextAt: number };
const LEGACY_CLIENT_LAST_SEEN_KEY = 'client-last-seen';
// 单独保存服务端接收时间，不写指标；30 秒的规则不能依赖 60 秒前的检查点。
const CLIENT_LAST_SEEN_PREFIX = 'client-last-seen:';
const AGENT_ATTACHMENT_FLUSH_MS = 60_000;
// 批量落库失败后的指数退避，避免数据库故障时持续打满连接。
const RECORD_PERSIST_BACKOFF_BASE_MS = 5_000;
const RECORD_PERSIST_BACKOFF_MAX_MS = 5 * 60_000;
// DO 在内存中缓存多节点待落库数据，按窗口合并为单次批量 RPC，失败时在有上限的内存队列中退避重试。
const PERSIST_BATCH_COALESCE_MS = 10_000;
const PERSIST_BATCH_MAX_CLIENTS = 50;
const PERSIST_BATCH_MAX_RECORDS_PER_CLIENT = 60;
const PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT = 120;
const PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT = 200;

const AGENT_WS_MAX_MESSAGE_BYTES = 512 * 1024;
// Cloudflare permits 16,384 rows; leave room for structured-clone overhead.
const AGENT_ATTACHMENT_BUDGET_BYTES = 12 * 1024;
const AGENT_REPORT_MAX_BATCH = 300;
const VIEWER_MIN_TTL_MS = 10_000;
const VIEWER_MAX_TTL_MS = 120_000;
const VIEWER_DEFAULT_TTL_MS = 120 * 1000;
// 私有查看者的管理员会话校验最多每 5 秒做一次；管理员帧可能很密集，
// 每帧都查一次会话会把 DO 的写入/查询额度耗在校验上。
const PRIVATE_VIEWER_VALIDATE_INTERVAL_MS = 60_000;
// Visible clients renew every 30s; this is inactivity, not maximum connection age.
const VIEWER_LEASE_TIMEOUT_MS = 90_000;
// Drop bursts before authorization, attachment writes and alarm scheduling.
const VIEWER_RENEW_MIN_INTERVAL_MS = 10_000;
function normalizeViewerIp(value?: string): string | undefined {
  if (!value) return undefined;
  if (value.endsWith('::/64')) return value;
  if (!value.includes(':')) return value.trim();
  try {
    const canonical = new URL(`http://[${value.replace(/^\[|\]$/g, '')}]/`).hostname.slice(1, -1);
    const [left, right = ''] = canonical.split('::');
    const head = left ? left.split(':') : [];
    const tail = right ? right.split(':') : [];
    const parts = canonical.includes('::') ? [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail] : head;
    // IPv4-mapped addresses must share their IPv4 quota.
    if (parts.slice(0, 5).every(part => parseInt(part, 16) === 0) && parseInt(parts[5], 16) === 65535) {
      const rows = parts.slice(6).flatMap(part => [parseInt(part, 16) >> 8, parseInt(part, 16) & 255]);
      return rows.join('.');
    }
    return `${parts.slice(0, 4).map(part => parseInt(part, 16).toString(16)).join(':')}::/64`;
  } catch { return 'unknown'; }
}

const VIEWER_MAX_TOTAL_SESSIONS = 128;
const VIEWER_ADMIN_RESERVED_SESSIONS = 8;
const MONITOR_MAX_ANON_SESSIONS = 64;
const VIEWER_MAX_SESSIONS_PER_IP = 3;
const MONITOR_ANON_MAX_LIFETIME_MS = 10 * 60 * 1000;
const VIEWER_LIMIT_WARN_INTERVAL_MS = 60_000;

// monitor 主题契约的 /api/ws：按 active 上报间隔合并各节点的最新值。
// 使用 DO 自己的推帧时钟，不要求不同网络上的 Agent 同时到达。
// 推帧/保活状态只留内存：逐帧写 storage 会把每帧变成 1~3 次计费写操作。
const MONITOR_WS_HEARTBEAT_MS = 15_000;
// 最后一个观看连接离开的时间。只在离开时写入，Agent 上报/DO 唤醒不会延长宽限期。
const VIEWER_LAST_LEFT_AT_KEY = 'viewer:last_left_at';
// monitor 静态投影与当日/累计流量的自刷新间隔。
// 有订阅者时按这个节奏自行从元数据/数据库派生。
const MONITOR_DATA_REFRESH_MS = 60_000;
const GEO_REGION_CACHE_MS = 48 * 60 * 60 * 1000;
const GEO_LOOKUP_COOLDOWN_MS = 60 * 60 * 1000;
type SessionRole = 'agent' | 'monitor';
type AgentPolicyMode = 'active' | 'idle';
type JsonObject = Record<string, unknown>;
type LiveDataEnv = DatabaseProviderEnv & { JWT_SECRET?: string } & Record<string, unknown>;

interface LiveSnapshotClient extends JsonObject {
  uuid: string;
  name: string;
  lastReportTime: number;
}

interface LiveSnapshot {
  online: string[];
  clients: LiveSnapshotClient[];
  data: Record<string, LiveSnapshotClient>;
  last_known: Record<string, LiveSnapshotClient>;
  count: number;
  timestamp: number;
}

interface AgentPolicySettings {
  activeIntervalMs: number;
  idleIntervalSec: number;
  viewerHoldSec: number;
  pingIntervalSec: number;
}

type AgentPolicyMessage = ReturnType<typeof buildAgentPolicyWirePayload> & {
  timestamp: number;
};

function isObjectPayload(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}


function isUnknownRegionValue(region: string): boolean {
  return /^(unknown|未知|n\/a|null)$/i.test(region.trim());
}

function geoText(source: unknown, key: string): string {
  return isObjectPayload(source) && typeof source[key] === 'string'
    ? String(source[key]).trim()
    : '';
}

function uniqueGeoParts(parts: string[]): string[] {
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    const text = part.trim();
    if (!text || isUnknownRegionValue(text)) continue;
    const key = text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(text);
  }
  return result;
}

function regionFromGeoIpBody(body: unknown): string {
  const city = geoText(body, 'city');
  const regionName = geoText(body, 'region') || geoText(body, 'regionName') || geoText(body, 'region_name');
  const country = geoText(body, 'country_code') || geoText(body, 'countryCode') || geoText(body, 'country') || geoText(body, 'country_name');
  return uniqueGeoParts([city, regionName, country]).join(', ');
}

async function parseJsonRequestWithLimit(request: Request, maxBytes: number): Promise<{ body: JsonObject } | { response: Response }> {
  const declaredLength = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    return { response: Response.json({ error: 'Request body too large' }, { status: 413 }) };
  }

  const text = await request.text().catch(() => '');
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    return { response: Response.json({ error: 'Request body too large' }, { status: 413 }) };
  }

  try {
    const body = JSON.parse(text);
    return isObjectPayload(body)
      ? { body }
      : { response: Response.json({ error: 'Invalid JSON body' }, { status: 400 }) };
  } catch {
    return { response: Response.json({ error: 'Invalid JSON body' }, { status: 400 }) };
  }
}

interface PingPersistenceResult {
  taskId: number;
  value: number;
  intervalSec?: number;
  /** Agent 记录的探测开始时间；缺省表示老版本 Agent，沿用收到报告的时间。 */
  observedAtMs?: number;
}

interface PendingTrafficWrite {
  samples: TrafficSample[];
  periodStart: string;
  dateKey: string;
}



interface SessionAttachment {
  role: SessionRole;
  clientId: string;
  clientName: string;
  viewerIp?: string;
  /**
   * 客户端最近一次续租后的失活期限，不是连接最大寿命。
   */
  viewerExpiresAt?: number;
  viewerMaxExpiresAt?: number;
  viewerLastRenewAt?: number;
  /** 防止同一连接的 close/error 回调重复开启宽限期，也用于休眠恢复。 */
  viewerDisconnected?: boolean;
  lastReport?: MonitorReportPayload;
  lastReportTime?: number;
  expiresAt?: number;
  /** monitor 主题契约的 /api/ws：客户端带了 ?gzip 时发 gzip 二进制帧。 */
  gzip?: boolean;
  /** monitor 主题契约的 /api/ws：该连接是否由管理员建立（每连接独立，不进共享 meta）。 */
  admin?: boolean;
  /** Internal credential, persisted only in the socket attachment for revalidation. */
  adminToken?: string;
}

interface MonitorFrameContent {
  text: string;
  /** 同一轮广播内复用，避免每个 gzip 订阅连接重复压缩。 */
  gzipBuffer?: ArrayBuffer;
}

/** 归一化最后离开后的快速上报保持时长。 */
export function normalizeViewerTtlMs(value: unknown): number {
  const ttlMs = Number(value);
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return VIEWER_DEFAULT_TTL_MS;
  return Math.min(Math.max(ttlMs, VIEWER_MIN_TTL_MS), VIEWER_MAX_TTL_MS);
}

export class LiveDataDO {
  private state: DurableObjectState;
  private env: LiveDataEnv;
  private sessions: Map<string, WebSocket>; // WebSocket 连接
  private sessionRoles: Map<string, SessionRole>;
  private viewerExpiresAt: Map<string, number>;
  private lastViewerLeftAt = 0;
  private clients: Map<string, ClientState>; // 在线客户端状态
  private lastKnownClients = new Map<string, ClientState>();
  private lastSeenAt = new Map<string, number>();
  private clientReportWrites = new Map<string, Promise<unknown>>();
  private clientRemovalVersions = new Map<string, number>();
  private clientReportBackgroundCounts = new Map<string, number>();
  private stateReady: Promise<void>;
  private recordPersistenceEnabled: boolean = true;
  private recordPersistIntervalMs: number = RECORD_PERSIST_INTERVAL_MS;
  private pingObservedMaxAgeMs: number = DEFAULT_PING_OBSERVED_MAX_AGE_MS;
  private recordPersistenceCheckedAt: number = 0;
  private recordLastPersistAt: Map<string, number> = new Map();
  private recordPersistAllLoaded = false;
  private scheduledAlarmAt: number | null = null;
  private privateViewerValidatedAt: Map<string, number> = new Map();
  private pendingPersist = new Map<string, PendingClientPersist>();
  private recordQueuedAt = new Map<string, number>();
  private pendingPersistNextFlushAt = 0;
  private batchPersistFailures = 0;
  private persistBatchFlushInFlight: Promise<void> | null = null;
  private policySettings: AgentPolicySettings = {
    activeIntervalMs: reportIntervalMs(POLICY_DEFAULTS['report.activeIntervalSec']),
    idleIntervalSec: POLICY_DEFAULTS['report.idleIntervalSec'],
    viewerHoldSec: POLICY_DEFAULTS['viewer.holdSec'],
    pingIntervalSec: POLICY_DEFAULTS['ping.intervalSec'],
  };
  private policySettingsCheckedAt: number = 0;
  private policySettingsPending: Promise<AgentPolicySettings> | null = null;
  private doSettingsPending: Promise<void> | null = null;
  private pingTasksCache: { value: db.PingTask[]; expiresAt: number } | null = null;
  private pingTasksPending: Promise<db.PingTask[]> | null = null;
  private agentPoliciesCache: { policies: db.AgentPolicyRow[]; alertRules: db.AlertRule[]; expiresAt: number } | null = null;
  private agentPoliciesPending: Promise<{ policies: db.AgentPolicyRow[]; alertRules: db.AlertRule[] }> | null = null;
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
  private clientRuntimeTelemetry = new Map<string, { appliedPolicyVersion: string | null; publicIpProbeStatus: unknown; updatedAt: number }>();

  private adminClientMetadata = new Map<string, JsonObject>();
  private clientMetadataComplete = false;
  private clientMetadataGeneration = 0;
  private clientMetadataPending: Promise<void> | null = null;
  // monitor 主题的静态节点投影：由本对象从 admin 元数据（缺失时从数据库读取）自行
  // 派生。每帧只合入实时数据；`monitorTrafficTotals` 按
  // MONITOR_DATA_REFRESH_MS 节流刷新，且只在存在 monitor 订阅者时才刷新。
  // 只保留公开节点；admin 是每个订阅连接自己的属性（见 SessionAttachment.admin）。
  private monitorStaticNodes: MonitorNodeStatic[] | null = null;
  private monitorTrafficTotals: Record<string, db.MonitorTrafficTotals> = {};
  private monitorTrafficMonth: Record<string, db.MonitorTrafficMonth> = {};
  private monitorNaturalMonthStart = monitorNaturalMonthWindow().start;
  private monitorDataRefreshedAt = 0;
  private monitorDataPending: Promise<void> | null = null;
  private monitorRefreshBroadcastPending = false;
  private monitorFrameAt = 0;
  private monitorFramePendingAt = 0;
  // 流量统计：每个节点最近一次由数据库返回的当前周期合计（用来覆盖 report 的 net_total_*），
  // 以及对数据库故障告警的节流时间戳。仅内存：DO 重启后第一份 report 会立刻重新取一次。
  private trafficTotals = new Map<string, {
    up: number;
    down: number;
    /** 这份合计对应的周期起始日；null 表示还没有从数据库取到过。 */
    periodStart: string | null;
    /** 最近一次成功交给数据库的样本时间（毫秒）。 */
    lastAppliedTs?: number;
    /** 与 up/down 同时更新的基线样本：up/down 对应「数据库已记到这个样本为止」的合计。 */
    base?: TrafficSample;
    inFlight: boolean;
  }>();
  private trafficErrorAt = new Map<string, number>();
  private networkMetadataSignatures = new Map<string, { signature: string; syncedAt: number }>();
  private basicInfoSignatures = new Map<string, string>();
  private networkMetadataLifecycles = new Map<string, object>();
  private metadataSyncQueues = new Map<string, Promise<void>>();

  private agentAttachmentFlushedAt = new Map<string, number>();
  private lastPushedAgentPolicy = new WeakMap<WebSocket, { key: string; mode: AgentPolicyMode; checkedAt: number }>();
  private geoRegionCache = new Map<string, { region: string; expiresAt: number }>();
  private geoLookupAttemptAt = new Map<string, number>();
  private geoipLookupEnabled = true;
  private geoipLookupUrl = DEFAULT_GEOIP_LOOKUP_URL;
  private manualNetworkOverrides = new Map<string, Partial<Record<'ipv4' | 'ipv6' | 'region', string>>>();
  private lastViewerLimitWarnAt = 0;

  constructor(state: DurableObjectState, env: LiveDataEnv) {
    this.state = state;
    this.env = env;
    this.sessions = new Map();
    this.sessionRoles = new Map();
    this.viewerExpiresAt = new Map();
    this.clients = new Map();
    this.hydrateSessionsFromAcceptedWebSockets();
    this.stateReady = this.hydrateStoredState();
  }

  private applyGlobalPolicySettings(policies: db.AgentPolicyRow[], checkedAt: number): void {
    const globalPatch = policies.find(row => row.scope === 'global' && row.scope_id === '')?.patch ?? {};
    const activeInterval = normalizePolicyValue('report.activeIntervalSec', globalPatch['report.activeIntervalSec']);
    const activeIntervalMs = reportIntervalMs(activeInterval.ok ? Number(activeInterval.value) : POLICY_DEFAULTS['report.activeIntervalSec']);
    const idleIntervalSec = this.boundIntegerSetting(String(globalPatch['report.idleIntervalSec'] ?? ''), POLICY_DEFAULTS['report.idleIntervalSec'], 60, 3600);
    const viewerHoldSec = this.boundIntegerSetting(String(globalPatch['viewer.holdSec'] ?? ''), POLICY_DEFAULTS['viewer.holdSec'], 10, 120);
    const pingIntervalSec = this.boundIntegerSetting(String(globalPatch['ping.intervalSec'] ?? ''), POLICY_DEFAULTS['ping.intervalSec'], 60, 3600);

    this.policySettings = {
      activeIntervalMs,
      idleIntervalSec,
      viewerHoldSec,
      pingIntervalSec,
    };
    this.recordPersistIntervalMs = Math.min(
      Math.max(idleIntervalSec * 1000, MIN_RECORD_PERSIST_INTERVAL_MS),
      MAX_RECORD_PERSIST_INTERVAL_MS,
    );
    this.policySettingsCheckedAt = checkedAt;

    this.geoipLookupEnabled = globalPatch['geoip.enabled'] !== false;
    const nextGeoipUrl = typeof globalPatch['geoip.url'] === 'string'
      ? globalPatch['geoip.url'].trim()
      : DEFAULT_GEOIP_LOOKUP_URL;
    if (nextGeoipUrl !== this.geoipLookupUrl) {
      this.geoRegionCache.clear();
      this.geoLookupAttemptAt.clear();
      this.geoipLookupUrl = nextGeoipUrl;
    }
  }

  private applyStoredDoSettings(rawSettings: Record<string, string>, checkedAt: number): void {
    const settings = buildAdminSettings(rawSettings);
    this.recordPersistenceEnabled = normalizeRecordPersistenceEnabled(settings);
    const pingRetentionHours = Number(settings.ping_record_preserve_time);
    const boundedPingRetentionHours = Number.isFinite(pingRetentionHours)
      ? Math.min(Math.max(Math.floor(pingRetentionHours), RAW_RETENTION_MIN_HOURS), PING_RAW_RETENTION_MAX_HOURS)
      : PING_RAW_RETENTION_DEFAULT_HOURS;
    this.pingObservedMaxAgeMs = (boundedPingRetentionHours - 24) * 60 * 60 * 1000;
    this.recordPersistenceCheckedAt = checkedAt;
  }

  private async hydrateStoredState(): Promise<void> {
    const [lastLeftAt, storedOverrides, alertRetries, scheduledAlarm] = await Promise.all([
      this.state.storage.get<number>(VIEWER_LAST_LEFT_AT_KEY),
      this.state.storage.get<Record<string, Partial<Record<'ipv4' | 'ipv6' | 'region', string>>>>(DO_MANUAL_NETWORK_OVERRIDES_KEY),
      this.state.storage.get<[string, OfflineAlertRetry][]>(OFFLINE_ALERT_RETRIES_KEY),
      this.state.storage.getAlarm(),
    ]);
    if (alertRetries) this.offlineAlertRetries = new Map(alertRetries);
    this.scheduledAlarmAt = scheduledAlarm;
    if (storedOverrides && isObjectPayload(storedOverrides)) {
      for (const [uuid, entry] of Object.entries(storedOverrides)) {
        if (!isObjectPayload(entry)) continue;
        const clean: Partial<Record<'ipv4' | 'ipv6' | 'region', string>> = {};
        for (const field of ['ipv4', 'ipv6', 'region'] as const) {
          if (typeof entry[field] === 'string' && entry[field].trim() !== '') {
            clean[field] = entry[field].trim();
          }
        }
        if (Object.keys(clean).length > 0) this.manualNetworkOverrides.set(uuid, clean);
      }
    }
    if (typeof lastLeftAt === 'number' && Number.isFinite(lastLeftAt) && lastLeftAt > 0) {
      this.lastViewerLeftAt = lastLeftAt;
    }

    await this.loadLastSeen();
    if (this.lastViewerLeftAt || this.viewerExpiresAt.size) {
      await this.scheduleExpiryAlarm(Date.now());
    }
  }

  private async loadLastSeen(): Promise<void> {
    const [legacy, stored] = await Promise.all([
      this.state.storage.get<Record<string, number>>(LEGACY_CLIENT_LAST_SEEN_KEY),
      this.state.storage.list<number>({ prefix: CLIENT_LAST_SEEN_PREFIX }),
    ]);
    const entries: Record<string, number> = {};
    for (const [uuid, value] of Object.entries(legacy ?? {})) {
      const key = CLIENT_LAST_SEEN_PREFIX + uuid;
      if (Number.isFinite(value) && value > 0 && !stored.has(key)) {
        entries[key] = value;
        stored.set(key, value);
      }
    }
    if (legacy) {
      // Migrate the old compact checkpoint once; a removed node must not reappear on restart.
      const keys = Object.keys(entries);
      for (let offset = 0; offset < keys.length; offset += 128) {
        const batch = keys.slice(offset, offset + 128).map(key => [key, entries[key]]);
        await this.state.storage.put(Object.fromEntries(batch));
      }
      await this.state.storage.delete(LEGACY_CLIENT_LAST_SEEN_KEY);
    }
    for (const [key, value] of stored) {
      const uuid = key.slice(CLIENT_LAST_SEEN_PREFIX.length);
      if (typeof value === 'number' && Number.isFinite(value) && value > 0) this.lastSeenAt.set(uuid, value);
    }
  }

  private async noteClientSeen(uuid: string, at: number): Promise<void> {
    const previous = this.lastSeenAt.get(uuid) ?? 0;
    if (previous >= at) return;
    this.lastSeenAt.set(uuid, at);
    try {
      await this.state.storage.put(CLIENT_LAST_SEEN_PREFIX + uuid, at);
    } catch (error) {
      if (this.lastSeenAt.get(uuid) === at) {
        if (previous > 0) this.lastSeenAt.set(uuid, previous);
        else this.lastSeenAt.delete(uuid);
      }
      throw error;
    }
  }

  private getQueryDatabase(): db.QueryDatabase | null {
    try {
      return getDatabase(this.env);
    } catch {
      return null;
    }
  }

  private runBackground(component: StoredHealthComponent, promise: Promise<unknown>): void {
    const task = promise.catch(async (error) => {
      console.error('[live-data] background task failed:', component, errorDetail(error));
      const database = this.getQueryDatabase();
      if (!database) return;
      try {
        await bestEffortRecordHealthEvent(
          database,
          component,
          'error',
          `${component} background task failed: ${errorDetail(error)}`,
          { auditAction: `${component}_background_error` },
        );
      } catch (error) {
        console.warn('[live-data] background error recording failed:', component, errorDetail(error));
        // Avoid surfacing a secondary failure from best-effort observability.
      }
    });
    this.state.waitUntil(task);
  }

  private getSessionAttachment(ws: WebSocket): SessionAttachment | null {
    const attachment = ws.deserializeAttachment();
    if (!attachment || typeof attachment !== 'object') return null;
    const value = attachment as Partial<SessionAttachment>;
    if (value.role !== 'agent' && value.role !== 'monitor') return null;
    if (typeof value.clientId !== 'string' || value.clientId.trim() === '') return null;
    return {
      role: value.role,
      clientId: value.clientId,
      clientName: typeof value.clientName === 'string' && value.clientName.trim() !== ''
        ? value.clientName
        : value.clientId,
      viewerIp: typeof value.viewerIp === 'string' && value.viewerIp.trim() !== ''
        ? value.viewerIp
        : undefined,
      viewerExpiresAt: typeof value.viewerExpiresAt === 'number' && Number.isFinite(value.viewerExpiresAt)
        ? value.viewerExpiresAt
        : undefined,
      viewerMaxExpiresAt: typeof value.viewerMaxExpiresAt === 'number' && Number.isFinite(value.viewerMaxExpiresAt)
        ? value.viewerMaxExpiresAt
        : undefined,
      viewerLastRenewAt: typeof value.viewerLastRenewAt === 'number' && Number.isFinite(value.viewerLastRenewAt)
        ? value.viewerLastRenewAt
        : undefined,
      viewerDisconnected: value.viewerDisconnected === true,
      lastReport: isObjectPayload(value.lastReport) ? value.lastReport as MonitorReportPayload : undefined,
      lastReportTime: typeof value.lastReportTime === 'number' && Number.isFinite(value.lastReportTime)
        ? value.lastReportTime
        : undefined,
      expiresAt: typeof value.expiresAt === 'number' && Number.isFinite(value.expiresAt)
        ? value.expiresAt
        : undefined,
      gzip: value.gzip === true,
      admin: value.admin === true,
      adminToken: typeof value.adminToken === 'string' ? value.adminToken : undefined,
    };
  }

  private registerSession(ws: WebSocket, attachment: SessionAttachment): void {
    // 内置与第三方主题都使用可续租协议；休眠恢复保留最近一次客户端续租的期限。
    let session = attachment;
    if (attachment.role === 'monitor') {
      const now = Date.now();
      const isAnon = !attachment.admin;
      const maxLifetimeMs = MONITOR_ANON_MAX_LIFETIME_MS;
      const viewerMaxExpiresAt = isAnon
        ? (typeof attachment.viewerMaxExpiresAt === 'number' && Number.isFinite(attachment.viewerMaxExpiresAt)
          ? attachment.viewerMaxExpiresAt
          : now + maxLifetimeMs)
        : attachment.viewerMaxExpiresAt;
      const viewerExpiresAt = attachment.viewerExpiresAt && Number.isFinite(attachment.viewerExpiresAt)
        ? (viewerMaxExpiresAt ? Math.min(attachment.viewerExpiresAt, viewerMaxExpiresAt) : attachment.viewerExpiresAt)
        : (viewerMaxExpiresAt ? Math.min(now + VIEWER_LEASE_TIMEOUT_MS, viewerMaxExpiresAt) : now + VIEWER_LEASE_TIMEOUT_MS);
      session = {
        ...attachment,
        viewerExpiresAt,
        ...(viewerMaxExpiresAt !== undefined ? { viewerMaxExpiresAt } : {}),
      };
    }
    ws.serializeAttachment(session);
    this.sessions.set(session.clientId, ws);
    this.sessionRoles.set(session.clientId, session.role);
    if (session.role === 'monitor' && session.viewerExpiresAt) {
      this.viewerExpiresAt.set(session.clientId, session.viewerExpiresAt);
    } else {
      this.viewerExpiresAt.delete(session.clientId);
    }
  }

  private hydrateSessionsFromAcceptedWebSockets(): void {
    const now = Date.now();
    for (const ws of this.state.getWebSockets()) {
      const attachment = this.getSessionAttachment(ws);
      if (!attachment) continue;
      if (attachment.viewerDisconnected) continue;
      if (
        attachment.role === 'monitor' &&
        attachment.viewerExpiresAt && attachment.viewerExpiresAt <= now
      ) {
        this.expireViewer(attachment.clientId, ws, now);
        continue;
      }
      this.registerSession(ws, attachment);
      if (
        attachment.role === 'agent' &&
        attachment.lastReport &&
        typeof attachment.lastReportTime === 'number' &&
        (!attachment.expiresAt || attachment.expiresAt > now)
      ) {
        this.clients.set(attachment.clientId, {
          uuid: attachment.clientId,
          name: attachment.clientName,
          lastReportTime: attachment.lastReportTime,
          lastReport: attachment.lastReport,
          expiresAt: attachment.expiresAt,
        });
      }
    }
  }

  private sanitizeReport(report: MonitorReportPayload, clientId?: string): MonitorReportPayload {
    const {
      token,
      authorization,
      password,
      // This value is derived below from the accepted traffic sample, never from
      // Agent-controlled report fields.
      traffic_period_start: _untrustedTrafficPeriodStart,
      ...safeReport
    } = report as MonitorReportPayload & Record<string, unknown>;

    for (const field of ['ipv4', 'ipv6'] as const) {
      const value = safeReport[field];
      if (typeof value === 'string' && value.trim() !== '') {
        const text = value.trim();
        if (!isPublicIpAddress(text)) delete safeReport[field];
      }
    }

    if (typeof safeReport.region === 'string' && !this.isUsefulRegion(safeReport.region)) {
      delete safeReport.region;
    }

    const override = clientId ? this.manualNetworkOverrides.get(clientId) : undefined;
    if (override) {
      if (override.ipv4) safeReport.ipv4 = override.ipv4;
      if (override.ipv6) safeReport.ipv6 = override.ipv6;
      if (override.region) safeReport.region = override.region;
    }

    return safeReport as MonitorReportPayload;
  }

  private controlledClientState(client: ClientState): ClientState | null {
    const metadata = this.adminClientMetadata.get(client.uuid);
    return metadata ? {
      ...client,
      name: typeof metadata.name === 'string' ? metadata.name : client.name,
    } : client;
  }

  private projectSnapshotClient(client: ClientState): LiveSnapshotClient | null {
    const current = this.controlledClientState(client);
    if (!current) return null;
    return {
      ...this.projectViewerReport(current.uuid, current.lastReport),
      uuid: current.uuid,
      name: current.name,
      lastReportTime: current.lastReportTime,
    };
  }

  private projectViewerReport(uuid: string, report: MonitorReportPayload): JsonObject {
    const projected: JsonObject = { ...toPublicReport(report) };
    // Agent extensions have no authority over administrative ordering.
    delete projected.sort_order;
    const order = this.adminClientMetadata.get(uuid)?.sort_order;
    if (typeof order === 'number' && Number.isFinite(order)) projected.sort_order = order;
    return projected;
  }

  private buildSnapshot(): LiveSnapshot {
    const now = Date.now();
    const onlineClients = Array.from(this.clients.values())
      .filter(c => !c.expiresAt || c.expiresAt > now)
      .map(c => this.projectSnapshotClient(c))
      .filter((client): client is LiveSnapshotClient => client !== null);
    const liveData = onlineClients.reduce<Record<string, LiveSnapshotClient>>((acc, client) => {
      acc[client.uuid] = client;
      return acc;
    }, {});

    const onlineIds = new Set(onlineClients.map(client => client.uuid));
    const lastKnown: Record<string, LiveSnapshotClient> = {};
    for (const client of this.lastKnownClients.values()) {
      if (onlineIds.has(client.uuid)) continue;
      const projected = this.projectSnapshotClient(client);
      if (projected) lastKnown[client.uuid] = projected;
    }
    const snapshot: LiveSnapshot = {
      online: onlineClients.map(c => c.uuid),
      clients: onlineClients,
      data: liveData,
      last_known: lastKnown,
      count: onlineClients.length,
      timestamp: Date.now(),
    };
    return snapshot;
  }

  private async validatePrivateViewer(
    ws: WebSocket,
    attachment: SessionAttachment,
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    const now = Date.now();
    const lastValidated = this.privateViewerValidatedAt.get(attachment.clientId);
    const needsValidation = options.force ||
      lastValidated === undefined ||
      now - lastValidated >= PRIVATE_VIEWER_VALIDATE_INTERVAL_MS;
    if (needsValidation) {
      try {
        const payload = attachment.adminToken ? await verifyAdminToken(attachment.adminToken, this.env) : null;
        const database = this.getQueryDatabase();
        if (!payload || !database || !await validateAdminSession(database, payload)) {
          throw new Error('Admin session expired');
        }
        this.privateViewerValidatedAt.set(attachment.clientId, now);
      } catch {
        this.privateViewerValidatedAt.delete(attachment.clientId);
        await this.cleanupSession(ws, attachment);
        try { ws.close(1008, 'Admin session expired'); } catch { /* Best effort. */ }
        await this.scheduleExpiryAlarm(Date.now());
        if (this.activeViewerCount() === 0) await this.broadcastAgentPolicy(Date.now(), false);
        return false;
      }
    }
    if (ws.readyState !== WebSocket.READY_STATE_OPEN || this.sessions.get(attachment.clientId) !== ws) return false;
    if (attachment.viewerExpiresAt && attachment.viewerExpiresAt <= Date.now()) {
      this.expireViewer(attachment.clientId, ws, Date.now());
      return false;
    }
    return true;
  }

  /**
   * 从 admin 元数据派生 monitor 的静态投影。
   *
   * `adminClientMetadata` 存的是清洗过的 `db.Client` 行（见 admin 元数据同步
   * 与 refreshMonitorData 的兜底），投影逻辑在 monitor/contract.ts 的
   * buildMonitorStaticNodesFromClients：toPublicClient 白名单 + hidden 过滤 + 与
   * /api/nodes 一致的排序。
   */
  private async ensureClientMetadataLoaded(database: db.QueryDatabase): Promise<void> {
    // 不能用 size > 0 判断“已加载”：管理员单节点推送会让 Map 只含部分节点。
    // 查询期间元数据被作废时 generation 改变，丢弃旧结果后重查。
    while (!this.clientMetadataComplete) {
      this.clientMetadataPending ??= this.loadClientMetadata(database)
        .finally(() => { this.clientMetadataPending = null; });
      await this.clientMetadataPending;
    }
  }

  private async loadClientMetadata(database: db.QueryDatabase): Promise<void> {
    const generation = this.clientMetadataGeneration;
    const clients = await db.listClients(database);
    if (generation !== this.clientMetadataGeneration) return;
    for (const client of clients) {
      const safe = this.sanitizeAdminClientSnapshotItem(client as unknown as JsonObject);
      if (!safe) continue;
      const uuid = String(safe.uuid);
      // 查询期间到达的推送比这次读到的行新，保留它覆盖的字段。
      this.adminClientMetadata.set(uuid, { ...safe, ...this.adminClientMetadata.get(uuid) });
    }
    this.clientMetadataComplete = true;
  }

  /** 让进行中和已完成的全量加载都失效，下次读取时重查数据库。 */
  private expireClientMetadata(): void {
    this.clientMetadataGeneration += 1;
    this.clientMetadataComplete = false;
  }

  private buildMonitorStaticNodes(): MonitorNodeStatic[] {
    return buildMonitorStaticNodesFromClients(this.adminClientMetadata.values(), this.monitorTrafficTotals, this.monitorTrafficMonth, this.monitorNaturalMonthStart);
  }

  /**
   * 有 monitor 订阅者时刷新静态投影与当日/累计流量。
   *
   * 元数据优先取 `adminClientMetadata`（随 admin 操作更新并持久化）；冷启动且从未
   * 有管理员操作过时，DO 自己查一次 `listClients` 兜底，避免首帧为空。
   * 失败时保留上一份投影，并在下一个刷新周期重试。
   */
  private refreshMonitorData(now: number): Promise<void> {
    if (this.monitorDataPending) return this.monitorDataPending;
    this.monitorDataPending = (async () => {
      try {
        const database = this.getQueryDatabase();
        if (database) {
          await this.ensureClientMetadataLoaded(database);
        }
        const uuids = [...this.adminClientMetadata.keys()];
        const monthWindow = monitorNaturalMonthWindow(now);
        this.monitorNaturalMonthStart = monthWindow.start;
        if (database && uuids.length > 0) {
          // 单次 D1 batch 读取累计流量 + 自然月/当日流量，这里再按 60s 节流。
          const { totals, monthTotals } = await db.getTrafficSnapshot(database, uuids, monthWindow.start, monthWindow.end);
          this.monitorTrafficTotals = totals;
          this.monitorTrafficMonth = monthTotals;
        }
        this.monitorStaticNodes = this.buildMonitorStaticNodes();
        this.monitorDataRefreshedAt = now;
      } catch {
        // 保持最后一次成功的投影（首次失败仍为 null），不广播伪造的空节点或零流量。
        this.monitorDataRefreshedAt = now - MONITOR_DATA_REFRESH_MS + 5_000;
      }
    })().catch(() => undefined).finally(() => {
      this.monitorDataPending = null;
    });
    return this.monitorDataPending;
  }

  /** 等待静态投影可用；过期时顺带刷新一次（建连/心跳路径用）。 */
  private async readyMonitorData(): Promise<void> {
    const now = Date.now();
    if (this.monitorStaticNodes === null || now - this.monitorDataRefreshedAt >= MONITOR_DATA_REFRESH_MS) {
      await this.refreshMonitorData(now);
    }
  }

  /** 元数据变更后标记投影过期，下一次广播会先刷新再补一帧。 */
  private invalidateMonitorData(): void {
    this.monitorDataRefreshedAt = 0;
  }

  private hasOpenMonitorSubscriber(): boolean {
    for (const [id, role] of this.sessionRoles) {
      if (role !== 'monitor') continue;
      const session = this.sessions.get(id);
      if (session?.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const expiresAt = this.viewerExpiresAt.get(id);
      if (expiresAt && expiresAt <= Date.now()) continue;
      return true;
    }
    return false;
  }

  /**
   * monitor hub 的 WS 帧：`{admin, nodes}`（与 /api/nodes 同形）。
   * 只用 DO 内存里的静态投影 + 实时报告拼装，**不查库**；按配置的 active 间隔合帧。
   * `admin` 取该连接建连时的身份，不能存在共享投影里——否则会广播给所有人。
   */
  private buildMonitorFrameText(nowMs: number, admin: boolean): string {
    const meta = this.monitorStaticNodes;
    if (!meta) return JSON.stringify({ admin, nodes: [] });
    const visibleMeta = admin ? meta : meta.filter(node => node.public !== false);
    const nodes = visibleMeta.map((node) => {
      // online 只看 this.clients（在线上报表）；lastKnownClients 是离线保留值，
      // 用来给离线节点提供 last_seen / 周期流量，不代表在线。
      const liveClient = this.clients.get(node.uuid);
      const retained = liveClient ?? this.lastKnownClients.get(node.uuid);
      const online = Boolean(liveClient && (!liveClient.expiresAt || liveClient.expiresAt > nowMs));
      const live = retained ? this.projectSnapshotClient(retained) : null;
      return buildMonitorNodeFromStatic({
        node,
        live,
        online,
        lastReportMs: retained?.lastReportTime ?? 0,
        // day_*/total_* 用静态投影里的 monitorTrafficTotals（与 /api/nodes 的
        // monitorTrafficWithTotals 同源），month_* 从实时条目取：否则 metrics
        // 里的 total_* 会掉成 0，和 /api/nodes 派生路径漂移。
        traffic: monitorTrafficWithTotals(live, {
          day_rx: node.day_rx,
          day_tx: node.day_tx,
          total_rx: node.total_rx,
          total_tx: node.total_tx,
        }),
        nowMs,
      });
    });
    return JSON.stringify({ admin, nodes });
  }

  /**
   * 一帧的 JSON 文本只生成一次；`gzip` 在同一个管理/公开分组内也按需只压一次。
   * 广播时多个 monitor 连接共用这两个字段，避免每个连接都重新序列化、压缩。
   */
  private async encodeMonitorFrame(frame: MonitorFrameContent, gzip: boolean): Promise<string | ArrayBuffer> {
    if (!gzip) return frame.text;
    if (!frame.gzipBuffer) {
      const { gzipSync, strToU8 } = await loadFflate();
      if (!frame.gzipBuffer) {
        const rows = gzipSync(strToU8(frame.text));
        frame.gzipBuffer = rows.buffer.slice(rows.byteOffset, rows.byteOffset + rows.byteLength) as ArrayBuffer;
      }
    }
    return frame.gzipBuffer;
  }

  private async sendMonitorFrame(
    ws: WebSocket,
    frame?: MonitorFrameContent,
    gzip?: boolean,
  ): Promise<void> {
    if (ws.readyState !== WebSocket.READY_STATE_OPEN) return;
    const attachment = this.getSessionAttachment(ws);
    if (!attachment || this.sessions.get(attachment.clientId) !== ws) return;
    if (attachment.viewerExpiresAt && attachment.viewerExpiresAt <= Date.now()) {
      this.expireViewer(attachment.clientId, ws, Date.now());
      return;
    }
    if (attachment?.admin) {
      // 直接请求整帧（没有预生成内容）时强制重新校验；广播路径按 5 秒节流。
      const forceValidation = frame === undefined && gzip === undefined;
      if (!await this.validatePrivateViewer(ws, attachment, { force: forceValidation })) return;
    }
    const content = frame ?? {
      text: this.buildMonitorFrameText(Date.now(), attachment?.admin === true),
    };
    const useGzip = gzip ?? attachment?.gzip === true;
    try {
      ws.send(await this.encodeMonitorFrame(content, useGzip));
    } catch {
      // 坏连接由 close/error 回调清理。
    }
  }

  private nextAlignedMonitorTick(now: number, intervalMs: number): number {
    return Math.floor(now / intervalMs) * intervalMs + intervalMs;
  }

  private broadcastMonitorFrame(force = false): void {
    // 没有 monitor 订阅者就不刷新也不出帧：totals 的数据库查询只在有观看者时发生。
    if (!this.hasOpenMonitorSubscriber()) return;
    const now = Date.now();
    const intervalMs = this.policySettings.activeIntervalMs;
    if (!force) {
      // 固定节拍出帧：统一对齐到 intervalMs 网格，由 DO Alarm 按固定节奏推帧。
      if (this.monitorFramePendingAt === 0) {
        this.monitorFramePendingAt = this.nextAlignedMonitorTick(now, intervalMs);
        this.state.waitUntil(this.scheduleExpiryAlarm(now));
      }
      return;
    }
    // 投影或 totals 过期时后台刷新；仅首次加载等待投影就绪后再补一帧。
    const stale = now - this.monitorDataRefreshedAt >= MONITOR_DATA_REFRESH_MS;
    if (this.monitorStaticNodes === null || stale) {
      const waitInitial = this.monitorStaticNodes === null || this.monitorDataRefreshedAt === 0;
      if (!this.monitorRefreshBroadcastPending) {
        this.monitorRefreshBroadcastPending = true;
        this.state.waitUntil(
          this.refreshMonitorData(now)
            .then(() => {
              this.monitorRefreshBroadcastPending = false;
              if (waitInitial && this.monitorStaticNodes !== null) this.broadcastMonitorFrame(true);
            })
            .catch(() => {
              this.monitorRefreshBroadcastPending = false;
            }),
        );
      }
      // 首次加载或元数据变更先等新投影；周期 totals 刷新不阻塞已有实时数据。
      if (waitInitial) return;
    }
    this.monitorFramePendingAt = 0;
    this.monitorFrameAt = now;
    // 出帧只更新内存时钟；已有闹钟醒来后再按最后一帧计算 15s 保活期限。
    // 同一轮广播里，管理员帧与公开帧各序列化一次；gzip 也按分组复用。
    const monitorFrames = new Map<boolean, MonitorFrameContent>();
    for (const [id, session] of this.sessions) {
      if (this.sessionRoles.get(id) !== 'monitor') continue;
      if (session.readyState !== WebSocket.READY_STATE_OPEN) continue;
      const attachment = this.getSessionAttachment(session);
      const admin = attachment?.admin === true;
      let frame = monitorFrames.get(admin);
      if (!frame) {
        frame = { text: this.buildMonitorFrameText(now, admin) };
        monitorFrames.set(admin, frame);
      }
      try {
        this.state.waitUntil(this.sendMonitorFrame(session, frame, attachment?.gzip === true));
      } catch {
        // waitUntil 不可用时退化为不发这一帧；下一轮上报会补上完整状态。
      }
    }
  }

  private isVisibleClient(client: ClientState | undefined, now: number): boolean {
    return Boolean(client && (!client.expiresAt || client.expiresAt > now));
  }

  private async resolveReportClientControl(clientId: string, name: string): Promise<{ name: string }> {
    const metadata = this.adminClientMetadata.get(clientId);
    if (metadata) {
      return {
        name: typeof metadata.name === 'string' ? metadata.name : name,
      };
    }
    const current = this.clients.get(clientId) || this.lastKnownClients.get(clientId);
    return current ? { name: current.name } : { name };
  }

  private isReportCurrent(lifecycle: ReportLifecycle): boolean {
    return lifecycle.removalVersion === (this.clientRemovalVersions.get(lifecycle.clientId) || 0);
  }

  private assertReportCurrent(lifecycle: ReportLifecycle): void {
    if (!this.isReportCurrent(lifecycle)) throw new Error('Client authorization was replaced');
  }

  private async runClientReport<T>(clientId: string, work: (lifecycle: ReportLifecycle) => Promise<T>): Promise<T> {
    const lifecycle: ReportLifecycle = {
      clientId, receivedAt: Date.now(),
      removalVersion: this.clientRemovalVersions.get(clientId) || 0,
    };
    const previous = this.clientReportWrites.get(clientId) || Promise.resolve();
    // Reserve the entire report/batch before its first external probe await.
    // The final live write and ACK stay inside this same per-node reservation.
    const pending = previous.catch(() => {}).then(() => {
      this.assertReportCurrent(lifecycle);
      return work(lifecycle);
    });
    this.clientReportWrites.set(clientId, pending);
    try {
      return await pending;
    } finally {
      if (this.clientReportWrites.get(clientId) === pending) {
        this.clientReportWrites.delete(clientId);
        if (!this.clientReportBackgroundCounts.has(clientId)) this.clientRemovalVersions.delete(clientId);
      }
    }
  }

  private runReportBackground(clientId: string, work: () => Promise<void>): void {
    this.clientReportBackgroundCounts.set(clientId, (this.clientReportBackgroundCounts.get(clientId) || 0) + 1);
    this.runBackground('do_record_persistence', Promise.resolve().then(work).finally(() => {
      const count = (this.clientReportBackgroundCounts.get(clientId) || 1) - 1;
      if (count > 0) this.clientReportBackgroundCounts.set(clientId, count);
      else {
        this.clientReportBackgroundCounts.delete(clientId);
        if (!this.clientReportWrites.has(clientId)) this.clientRemovalVersions.delete(clientId);
      }
    }));
  }

  private async updateClientReport(
    lifecycle: ReportLifecycle,
    clientName: string,
    data: unknown,
    expiresAt?: number,
    ws?: WebSocket,
    trustedTrafficPeriodStart?: string,
    syncNetworkMetadata = true,
  ): Promise<MonitorReportPayload> {
    this.assertReportCurrent(lifecycle);
    const { clientId, receivedAt: now } = lifecycle;
    const report = this.sanitizeReport(
      normalizeMonitorReport(data),
      clientId,
    );
    if (typeof trustedTrafficPeriodStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(trustedTrafficPeriodStart)) {
      report.traffic_period_start = trustedTrafficPeriodStart;
    }
    const control = await this.resolveReportClientControl(clientId, clientName);
    this.assertReportCurrent(lifecycle);
    if (isObjectPayload(data)) {
      const appliedVersion = typeof data.applied_policy_version === 'string' && data.applied_policy_version.trim() !== ''
        ? data.applied_policy_version.trim()
        : (this.clientRuntimeTelemetry.get(clientId)?.appliedPolicyVersion ?? null);
      const probeStatus = isObjectPayload(data.public_ip_probe_status)
        ? data.public_ip_probe_status
        : (this.clientRuntimeTelemetry.get(clientId)?.publicIpProbeStatus ?? null);
      this.clientRuntimeTelemetry.set(clientId, {
        appliedPolicyVersion: appliedVersion,
        publicIpProbeStatus: probeStatus,
        updatedAt: now,
      });
    }
    const next: ClientState = { uuid: clientId, ...control, lastReportTime: now, lastReport: report, expiresAt };

    await this.noteClientSeen(clientId, now);
    this.assertReportCurrent(lifecycle);
    this.lastKnownClients.set(clientId, { ...next, lastReport: compactLiveReport(next.lastReport) });
    const online = !ws || (this.sessions.get(clientId) === ws && ws.readyState === WebSocket.READY_STATE_OPEN);
    if (online) {
      this.clients.set(clientId, next);
      if (ws) this.rememberAgentReportAttachment(ws, clientId, next.name, report, now, expiresAt);
    }
    this.broadcastMonitorFrame();
    if (!this.agentPoliciesCache || this.hasEnabledReactiveAlertRules()) {
      this.runBackground('notification', this.evaluateAlertsOnReport(clientId, report, now));
    }
    if (syncNetworkMetadata) this.runBackground('do_live_network_metadata', this.syncNetworkMetadataFromReport(clientId, next.name, report, now, normalizeMonitorReport(data)));
    return report;
  }

  private async syncNetworkMetadataFromReport(
    clientId: string,
    _clientName: string,
    report: MonitorReportPayload,
    now: number,
    reported: MonitorReportPayload = report,
  ): Promise<void> {
    let lifecycle = this.networkMetadataLifecycles.get(clientId);
    if (!lifecycle) {
      lifecycle = {};
      this.networkMetadataLifecycles.set(clientId, lifecycle);
    }
    const isCurrent = () => this.networkMetadataLifecycles.get(clientId) === lifecycle;
    const override = this.manualNetworkOverrides.get(clientId);
    const previousClient = this.adminClientMetadata.get(clientId) || {};
    const prevRegion = typeof previousClient.region === 'string' && this.isUsefulRegion(previousClient.region)
      ? previousClient.region.trim()
      : '';
    const prevIpv4 = typeof previousClient.ipv4 === 'string' && isPublicIpAddress(previousClient.ipv4)
      ? previousClient.ipv4.trim()
      : '';
    const prevIpv6 = typeof previousClient.ipv6 === 'string' && isPublicIpAddress(previousClient.ipv6)
      ? previousClient.ipv6.trim()
      : '';

    const patch: JsonObject = {};
    if (!override?.ipv4 && typeof report.ipv4 === 'string' && isPublicIpAddress(report.ipv4)) patch.ipv4 = report.ipv4.trim();
    if (!override?.ipv6 && typeof report.ipv6 === 'string' && isPublicIpAddress(report.ipv6)) patch.ipv6 = report.ipv6.trim();
    if (!override?.region && typeof report.region === 'string' && this.isUsefulRegion(report.region)) patch.region = report.region.trim();
    if (typeof report.version === 'string' && report.version.trim() !== '') patch.version = report.version.trim();

    const lookupIp = String(patch.ipv4 || patch.ipv6 || override?.ipv4 || override?.ipv6 || '');
    const prevLookupIp = String(prevIpv4 || prevIpv6 || override?.ipv4 || override?.ipv6 || '');
    if (!override?.region && !patch.region && lookupIp) {
      if (prevRegion && lookupIp === prevLookupIp) {
        patch.region = prevRegion;
      } else if (this.geoipLookupEnabled && this.geoipLookupUrl) {
        const lastAttemptAt = this.geoLookupAttemptAt.get(clientId) ?? 0;
        if (now - lastAttemptAt >= GEO_LOOKUP_COOLDOWN_MS) {
          this.geoLookupAttemptAt.set(clientId, now);
          const inferredRegion = await this.inferRegionFromPublicIp(lookupIp);
          if (inferredRegion) patch.region = inferredRegion;
        }
      }
    }
    if (!isCurrent() || Object.keys(patch).length === 0) return;
    this.applyInferredNetworkMetadataToLiveReport(clientId, patch, now);

    const signature = JSON.stringify(patch);
    await this.runClientMetadataSync(clientId, async () => {
      if (!isCurrent()) return;
      const previous = this.networkMetadataSignatures.get(clientId);
      if (previous?.signature === signature) return;
      const database = this.getQueryDatabase();
      if (!database) return;
      const previousClient = this.adminClientMetadata.get(clientId) || {};
      const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => previousClient[key] !== value));
      if (Object.keys(changes).length) await db.updateClient(database, clientId, changes as Partial<db.Client>);
      if (!isCurrent()) return;
      const client = this.upsertAdminClientMetadata({ uuid: clientId, ...patch }, true);
      if (!isCurrent()) return;
      this.networkMetadataSignatures.set(clientId, { signature, syncedAt: now });
      if (client) {
        this.invalidateMonitorData();
        this.broadcastMonitorFrame();
      }
      // Only Agent-reported addresses trigger notifications; inferred transport
      // addresses may alternate between IPv4 and IPv6 on dual-stack nodes.
      this.runBackground(
        'do_live_network_metadata',
        notifyReportedIpChange(database, clientId, _clientName, String(previousClient.group || ''), previousClient, reported),
      );
    });
  }

  private async runClientMetadataSync(clientId: string, work: () => Promise<void>): Promise<void> {
    const previous = this.metadataSyncQueues.get(clientId) || Promise.resolve();
    const pending = previous.catch(() => {}).then(work);
    this.metadataSyncQueues.set(clientId, pending);
    try {
      await pending;
    } finally {
      if (this.metadataSyncQueues.get(clientId) === pending) this.metadataSyncQueues.delete(clientId);
    }
  }

  private applyInferredNetworkMetadataToLiveReport(clientId: string, patch: JsonObject, now: number): void {
    const source = this.clients.get(clientId);
    const current = source ? this.controlledClientState(source) : null;
    if (!current || (current.expiresAt !== undefined && current.expiresAt <= now)) return;

    const override = this.manualNetworkOverrides.get(clientId);
    const nextReport: MonitorReportPayload = { ...current.lastReport };
    let changed = false;
    const ipv4 = !override?.ipv4 && typeof patch.ipv4 === 'string' && isPublicIpAddress(patch.ipv4) ? patch.ipv4.trim() : '';
    if (ipv4 && nextReport.ipv4 !== ipv4) {
      nextReport.ipv4 = ipv4;
      changed = true;
    }
    const ipv6 = !override?.ipv6 && typeof patch.ipv6 === 'string' && isPublicIpAddress(patch.ipv6) ? patch.ipv6.trim() : '';
    if (ipv6 && nextReport.ipv6 !== ipv6) {
      nextReport.ipv6 = ipv6;
      changed = true;
    }
    const region = !override?.region && typeof patch.region === 'string' && this.isUsefulRegion(patch.region) ? patch.region.trim() : '';
    if (region && nextReport.region !== region) {
      nextReport.region = region;
      changed = true;
    }
    if (!changed) return;

    const next = { ...current, lastReport: nextReport };
    this.clients.set(clientId, next);
    this.lastKnownClients.set(clientId, { ...next, lastReport: compactLiveReport(next.lastReport) });
    const session = this.sessions.get(clientId);
    if (session && this.sessionRoles.get(clientId) === 'agent') {
      this.rememberAgentReportAttachment(session, clientId, current.name, nextReport, current.lastReportTime, current.expiresAt);
    }
    if (this.isVisibleClient(next, now)) {
      this.broadcastMonitorFrame();
    }
  }

  private async inferRegionFromPublicIp(ip: string): Promise<string> {
    if (!this.geoipLookupEnabled || !this.geoipLookupUrl) return '';
    const publicIp = ip.trim();
    if (!isPublicIpAddress(publicIp)) return '';
    const now = Date.now();
    const cached = this.geoRegionCache.get(publicIp);
    if (cached && cached.expiresAt > now) return cached.region;

    const encodedIp = encodeURIComponent(publicIp);
    const targetUrl = this.geoipLookupUrl.includes('{ip}')
      ? this.geoipLookupUrl.replace(/\{ip\}/g, encodedIp)
      : `${this.geoipLookupUrl}${this.geoipLookupUrl.endsWith('/') ? '' : '/'}${encodedIp}`;
    if (!targetUrl) return '';

    const response = await fetch(targetUrl, {
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (!response?.ok) return '';
    const body = await response.json().catch(() => null);
    const region = regionFromGeoIpBody(body);
    if (!this.isUsefulRegion(region)) return '';
    this.geoRegionCache.set(publicIp, { region, expiresAt: now + GEO_REGION_CACHE_MS });
    return region;
  }

  private rememberAgentReportAttachment(
    ws: WebSocket,
    clientId: string,
    clientName: string,
    report: MonitorReportPayload,
    now: number,
    expiresAt?: number,
    force = false,
  ): void {
    const previous = this.getSessionAttachment(ws);
    const lastFlushedAt = this.agentAttachmentFlushedAt.get(clientId) ?? 0;
    const hasSnapshot = Boolean(previous?.lastReport);
    if (!force && hasSnapshot && !report.basic_info && now - lastFlushedAt < AGENT_ATTACHMENT_FLUSH_MS) {
      return;
    }
    this.agentAttachmentFlushedAt.set(clientId, now);
    const attachment: SessionAttachment = {
      role: 'agent',
      clientId,
      clientName: clientName.slice(0, 256),
      lastReport: compactLiveReport(report),
      lastReportTime: now,
      expiresAt,
    };
    if (serializedBytes(attachment) > AGENT_ATTACHMENT_BUDGET_BYTES && attachment.lastReport) {
      delete attachment.lastReport.basic_info;
    }
    if (serializedBytes(attachment) > AGENT_ATTACHMENT_BUDGET_BYTES && attachment.lastReport) {
      attachment.lastReport.gpus = attachment.lastReport.gpus.map(gpu => ({ ...gpu, device_name: '' }));
    }
    ws.serializeAttachment(attachment);
  }

  private boundedHttpTtlMs(value: unknown): number {
    const ttlMs = Number(value);
    if (!Number.isFinite(ttlMs) || ttlMs <= 0) return 180_000;
    return Math.min(Math.max(ttlMs, HTTP_CLIENT_MIN_TTL_MS), HTTP_CLIENT_MAX_TTL_MS);
  }

  private boundIntegerSetting(value: string | undefined, fallback: number, min: number, max: number): number {
    const trimmed = typeof value === 'string' ? value.trim() : '';
    if (!trimmed) return fallback;
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
  }

  private async getPolicyBundle(
    now: number,
    forceRefresh = false,
  ): Promise<{ policies: db.AgentPolicyRow[]; alertRules: db.AlertRule[] }> {
    const database = this.getQueryDatabase();
    if (!database) {
      return {
        policies: this.agentPoliciesCache?.policies ?? [],
        alertRules: this.agentPoliciesCache?.alertRules ?? [],
      };
    }
    if (!forceRefresh && this.agentPoliciesCache && this.agentPoliciesCache.expiresAt > now) {
      return {
        policies: this.agentPoliciesCache.policies,
        alertRules: this.agentPoliciesCache.alertRules,
      };
    }
    if (!forceRefresh && this.agentPoliciesPending) return this.agentPoliciesPending;

    const pending = Promise.all([
      db.listAgentPolicies(database),
      db.listAlertRules(database, forceRefresh),
    ]).then(async ([policies, alertRules]) => {
      if (this.agentPoliciesPending !== pending) return { policies, alertRules };
      const previousIntervalMs = this.policySettings.activeIntervalMs;
      this.agentPoliciesCache = {
        policies,
        alertRules,
        expiresAt: now + POLICY_SETTING_CACHE_MS,
      };
      this.applyGlobalPolicySettings(policies, now);
      if (previousIntervalMs !== this.policySettings.activeIntervalMs && this.hasOpenMonitorSubscriber()) {
        if (this.monitorFramePendingAt > Date.now()) {
          this.monitorFramePendingAt = this.nextAlignedMonitorTick(Date.now(), this.policySettings.activeIntervalMs);
        }
        this.state.waitUntil(this.scheduleExpiryAlarm(Date.now()));
      }
      return { policies, alertRules };
    }).catch(() => ({
      policies: this.agentPoliciesCache?.policies ?? [],
      alertRules: this.agentPoliciesCache?.alertRules ?? [],
    }));

    this.agentPoliciesPending = pending;
    try {
      return await pending;
    } finally {
      if (this.agentPoliciesPending === pending) this.agentPoliciesPending = null;
    }
  }

  private async refreshDoSettings(now: number, forceRefresh = false): Promise<void> {
    const database = this.getQueryDatabase();
    if (!database) return;
    if (
      !forceRefresh &&
      now - this.policySettingsCheckedAt < POLICY_SETTING_CACHE_MS &&
      now - this.recordPersistenceCheckedAt < RECORD_SETTING_CACHE_MS
    ) {
      return;
    }
    if (!forceRefresh && this.doSettingsPending) return this.doSettingsPending;

    const pending = (async () => {
      const [rawSettings] = await Promise.all([
        db.getSettingsByKeys(database, DO_SETTING_KEYS, forceRefresh),
        this.getPolicyBundle(now, forceRefresh),
      ]);
      this.applyStoredDoSettings(rawSettings, now);
    })();
    this.doSettingsPending = pending;
    try {
      await pending;
    } finally {
      if (this.doSettingsPending === pending) this.doSettingsPending = null;
    }
  }

  private async getAgentPolicySettings(now: number, forceRefresh = false): Promise<AgentPolicySettings> {
    const database = this.getQueryDatabase();
    if (!database) return this.policySettings;
    if (!forceRefresh && now - this.policySettingsCheckedAt < POLICY_SETTING_CACHE_MS) {
      return this.policySettings;
    }
    if (!forceRefresh && this.policySettingsPending) return this.policySettingsPending;

    const pending = (async () => {
      await this.refreshDoSettings(now, forceRefresh);
      return this.policySettings;
    })();
    this.policySettingsPending = pending;
    try {
      return await pending;
    } catch (error) {
      await bestEffortRecordHealthEvent(
        database,
        'agent_policy',
        'error',
        `policy settings lookup failed: ${errorDetail(error)}`,
        { auditAction: 'agent_policy_error' },
      );
      this.policySettingsCheckedAt = now;
      return this.policySettings;
    } finally {
      if (this.policySettingsPending === pending) this.policySettingsPending = null;
    }
  }

  private async getPingTasks(now: number, forceRefresh = false): Promise<db.PingTask[]> {
    const database = this.getQueryDatabase();
    if (!database) return [];
    if (!forceRefresh && this.pingTasksCache && this.pingTasksCache.expiresAt > now) {
      return this.pingTasksCache.value;
    }
    if (!forceRefresh && this.pingTasksPending) return this.pingTasksPending;

    const pending = db.listPingTasks(database).then(async (tasks) => {
      this.pingTasksCache = {
        value: tasks,
        expiresAt: now + PING_TASK_CACHE_MS,
      };
      return tasks;
    });
    this.pingTasksPending = pending;
    try {
      return await pending;
    } finally {
      if (this.pingTasksPending === pending) this.pingTasksPending = null;
    }
  }

  private invalidatePingTasksCache(): void {
    this.pingTasksCache = null;
    this.pingTasksPending = null;
  }

  private invalidatePolicyBundleCache(): void {
    this.agentPoliciesCache = null;
    this.agentPoliciesPending = null;
    this.policySettingsCheckedAt = 0;
    this.invalidateOfflineClients();
    this.offlineAlertRetryAt = 0;
  }

  private invalidateOfflineClients(): void {
    this.alertStatesPending = null;
    this.offlineClientsCache = null;
    this.nextOfflineCheckAt = null;
  }

  private clientGroupFor(clientId?: string): string {
    if (!clientId) return '';
    const meta = this.adminClientMetadata.get(clientId);
    return meta && typeof meta.group === 'string' ? meta.group.trim() : '';
  }

  private activeViewerCount(now = Date.now()): number {
    let count = 0;
    for (const [id, role] of this.sessionRoles) {
      // Monitor-compatible pages also represent active human viewers. They use
      // their own full-snapshot protocol, but must still activate fast Agent
      // sampling just like the built-in viewer sockets.
      if (role !== 'monitor') continue;
      const expiresAt = this.viewerExpiresAt.get(id);
      if (expiresAt && expiresAt <= now) continue;
      const session = this.sessions.get(id);
      if (session?.readyState === WebSocket.READY_STATE_OPEN) {
        count += 1;
      }
    }
    return count;
  }

  private viewerHoldDeadline(): number {
    return this.lastViewerLeftAt > 0
      ? this.lastViewerLeftAt + normalizeViewerTtlMs(this.policySettings.viewerHoldSec * 1000)
      : 0;
  }

  // 流量统计：Agent 只上报各网卡的累计读数（traffic_sample），不保存任何本地状态。
  // 这里按落库批次节奏（跟随 report.idleIntervalSec）把样本交给主库 D1，由它换算增量、累加到 Agent 本地日期的日桶，
  // 并返回当前计费周期 [重置日, 今天] 的合计；用这个合计覆盖 report 的 net_total_up/down，
  // 下游（实时推送、records 落库、公开接口）看到的就是合成好的月度流量。
  //   * 两次落库之间，合计 = 数据库上次返回的合计 + 本份样本相对上次落库样本的增量（只在内存里估算，规则与 SQL 一致），
  //     所以月度总量随每份 report 刷新；写库节奏不变；
  //   * 落库失败只丢这一次样本（读数是累计的，下一次差值会把空档补上），report 本身照常接收。
  private async applyTraffic(
    clientId: string,
    reports: JsonObject[],
    nowMs: number,
    deferBackgroundWrite = false,
  ): Promise<{ reports: JsonObject[]; periodStart: string | null; pendingTraffic?: PendingTrafficWrite }> {
    const database = this.getQueryDatabase();

    const samples = database ? collectTrafficSamples(reports, report => this.reportTimestamp(report, nowMs)) : [];
    let state = this.trafficTotals.get(clientId);
    let pendingTraffic: PendingTrafficWrite | undefined;
    if (database && samples.length > 0) {
      const latest = samples[samples.length - 1];
      const resetDay = normalizeResetDay(await this.trafficResetDayFor(clientId));
      const dateKey = localDateKey(latest.ts, latest.utc_offset);
      const periodStart = trafficPeriodStart(resetDay, dateKey);
      if (!state) {
        state = { up: 0, down: 0, periodStart: null, inFlight: false };
        this.trafficTotals.set(clientId, state);
      }
      const current = state;
      const bufferedTrafficTs = this.maxBufferedTrafficTs(clientId);
      const lastKnownTs = bufferedTrafficTs !== undefined && (current.lastAppliedTs === undefined || bufferedTrafficTs > current.lastAppliedTs)
        ? bufferedTrafficTs
        : current.lastAppliedTs;
      const due = selectDueSamples(samples, lastKnownTs, TRAFFIC_APPLY_MIN_GAP_MS);
      // 重置日被修改 / 跨过周期边界：即使没有到期的样本也要立刻刷新合计（空样本只读不写）。
      const periodChanged = current.periodStart !== periodStart;
      if (!current.inFlight && (due.length > 0 || periodChanged)) {
        if (deferBackgroundWrite) {
          // 冷启动 / 跨周期时内存里没有合计：先做一次只读查询（空样本不写库），
          // 避免这份 report 以 0 推给页面。写库仍走下面的合并批次。
          if (periodChanged) {
            try {
              const totals = await db.applyTrafficSamples(database, clientId, [], periodStart, dateKey);
              current.up = totals.up;
              current.down = totals.down;
              current.periodStart = periodStart;
              current.base = undefined;
            } catch (error) {
              this.noteTrafficError(database, clientId, error);
            }
          }
          const alreadyQueuedPeriod = this.pendingPersist.get(clientId)?.trafficFrom === periodStart;
          if (due.length > 0 || !alreadyQueuedPeriod) {
            pendingTraffic = { samples: due, periodStart, dateKey };
          }
        } else {
          current.inFlight = true;
          const task = db.applyTrafficSamples(database, clientId, due, periodStart, dateKey)
            .then(totals => {
              current.up = totals.up;
              current.down = totals.down;
              current.periodStart = periodStart;
              if (due.length > 0) {
                current.lastAppliedTs = due[due.length - 1].ts;
                current.base = nextTrafficBase(current.base, due[due.length - 1]);
              }
            })
            .catch(error => this.noteTrafficError(database, clientId, error))
            .finally(() => { current.inFlight = false; });
          // 还没有可用合计（首次 / 周期变了）时等结果，让这份 report 就带上正确的数字；否则放到后台，不拖慢上报。
          if (periodChanged) await task;
          else this.runBackground('do_record_persistence', task);
        }
      }
    }

    const totals = this.trafficTotals.get(clientId);
    const prepared = reports.map(report => {
      const {
        traffic_sample: sample,
        traffic_period_start: _untrustedPeriodStart,
        ...rest
      } = report;
      if (sample !== undefined && totals && totals.periodStart !== null) {
        // 落库仍是约 2 分钟一次，但展示不必跟着停：合计 = 数据库已记的合计 + 本份样本相对基线的未入库增量。
        // 这样流量少、实时网速在动时，累计流量也随每份 report 一起走；落库后由数据库的精确值接管。
        const pending = this.pendingTraffic(totals, sample, report, nowMs);
        return {
          ...rest,
          net_total_up: totals.up + pending.up,
          net_total_down: totals.down + pending.down,
          traffic_period_start: totals.periodStart,
        };
      }
      return rest;
    });
    // Only the report whose totals we synthesized may carry their period label.
    const finalPeriod = prepared[prepared.length - 1]?.traffic_period_start;
    return {
      reports: prepared,
      periodStart: typeof finalPeriod === 'string' ? finalPeriod : null,
      pendingTraffic,
    };
  }

  private pendingTraffic(
    totals: { periodStart: string | null; base?: TrafficSample },
    rawSample: unknown,
    report: JsonObject,
    nowMs: number,
  ): { up: number; down: number } {
    const base = totals.base;
    if (!base || totals.periodStart === null) return { up: 0, down: 0 };
    // 基线还停在上一个计费周期（刚跨周期、只读刷新过）：此时的差值有一部分属于旧周期，不能加进新周期的合计。
    if (localDateKey(base.ts, base.utc_offset) < totals.periodStart) return { up: 0, down: 0 };
    const sample = parseTrafficSample(rawSample, this.reportTimestamp(report, nowMs));
    return sample ? estimateTrafficDelta(base, sample) : { up: 0, down: 0 };
  }

  private noteTrafficError(database: db.QueryDatabase, clientId: string, error: unknown): void {
    const key = clientId;
    const now = Date.now();
    if (now - (this.trafficErrorAt.get(key) ?? 0) < 10 * 60_000) return;
    this.trafficErrorAt.set(key, now);
    this.runBackground('do_record_persistence', bestEffortRecordHealthEvent(
      database,
      'do_record_persistence',
      'error',
      `traffic apply failed for ${clientId}: ${errorDetail(error)}`,
      { auditAction: 'traffic_error' },
    ));
  }

  // 节点的流量重置日来自后台元数据。返回 undefined 表示「后台没有这个节点的记录」，
  // 此时不下发该字段，让探针保留安装时的取值。
  private async trafficResetDayFor(clientId?: string): Promise<number | undefined> {
    if (!clientId) return undefined;
    const database = this.getQueryDatabase();
    if (database) {
      await this.ensureClientMetadataLoaded(database).catch(() => undefined);
    }
    const meta = this.adminClientMetadata.get(clientId);
    const day = Number(meta?.traffic_reset_day);
    return Number.isFinite(day) && day >= 1 && day <= 31 ? Math.trunc(day) : undefined;
  }

  private async buildAgentPolicy(
    now: number,
    reportNow: boolean,
    forceRefreshSettings = false,
    clientId?: string,
  ): Promise<AgentPolicyMessage> {
    const [{ policies, alertRules }, pingTasks] = await Promise.all([
      this.getPolicyBundle(now, forceRefreshSettings),
      this.getPingTasks(now, forceRefreshSettings),
    ]);
    const resolved = await resolvePolicy({
      policies,
      clientUuid: clientId,
      clientGroup: this.clientGroupFor(clientId),
      pingTasks,
      alertRules,
    });
    now = Date.now();
    const mode = this.currentAgentPolicyMode(now);
    const wire = buildAgentPolicyWirePayload({
      resolved,
      mode,
      reportNow: mode === 'active' && reportNow,
    });
    return {
      ...wire,
      timestamp: now,
    };
  }

  private currentAgentPolicyMode(now: number): AgentPolicyMode {
    return this.activeViewerCount() > 0 || now < this.viewerHoldDeadline() ? 'active' : 'idle';
  }

  private sendAgentPolicy(session: WebSocket, policy: AgentPolicyMessage, force = false): void {
    if (session.readyState !== WebSocket.READY_STATE_OPEN) return;
    const key = `${policy.policy_version}:${policy.mode}`;
    const prev = this.lastPushedAgentPolicy.get(session);
    if (!force && !policy.report_now && prev?.key === key) {
      this.lastPushedAgentPolicy.set(session, { key, mode: policy.mode, checkedAt: policy.timestamp });
      return;
    }
    try {
      session.send(JSON.stringify(policy));
      this.lastPushedAgentPolicy.set(session, { key, mode: policy.mode, checkedAt: policy.timestamp });
    } catch {
      // Broken agent sockets are cleaned up by close/error handlers.
    }
  }

  private async sendCurrentPolicyToAgent(
    session: WebSocket,
    now: number,
    reportNow = false,
    forceRefreshSettings = false,
    clientId?: string,
  ): Promise<void> {
    const policy = await this.buildAgentPolicy(now, reportNow, forceRefreshSettings, clientId);
    this.sendAgentPolicy(session, policy, reportNow || forceRefreshSettings);
  }

  private async broadcastAgentPolicy(
    now: number,
    reportNow = false,
    forceRefreshSettings = false,
  ): Promise<void> {
    if (forceRefreshSettings) {
      await Promise.all([
        this.getPolicyBundle(now, true),
        this.getPingTasks(now, true),
      ]);
    }
    for (const [id, session] of this.sessions) {
      if (this.sessionRoles.get(id) !== 'agent') continue;
      this.sendAgentPolicy(session, await this.buildAgentPolicy(now, reportNow, false, id));
    }
  }

  private async removeExpiredClients(now: number) {
    let expired = false;
    for (const [uuid, client] of this.clients) {
      if (!client.expiresAt || client.expiresAt > now) continue;

      this.clients.delete(uuid);
      expired = true;
    }
    if (expired) this.broadcastMonitorFrame();
  }

  private async scheduleExpiryAlarm(now: number) {
    try {
      if (this.hasOpenMonitorSubscriber() || (this.lastViewerLeftAt && this.activeViewerCount() === 0)) {
        await this.getAgentPolicySettings(now);
      }
      now = Date.now();
      this.removeExpiredViewers(now);
      const expiries: number[] = [];
      for (const client of this.clients.values()) {
        const expiresAt = client.expiresAt;
        if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && expiresAt > now) {
          expiries.push(expiresAt);
        }
      }
      const hasMonitorSubscribers = this.hasOpenMonitorSubscriber();
      if (hasMonitorSubscribers) {
        if (this.monitorFramePendingAt) expiries.push(this.monitorFramePendingAt);
        // 保活固定 15 秒：距上一帧满 15 秒就补一帧，与 active 间隔无关。
        expiries.push(this.monitorFrameAt > 0 ? this.monitorFrameAt + MONITOR_WS_HEARTBEAT_MS : now + MONITOR_WS_HEARTBEAT_MS);
      } else {
        this.monitorFrameAt = 0;
        this.monitorFramePendingAt = 0;
      }
      for (const expiresAt of this.viewerExpiresAt.values()) expiries.push(expiresAt);
      if (this.pendingPersist.size > 0 && this.pendingPersistNextFlushAt > 0) {
        expiries.push(this.pendingPersistNextFlushAt);
      }
      const holdUntil = this.viewerHoldDeadline();
      if (this.activeViewerCount(now) === 0 && holdUntil > now) expiries.push(holdUntil);
      // 离线评估仍在等待通知发送完成时，避免因 last_notified 尚未落库而排 1 秒后的重复 alarm。
      if (!this.offlineAlertEvalInFlight) {
        this.nextOfflineCheckAt = this.computeOfflineAlertDeadline(now);
        if (this.nextOfflineCheckAt !== null) expiries.push(this.nextOfflineCheckAt);
        // A viewer or report may wake a hibernated DO before its offline alarm.
        // Don't cancel that durable wakeup before loading the rules.
        else if (!this.agentPoliciesCache && this.scheduledAlarmAt !== null) expiries.push(this.scheduledAlarmAt);
      } else {
        // Leave a durable wakeup if deployment/reset interrupts background delivery.
        expiries.push(now + OFFLINE_ALERT_RETRY_MS);
      }
      const nextExpiry = expiries.sort((a, b) => a - b)[0];

      if (nextExpiry === undefined) {
        if (this.scheduledAlarmAt !== null) {
          this.scheduledAlarmAt = null;
          await this.state.storage.deleteAlarm();
        }
        return;
      }

      const minimumDelay = nextExpiry === this.monitorFramePendingAt ? 1 : 1000;
      const target = Math.max(nextExpiry, now + minimumDelay);
      // An earlier wakeup can recompute the deadlines. Do not push an already
      // due check forward on every report when several nodes report at once.
      if (this.scheduledAlarmAt !== null && this.scheduledAlarmAt <= target) return;
      await this.state.storage.setAlarm(target);
      this.scheduledAlarmAt = target;
    } catch {
      // Alarm scheduling is best effort; snapshots still filter expired HTTP clients.
    }
  }

  private countViewers(viewerIp?: string): { total: number; sameIp: number; anonMonitor: number } {
    let total = 0;
    let sameIp = 0;
    let anonMonitor = 0;
    const now = Date.now();
    for (const ws of this.sessions.values()) {
      const attachment = this.getSessionAttachment(ws);
      if (!attachment || attachment.role !== 'monitor') continue;
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      if (attachment.viewerExpiresAt && attachment.viewerExpiresAt <= now) continue;
      total += 1;
      if (attachment.role === 'monitor' && !attachment.admin) {
        anonMonitor += 1;
      }
      if (viewerIp && normalizeViewerIp(attachment.viewerIp) === viewerIp) {
        sameIp += 1;
      }
    }
    return { total, sameIp, anonMonitor };
  }

  private warnViewerSlotSaturation(now: number, reason: string, counts: { total: number; anonMonitor: number }): void {
    if (now - this.lastViewerLimitWarnAt < VIEWER_LIMIT_WARN_INTERVAL_MS) return;
    this.lastViewerLimitWarnAt = now;
    console.warn(`[live-data] ${reason}: total=${counts.total}/${VIEWER_MAX_TOTAL_SESSIONS}, anonMonitor=${counts.anonMonitor}/${MONITOR_MAX_ANON_SESSIONS}`);
  }

  private enforceViewerConnectionLimit(viewerIp?: string, admin = false, role: SessionRole = 'monitor'): Response | null {
    const now = Date.now();
    this.removeExpiredViewers(now);
    let counts = this.countViewers(viewerIp);
    if (!admin && viewerIp && counts.sameIp >= VIEWER_MAX_SESSIONS_PER_IP) {
      for (const [id, ws] of this.sessions.entries()) {
        const attachment = this.getSessionAttachment(ws);
        if (!attachment || attachment.role !== 'monitor') continue;
        if (attachment.admin) continue;
        if (normalizeViewerIp(attachment.viewerIp) !== viewerIp) continue;
        this.expireViewer(id, ws, now);
        break;
      }
      counts = this.countViewers(viewerIp);
    }
    if (viewerIp && counts.sameIp >= VIEWER_MAX_SESSIONS_PER_IP) {
      return Response.json({ error: 'Too many live viewers from this IP' }, {
        status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }
    if (!admin && role === 'monitor' && counts.anonMonitor >= MONITOR_MAX_ANON_SESSIONS) {
      const idleMonitor = [...this.sessions.entries()].filter(([, ws]) => {
        const attachment = this.getSessionAttachment(ws);
        return attachment && attachment.role === 'monitor' &&
          !attachment.admin && attachment.viewerExpiresAt &&
          attachment.viewerExpiresAt <= now + VIEWER_LEASE_TIMEOUT_MS / 2;
      }).sort((a, b) => (this.getSessionAttachment(a[1])?.viewerExpiresAt || 0) - (this.getSessionAttachment(b[1])?.viewerExpiresAt || 0));
      if (idleMonitor[0]) {
        this.expireViewer(idleMonitor[0][0], idleMonitor[0][1], now);
        counts = this.countViewers(viewerIp);
      }
      if (counts.anonMonitor >= MONITOR_MAX_ANON_SESSIONS) {
        this.warnViewerSlotSaturation(now, 'Anonymous monitor WebSocket budget exhausted', counts);
        return new Response(JSON.stringify({ error: 'Too many live monitor viewers' }), {
          status: 429,
          headers: {
            'Content-Type': 'application/json',
            'Retry-After': '60',
            'Cache-Control': 'no-store',
          },
        });
      }
    }
    const maximum = admin ? VIEWER_MAX_TOTAL_SESSIONS : VIEWER_MAX_TOTAL_SESSIONS - VIEWER_ADMIN_RESERVED_SESSIONS;
    if (counts.total >= maximum) {
      const idle = [...this.sessions.entries()].filter(([, ws]) => {
        const attachment = this.getSessionAttachment(ws);
        return attachment && attachment.role === 'monitor' &&
          !attachment.admin && attachment.viewerExpiresAt &&
          attachment.viewerExpiresAt <= now + VIEWER_LEASE_TIMEOUT_MS / 2;
      }).sort((a, b) => (this.getSessionAttachment(a[1])?.viewerExpiresAt || 0) - (this.getSessionAttachment(b[1])?.viewerExpiresAt || 0));
      if (idle[0]) this.expireViewer(idle[0][0], idle[0][1], now);
      counts = this.countViewers(viewerIp);
    }
    if (counts.total >= maximum) {
      this.warnViewerSlotSaturation(now, 'Viewer WebSocket slot budget exhausted', counts);
      return new Response(JSON.stringify({ error: 'Too many live viewers' }), {
        status: 429,
        headers: {
          'Content-Type': 'application/json',
          'Retry-After': '60',
          'Cache-Control': 'no-store',
        },
      });
    }
    return null;
  }

  /**
   * 观看连接的续租失活处理。
   *
   * 只给内置 viewer 发 `viewer_expired`；第三方 Monitor 主题不认这条消息，直接关闭即可。
   * 失活不算“正常离开”：不开启保持宽限期，Agent 应立即回落到 idle。
   */
  private expireViewer(id: string, session: WebSocket, now: number): void {
    const attachment = this.getSessionAttachment(session);
    const monitor = attachment?.role === 'monitor';
    this.viewerExpiresAt.delete(id);
    if (this.sessions.get(id) === session) {
      this.sessions.delete(id);
      this.sessionRoles.delete(id);
    }
    if (attachment) {
      // 标记后，随后到达的 close/error 不会再把它当成一次正常离开而开启宽限期。
      try { session.serializeAttachment({ ...attachment, viewerDisconnected: true }); } catch { /* Best effort. */ }
    }
    if (session.readyState !== WebSocket.READY_STATE_OPEN) return;
    try {
      if (!monitor) session.send(JSON.stringify({ type: 'viewer_expired', timestamp: now }));
    } catch {
      // Best effort only; closing below is the enforcement.
    }
    try {
      session.close(1000, 'Viewer live window expired');
    } catch {
      // Best effort only.
    }
  }

  private removeExpiredViewers(now: number): void {
    for (const [id, expiresAt] of this.viewerExpiresAt) {
      if (expiresAt > now) continue;
      const session = this.sessions.get(id);
      if (!session) {
        this.viewerExpiresAt.delete(id);
        this.sessionRoles.delete(id);
        continue;
      }
      this.expireViewer(id, session, now);
    }
  }

  private async cleanupSession(ws: WebSocket, attachment: SessionAttachment): Promise<boolean> {
    const current = this.sessions.get(attachment.clientId);
    if (current && current !== ws) return false;
    if (attachment.role === 'agent' && current !== ws) return false;
    if (this.getSessionAttachment(ws)?.viewerDisconnected) return false;

    const existing = this.clients.get(attachment.clientId);
    this.sessions.delete(attachment.clientId);
    this.sessionRoles.delete(attachment.clientId);
    this.viewerExpiresAt.delete(attachment.clientId);
    this.privateViewerValidatedAt.delete(attachment.clientId);
    if (attachment.role !== 'agent') {
      // close 事件唤醒 DO 时，关闭的 socket 可能已不在 getWebSockets() 中。
      // attachment 标记让这种最后离开仍被记录，重复 close/error 则不会重置时间。
      ws.serializeAttachment({ ...attachment, viewerDisconnected: true });
      if (this.activeViewerCount() === 0) {
        this.lastViewerLeftAt = Date.now();
        await this.state.storage.put(VIEWER_LAST_LEFT_AT_KEY, this.lastViewerLeftAt);
      }
      return true;
    }

    this.clients.delete(attachment.clientId);
    if (existing) {
      this.broadcastMonitorFrame();
    }
    return true;
  }

  private async updateClientMeta(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const meta = parsed.body;
    if (!isObjectPayload(meta) || typeof meta.uuid !== 'string' || meta.uuid.trim() === '') {
      return new Response(JSON.stringify({ error: 'Invalid client metadata' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const uuid = meta.uuid;
    if (meta.source === 'agent') {
      const patch = projectAgentClientMetadata(isObjectPayload(meta.client) ? meta.client : meta);
      const client = this.upsertAdminClientMetadata({ uuid, ...patch }, true);
      if (client) {
        this.invalidateMonitorData();
        this.broadcastMonitorFrame();
      }
      return Response.json({ success: true });
    }
    const previous = this.clients.get(uuid) || this.lastKnownClients.get(uuid);
    const client = isObjectPayload(meta.client)
      ? meta.client
      : { uuid, name: typeof meta.name === 'string' ? meta.name : previous?.name || uuid };
    // The durable control row owns name/visibility for both live and retained
    // reports, so rewriting a possibly newer metric snapshot is unnecessary.
    this.upsertAdminClientMetadata(client);
    const networkOverrides = isObjectPayload(meta.networkOverrides) ? meta.networkOverrides : null;
    if (networkOverrides) {
      const existingOverride = { ...(this.manualNetworkOverrides.get(uuid) || {}) };
      for (const field of ['ipv4', 'ipv6', 'region'] as const) {
        if (!Object.prototype.hasOwnProperty.call(networkOverrides, field)) continue;
        const val = typeof networkOverrides[field] === 'string' ? networkOverrides[field].trim() : '';
        if (val) existingOverride[field] = val;
        else delete existingOverride[field];
      }
      if (Object.keys(existingOverride).length > 0) this.manualNetworkOverrides.set(uuid, existingOverride);
      else this.manualNetworkOverrides.delete(uuid);
      this.networkMetadataSignatures.delete(uuid);
      await this.state.storage.put(DO_MANUAL_NETWORK_OVERRIDES_KEY, Object.fromEntries(this.manualNetworkOverrides));
    }
    const cached = this.clients.get(uuid);
    const current = cached && (!cached.expiresAt || cached.expiresAt > Date.now()) ? cached : undefined;
    if (cached && !current) this.clients.delete(uuid);
    const retained = cached || this.lastKnownClients.get(uuid);
    let next = retained ? this.controlledClientState(retained) : null;
    if (next && networkOverrides) {
      const updatedReport: MonitorReportPayload = { ...next.lastReport };
      for (const field of ['ipv4', 'ipv6', 'region'] as const) {
        if (!Object.prototype.hasOwnProperty.call(networkOverrides, field)) continue;
        const val = typeof networkOverrides[field] === 'string' ? networkOverrides[field].trim() : '';
        if (val) updatedReport[field] = val;
        else delete updatedReport[field];
      }
      next = { ...next, lastReport: updatedReport };
    }
    if (next) {
      this.lastKnownClients.set(uuid, { ...next, lastReport: compactLiveReport(next.lastReport) });
      if (current) this.clients.set(uuid, next);
      const session = this.sessions.get(uuid);
      if (current && session?.readyState === WebSocket.READY_STATE_OPEN) {
        this.rememberAgentReportAttachment(
          session,
          uuid,
          next.name,
          next.lastReport,
          next.lastReportTime,
          next.expiresAt,
          true,
        );
      }

    }
    this.invalidateMonitorData();
    this.broadcastMonitorFrame();
    this.invalidateOfflineClients();
    await this.getPolicyBundle(Date.now());
    await this.scheduleExpiryAlarm(Date.now());

    return new Response(JSON.stringify({ success: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private async removeClient(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const meta = parsed.body;
    if (!isObjectPayload(meta) || typeof meta.uuid !== 'string' || meta.uuid.trim() === '') {
      return new Response(JSON.stringify({ error: 'Invalid client metadata' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const keepMetadata = meta.keepMetadata === true;
    if (this.clientReportWrites.has(meta.uuid) || this.clientReportBackgroundCounts.has(meta.uuid)) {
      this.clientRemovalVersions.set(meta.uuid, (this.clientRemovalVersions.get(meta.uuid) || 0) + 1);
    }
    const existing = this.clients.get(meta.uuid) || this.lastKnownClients.get(meta.uuid);
    const session = this.sessions.get(meta.uuid);
    if (session && session.readyState === WebSocket.READY_STATE_OPEN) {
      try {
        session.close(1008, 'Client removed');
      } catch {
        // Best effort only.
      }
    }
    this.sessions.delete(meta.uuid);
    this.sessionRoles.delete(meta.uuid);
    this.clients.delete(meta.uuid);
    this.lastKnownClients.delete(meta.uuid);
    this.networkMetadataLifecycles.delete(meta.uuid);
    if (!keepMetadata) {
      this.lastSeenAt.delete(meta.uuid);
      this.basicInfoSignatures.delete(meta.uuid);
      this.networkMetadataSignatures.delete(meta.uuid);
      if (this.manualNetworkOverrides.delete(meta.uuid)) {
        await this.state.storage.put(DO_MANUAL_NETWORK_OVERRIDES_KEY, Object.fromEntries(this.manualNetworkOverrides));
      }
      this.trafficTotals.delete(meta.uuid);
      this.trafficErrorAt.delete(meta.uuid);
      delete this.monitorTrafficTotals[meta.uuid];
      delete this.monitorTrafficMonth[meta.uuid];
      this.recordLastPersistAt.delete(meta.uuid);
      this.recordQueuedAt.delete(meta.uuid);
      this.pendingPersist.delete(meta.uuid);
      await this.state.storage.delete([
        CLIENT_LAST_SEEN_PREFIX + meta.uuid,
        `record:persist:${meta.uuid}`,
        `offline:streak:${meta.uuid}`,
      ]);
      if (this.recordPersistAllLoaded) {
        await this.state.storage.put('record:persist:all', Object.fromEntries(this.recordLastPersistAt));
      }
      this.adminClientMetadata.delete(String(meta.uuid));
      this.expireClientMetadata();
    }
    if (!keepMetadata) {
      this.invalidateMonitorData();
      this.invalidateOfflineClients();
      await this.getPolicyBundle(Date.now());
      await this.scheduleExpiryAlarm(Date.now());
    }
    if (existing || !keepMetadata) {
      this.broadcastMonitorFrame();
    }

    return new Response(JSON.stringify({ success: true }), {
      headers: { 'Content-Type': 'application/json' },
    });
  }

  private sanitizeAdminClientSnapshotItem(client: JsonObject): JsonObject | null {
    const uuid = typeof client.uuid === 'string' ? client.uuid.trim() : '';
    if (!uuid) return null;
    const { token: _token, token_hash: _tokenHash, ...safe } = client;
    for (const field of ['ipv4', 'ipv6'] as const) {
      const value = safe[field];
      if (typeof value === 'string' && value.trim() !== '' && !isPublicIpAddress(value)) {
        safe[field] = '';
      }
    }
    safe.has_ipv4 = isPublicIpAddress(String(safe.ipv4 || ''));
    safe.has_ipv6 = isPublicIpAddress(String(safe.ipv6 || ''));
    return { ...safe, uuid };
  }

  private upsertAdminClientMetadata(client: JsonObject, fromAgent = false): JsonObject | null {
    const safe = this.sanitizeAdminClientSnapshotItem(client);
    if (!safe) return null;
    const uuid = String(safe.uuid);
    const previous = this.adminClientMetadata.get(uuid);
    if (fromAgent && !previous) {
      // Agent 补丁不含 hidden 等管理字段，不能单独建条目。调用方已先写库，
      // 这里只要求下次重读完整行。进行中的查询不作废，避免大量上报让它反复重查。
      this.clientMetadataComplete = false;
      this.invalidateMonitorData();
      return null;
    }
    const merged = { ...(previous || {}), ...safe };
    this.adminClientMetadata.set(uuid, merged);
    this.invalidateMonitorData();
    return merged;
  }

  private async updateHttpClientReport(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_REPORT_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const payload = parsed.body;
    let reports = Array.isArray(payload?.reports)
      ? payload.reports.slice(0, AGENT_REPORT_MAX_BATCH).filter(isObjectPayload)
      : isObjectPayload(payload?.report)
        ? [payload.report]
        : [];
    if (!payload || typeof payload.uuid !== 'string' || payload.uuid.trim() === '' || reports.length === 0) {
      return new Response(JSON.stringify({ error: 'Invalid client report' }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' },
      });
    }

    const clientId = payload.uuid;
    return this.runClientReport(clientId, async lifecycle => {
      const now = lifecycle.receivedAt;
      const ttlMs = this.boundedHttpTtlMs(payload.ttl_ms);
      const control = await this.resolveReportClientControl(clientId,
        typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : clientId);
      this.assertReportCurrent(lifecycle);
      const clientName = control.name;
      const traffic = await this.applyTraffic(clientId, reports, now, true);
      reports = traffic.reports;
      this.assertReportCurrent(lifecycle);
      const reportsToPersist: Array<{ report: JsonObject; reportTime: number }> = [];
      const pingRounds: Array<{ report: JsonObject; reportTime: number }> = [];
      let finalReport: { report: JsonObject; reportTime: number } | null = null;
      for (let index = 0; index < reports.length; index += 1) {
        this.assertReportCurrent(lifecycle);
        const rawReport = reports[index];
        const reportTime = this.reportTimestamp(rawReport, now);
        const isLast = index === reports.length - 1;
        if (isLast) {
          finalReport = { report: rawReport, reportTime };
        } else {
          reportsToPersist.push({ report: rawReport, reportTime });
        }
        pingRounds.push({ report: rawReport, reportTime });
      }

      this.assertReportCurrent(lifecycle);
      if (finalReport) {
        const report = await this.updateClientReport(
          lifecycle, clientName, finalReport.report, now + ttlMs, undefined,
          traffic.periodStart ?? undefined, true,
        );
        reportsToPersist.push({ report, reportTime: finalReport.reportTime });
      }

      await this.enqueueClientPersistence(clientId, reportsToPersist, pingRounds, traffic.pendingTraffic, now, lifecycle);
      await this.scheduleExpiryAlarm(now);
      this.assertReportCurrent(lifecycle);
      const basicInfoReport = this.latestBasicInfoReport(reports);
      if (basicInfoReport) {
        this.runReportBackground(clientId, () => this.syncBasicInfoFromReport(clientId, clientName, basicInfoReport, lifecycle));
      }

      return Response.json({
        success: true,
        persisted: false,
        queued: true,
      });
    }).catch((error) => {
      console.error('[live-data] HTTP report failed:', clientId, errorDetail(error));
      return Response.json({ error: 'Report was not accepted; retry this report' }, { status: 503 });
    });
  }

  private reportTimestamp(report: JsonObject, fallback: number): number {
    const parsed = Number(report.timestamp);
    const now = Date.now();
    if (!Number.isFinite(parsed)) return fallback;
    if (parsed < 0 || parsed > now + 60_000) return fallback;
    return parsed;
  }

  private pingResultsFromReport(report: JsonObject): unknown[] {
    if (Array.isArray(report.ping_results)) return report.ping_results;
    const ping = report.ping;
    if (isObjectPayload(ping) && Array.isArray(ping.results)) return ping.results;
    return [];
  }

  private latestBasicInfoReport(reports: JsonObject[]): JsonObject | null {
    for (let index = reports.length - 1; index >= 0; index -= 1) {
      if (isObjectPayload(reports[index].basic_info)) return reports[index];
    }
    return null;
  }

  private isUsefulRegion(region: string): boolean {
    const text = region.trim();
    return text !== '' && !isUnknownRegionValue(text);
  }

  private async syncBasicInfoFromReport(clientId: string, _clientName: string, report: JsonObject, lifecycle?: ReportLifecycle): Promise<void> {
    if (lifecycle) this.assertReportCurrent(lifecycle);
    const basicInfo = report.basic_info;
    if (!isObjectPayload(basicInfo)) return;
    const patch: Record<string, unknown> = {};
    const stringFields = [
      'cpu_name',
      'virtualization',
      'arch',
      'os',
      'kernel_version',
      'gpu_name',
      'ipv4',
      'ipv6',
      'region',
      'version',
    ];
    const numberFields = ['cpu_cores', 'mem_total', 'swap_total', 'disk_total'];
    for (const field of stringFields) {
      const value = basicInfo[field];
      if (typeof value === 'string' && value.trim() !== '') {
        const text = value.trim();
        if (field === 'ipv4' || field === 'ipv6') {
          if (!isPublicIpAddress(text)) continue;
        }
        if (field === 'region' && !this.isUsefulRegion(text)) continue;
        patch[field] = text;
      }
    }
    for (const field of numberFields) {
      if (field === 'disk_total' && (basicInfo[field] === null || basicInfo[field] === 0)) {
        patch[field] = 0;
        continue;
      }
      const value = Number(basicInfo[field]);
      if (Number.isFinite(value) && (field === 'swap_total' ? value >= 0 : value > 0)) {
        patch[field] = value;
      }
    }
    if (Object.keys(patch).length === 0) return;
    const signature = JSON.stringify(patch);
    try {
      await this.runClientMetadataSync(clientId, async () => {
        if (lifecycle) this.assertReportCurrent(lifecycle);
        if (this.basicInfoSignatures.get(clientId) === signature) return;
        const database = this.getQueryDatabase();
        if (!database) return;
        const previousClient = this.adminClientMetadata.get(clientId) || {};
        const changes = Object.fromEntries(Object.entries(patch).filter(([key, value]) => previousClient[key] !== value));
        if (Object.keys(changes).length) await db.updateClient(database, clientId, changes as Partial<db.Client>);
        if (lifecycle) this.assertReportCurrent(lifecycle);
        const clientPatch = this.upsertAdminClientMetadata({ uuid: clientId, ...patch }, true);
        this.basicInfoSignatures.set(clientId, signature);
        if (clientPatch) {
          this.invalidateMonitorData();
          this.broadcastMonitorFrame();
        }
        await notifyReportedIpChange(database, clientId, _clientName, String(previousClient.group || ''), previousClient, basicInfo).catch(error =>
          bestEffortRecordHealthEvent(database, 'do_basic_info_sync', 'error', errorDetail(error)));
      });
    } catch (error) {
      console.error('[live-data] basic info sync failed:', clientId, errorDetail(error));
      // No successful signature was committed: the next periodic refresh retries.
      const database = this.getQueryDatabase();
      if (database) {
        await bestEffortRecordHealthEvent(database, 'do_basic_info_sync', 'error',
          `basic info persist failed for ${clientId}: ${errorDetail(error)}`, { auditAction: 'do_basic_info_sync_error' });
      }
      throw error;
    }
  }

  // HTTP 请求处理（用于 Agent 上报数据）
  async fetch(request: Request): Promise<Response> {
    await this.stateReady;
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/colo') {
      try {
        const traceResponse = await fetch('https://www.cloudflare.com/cdn-cgi/trace');
        if (!traceResponse.ok) {
          return new Response(JSON.stringify({ ok: false, error: `trace status ${traceResponse.status}` }), {
            status: 502,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        const traceText = await traceResponse.text();
        const colo = traceText.match(/colo=(\w+)/)?.[1] ?? null;
        return new Response(JSON.stringify({ ok: Boolean(colo), colo, checked_at: new Date().toISOString() }), {
          headers: { 'Content-Type': 'application/json' },
        });
      } catch (error) {
        return new Response(JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) }), {
          status: 502,
          headers: { 'Content-Type': 'application/json' },
        });
      }
    }

    if (request.method === 'POST' && url.pathname === '/client-meta') {
      return this.updateClientMeta(request);
    }

    if (request.method === 'POST' && url.pathname === '/client-remove') {
      return this.removeClient(request);
    }

    if (request.method === 'POST' && url.pathname === '/offline-evaluate') {
      return this.evaluateOfflineLiveness(request);
    }



    if (request.method === 'POST' && url.pathname === '/client-report') {
      return this.updateHttpClientReport(request);
    }

    if (request.method === 'POST' && url.pathname === '/policy-refresh') {
      this.invalidatePolicyBundleCache();
      this.invalidatePingTasksCache();
      await this.refreshDoSettings(Date.now(), true);
      await this.broadcastAgentPolicy(Date.now(), false, true);
      if (!this.agentPoliciesCache) return Response.json({ error: 'Policy could not be loaded' }, { status: 503 });
      await this.scheduleExpiryAlarm(Date.now());
      return Response.json({ success: true });
    }

    if (request.method === 'POST' && url.pathname === '/push-policy') {
      const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
      if ('response' in parsed) return parsed.response;
      const uuid = typeof parsed.body.uuid === 'string' ? parsed.body.uuid.trim() : '';
      if (!uuid) return Response.json({ error: 'Missing uuid' }, { status: 400 });
      this.invalidatePolicyBundleCache();
      this.invalidatePingTasksCache();
      await this.refreshDoSettings(Date.now(), true);
      const session = this.sessions.get(uuid);
      const online = Boolean(session && this.sessionRoles.get(uuid) === 'agent' && session.readyState === WebSocket.READY_STATE_OPEN);
      if (online && session) {
        await this.sendCurrentPolicyToAgent(session, Date.now(), Boolean(parsed.body.report_now), false, uuid);
      }
      return Response.json({ success: true, online, pushed: online });
    }

    if (request.method === 'POST' && url.pathname === '/report-now') {
      const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
      if ('response' in parsed) return parsed.response;
      const uuid = typeof parsed.body.uuid === 'string' ? parsed.body.uuid.trim() : '';
      if (!uuid) return Response.json({ error: 'Missing uuid' }, { status: 400 });
      const session = this.sessions.get(uuid);
      const online = Boolean(session && this.sessionRoles.get(uuid) === 'agent' && session.readyState === WebSocket.READY_STATE_OPEN);
      if (online && session) {
        await this.sendCurrentPolicyToAgent(session, Date.now(), true, false, uuid);
      }
      return Response.json({ success: true, online, sent: online });
    }

    if (request.method === 'GET' && url.pathname === '/client-runtime-status') {
      const uuid = (url.searchParams.get('uuid') || '').trim();
      if (!uuid) return Response.json({ error: 'Missing uuid' }, { status: 400 });
      const session = this.sessions.get(uuid);
      const wsOnline = Boolean(session && this.sessionRoles.get(uuid) === 'agent' && session.readyState === WebSocket.READY_STATE_OPEN);
      const clientState = this.clients.get(uuid) ?? this.lastKnownClients.get(uuid);
      const telemetry = this.clientRuntimeTelemetry.get(uuid);
      return Response.json({
        online: wsOnline || Boolean(this.clients.has(uuid)),
        ws_online: wsOnline,
        last_report_time: clientState?.lastReportTime ?? null,
        applied_policy_version: telemetry?.appliedPolicyVersion ?? null,
        public_ip_probe_status: telemetry?.publicIpProbeStatus ?? null,
      });
    }

    if (request.method === 'POST' && url.pathname === '/metadata-refresh') {
      this.adminClientMetadata.clear();
      this.expireClientMetadata();
      this.invalidateMonitorData();
      this.broadcastMonitorFrame();
      return Response.json({ success: true });
    }

    // WebSocket 升级
    if (request.headers.get('Upgrade') === 'websocket') {
      const clientId = url.searchParams.get('id') || crypto.randomUUID();
      const clientName = url.searchParams.get('name') || clientId;
      const roleParam = url.searchParams.get('role');
      const role: SessionRole = roleParam === 'agent' ? 'agent' : 'monitor';
      const viewerIp = normalizeViewerIp(url.searchParams.get('viewer_ip') || undefined);
      const privateViewer = role === 'monitor' && url.searchParams.get('admin') === '1';
      const now = Date.now();
      const activeViewersBefore = this.activeViewerCount();

      if (role === 'monitor') {
        const limitResponse = this.enforceViewerConnectionLimit(viewerIp, privateViewer, role);
        if (limitResponse) return limitResponse;
        await this.getAgentPolicySettings(now);
        await this.readyMonitorData();
        if (this.monitorStaticNodes === null) {
          return Response.json({ error: 'Monitor data is temporarily unavailable' }, {
            status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' },
          });
        }
        // A settings read can yield to another upgrade; recheck immediately
        // before registering, with no await between admission and registration.
        const afterSettings = this.enforceViewerConnectionLimit(viewerIp, privateViewer, role);
        if (afterSettings) return afterSettings;
      }

      const oldSession = role === 'agent' ? this.sessions.get(clientId) : undefined;
      if (oldSession && oldSession.readyState === WebSocket.READY_STATE_OPEN) {
        try {
          oldSession.close(1000, 'Replaced by a new connection');
        } catch {
          // Best effort only.
        }
      }

      const attachment: SessionAttachment = {
        role,
        clientId,
        clientName,
        ...(role === 'monitor' && viewerIp ? { viewerIp } : {}),
        ...(role === 'monitor' && url.searchParams.get('gzip') === '1' ? { gzip: true } : {}),
        ...(role === 'monitor' && url.searchParams.get('admin') === '1' ? { admin: true } : {}),
        ...(role === 'monitor' && url.searchParams.get('admin') === '1'
          ? { adminToken: request.headers.get('X-CF-Monitor-Admin-Token') || '' } : {}),
      };
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.registerSession(server, attachment);
      this.state.acceptWebSocket(server);

      if (role === 'monitor') {
        // 同步首帧时钟，避免建连瞬间并发触发的广播/闹钟在同一毫秒再推一帧。
        if (this.monitorFrameAt === 0) this.monitorFrameAt = now;
        // 数据已在配额准入前准备好，首帧无需再次读库。
        this.state.waitUntil(this.sendMonitorFrame(server));
        this.state.waitUntil(this.scheduleExpiryAlarm(now));
        if (activeViewersBefore === 0) {
          this.runBackground('do_agent_policy', this.broadcastAgentPolicy(now, true));
        }
      } else {
        this.runBackground('do_agent_policy', this.sendCurrentPolicyToAgent(server, now, false, false, clientId));
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    if (request.method === 'GET' && url.pathname === '/monitor-nodes') {
      const admin = url.searchParams.get('admin') === '1';
      await this.readyMonitorData();
      if (this.monitorStaticNodes === null) {
        return Response.json({ error: 'Monitor data is temporarily unavailable' }, {
          status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' },
        });
      }
      return new Response(this.buildMonitorFrameText(Date.now(), admin), {
        headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
      });
    }

    if (request.method === 'GET' && url.pathname === '/agent-policy') {
      const uuid = (url.searchParams.get('uuid') || '').trim();
      const fallbackGroup = (url.searchParams.get('group') || '').trim();
      const now = Date.now();
      await this.getAgentPolicySettings(now);
      const clientGroup = this.clientGroupFor(uuid) || fallbackGroup;
      const [{ policies, alertRules }, pingTasks] = await Promise.all([
        this.getPolicyBundle(now, false),
        this.getPingTasks(now, false),
      ]);
      const resolved = await resolvePolicy({
        policies,
        clientUuid: uuid || undefined,
        clientGroup,
        pingTasks,
        alertRules,
      });
      return Response.json({
        ...buildAgentPolicyWirePayload({ resolved, mode: 'idle', reportNow: false }),
        timestamp: Date.now(),
      });
    }

    // HTTP GET - 获取缓存的实时数据
    if (request.method === 'GET') {
      return new Response(JSON.stringify(this.buildSnapshot()), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }

  private async handleMessage(clientId: string, clientName: string, data: Record<string, unknown>, ws: WebSocket) {
    if (data?.type !== 'report' && data?.type !== 'reports') {
      throw new Error('Unsupported Agent message type');
    }
    return this.runClientReport(clientId, async lifecycle => {
      const now = lifecycle.receivedAt;
      const control = await this.resolveReportClientControl(clientId, clientName);
      this.assertReportCurrent(lifecycle);
      clientName = control.name;
      const received = data?.type === 'reports' && Array.isArray(data.reports)
        ? data.reports.slice(0, AGENT_REPORT_MAX_BATCH).filter(isObjectPayload)
        : [unwrapMonitorReportEnvelope(data)];
      const traffic = await this.applyTraffic(clientId, received, now, true);
      const reports = traffic.reports;
      this.assertReportCurrent(lifecycle);
      const reportsToPersist: Array<{ report: JsonObject; reportTime: number }> = [];
      const pingRounds: Array<{ report: JsonObject; reportTime: number }> = [];
      let finalReport: { report: JsonObject; reportTime: number } | null = null;
      for (let index = 0; index < reports.length; index += 1) {
        this.assertReportCurrent(lifecycle);
        const rawReport = reports[index];
        const reportTime = this.reportTimestamp(rawReport, now);
        const isLast = index === reports.length - 1;
        if (isLast) {
          finalReport = { report: rawReport, reportTime };
        } else {
          reportsToPersist.push({ report: rawReport, reportTime });
        }
        pingRounds.push({ report: rawReport, reportTime });
      }

      this.assertReportCurrent(lifecycle);
      if (finalReport) {
        const report = await this.updateClientReport(
          lifecycle, clientName, finalReport.report, undefined, ws,
          traffic.periodStart ?? undefined,
        );
        reportsToPersist.push({ report, reportTime: finalReport.reportTime });
      }

      const basicInfoReport = this.latestBasicInfoReport(reports);
      if (basicInfoReport) await this.syncBasicInfoFromReport(clientId, clientName, basicInfoReport, lifecycle);
      await this.enqueueClientPersistence(clientId, reportsToPersist, pingRounds, traffic.pendingTraffic, now, lifecycle);
      this.assertReportCurrent(lifecycle);
      if (this.sessions.get(clientId) === ws && ws.readyState === WebSocket.READY_STATE_OPEN) {
        try {
          ws.send(JSON.stringify({
            type: 'ack',
            timestamp: now,
          }));
        } catch (error) {
          console.warn('[live-data] report ACK send failed:', clientId, errorDetail(error));
        }
      }
      const pushed = this.lastPushedAgentPolicy.get(ws);
      const currentMode = this.currentAgentPolicyMode(now);
      if (!pushed || pushed.mode !== currentMode || now - pushed.checkedAt >= POLICY_SETTING_CACHE_MS) {
        this.runBackground('do_agent_policy', this.sendCurrentPolicyToAgent(ws, now, false, false, clientId));
      }
    });
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    await this.stateReady;
    const attachment = this.getSessionAttachment(ws);
    if (!attachment) return;
    if (attachment.role !== 'agent') {
      // Only visible browser clients send this control message. Agent reports,
      // outgoing frames and DO wakes must never renew a viewer lease.
      if (typeof message !== 'string' || message.length > 256) return;
      let control: unknown;
      try { control = JSON.parse(message); } catch { return; }
      if (!isObjectPayload(control) || control.type !== 'viewer_renew') return;
      if (attachment.viewerDisconnected || this.sessions.get(attachment.clientId) !== ws ||
        ws.readyState !== WebSocket.READY_STATE_OPEN) return;
      if (attachment.viewerExpiresAt && attachment.viewerExpiresAt <= Date.now()) {
        this.expireViewer(attachment.clientId, ws, Date.now());
        await this.scheduleExpiryAlarm(Date.now());
        await this.broadcastAgentPolicy(Date.now(), false);
        return;
      }
      const renewAt = Date.now();
      if (attachment.viewerLastRenewAt !== undefined &&
        renewAt - attachment.viewerLastRenewAt < VIEWER_RENEW_MIN_INTERVAL_MS) return;
      // Reserve synchronously before async authorization so concurrent messages
      // cannot bypass the interval. Attachments also survive DO hibernation.
      ws.serializeAttachment({ ...attachment, viewerLastRenewAt: renewAt });
      if (attachment.admin && !await this.validatePrivateViewer(ws, attachment)) return;
      // Re-read after asynchronous authorization so a closed connection cannot revive.
      const current = this.getSessionAttachment(ws);
      if (!current || current.viewerDisconnected || this.sessions.get(current.clientId) !== ws ||
        ws.readyState !== WebSocket.READY_STATE_OPEN) return;
      const now = Date.now();
      if ((current.viewerExpiresAt && current.viewerExpiresAt <= now) ||
        (current.viewerMaxExpiresAt && current.viewerMaxExpiresAt <= now)) {
        this.expireViewer(current.clientId, ws, now);
        await this.scheduleExpiryAlarm(now);
        await this.broadcastAgentPolicy(now, false);
        return;
      }
      const expiresAt = current.viewerMaxExpiresAt
        ? Math.min(now + VIEWER_LEASE_TIMEOUT_MS, current.viewerMaxExpiresAt)
        : now + VIEWER_LEASE_TIMEOUT_MS;
      ws.serializeAttachment({ ...current, viewerExpiresAt: expiresAt });
      this.viewerExpiresAt.set(current.clientId, expiresAt);
      await this.scheduleExpiryAlarm(now);
      return;
    }
    const messageBytes = typeof message === 'string'
      ? new TextEncoder().encode(message).byteLength
      : message.byteLength;
    if (messageBytes > AGENT_WS_MAX_MESSAGE_BYTES) {
      try {
        ws.close(1009, 'Message too large');
      } catch {
        // Ignore close errors.
      }
      return;
    }
    let data: unknown;
    try { data = JSON.parse(typeof message === 'string' ? message : new TextDecoder().decode(message)); }
    catch { data = null; }
    const valid = isObjectPayload(data) && (
      (data.type === 'report' && (data.data === undefined || isObjectPayload(data.data))) ||
      (data.type === 'reports' && Array.isArray(data.reports) && data.reports.length > 0
        && data.reports.length <= AGENT_REPORT_MAX_BATCH && data.reports.every(isObjectPayload))
    );
    if (!valid) {
      try { ws.send(JSON.stringify({ type: 'error', code: 'REPORT_REJECTED', error: 'Invalid or unsupported Agent report' })); } catch { /* Best effort. */ }
      return;
    }
    try {
      await this.handleMessage(attachment.clientId, attachment.clientName, data as Record<string, unknown>, ws);
    } catch (error) {
      console.error('[live-data] WebSocket report failed:', attachment.clientId, errorDetail(error));
      if (ws.readyState === WebSocket.READY_STATE_OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'error', code: 'REPORT_TEMPORARY_FAILURE',
            error: 'Report temporarily unavailable' }));
          // The failed batch is dropped. Reconnect uses the Agent's existing
          // backoff instead of leaving the report silently unprocessed.
          ws.close(1013, 'Report temporarily unavailable');
        } catch { /* Best effort. */ }
      }
    }
  }

  private async finalizeClosedSession(ws: WebSocket, attachment: SessionAttachment): Promise<void> {
    if (!await this.cleanupSession(ws, attachment)) return;
    if (attachment.role === 'monitor' && this.activeViewerCount() === 0) {
      await this.scheduleExpiryAlarm(Date.now());
      await this.broadcastAgentPolicy(Date.now(), false);
    } else if (attachment.role === 'monitor') {
      await this.scheduleExpiryAlarm(Date.now());
    }
  }

  private acknowledgeWebSocketClose(ws: WebSocket, code: number, reason: string): void {
    // Only 1000 and 3000-4999 are valid for WebSocket.close() in Workers; reserved
    // codes such as 1005/1006/1015 throw InvalidAccessError. Echoing a valid close
    // frame completes the Hibernation API close handshake cleanly.
    const closeCode = code === 1000 || (code >= 3000 && code <= 4999) ? code : 1000;
    const closeReason = typeof reason === 'string' && new TextEncoder().encode(reason).byteLength <= 123
      ? reason
      : '';
    if (ws.readyState !== WebSocket.READY_STATE_OPEN && ws.readyState !== WebSocket.READY_STATE_CLOSING) {
      return;
    }
    try {
      ws.close(closeCode, closeReason);
    } catch {
      // Best effort: the peer may have already terminated the socket.
    }
  }

  async webSocketClose(ws: WebSocket, code = 1000, reason = ''): Promise<void> {
    await this.stateReady;
    const attachment = this.getSessionAttachment(ws);
    if (attachment) {
      await this.finalizeClosedSession(ws, attachment);
    }
    this.acknowledgeWebSocketClose(ws, code, reason);
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.stateReady;
    const attachment = this.getSessionAttachment(ws);
    if (attachment) {
      await this.finalizeClosedSession(ws, attachment);
    }
  }

  async alarm(): Promise<void> {
    await this.stateReady;
    this.scheduledAlarmAt = null;
    if (this.hasOpenMonitorSubscriber()) await this.getAgentPolicySettings(Date.now());
    const now = Date.now();
    if (this.pendingPersist.size > 0 && (this.pendingPersistNextFlushAt === 0 || now >= this.pendingPersistNextFlushAt)) {
      await this.flushPendingPersistenceBatch();
    }
    await this.removeExpiredClients(now);
    this.removeExpiredViewers(now);
    const offlineCheckAt = this.nextOfflineCheckAt ?? this.computeOfflineAlertDeadline(now);
    if (!this.offlineAlertEvalInFlight && now >= this.offlineAlertRetryAt && (
      !this.agentPoliciesCache || (offlineCheckAt !== null && now >= offlineCheckAt)
    )) {
      const evalPromise = this.evaluateOfflineAlertsFromAlarm(now).catch(error => {
        this.offlineAlertRetryAt = Date.now() + OFFLINE_ALERT_RETRY_MS;
        throw error;
      }).finally(async () => {
        this.offlineAlertEvalInFlight = null;
        await this.scheduleExpiryAlarm(Date.now());
      });
      this.offlineAlertEvalInFlight = evalPromise;
      this.runBackground('notification', evalPromise);
      await this.scheduleExpiryAlarm(now);
    }
    if (this.hasOpenMonitorSubscriber()) {
      const pendingDue = this.monitorFramePendingAt > 0 && this.monitorFramePendingAt <= now;
      // 固定 15 秒保活：距上一帧满 15 秒就补一帧，与 active 间隔无关。
      const keepaliveDue = this.monitorFrameAt === 0 || now - this.monitorFrameAt >= MONITOR_WS_HEARTBEAT_MS;
      if (pendingDue || keepaliveDue) {
        await this.readyMonitorData();
        // An unchanged snapshot still serves as a keepalive for clients that
        // declare the stream timed out when no node happens to report.
        this.broadcastMonitorFrame(true);
      }
    }
    await this.broadcastAgentPolicy(now, false);
    await this.scheduleExpiryAlarm(now);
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
    const rules = this.agentPoliciesCache?.alertRules ?? [];
    return rules.filter(rule => rule.enabled && rule.kind === kind);
  }

  private hasEnabledOfflineRules(): boolean {
    return this.getEnabledAlertRules('offline').length > 0;
  }

  private hasEnabledReactiveAlertRules(): boolean {
    const rules = this.agentPoliciesCache?.alertRules ?? [];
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

  private getEffectiveLastSeenMs(uuid: string): number {
    const live = this.clients.get(uuid);
    const retained = this.lastKnownClients.get(uuid);
    return Math.max(
      live && Number.isFinite(live.lastReportTime) ? live.lastReportTime : 0,
      retained && Number.isFinite(retained.lastReportTime) ? retained.lastReportTime : 0,
      this.lastSeenAt.get(uuid) ?? 0,
    );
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
        const since = offlineSinceMs(this.getEffectiveLastSeenMs(client.uuid), client.created_at, notifyNeverReported);
        if (since <= 0) continue;
        const candidate = this.offlineAlertDeadline(key, since, afterSec);
        if (earliest === null || candidate < earliest) earliest = candidate;
      }
    }
    return earliest;
  }

  private async evaluateOfflineAlertsFromAlarm(now: number): Promise<void> {
    const database = this.getQueryDatabase();
    if (!database) return;
    await this.getPolicyBundle(now);
    if (!this.agentPoliciesCache) throw new Error('Offline alert rules could not be loaded');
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
        const lastSeenMs = this.getEffectiveLastSeenMs(client.uuid);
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
            && this.getEffectiveLastSeenMs(client.uuid) === lastSeenMs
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
      if (entries.length) await this.state.storage.put(OFFLINE_ALERT_RETRIES_KEY, entries);
      else await this.state.storage.delete(OFFLINE_ALERT_RETRIES_KEY);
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

  private async evaluateAlertsOnReport(clientId: string, report: MonitorReportPayload, now: number): Promise<void> {
    const database = this.getQueryDatabase();
    if (!database) return;
    if (!this.agentPoliciesCache) await this.getPolicyBundle(now);
    if (this.hasEnabledOfflineRules()) await this.scheduleExpiryAlarm(Date.now());
    if (!this.hasEnabledReactiveAlertRules()) return;
    await this.ensureAlertContextLoaded(database);
    if (!this.offlineClientsCache) return;
    const client = this.offlineClientsCache?.find(c => c.uuid === clientId);
    const clientGroup = client?.group || this.clientGroupFor(clientId);
    const nodeName = client?.name || String(this.adminClientMetadata.get(clientId)?.name || clientId);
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
        await this.scheduleExpiryAlarm(Date.now());
        await db.insertAuditLog(database, 'system', 'online_notify', `已发送恢复上线: ${nodeName}，离线 ${offlineMinutes} 分钟后恢复上线，本月累计离线 ${formatOfflineDuration(monthOfflineMs)}，最新上报 ${formatNotificationTime(recoveredAt)}`);
      }).finally(() => {
        this.offlineRecoveryPending.delete(key);
      });
      this.runBackground('notification', recovery);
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

  private async evaluateOfflineLiveness(request: Request): Promise<Response> {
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

      const live = this.clients.get(uuid);
      const retained = this.lastKnownClients.get(uuid);
      const lastSeen = Math.max(
        live && Number.isFinite(live.lastReportTime) ? live.lastReportTime : 0,
        retained && Number.isFinite(retained.lastReportTime) ? retained.lastReportTime : 0,
        this.lastSeenAt.get(uuid) ?? 0,
      );
      // 调用方可传入数据库侧的最后记录时间，两者取较新——DO 刚重启且 attachment
      // 尚未恢复时，数据库的值可以兜底，避免把在线节点判成离线。
      const fallback = Number(entry.fallbackLastSeen);
      const effective = Math.max(
        lastSeen ?? 0,
        Number.isFinite(fallback) && fallback > 0 ? fallback : 0,
      );
      const offline = effective <= 0 || now - effective >= graceMs;

      const streakKey = `offline:streak:${uuid}`;
      let streak = 0;
      if (offline) {
        const stored = Number(await this.state.storage.get<number>(streakKey) || 0);
        streak = Math.min((Number.isFinite(stored) ? stored : 0) + 1, MAX_OFFLINE_STREAK);
        await this.state.storage.put(streakKey, streak);
      } else {
        await this.state.storage.delete(streakKey);
      }

      results[uuid] = {
        lastSeen: effective > 0 ? effective : null,
        offline,
        streak,
      };
    }

    return Response.json({ ok: true, now, clients: results });
  }

  private maxBufferedTrafficTs(clientId: string): number | undefined {
    const entry = this.pendingPersist.get(clientId);
    if (!entry || entry.trafficSamples.length === 0) return undefined;
    return entry.trafficSamples[entry.trafficSamples.length - 1].ts;
  }

  private async ensureRecordPersistMapLoaded(): Promise<void> {
    if (this.recordPersistAllLoaded) return;
    const stored = await this.state.storage.get<Record<string, number>>('record:persist:all');
    if (stored && typeof stored === 'object') {
      for (const [id, ts] of Object.entries(stored)) {
        if (typeof ts === 'number' && Number.isFinite(ts) && ts > 0) {
          this.recordLastPersistAt.set(id, ts);
        }
      }
    }
    this.recordPersistAllLoaded = true;
  }

  private async lastPersistedAt(clientId: string): Promise<number> {
    await this.ensureRecordPersistMapLoaded();
    let lastPersist = this.recordLastPersistAt.get(clientId);
    if (lastPersist === undefined) {
      // 兼容升级前按单台存储的旧 key
      lastPersist = Number(await this.state.storage.get<number>(`record:persist:${clientId}`) || 0);
      this.recordLastPersistAt.set(clientId, lastPersist);
    }
    return Math.max(lastPersist, this.recordQueuedAt.get(clientId) || 0);
  }

  private async markPersistSuccessBatch(updates: Array<[string, number]>): Promise<void> {
    await this.ensureRecordPersistMapLoaded();
    let changed = false;
    for (const [clientId, now] of updates) {
      const previous = this.recordLastPersistAt.get(clientId) || 0;
      if (now <= previous) continue;
      this.recordLastPersistAt.set(clientId, now);
      if ((this.recordQueuedAt.get(clientId) || 0) <= now) {
        this.recordQueuedAt.delete(clientId);
      }
      changed = true;
    }
    if (changed) {
      await this.state.storage.put('record:persist:all', Object.fromEntries(this.recordLastPersistAt));
    }
  }

  private async isRecordPersistenceEnabled(now: number, forceRefresh = false): Promise<boolean> {
    const database = this.getQueryDatabase();
    if (!database) return false;
    if (!forceRefresh && now - this.recordPersistenceCheckedAt < RECORD_SETTING_CACHE_MS) {
      return this.recordPersistenceEnabled;
    }

    try {
      await this.refreshDoSettings(now, forceRefresh);
    } catch (error) {
      console.error('[live-data] record settings lookup failed:', errorDetail(error));
      await bestEffortRecordHealthEvent(
        database,
        'do_record_persistence',
        'error',
        `record persistence settings lookup failed: ${errorDetail(error)}`,
        { auditAction: 'do_record_persistence_error' },
      );
      this.recordPersistenceCheckedAt = now;
    }

    return this.recordPersistenceEnabled;
  }

  private mergePingRounds(
    existing: db.PersistClientReportPingRound[],
    incoming: db.PersistClientReportPingRound[],
  ): db.PersistClientReportPingRound[] {
    if (incoming.length === 0) return existing;
    const byTime = new Map<string, Map<number, db.PingSnapshotInput>>();
    for (const round of existing) {
      let byTask = byTime.get(round.time);
      if (!byTask) {
        byTask = new Map();
        byTime.set(round.time, byTask);
      }
      for (const item of round.results) {
        byTask.set(item.taskId, item);
      }
    }
    for (const round of incoming) {
      let byTask = byTime.get(round.time);
      if (!byTask) {
        byTask = new Map();
        byTime.set(round.time, byTask);
      }
      for (const item of round.results) {
        byTask.set(item.taskId, item);
      }
    }
    const merged: db.PersistClientReportPingRound[] = [];
    for (const [time, byTask] of byTime) {
      merged.push({ time, results: [...byTask.values()] });
    }
    merged.sort((a, b) => a.time.localeCompare(b.time));
    return merged.length > PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT
      ? merged.slice(-PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT)
      : merged;
  }

  private mergeTrafficSamples(
    existing: db.TrafficSamplePayload[],
    incoming: db.TrafficSamplePayload[],
  ): db.TrafficSamplePayload[] {
    if (incoming.length === 0) return existing;
    const byTs = new Map<number, db.TrafficSamplePayload>();
    for (const sample of existing) byTs.set(sample.ts, sample);
    for (const sample of incoming) byTs.set(sample.ts, sample);
    const merged = [...byTs.values()].sort((a, b) => a.ts - b.ts);
    return merged.length > PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT
      ? merged.slice(-PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT)
      : merged;
  }

  private async enqueueClientPersistence(
    clientId: string,
    reportsToPersist: Array<{ report: JsonObject; reportTime: number }>,
    pingReports: Array<{ report: JsonObject; reportTime: number }>,
    pendingTraffic: PendingTrafficWrite | undefined,
    nowMs: number,
    lifecycle?: ReportLifecycle,
  ): Promise<boolean> {
    const database = this.getQueryDatabase();
    if (!database) return false;
    if (lifecycle) this.assertReportCurrent(lifecycle);

    const hasPingCandidates = pingReports.some(({ report }) => this.pingResultsFromReport(report).length > 0);
    const persistenceEnabled = (reportsToPersist.length > 0 || hasPingCandidates)
      ? await this.isRecordPersistenceEnabled(nowMs)
      : false;

    const newRecords: db.MonitorRecord[] = [];
    const newRecordTimes: number[] = [];
    if (persistenceEnabled && reportsToPersist.length > 0) {
      let lastPersist = await this.lastPersistedAt(clientId);
      for (const item of reportsToPersist) {
        if (
          !item.report ||
          item.report.type === 'ping' ||
          item.report.type === 'pong' ||
          item.report.type === 'ping_result'
        ) {
          continue;
        }
        if (!isRecordPersistDue(item.reportTime - lastPersist, this.recordPersistIntervalMs)) {
          continue;
        }
        const normalizedReport = normalizeMonitorReport(item.report);
        newRecords.push(toMonitorRecord(clientId, new Date(item.reportTime).toISOString(), normalizedReport));
        newRecordTimes.push(item.reportTime);
        lastPersist = item.reportTime;
      }
    }

    const newPingRounds: db.PersistClientReportPingRound[] = [];
    if (persistenceEnabled && hasPingCandidates) {
      if (lifecycle) this.assertReportCurrent(lifecycle);
      const tasks = await this.getPingTasks(nowMs);
      const rounds = new Map<number, Map<number, PingPersistenceResult>>();
      for (const { report, reportTime } of pingReports) {
        const rawResults = this.pingResultsFromReport(report);
        if (rawResults.length === 0) continue;
        const validated = validatePingResults({ results: rawResults }, tasks, clientId);
        if (!validated.ok) continue;
        const accepted = this.normalizePingObservedAt(validated.results, reportTime);
        if (accepted.length === 0) continue;
        for (const result of accepted) {
          const roundTime = result.observedAtMs ?? reportTime;
          let byTask = rounds.get(roundTime);
          if (!byTask) {
            byTask = new Map();
            rounds.set(roundTime, byTask);
          }
          byTask.set(result.taskId, result);
        }
      }
      for (const [roundTime, byTask] of rounds) {
        newPingRounds.push({
          time: new Date(roundTime).toISOString(),
          results: [...byTask.values()],
        });
      }
    }

    if (newRecords.length === 0 && newPingRounds.length === 0 && !pendingTraffic) {
      return false;
    }

    if (lifecycle) this.assertReportCurrent(lifecycle);

    const existing = this.pendingPersist.get(clientId) || {
      client: clientId,
      records: [],
      recordTimesMs: [],
      pingRounds: [],
      trafficSamples: [],
      trafficFrom: null,
      trafficTo: null,
    };

    if (newRecords.length > 0) {
      const combinedRecords = [...existing.records, ...newRecords];
      const combinedTimes = [...existing.recordTimesMs, ...newRecordTimes];
      if (combinedRecords.length > PERSIST_BATCH_MAX_RECORDS_PER_CLIENT) {
        existing.records = combinedRecords.slice(-PERSIST_BATCH_MAX_RECORDS_PER_CLIENT);
        existing.recordTimesMs = combinedTimes.slice(-PERSIST_BATCH_MAX_RECORDS_PER_CLIENT);
      } else {
        existing.records = combinedRecords;
        existing.recordTimesMs = combinedTimes;
      }
      this.recordQueuedAt.set(clientId, Math.max(...existing.recordTimesMs));
    }

    if (newPingRounds.length > 0) {
      existing.pingRounds = this.mergePingRounds(existing.pingRounds, newPingRounds);
    }

    if (pendingTraffic) {
      existing.trafficSamples = this.mergeTrafficSamples(existing.trafficSamples, pendingTraffic.samples);
      existing.trafficFrom = pendingTraffic.periodStart;
      existing.trafficTo = pendingTraffic.dateKey;
    }

    this.pendingPersist.set(clientId, existing);

    if (this.pendingPersistNextFlushAt === 0) {
      this.pendingPersistNextFlushAt = nowMs + PERSIST_BATCH_COALESCE_MS;
    }
    if (this.pendingPersist.size >= PERSIST_BATCH_MAX_CLIENTS) {
      this.runBackground('do_record_persistence', this.flushPendingPersistenceBatch());
    } else {
      await this.scheduleExpiryAlarm(nowMs);
    }
    return true;
  }

  private consumeSentPendingItems(
    clientId: string,
    sent: {
      records: db.MonitorRecord[];
      recordTimesMs: number[];
      pingRounds: db.PersistClientReportPingRound[];
      trafficSamples: db.TrafficSamplePayload[];
      trafficFrom: string | null;
      trafficTo: string | null;
    },
  ): PendingClientPersist | null {
    const current = this.pendingPersist.get(clientId);
    if (!current) return null;

    if (sent.recordTimesMs.length > 0 && current.recordTimesMs.length > 0) {
      const maxSentRecordTime = Math.max(...sent.recordTimesMs);
      const nextRecords: db.MonitorRecord[] = [];
      const nextTimes: number[] = [];
      for (let i = 0; i < current.recordTimesMs.length; i += 1) {
        if (current.recordTimesMs[i] > maxSentRecordTime) {
          nextRecords.push(current.records[i]);
          nextTimes.push(current.recordTimesMs[i]);
        }
      }
      current.records = nextRecords;
      current.recordTimesMs = nextTimes;
    }

    if (sent.pingRounds.length > 0 && current.pingRounds.length > 0) {
      const sentKeys = new Map<string, Set<number>>();
      for (const round of sent.pingRounds) {
        let taskSet = sentKeys.get(round.time);
        if (!taskSet) {
          taskSet = new Set();
          sentKeys.set(round.time, taskSet);
        }
        for (const res of round.results) taskSet.add(res.taskId);
      }
      const remainingRounds: db.PersistClientReportPingRound[] = [];
      for (const round of current.pingRounds) {
        const taskSet = sentKeys.get(round.time);
        if (!taskSet) {
          remainingRounds.push(round);
          continue;
        }
        const remainingResults = round.results.filter(item => !taskSet.has(item.taskId));
        if (remainingResults.length > 0) {
          remainingRounds.push({ time: round.time, results: remainingResults });
        }
      }
      current.pingRounds = remainingRounds;
    }

    if (sent.trafficSamples.length > 0 && current.trafficSamples.length > 0) {
      const maxSentTs = sent.trafficSamples[sent.trafficSamples.length - 1].ts;
      current.trafficSamples = current.trafficSamples.filter(sample => sample.ts > maxSentTs);
      if (current.trafficSamples.length === 0) {
        current.trafficFrom = null;
        current.trafficTo = null;
      }
    } else if (
      sent.trafficSamples.length === 0 &&
      sent.trafficFrom &&
      sent.trafficTo &&
      current.trafficSamples.length === 0 &&
      current.trafficFrom === sent.trafficFrom &&
      current.trafficTo === sent.trafficTo
    ) {
      current.trafficFrom = null;
      current.trafficTo = null;
    }

    const hasPendingTraffic = current.trafficSamples.length > 0 || Boolean(current.trafficFrom && current.trafficTo);
    if (current.records.length === 0 && current.pingRounds.length === 0 && !hasPendingTraffic) {
      this.pendingPersist.delete(clientId);
      return null;
    }
    return current;
  }

  private async flushPendingPersistenceBatch(): Promise<void> {
    if (this.persistBatchFlushInFlight) {
      return this.persistBatchFlushInFlight;
    }
    const task = (async () => {
      const database = this.getQueryDatabase();
      if (!database || this.pendingPersist.size === 0) {
        if (this.pendingPersist.size === 0) this.pendingPersistNextFlushAt = 0;
        return;
      }

      const batchEntries: Array<{
        client: string;
        removalVersion: number;
        records: db.MonitorRecord[];
        recordTimesMs: number[];
        pingRounds: db.PersistClientReportPingRound[];
        trafficSamples: db.TrafficSamplePayload[];
        trafficFrom: string | null;
        trafficTo: string | null;
      }> = [];

      for (const entry of this.pendingPersist.values()) {
        if (batchEntries.length >= PERSIST_BATCH_MAX_CLIENTS) break;
        const hasTraffic = entry.trafficSamples.length > 0 || Boolean(entry.trafficFrom && entry.trafficTo);
        if (entry.records.length === 0 && entry.pingRounds.length === 0 && !hasTraffic) {
          continue;
        }
        batchEntries.push({
          client: entry.client,
          removalVersion: this.clientRemovalVersions.get(entry.client) || 0,
          records: [...entry.records],
          recordTimesMs: [...entry.recordTimesMs],
          pingRounds: entry.pingRounds.map(round => ({ time: round.time, results: [...round.results] })),
          trafficSamples: [...entry.trafficSamples],
          trafficFrom: entry.trafficFrom,
          trafficTo: entry.trafficTo,
        });
      }

      if (batchEntries.length === 0) {
        this.pendingPersist.clear();
        this.pendingPersistNextFlushAt = 0;
        return;
      }

      const rpcInputs: db.PersistClientReportInput[] = batchEntries.map(entry => ({
        client: entry.client,
        record: entry.records.length === 1 ? entry.records[0] : null,
        records: entry.records.length > 1 ? entry.records : undefined,
        pingRounds: entry.pingRounds,
        trafficSamples: entry.trafficSamples,
        trafficFrom: entry.trafficFrom,
        trafficTo: entry.trafficTo,
      }));

      try {
        const results = await db.persistClientReportsBatch(database, rpcInputs);
        this.batchPersistFailures = 0;
        const resultByClient = new Map(results.map(item => [item.client, item]));
        const persistSuccessUpdates: Array<[string, number]> = [];

        for (const entry of batchEntries) {
          const result = resultByClient.get(entry.client);
          if (!result) continue;
          if ((this.clientRemovalVersions.get(entry.client) || 0) !== entry.removalVersion) {
            this.pendingPersist.delete(entry.client);
            continue;
          }

          this.consumeSentPendingItems(entry.client, entry);

          if (entry.recordTimesMs.length > 0 && result.record_persisted) {
            persistSuccessUpdates.push([entry.client, Math.max(...entry.recordTimesMs)]);
          }
          if ((entry.trafficSamples.length > 0 || (entry.trafficFrom && entry.trafficTo)) && result.traffic) {
            const trafficState = this.trafficTotals.get(entry.client);
            if (trafficState) {
              trafficState.up = result.traffic.up;
              trafficState.down = result.traffic.down;
              if (entry.trafficFrom) trafficState.periodStart = entry.trafficFrom;
              if (entry.trafficSamples.length > 0) {
                const lastSample = entry.trafficSamples[entry.trafficSamples.length - 1];
                trafficState.lastAppliedTs = lastSample.ts;
                trafficState.base = nextTrafficBase(trafficState.base, lastSample);
              }
            }
          }
        }
        if (persistSuccessUpdates.length > 0) {
          await this.markPersistSuccessBatch(persistSuccessUpdates);
        }

        const now = Date.now();
        if (this.pendingPersist.size > 0) {
          this.pendingPersistNextFlushAt = this.pendingPersist.size >= PERSIST_BATCH_MAX_CLIENTS
            ? now + 1000
            : now + PERSIST_BATCH_COALESCE_MS;
        } else {
          this.pendingPersistNextFlushAt = 0;
        }
        await this.scheduleExpiryAlarm(now);
      } catch (error) {
        this.batchPersistFailures += 1;
        const backoffMs = Math.min(
          RECORD_PERSIST_BACKOFF_BASE_MS * (2 ** Math.min(this.batchPersistFailures - 1, 6)),
          RECORD_PERSIST_BACKOFF_MAX_MS,
        );
        const retryAt = Date.now() + backoffMs;
        this.pendingPersistNextFlushAt = retryAt;
        console.error('[live-data] batch persistence failed:', batchEntries.length, errorDetail(error));

        const hasRecords = batchEntries.some(entry => entry.records.length > 0);
        const hasPings = batchEntries.some(entry => entry.pingRounds.length > 0);
        const hasTraffic = batchEntries.some(entry => entry.trafficSamples.length > 0);
        if (hasTraffic) {
          for (const entry of batchEntries) {
            if (entry.trafficSamples.length > 0) {
              this.noteTrafficError(database, entry.client, error);
            }
          }
        }
        if (hasRecords) {
          await bestEffortRecordHealthEvent(
            database,
            'do_record_persistence',
            'error',
            `batch persist failed for ${batchEntries.length} client(s): ${errorDetail(error)}`,
            { auditAction: 'do_record_persistence_error' },
          );
        }
        if (hasPings) {
          await bestEffortRecordHealthEvent(
            database,
            'ping_persistence',
            'error',
            `ping batch persist failed for ${batchEntries.length} client(s): ${errorDetail(error)}`,
            { auditAction: 'ping_persistence_error' },
          );
        }
        await this.scheduleExpiryAlarm(Date.now());
      }
    })().finally(() => {
      if (this.persistBatchFlushInFlight === task) {
        this.persistBatchFlushInFlight = null;
      }
    });
    this.persistBatchFlushInFlight = task;
    return task;
  }

  /**
   * 批量上报的结果按探测时间归档，超出保留期的丢弃，晚于报告时间的钳到报告时间。
   * 旧版 Agent 未提供探测时间时，落库使用该条报告的时间。
   */
  private normalizePingObservedAt(results: PingPersistenceResult[], nowMs: number): PingPersistenceResult[] {
    const oldestMs = nowMs - this.pingObservedMaxAgeMs;
    const normalized: PingPersistenceResult[] = [];
    for (const result of results) {
      if (result.observedAtMs === undefined) {
        normalized.push(result);
        continue;
      }
      if (result.observedAtMs < oldestMs) continue;
      normalized.push({ ...result, observedAtMs: Math.min(result.observedAtMs, nowMs) });
    }
    return normalized;
  }
}
