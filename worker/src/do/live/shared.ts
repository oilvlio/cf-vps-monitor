/** LiveDataDO 各模块共用的常量、类型和无状态函数。 */

import { type MonitorReportPayload } from '../../utils/monitor-report';
import * as db from '../../db/queries';
import { type DatabaseProviderEnv } from '../../db/provider';
import { PING_RAW_RETENTION_DEFAULT_HOURS } from '../../settings/schema';
import { type TrafficSample } from '../../utils/traffic-samples';
import { buildAgentPolicyWirePayload } from '../../policy/resolve';
import { POLICY_DEFAULTS } from '../../policy/schema';

type FflateModule = typeof import('fflate');
let fflateModulePromise: Promise<FflateModule> | null = null;

export function loadFflate(): Promise<FflateModule> {
  if (!fflateModulePromise) {
    fflateModulePromise = import('fflate').catch((error) => {
      fflateModulePromise = null;
      throw error;
    });
  }
  return fflateModulePromise;
}

// 客户端状态
export interface ClientState {
  uuid: string;
  name: string;
  lastReportTime: number; // 服务端接收时间，用于判活；不采用 Agent 时钟。
  lastReport: MonitorReportPayload; // timestamp 保留采样时间，历史记录使用它。
  expiresAt?: number;
}

export interface ReportLifecycle {
  clientId: string;
  receivedAt: number;
  removalVersion: number;
}

export interface PendingClientPersist {
  client: string;
  records: db.MonitorRecord[];
  recordTimesMs: number[];
  pingRounds: db.PersistClientReportPingRound[];
  trafficSamples: db.TrafficSamplePayload[];
  trafficFrom: string | null;
  trafficTo: string | null;
}

export const RECORD_PERSIST_INTERVAL_MS = 120_000;
export const MIN_RECORD_PERSIST_INTERVAL_MS = 60_000;
export const MAX_RECORD_PERSIST_INTERVAL_MS = 3_600_000;
// 按用户配置的原始 Ping 保留期留一整天安全余量，避免接收超出保留边界的迟到样本。
export const DEFAULT_PING_OBSERVED_MAX_AGE_MS = (PING_RAW_RETENTION_DEFAULT_HOURS - 24) * 60 * 60 * 1000;
export const RECORD_SETTING_CACHE_MS = 10 * 60_000;
export const POLICY_SETTING_CACHE_MS = 10 * 60_000;
export const PING_TASK_CACHE_MS = 10 * 60_000;
export const DO_MANUAL_NETWORK_OVERRIDES_KEY = 'do:manual-network-overrides:v1';
export const DEFAULT_GEOIP_LOOKUP_URL = POLICY_DEFAULTS['geoip.url'];
export const RECORD_PERSISTENCE_SETTING_KEYS = [
  'record_enabled',
  'ping_record_preserve_time',
];
export const DO_SETTING_KEYS = [...RECORD_PERSISTENCE_SETTING_KEYS];
export const HTTP_CLIENT_MIN_TTL_MS = 30_000;
export const HTTP_CLIENT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
export const HTTP_CLIENT_REPORT_MAX_BODY_BYTES = 512 * 1024;
export const HTTP_CLIENT_META_MAX_BODY_BYTES = 16 * 1024;
// 连续离线次数只用于告警去重，超过上限后继续累加没有意义。
export const MAX_OFFLINE_STREAK = 100;
export const OFFLINE_ALERT_RETRIES_KEY = 'offline:alert-retries:v1';
export const OFFLINE_ALERT_RETRY_MS = 60_000;
export const OFFLINE_ALERT_SEND_CONCURRENCY = 4;
export type OfflineAlertRetry = { deadline: number; nextAt: number };
// 单独保存服务端接收时间，不写指标；30 秒的规则不能依赖 60 秒前的检查点。
export const CLIENT_LAST_SEEN_PREFIX = 'client-last-seen:';
export const AGENT_ATTACHMENT_FLUSH_MS = 60_000;
// 批量落库失败后的指数退避，避免数据库故障时持续打满连接。
export const RECORD_PERSIST_BACKOFF_BASE_MS = 5_000;
export const RECORD_PERSIST_BACKOFF_MAX_MS = 5 * 60_000;
// DO 在内存中缓存多节点待落库数据，按窗口合并为单次批量 RPC，失败时在有上限的内存队列中退避重试。
export const PERSIST_BATCH_COALESCE_MS = 10_000;
export const PERSIST_BATCH_MAX_CLIENTS = 50;
export const PERSIST_BATCH_MAX_RECORDS_PER_CLIENT = 60;
export const PERSIST_BATCH_MAX_PING_ROUNDS_PER_CLIENT = 120;
export const PERSIST_BATCH_MAX_TRAFFIC_SAMPLES_PER_CLIENT = 200;

export const AGENT_WS_MAX_MESSAGE_BYTES = 512 * 1024;
// Cloudflare permits 16,384 rows; leave room for structured-clone overhead.
export const AGENT_ATTACHMENT_BUDGET_BYTES = 12 * 1024;
export const AGENT_REPORT_MAX_BATCH = 300;
export const VIEWER_MIN_TTL_MS = 10_000;
export const VIEWER_MAX_TTL_MS = 120_000;
export const VIEWER_DEFAULT_TTL_MS = 120 * 1000;
// 私有查看者的管理员会话校验最多每 5 秒做一次；管理员帧可能很密集，
// 每帧都查一次会话会把 DO 的写入/查询额度耗在校验上。
export const PRIVATE_VIEWER_VALIDATE_INTERVAL_MS = 60_000;
// Visible clients renew every 30s; this is inactivity, not maximum connection age.
export const VIEWER_LEASE_TIMEOUT_MS = 90_000;
// Drop bursts before authorization, attachment writes and alarm scheduling.
export const VIEWER_RENEW_MIN_INTERVAL_MS = 10_000;
export function normalizeViewerIp(value?: string): string | undefined {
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

export const VIEWER_MAX_TOTAL_SESSIONS = 128;
export const VIEWER_ADMIN_RESERVED_SESSIONS = 8;
export const MONITOR_MAX_ANON_SESSIONS = 64;
export const VIEWER_MAX_SESSIONS_PER_IP = 3;
export const MONITOR_ANON_MAX_LIFETIME_MS = 10 * 60 * 1000;
export const VIEWER_LIMIT_WARN_INTERVAL_MS = 60_000;

// monitor 主题契约的 /api/ws：按 active 上报间隔合并各节点的最新值。
// 使用 DO 自己的推帧时钟，不要求不同网络上的 Agent 同时到达。
// 推帧/保活状态只留内存：逐帧写 storage 会把每帧变成 1~3 次计费写操作。
export const MONITOR_WS_HEARTBEAT_MS = 15_000;
// 最后一个观看连接离开的时间。只在离开时写入，Agent 上报/DO 唤醒不会延长宽限期。
export const VIEWER_LAST_LEFT_AT_KEY = 'viewer:last_left_at';
// monitor 静态投影与当日/累计流量的自刷新间隔。
// 有订阅者时按这个节奏自行从元数据/数据库派生。
export const MONITOR_DATA_REFRESH_MS = 60_000;
export const GEO_REGION_CACHE_MS = 48 * 60 * 60 * 1000;
export const GEO_LOOKUP_COOLDOWN_MS = 60 * 60 * 1000;
export type SessionRole = 'agent' | 'monitor';
export type AgentPolicyMode = 'active' | 'idle';
export type JsonObject = Record<string, unknown>;
export type LiveDataEnv = DatabaseProviderEnv & { JWT_SECRET?: string } & Record<string, unknown>;

export interface LiveSnapshotClient extends JsonObject {
  uuid: string;
  name: string;
  lastReportTime: number;
}

export interface LiveSnapshot {
  online: string[];
  clients: LiveSnapshotClient[];
  data: Record<string, LiveSnapshotClient>;
  last_known: Record<string, LiveSnapshotClient>;
  count: number;
  timestamp: number;
}

export interface AgentPolicySettings {
  activeIntervalMs: number;
  idleIntervalSec: number;
  viewerHoldSec: number;
  pingIntervalSec: number;
}

export type AgentPolicyMessage = ReturnType<typeof buildAgentPolicyWirePayload> & {
  timestamp: number;
};

export function isObjectPayload(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function isUnknownRegionValue(region: string): boolean {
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

export function regionFromGeoIpBody(body: unknown): string {
  const city = geoText(body, 'city');
  const regionName = geoText(body, 'region') || geoText(body, 'regionName') || geoText(body, 'region_name');
  const country = geoText(body, 'country_code') || geoText(body, 'countryCode') || geoText(body, 'country') || geoText(body, 'country_name');
  return uniqueGeoParts([city, regionName, country]).join(', ');
}

export async function parseJsonRequestWithLimit(request: Request, maxBytes: number): Promise<{ body: JsonObject } | { response: Response }> {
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

export interface PingPersistenceResult {
  taskId: number;
  value: number;
  intervalSec?: number;
  /** Agent 记录的探测开始时间。 */
  observedAtMs: number;
}

export interface PendingTrafficWrite {
  samples: TrafficSample[];
  periodStart: string;
  dateKey: string;
}

export interface SessionAttachment {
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

export interface MonitorFrameContent {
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
