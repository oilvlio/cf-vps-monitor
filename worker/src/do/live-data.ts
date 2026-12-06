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
  collectTrafficSamples, estimateTrafficDelta, localDateKey, nextTrafficBase, normalizeResetDay, parseTrafficImport,
  parseTrafficSample, selectDueSamples, TRAFFIC_APPLY_MIN_GAP_MS, trafficPeriodStart, type TrafficSample,
} from '../utils/traffic-samples';
import { isRecordPersistDue, recordPersistThresholdMs } from '../utils/record-persist';
import { toPublicReport } from '../utils/public-report';
import { projectAgentClientMetadata, projectClientMetadata } from '../utils/client-metadata';
import { notifyReportedIpChange } from '../utils/ip-change';
import { compactLiveReport, serializedBytes } from '../utils/live-report-state';
import { evaluateHistoryCapacity } from '../utils/history-capacity';
import { buildMonitorNodeFromStatic, buildMonitorStaticNodesFromClients, monitorTrafficWithTotals, type MonitorNodeStatic } from '../monitor/contract';
import { gzipSync, strToU8 } from 'fflate';
import { agentPingTasksForClient, pingPolicyVersion } from '../utils/agent-ping-policy';
import { verifyAdminToken } from '../auth/jwt';
import { validateAdminSession } from '../auth/admin-session';

// 客户端状态
interface ClientState {
  uuid: string;
  name: string;
  hidden: boolean;
  lastReportTime: number; // 服务端接收时间，用于判活；不采用 Agent 时钟。
  lastReport: MonitorReportPayload; // timestamp 保留采样时间，历史记录使用它。
  expiresAt?: number;
  transport?: 'http' | 'ws'; // Absent on legacy HTTP snapshots.
}

interface ReportLifecycle {
  clientId: string;
  receivedAt: number;
  removalVersion: number;
}

const RECORD_PERSIST_INTERVAL_MS = 120_000;
const PING_RECORD_PERSIST_INTERVAL_MS = 120_000;
const MIN_RECORD_PERSIST_INTERVAL_MS = 3_000;
const MAX_RECORD_PERSIST_INTERVAL_MS = 3_600_000;
const MIN_PING_RECORD_PERSIST_INTERVAL_MS = 60_000;
// 按用户配置的原始 Ping 保留期留一整天安全余量，避免迟到样本命中已删除分区。
const DEFAULT_PING_OBSERVED_MAX_AGE_MS = (PING_RAW_RETENTION_DEFAULT_HOURS - 24) * 60 * 60 * 1000;
const MAX_PING_RECORD_PERSIST_INTERVAL_MS = 3_600_000;
const RECORD_SETTING_CACHE_MS = 30_000;
const LIVE_VIEWER_WS_PROTOCOL = 'cf-monitor-viewer';
// 字节熔断线直接按分区树实际分配空间判断。
const RECORD_HIGH_WATERMARK_DEFAULT_ROWS = 700_000;
const RECORD_HIGH_WATERMARK_MIN_ROWS = 10_000;
const RECORD_HIGH_WATERMARK_MAX_ROWS = 100_000_000;
const RECORD_CAPACITY_CACHE_FAR_MS = 6 * 60 * 60_000;
const RECORD_CAPACITY_CACHE_NEAR_MS = 10 * 60_000;
const RECORD_CAPACITY_CACHE_CRITICAL_MS = 60_000;
const RECORD_CAPACITY_AUDIT_THROTTLE_MS = 10 * 60 * 1000;
const HOT_PATH_HEALTH_OK_THROTTLE_MS = 60 * 60 * 1000;
const POLICY_SETTING_CACHE_MS = 30_000;
const PING_TASK_CACHE_MS = 120_000;
const RECORD_CAPACITY_SNAPSHOT_KEY = 'record:capacity:snapshot';
const AGENT_POLICY_SETTING_KEYS = [
  'live_poll_active_interval_sec',
  'live_poll_idle_interval_sec',
  'live_poll_active_max_duration_sec',
  'ping_record_persist_interval_sec',
];
const RECORD_PERSISTENCE_SETTING_KEYS = [
  'record_enabled',
  'record_persist_interval_sec',
  'ping_record_persist_interval_sec',
  'ping_record_preserve_time',
  'record_high_watermark_rows',
];
const HTTP_CLIENT_MIN_TTL_MS = 30_000;
const HTTP_LIVE_STATE_PREFIX = 'http-live:';
const HTTP_CLIENT_MAX_TTL_MS = 24 * 60 * 60 * 1000;
const HTTP_CLIENT_REPORT_MAX_BODY_BYTES = 512 * 1024;
const HTTP_CLIENT_META_MAX_BODY_BYTES = 16 * 1024;
// 同一节点在 5 秒窗口内重复上报完全相同的快照时不重复写盘。
// 内容一旦变化（CPU、流量、网络元数据、控制字段）仍立即落盘，
// 避免节流牺牲故障恢复能力。
// 只有易变指标（CPU、内存、流量计数等）变化时，快照最多按这个间隔补写；
// 名称、隐藏状态、IP/地区/系统信息等结构字段变化仍会立即写入。
// HTTP 节点的在线判断依赖落盘的 expiresAt，所以窗口保持较短；
// WebSocket 节点的在线状态来自连接本身，落盘内容只是重启后的「最后状态」，窗口可以更长。
const CLIENT_SNAPSHOT_MIN_WRITE_MS = 5_000;
const CLIENT_SNAPSHOT_WS_MIN_WRITE_MS = 30_000;
const CLIENT_SNAPSHOT_VOLATILE_KEYS = [
  'timestamp', 'cpu', 'gpu', 'gpus', 'ram', 'swap', 'load', 'load5', 'load15', 'temp',
  'disk', 'net_in', 'net_out', 'net_total_up', 'net_total_down',
  'process_count', 'connections', 'connections_udp', 'uptime',
] as const;
// 连续离线次数只用于告警去重，超过上限后继续累加没有意义。
const MAX_OFFLINE_STREAK = 100;
// 单节点写库失败后的指数退避，避免数据库故障时每个上报都重试。
const RECORD_PERSIST_BACKOFF_BASE_MS = 5_000;
const RECORD_PERSIST_BACKOFF_MAX_MS = 5 * 60_000;
const HTTP_ADMIN_CLIENTS_SNAPSHOT_MAX_BODY_BYTES = 256 * 1024;
const AGENT_WS_MAX_MESSAGE_BYTES = 512 * 1024;
// Cloudflare permits 16,384 rows; leave room for structured-clone overhead.
const AGENT_ATTACHMENT_BUDGET_BYTES = 12 * 1024;
const AGENT_REPORT_MAX_BATCH = 300;
const VIEWER_MIN_TTL_MS = 60_000;
const VIEWER_MAX_TTL_MS = 60 * 60 * 1000;
const VIEWER_DEFAULT_TTL_MS = 120 * 1000;
// 私有查看者的管理员会话校验最多每 5 秒做一次；管理员帧可能很密集，
// 每帧都查一次会话会把 DO 的写入/查询额度耗在校验上。
const PRIVATE_VIEWER_VALIDATE_INTERVAL_MS = 5_000;
// Visible clients renew every 30s; this is inactivity, not maximum connection age.
const VIEWER_LEASE_TIMEOUT_MS = 90_000;
// Drop bursts before authorization, attachment writes and alarm scheduling.
const VIEWER_RENEW_MIN_INTERVAL_MS = 10_000;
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

const VIEWER_MAX_TOTAL_SESSIONS = 128;
const VIEWER_ADMIN_RESERVED_SESSIONS = 8;
const VIEWER_MAX_SESSIONS_PER_IP = 8;
const PING_RESULT_STORAGE_PREFIX = 'ping-result:';
// ACK 在落库之前发出后，数据库故障期间 Agent 不会重发。失败批次暂存在 DO
// storage 里，由 alarm 按指数退避重放；上限同时约束次数和样本量。
const PING_RETRY_PREFIX = 'ping-retry:';
const PING_RETRY_MAX_ATTEMPTS = 5;
const PING_RETRY_BASE_DELAY_MS = 15_000;
const PING_RETRY_MAX_DELAY_MS = 5 * 60_000;
const PING_RETRY_MAX_RESULTS = 500;
// Ping 快照不做「值没变就不落库」的压缩：保留期内按落库间隔全量保存，
// 详情页与 Monitor 按 hours/points 和保留期选择 raw/rollup 网格（见 history-bucket.ts），
// 首页探测点的最新 24 格（utils/home-ping.ts）按落库间隔读取。
const ADMIN_CLIENTS_SNAPSHOT_KEY = 'admin-clients:snapshot';
// monitor 主题契约的 /api/ws：按 active 上报间隔合并各节点的最新值。
// 使用 DO 自己的推帧时钟，不要求不同网络上的 Agent 同时到达。
// 推帧/保活状态只留内存：逐帧写 storage 会把每帧变成 1~3 次计费写操作。
const MONITOR_WS_HEARTBEAT_MS = 15_000;
// 最后一个观看连接离开的时间。只在离开时写入，Agent 上报/DO 唤醒不会延长宽限期。
const VIEWER_LAST_LEFT_AT_KEY = 'viewer:last_left_at';
// monitor 静态投影与当日/累计流量的自刷新间隔。DO 不再依赖 Worker 推送，
// 有订阅者时按这个节奏自行从元数据/数据库派生。
const MONITOR_DATA_REFRESH_MS = 60_000;
const AGENT_AUTH_SNAPSHOT_PREFIX = 'agent-auth:';
const AGENT_AUTH_UUID_PREFIX = 'agent-auth-uuid:';
const AGENT_AUTH_EPOCH_KEY = 'agent-auth-epoch';
const GEO_REGION_CACHE_MS = 48 * 60 * 60 * 1000;
type SessionRole = 'agent' | 'viewer' | 'monitor';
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
  metadata_version?: string;
}

interface AgentPolicySettings {
  activeIntervalSec: number;
  idleIntervalSec: number;
  viewerHoldSec: number;
  pingIntervalSec: number;
}

interface AgentPolicyMessage {
  type: 'policy';
  mode: AgentPolicyMode;
  sample_interval_sec: number;
  report_interval_sec: number;
  report_now: boolean;
  viewer_count: number;
  viewer_ttl_sec: number;
  ping_interval_sec: number;
  ping_policy_version: string;
  ping_tasks: db.PingTask[];
  policy_ttl_sec: number;
  idle_policy_ttl_sec: number;
  // 只有在后台确实存有该节点的重置日时才下发；缺省时探针保留自己的
  // --traffic-reset-day / 环境变量取值，不会被一个「默认 1」悄悄改掉。
  traffic_reset_day?: number;
  timestamp: number;
}

function isObjectPayload(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringField(source: JsonObject, key: string): string {
  const value = source[key];
  return typeof value === 'string' ? value : '';
}

function isUnknownRegionValue(region: string): boolean {
  return /^(unknown|未知|n\/a|null)$/i.test(region.trim());
}

function isCountryCodeRegion(region: string): boolean {
  return /^[A-Z]{2}$/i.test(region.trim());
}

function isDetailedRegion(region: string): boolean {
  const text = region.trim();
  return text !== '' && !isUnknownRegionValue(text) && !isCountryCodeRegion(text);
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

function regionFromGeoJsBody(body: unknown): string {
  const city = geoText(body, 'city');
  const regionName = geoText(body, 'region');
  const country = geoText(body, 'country_code') || geoText(body, 'country');
  return uniqueGeoParts([city, regionName, country]).join(', ');
}

function nullableStringField(source: JsonObject, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function numberField(source: JsonObject, key: string): number {
  const value = source[key];
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function booleanField(source: JsonObject, key: string): boolean {
  const value = source[key];
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === '1';
  }
  return false;
}

function normalizeAgentAuthSnapshot(value: unknown): AgentAuthSnapshot | null {
  if (!isObjectPayload(value)) return null;
  const uuid = stringField(value, 'uuid').trim();
  const tokenHash = stringField(value, 'token_hash').trim();
  if (!uuid || !tokenHash) return null;
  const snapshot: AgentAuthSnapshot = {
    uuid,
    token: '',
    token_hash: tokenHash,
    token_last_used_at: nullableStringField(value, 'token_last_used_at'),
    token_last_used_ip: stringField(value, 'token_last_used_ip'),
    token_rotated_at: nullableStringField(value, 'token_rotated_at'),
    name: stringField(value, 'name') || uuid,
    cpu_name: stringField(value, 'cpu_name'),
    virtualization: stringField(value, 'virtualization'),
    arch: stringField(value, 'arch'),
    cpu_cores: numberField(value, 'cpu_cores'),
    os: stringField(value, 'os'),
    kernel_version: stringField(value, 'kernel_version'),
    gpu_name: stringField(value, 'gpu_name'),
    ipv4: stringField(value, 'ipv4'),
    ipv6: stringField(value, 'ipv6'),
    region: stringField(value, 'region'),
    remark: stringField(value, 'remark'),
    public_remark: stringField(value, 'public_remark'),
    mem_total: numberField(value, 'mem_total'),
    swap_total: numberField(value, 'swap_total'),
    disk_total: numberField(value, 'disk_total'),
    version: stringField(value, 'version'),
    price: numberField(value, 'price'),
    billing_cycle: numberField(value, 'billing_cycle'),
    auto_renewal: booleanField(value, 'auto_renewal'),
    currency: stringField(value, 'currency'),
    expired_at: nullableStringField(value, 'expired_at'),
    group: stringField(value, 'group'),
    tags: stringField(value, 'tags'),
    hidden: booleanField(value, 'hidden'),
    traffic_limit: numberField(value, 'traffic_limit'),
    traffic_limit_type: stringField(value, 'traffic_limit_type') || 'sum',
    traffic_reset_day: numberField(value, 'traffic_reset_day') || 1,
    created_at: stringField(value, 'created_at'),
    updated_at: stringField(value, 'updated_at'),
  };
  if (typeof value.sort_order === 'number' && Number.isFinite(value.sort_order)) {
    snapshot.sort_order = value.sort_order;
  }
  return snapshot;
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

interface PingResultState {
  lastAcceptedMs: number;
}

interface PingRetryRound {
  reportTime: number;
  results: unknown[];
}

interface PingRetrySnapshot {
  attempts: number;
  nextAttemptAt: number;
  receivedAt: number;
  rounds: PingRetryRound[];
}

interface RecordCapacitySnapshot {
  measurement: 'live-rows';
  rows: number;
  blocked: boolean;
  checkedAt: number;
  nextCheckAt: number;
  highWatermarkRows: number;
}

interface AdminClientsSnapshot {
  complete?: boolean;
  clients: JsonObject[];
  updatedAt: number;
  removed?: string[];
}

interface AgentAuthSnapshot extends JsonObject {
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
  traffic_limit: number;
  traffic_limit_type: string;
  traffic_reset_day: number;
  sort_order?: number;
  created_at: string;
  updated_at: string;
}

interface ReportNetworkMetadata {
  sourceIp?: string;
  region?: string;
}

interface SessionAttachment {
  role: SessionRole;
  clientId: string;
  clientName: string;
  hidden: boolean;
  includeHidden?: boolean;
  viewerIp?: string;
  /**
   * 客户端最近一次续租后的失活期限，不是连接最大寿命。
   */
  viewerExpiresAt?: number;
  viewerLeaseVersion?: number;
  viewerLastRenewAt?: number;
  /** 防止同一连接的 close/error 回调重复开启宽限期，也用于休眠恢复。 */
  viewerDisconnected?: boolean;
  reportRetry?: boolean;
  sourceIp?: string;
  region?: string;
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
  private clientReportWrites = new Map<string, Promise<unknown>>();
  private clientRemovalVersions = new Map<string, number>();
  private clientReportBackgroundCounts = new Map<string, number>();
  private httpClientsReady: Promise<void>;
  private recordPersistenceEnabled: boolean = true;
  private recordPersistIntervalMs: number = RECORD_PERSIST_INTERVAL_MS;
  private pingRecordPersistIntervalMs: number = PING_RECORD_PERSIST_INTERVAL_MS;
  private pingObservedMaxAgeMs: number = DEFAULT_PING_OBSERVED_MAX_AGE_MS;
  private recordPersistenceCheckedAt: number = 0;
  private recordHighWatermarkRows: number = RECORD_HIGH_WATERMARK_DEFAULT_ROWS;
  private recordCapacityRows: number = 0;
  private recordCapacityNextCheckAt: number = 0;
  private recordCapacityBlocked: boolean = false;
  private recordCapacityLastAuditAt: number = 0;
  private healthOkLastWriteAt: Map<string, number> = new Map();
  private recordLastPersistAt: Map<string, number> = new Map();
  private privateViewerValidatedAt: Map<string, number> = new Map();
  private recordWritesInFlight = new Set<string>();
  private recordPersistBackoffUntil: Map<string, number> = new Map();
  private recordPersistFailures: Map<string, number> = new Map();
  private clientSnapshotLastWriteAt: Map<string, number> = new Map();
  private clientSnapshotSignatures: Map<string, string> = new Map();
  private pingResultStateCache: Map<string, PingResultState> = new Map();
  private policySettings: AgentPolicySettings = {
    activeIntervalSec: 3,
    idleIntervalSec: 120,
    viewerHoldSec: 120,
    pingIntervalSec: 120,
  };
  private policySettingsCheckedAt: number = 0;
  private policySettingsPending: Promise<AgentPolicySettings> | null = null;
  private pingTasksCache: { value: db.PingTask[]; expiresAt: number } | null = null;
  private pingTasksPending: Promise<db.PingTask[]> | null = null;
  private pingTaskTimeouts: db.PingTaskClientTimeout[] = [];
  private adminClientsUpdatedAt: number | null = null;
  private adminClientsSnapshot: AdminClientsSnapshot | null = null;
  private adminClientMetadata = new Map<string, JsonObject>();
  // monitor 主题的静态节点投影：由本对象从 admin 元数据（缺失时回退数据库）自行
  // 派生，不再由 Worker 推送。每帧只合入实时数据；`monitorTrafficTotals` 按
  // MONITOR_DATA_REFRESH_MS 节流刷新，且只在存在 monitor 订阅者时才刷新。
  // 只保留公开节点；admin 是每个订阅连接自己的属性（见 SessionAttachment.admin）。
  private monitorStaticNodes: MonitorNodeStatic[] | null = null;
  // 管理员连接用的投影：多出 hidden 节点（public: false）。没有隐藏节点时与上面同一个数组。
  private monitorStaticNodesAdmin: MonitorNodeStatic[] | null = null;
  private monitorTrafficTotals: Record<string, db.MonitorTrafficTotals> = {};
  private monitorDataRefreshedAt = 0;
  private monitorDataPending: Promise<void> | null = null;
  private monitorRefreshBroadcastPending = false;
  private monitorFrameAt = 0;
  private monitorFramePendingAt = 0;
  private trafficResetDays = new Map<string, number>();
  private trafficResetDaysAt = 0;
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
  private pingWriteQueues = new Map<string, Promise<unknown>>();
  private pingRetryDueAt = new Map<string, number>();
  private geoRegionCache = new Map<string, { region: string; expiresAt: number }>();

  constructor(state: DurableObjectState, env: LiveDataEnv) {
    this.state = state;
    this.env = env;
    this.sessions = new Map();
    this.sessionRoles = new Map();
    this.viewerExpiresAt = new Map();
    this.clients = new Map();
    this.hydrateSessionsFromAcceptedWebSockets();
    this.httpClientsReady = this.hydrateHttpClients();
  }

  private async hydrateHttpClients(): Promise<void> {
    const lastLeftAt = await this.state.storage.get<number>(VIEWER_LAST_LEFT_AT_KEY);
    if (typeof lastLeftAt === 'number' && Number.isFinite(lastLeftAt) && lastLeftAt > 0) {
      this.lastViewerLeftAt = lastLeftAt;
    }
    await this.readAdminClientsSnapshot();
    const now = Date.now();
    const stored = await this.state.storage.list<ClientState>({ prefix: HTTP_LIVE_STATE_PREFIX });
    const obsolete: string[] = [];
    for (const [key, client] of stored) {
      if (
        !client || typeof client.uuid !== 'string' || key !== `${HTTP_LIVE_STATE_PREFIX}${client.uuid}` ||
        !Number.isFinite(client.lastReportTime) || !isObjectPayload(client.lastReport) ||
        (client.transport !== 'ws' && !Number.isFinite(client.expiresAt))
      ) {
        obsolete.push(key);
        continue;
      }
      const restored = this.controlledClientState({
        ...client,
        name: typeof client.name === 'string' ? client.name : client.uuid,
        hidden: Boolean(client.hidden),
        lastReport: compactLiveReport(client.lastReport),
      });
      if (!restored) {
        obsolete.push(key);
        continue;
      }
      this.lastKnownClients.set(client.uuid, restored);
      // A stored WebSocket report is historical state. Only an accepted socket
      // attachment can restore its online presence.
      if (client.transport !== 'ws' && client.expiresAt! > now && !this.clients.has(client.uuid)) {
        this.clients.set(client.uuid, restored);
      }
    }
    for (const [uuid, client] of this.clients) {
      let current = this.controlledClientState(client);
      if (!current) {
        this.clients.delete(uuid);
        continue;
      }
      const retained = this.lastKnownClients.get(uuid);
      if (retained && retained.lastReportTime > current.lastReportTime) {
        // A socket can remain attached while a newer HTTP fallback succeeds.
        // Its attachment proves the connection, not that its metrics are newest.
        current = { ...current, lastReport: retained.lastReport, lastReportTime: retained.lastReportTime };
      }
      this.clients.set(uuid, current);
      if (!retained || retained.lastReportTime < current.lastReportTime) {
        // Upgrade a pre-existing socket attachment to the same durable format.
        await this.persistClientSnapshot(current);
        this.lastKnownClients.set(uuid, current);
      }
    }
    for (let offset = 0; offset < obsolete.length; offset += 128) {
      await this.state.storage.delete(obsolete.slice(offset, offset + 128));
    }
    const retries = await this.state.storage.list<PingRetrySnapshot>({ prefix: PING_RETRY_PREFIX });
    for (const [key, retry] of retries) {
      const dueAt = Number(retry?.nextAttemptAt);
      const clientId = key.slice(PING_RETRY_PREFIX.length);
      if (clientId && Number.isFinite(dueAt)) this.pingRetryDueAt.set(clientId, dueAt);
    }
    if (stored.size || this.pingRetryDueAt.size || this.lastViewerLeftAt || this.viewerExpiresAt.size) {
      await this.scheduleExpiryAlarm(now);
    }
  }

  private clientSnapshotSignature(client: ClientState): string {
    const report = { ...(client.lastReport || {}) } as JsonObject;
    // 易变指标每次上报都会变，只为它们重写整份快照没有意义；
    // 其余字段（名称、隐藏状态、IP/地区/系统元数据等）参与比较，真有变化才立即补写。
    // 新增的指标字段默认算结构字段，只会多写、不会漏写。
    for (const key of CLIENT_SNAPSHOT_VOLATILE_KEYS) delete report[key];
    return JSON.stringify({
      name: client.name,
      hidden: client.hidden,
      transport: client.transport,
      lastReport: report,
    });
  }

  private async persistClientSnapshot(
    client: ClientState,
    options: { force?: boolean } = {},
  ): Promise<boolean> {
    const now = Date.now();
    const signature = this.clientSnapshotSignature(client);
    const lastWrite = this.clientSnapshotLastWriteAt.get(client.uuid);
    const minWriteMs = client.transport === 'ws' ? CLIENT_SNAPSHOT_WS_MIN_WRITE_MS : CLIENT_SNAPSHOT_MIN_WRITE_MS;
    // 内存里的 lastKnownClients 每次上报都会更新；落盘只用于 DO 被回收后的恢复。
    // DO 重新唤醒后 lastWrite 为空，所以第一份上报一定会写入。
    if (
      !options.force &&
      lastWrite !== undefined &&
      now - lastWrite < minWriteMs &&
      this.clientSnapshotSignatures.get(client.uuid) === signature
    ) {
      return false;
    }
    await this.state.storage.put(`${HTTP_LIVE_STATE_PREFIX}${client.uuid}`, {
      ...client,
      lastReport: compactLiveReport(client.lastReport),
    });
    this.clientSnapshotLastWriteAt.set(client.uuid, now);
    this.clientSnapshotSignatures.set(client.uuid, signature);
    return true;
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
    if (value.role !== 'agent' && value.role !== 'viewer' && value.role !== 'monitor') return null;
    if (typeof value.clientId !== 'string' || value.clientId.trim() === '') return null;
    return {
      role: value.role,
      clientId: value.clientId,
      clientName: typeof value.clientName === 'string' && value.clientName.trim() !== ''
        ? value.clientName
        : value.clientId,
      hidden: Boolean(value.hidden),
      includeHidden: Boolean(value.includeHidden),
      viewerIp: typeof value.viewerIp === 'string' && value.viewerIp.trim() !== ''
        ? value.viewerIp
        : undefined,
      viewerExpiresAt: typeof value.viewerExpiresAt === 'number' && Number.isFinite(value.viewerExpiresAt)
        ? value.viewerExpiresAt
        : undefined,
      viewerLeaseVersion: value.viewerLeaseVersion === 1 ? 1 : undefined,
      viewerLastRenewAt: typeof value.viewerLastRenewAt === 'number' && Number.isFinite(value.viewerLastRenewAt)
        ? value.viewerLastRenewAt
        : undefined,
      viewerDisconnected: value.viewerDisconnected === true,
      reportRetry: value.reportRetry === true,
      sourceIp: typeof value.sourceIp === 'string' && value.sourceIp.trim() !== ''
        ? value.sourceIp.trim()
        : undefined,
      region: typeof value.region === 'string' && value.region.trim() !== ''
        ? value.region.trim()
        : undefined,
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
    if (
      (attachment.role === 'viewer' || attachment.role === 'monitor') &&
      (attachment.viewerLeaseVersion !== 1 || !attachment.viewerExpiresAt || !Number.isFinite(attachment.viewerExpiresAt))
    ) {
      // During rollout, do not shorten an already-established legacy socket.
      // A visible new client renews it before the preserved deadline; a newly
      // accepted socket without a deadline gets the normal inactivity lease.
      session = {
        ...attachment,
        viewerLeaseVersion: 1,
        viewerExpiresAt: attachment.viewerExpiresAt && Number.isFinite(attachment.viewerExpiresAt)
          ? attachment.viewerExpiresAt
          : Date.now() + VIEWER_LEASE_TIMEOUT_MS,
      };
    }
    ws.serializeAttachment(session);
    this.sessions.set(session.clientId, ws);
    this.sessionRoles.set(session.clientId, session.role);
    if ((session.role === 'viewer' || session.role === 'monitor') && session.viewerExpiresAt) {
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
        (attachment.role === 'viewer' || attachment.role === 'monitor') &&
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
          hidden: attachment.hidden,
          lastReportTime: attachment.lastReportTime,
          lastReport: attachment.lastReport,
          expiresAt: attachment.expiresAt,
          transport: 'ws',
        });
      }
    }
  }

  private sanitizeReport(report: MonitorReportPayload, network?: ReportNetworkMetadata): MonitorReportPayload {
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

    const sourceIp = typeof network?.sourceIp === 'string' ? network.sourceIp.trim() : '';
    if (isPublicIpAddress(sourceIp)) {
      if (sourceIp.includes(':')) {
        if (typeof safeReport.ipv6 !== 'string' || !isPublicIpAddress(safeReport.ipv6)) safeReport.ipv6 = sourceIp;
      } else {
        if (typeof safeReport.ipv4 !== 'string' || !isPublicIpAddress(safeReport.ipv4)) safeReport.ipv4 = sourceIp;
      }
    }

    const region = typeof network?.region === 'string' ? network.region.trim() : '';
    const reportRegion = typeof safeReport.region === 'string' ? safeReport.region.trim() : '';
    if (region && this.isUsefulRegion(region) && !this.isUsefulRegion(reportRegion)) {
      safeReport.region = region;
    }
    if (typeof safeReport.region === 'string' && !this.isUsefulRegion(safeReport.region)) {
      delete safeReport.region;
    }

    return safeReport as MonitorReportPayload;
  }

  private controlledClientState(client: ClientState): ClientState | null {
    const metadata = this.adminClientMetadata.get(client.uuid);
    if (this.adminClientsSnapshot && (this.adminClientsSnapshot.removed?.includes(client.uuid)
      || (this.adminClientsSnapshot.complete !== false && !metadata))) return null;
    return metadata ? {
      ...client,
      name: typeof metadata.name === 'string' ? metadata.name : client.name,
      hidden: booleanField(metadata, 'hidden'),
    } : client;
  }

  private projectSnapshotClient(client: ClientState, includeHidden: boolean, retained = false): LiveSnapshotClient | null {
    const current = this.controlledClientState(client);
    if (!current || (!includeHidden && current.hidden)) return null;
    return {
      ...this.projectViewerReport(current.uuid, current.lastReport, !retained && includeHidden),
      uuid: current.uuid,
      name: current.name,
      lastReportTime: current.lastReportTime,
    };
  }

  private projectViewerReport(uuid: string, report: MonitorReportPayload, includeHidden: boolean): JsonObject {
    const projected: JsonObject = { ...(includeHidden ? report : toPublicReport(report)) };
    // Agent extensions have no authority over administrative ordering.
    delete projected.sort_order;
    const order = this.adminClientMetadata.get(uuid)?.sort_order;
    if (typeof order === 'number' && Number.isFinite(order)) projected.sort_order = order;
    return projected;
  }

  private buildSnapshot(includeHidden = false): LiveSnapshot {
    const now = Date.now();
    const onlineClients = Array.from(this.clients.values())
      .filter(c => !c.expiresAt || c.expiresAt > now)
      .map(c => this.projectSnapshotClient(c, includeHidden))
      .filter((client): client is LiveSnapshotClient => client !== null);
    const liveData = onlineClients.reduce<Record<string, LiveSnapshotClient>>((acc, client) => {
      acc[client.uuid] = client;
      return acc;
    }, {});

    const onlineIds = new Set(onlineClients.map(client => client.uuid));
    const lastKnown: Record<string, LiveSnapshotClient> = {};
    for (const client of this.lastKnownClients.values()) {
      if (onlineIds.has(client.uuid)) continue;
      const projected = this.projectSnapshotClient(client, includeHidden, true);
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
    if (this.adminClientsUpdatedAt !== null) {
      snapshot.metadata_version = String(this.adminClientsUpdatedAt);
    }
    return snapshot;
  }

  private async buildSnapshotWithMetadataVersion(includeHidden = false): Promise<LiveSnapshot> {
    if (this.adminClientsUpdatedAt === null) {
      const snapshot = await this.readAdminClientsSnapshot();
      this.adminClientsUpdatedAt = snapshot?.updatedAt || 0;
    }
    return this.buildSnapshot(includeHidden);
  }

  private sendSnapshot(ws: WebSocket) {
    // 显式整帧请求必须看到最新会话状态：清掉节流记录，让本次及其后的
    // 广播都重新校验，而不是复用 5 秒内的旧结果。
    const attachment = this.getSessionAttachment(ws);
    if (attachment) this.privateViewerValidatedAt.delete(attachment.clientId);
    this.state.waitUntil(this.sendViewerMessage(ws, () => {
      const includeHidden = this.getSessionAttachment(ws)?.includeHidden === true;
      return JSON.stringify({
        type: 'snapshot',
        ...this.buildSnapshot(includeHidden),
      });
    }, true));
  }

  private async sendViewerMessage(ws: WebSocket, payload: () => string, forceValidation = false): Promise<void> {
    const attachment = this.getSessionAttachment(ws);
    if (!attachment || ws.readyState !== WebSocket.READY_STATE_OPEN) return;
    if (attachment.viewerExpiresAt && attachment.viewerExpiresAt <= Date.now()) {
      this.expireViewer(attachment.clientId, ws, Date.now());
      return;
    }
    if (this.sessions.get(attachment.clientId) !== ws) return;
    if (attachment.includeHidden && !await this.validatePrivateViewer(ws, attachment, { force: forceValidation })) return;
    try { ws.send(payload()); } catch { /* Close/error handlers clean up. */ }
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
        if (!payload || !database || !await validateAdminSession(database, payload, { fresh: true })) {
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
   * `adminClientMetadata` 存的是清洗过的 `db.Client` 行（见 writeAdminClientsSnapshot
   * 与 refreshMonitorData 的兜底），投影逻辑在 monitor/contract.ts 的
   * buildMonitorStaticNodesFromClients：toPublicClient 白名单 + hidden 过滤 + 与
   * /api/nodes 一致的排序。
   */
  private buildMonitorStaticNodes(): { visible: MonitorNodeStatic[]; admin: MonitorNodeStatic[] } {
    const admin = buildMonitorStaticNodesFromClients(this.adminClientMetadata.values(), this.monitorTrafficTotals, true);
    const visible = admin.every(node => node.public) ? admin : admin.filter(node => node.public);
    return { visible, admin };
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
        if (database && this.adminClientMetadata.size === 0) {
          const clients = await db.listClients(database);
          // 兜底行也要过 sanitizeAdminClientSnapshotItem：去掉 token / token_hash、
          // 清理内网 IP，保持「这个 map 里只有清洗过的数据」的不变量（与
          // writeAdminClientsSnapshot 写入的行同形）。
          if (clients.length > 0) {
            this.adminClientMetadata = new Map(
              clients
                .map(client => this.sanitizeAdminClientSnapshotItem(client as unknown as JsonObject))
                .filter((client): client is JsonObject => Boolean(client))
                .map(client => [String(client.uuid), client]),
            );
          }
        }
        const uuids = [...this.adminClientMetadata.keys()];
        if (database && uuids.length > 0) {
          // getTrafficTotals 自带 10s 缓存，这里再按 60s 节流，热路径上不会每帧查库。
          this.monitorTrafficTotals = await db.getTrafficTotals(database, uuids);
        }
        const projections = this.buildMonitorStaticNodes();
        this.monitorStaticNodes = projections.visible;
        this.monitorStaticNodesAdmin = projections.admin;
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
    const meta = admin ? this.monitorStaticNodesAdmin : this.monitorStaticNodes;
    if (!meta) return JSON.stringify({ admin, nodes: [] });
    const nodes = meta.map((node) => {
      // online 只看 this.clients（在线上报表）；lastKnownClients 是离线保留值，
      // 用来给离线节点提供 last_seen / 周期流量，不代表在线。
      const liveClient = this.clients.get(node.uuid);
      const retained = liveClient ?? this.lastKnownClients.get(node.uuid);
      const online = Boolean(liveClient && (!liveClient.expiresAt || liveClient.expiresAt > nowMs));
      // 管理员帧里的隐藏节点（public: false）也要带实时数据，否则会显示成离线、全零。
      const live = retained ? this.projectSnapshotClient(retained, admin && !node.public, !online) : null;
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
  private encodeMonitorFrame(frame: MonitorFrameContent, gzip: boolean): string | ArrayBuffer {
    if (!gzip) return frame.text;
    if (!frame.gzipBuffer) {
      const rows = gzipSync(strToU8(frame.text));
      frame.gzipBuffer = rows.buffer.slice(rows.byteOffset, rows.byteOffset + rows.byteLength) as ArrayBuffer;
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
      ws.send(this.encodeMonitorFrame(content, useGzip));
    } catch {
      // 坏连接由 close/error 回调清理。
    }
  }

  private broadcastMonitorFrame(force = false): void {
    // 没有 monitor 订阅者就不刷新也不出帧：totals 的数据库查询只在有观看者时发生。
    if (!this.hasOpenMonitorSubscriber()) return;
    const now = Date.now();
    const intervalMs = this.policySettings.activeIntervalSec * 1000;
    if (!force && now - this.monitorFrameAt < intervalMs) {
      // 尾帧只记在内存里：DO 休眠后最多丢一次合帧窗口，下一条上报会立即补帧。
      // 同一个窗口内多条上报只重排一次闹钟，避免每条上报都产生一次写操作。
      const pendingAt = this.monitorFrameAt + intervalMs;
      if (pendingAt > now && pendingAt !== this.monitorFramePendingAt) {
        this.monitorFramePendingAt = pendingAt;
        this.state.waitUntil(this.scheduleExpiryAlarm(now));
      }
      return;
    }
    // 投影或 totals 过期时后台刷新，补帧也遵守合帧窗口。
    const stale = now - this.monitorDataRefreshedAt >= MONITOR_DATA_REFRESH_MS;
    if (this.monitorStaticNodes === null || stale) {
      if (!this.monitorRefreshBroadcastPending) {
        this.monitorRefreshBroadcastPending = true;
        this.state.waitUntil(
          this.refreshMonitorData(now)
            .then(() => {
              this.monitorRefreshBroadcastPending = false;
              if (this.monitorStaticNodes !== null) this.broadcastMonitorFrame();
            })
            .catch(() => {
              this.monitorRefreshBroadcastPending = false;
            }),
        );
      }
      // 首次加载或元数据变更先等新投影；周期 totals 刷新不阻塞已有实时数据。
      if (this.monitorStaticNodes === null || this.monitorDataRefreshedAt === 0) return;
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
    return Boolean(client && !client.hidden && (!client.expiresAt || client.expiresAt > now));
  }

  private async resolveReportClientControl(clientId: string, name: string, hidden: boolean): Promise<{ name: string; hidden: boolean }> {
    const snapshot = await this.readAdminClientsSnapshot();
    const metadata = snapshot?.clients.find(client => client.uuid === clientId);
    if (snapshot && (snapshot.removed?.includes(clientId) || (snapshot.complete !== false && !metadata))) {
      throw new Error('Client authorization was removed');
    }
    if (metadata) {
      return {
        name: typeof metadata.name === 'string' ? metadata.name : name,
        hidden: booleanField(metadata, 'hidden'),
      };
    }
    const current = this.clients.get(clientId) || this.lastKnownClients.get(clientId);
    return current ? { name: current.name, hidden: current.hidden } : { name, hidden };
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
    hidden: boolean,
    data: unknown,
    expiresAt?: number,
    ws?: WebSocket,
    network?: ReportNetworkMetadata,
    trustedTrafficPeriodStart?: string,
    syncNetworkMetadata = true,
  ): Promise<MonitorReportPayload> {
    this.assertReportCurrent(lifecycle);
    const { clientId, receivedAt: now } = lifecycle;
    const report = this.sanitizeReport(
      normalizeMonitorReport(data),
      network || (ws ? this.getSessionAttachment(ws) || undefined : undefined),
    );
    if (typeof trustedTrafficPeriodStart === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(trustedTrafficPeriodStart)) {
      report.traffic_period_start = trustedTrafficPeriodStart;
    }
    let wroteSnapshot = false;
    let next: ClientState;
    try {
      const control = await this.resolveReportClientControl(clientId, clientName, hidden);
      this.assertReportCurrent(lifecycle);
      next = { uuid: clientId, ...control, lastReportTime: now, lastReport: report, expiresAt, transport: ws ? 'ws' : 'http' };
      let attempt = 0;
      while (true) {
        if (await this.persistClientSnapshot(next, { force: attempt > 0 })) wroteSnapshot = true;
        this.assertReportCurrent(lifecycle);
        const current = await this.resolveReportClientControl(clientId, next.name, next.hidden);
        this.assertReportCurrent(lifecycle);
        if (current.name === next.name && current.hidden === next.hidden) break;
        next = { ...next, ...current };
        attempt += 1;
      }
    } catch (error) {
      // A delete/restore may have completed while an old write was pending.
      // Retire that write before a newer report in this node's queue proceeds.
      if (wroteSnapshot) {
        const previous = this.lastKnownClients.get(clientId);
        const retained = this.isReportCurrent(lifecycle) && previous ? this.controlledClientState(previous) : null;
        if (retained) await this.persistClientSnapshot(retained, { force: true });
        else await this.state.storage.delete(`${HTTP_LIVE_STATE_PREFIX}${clientId}`);
      }
      throw error;
    }

    this.lastKnownClients.set(clientId, { ...next, lastReport: compactLiveReport(next.lastReport) });
    const online = !ws || (this.sessions.get(clientId) === ws && ws.readyState === WebSocket.READY_STATE_OPEN);
    if (online) {
      this.clients.set(clientId, next);
      if (ws) this.rememberAgentReportAttachment(ws, clientId, next.name, next.hidden, report, now, expiresAt);
      this.broadcastToViewers({
        type: 'update', client: clientId, name: next.name, data: report, timestamp: now,
      }, next.hidden ? 'admin' : 'all');
    } else {
      this.broadcastOfflineClient(next, Date.now());
    }
    if (syncNetworkMetadata) this.runBackground('do_live_network_metadata', this.syncNetworkMetadataFromReport(clientId, next.name, next.hidden, report, now, normalizeMonitorReport(data)));
    return report;
  }

  private async syncNetworkMetadataFromReport(
    clientId: string,
    _clientName: string,
    _hidden: boolean,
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
    const patch: JsonObject = {};
    if (typeof report.ipv4 === 'string' && isPublicIpAddress(report.ipv4)) patch.ipv4 = report.ipv4.trim();
    if (typeof report.ipv6 === 'string' && isPublicIpAddress(report.ipv6)) patch.ipv6 = report.ipv6.trim();
    if (typeof report.region === 'string' && this.isUsefulRegion(report.region)) patch.region = report.region.trim();
    if (!isDetailedRegion(String(patch.region || ''))) {
      const inferredRegion = await this.inferRegionFromPublicIp(String(patch.ipv4 || patch.ipv6 || ''));
      if (inferredRegion && (!patch.region || isDetailedRegion(inferredRegion))) patch.region = inferredRegion;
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
      const client = await this.upsertAdminClientSnapshot({ uuid: clientId, ...patch }, true);
      if (!isCurrent()) return;
      await this.patchAgentAuthMetadata(clientId, patch);
      if (!isCurrent()) return;
      this.networkMetadataSignatures.set(clientId, { signature, syncedAt: now });
      if (client) this.broadcastMetadataChanged({ clients: { upsert: [client] } });
      // Only Agent-reported addresses trigger notifications; inferred transport
      // addresses may alternate between IPv4 and IPv6 on dual-stack nodes.
      await notifyReportedIpChange(database, clientId, _clientName, previousClient, reported).catch(error =>
        bestEffortRecordHealthEvent(database, 'do_live_network_metadata', 'error', errorDetail(error)));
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

    const nextReport: MonitorReportPayload = { ...current.lastReport };
    let changed = false;
    const ipv4 = typeof patch.ipv4 === 'string' && isPublicIpAddress(patch.ipv4) ? patch.ipv4.trim() : '';
    if (ipv4 && nextReport.ipv4 !== ipv4) {
      nextReport.ipv4 = ipv4;
      changed = true;
    }
    const ipv6 = typeof patch.ipv6 === 'string' && isPublicIpAddress(patch.ipv6) ? patch.ipv6.trim() : '';
    if (ipv6 && nextReport.ipv6 !== ipv6) {
      nextReport.ipv6 = ipv6;
      changed = true;
    }
    const region = typeof patch.region === 'string' && this.isUsefulRegion(patch.region) ? patch.region.trim() : '';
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
      this.rememberAgentReportAttachment(session, clientId, current.name, current.hidden, nextReport, current.lastReportTime, current.expiresAt);
    }
    if (this.isVisibleClient(next, now) || next.hidden) {
      this.broadcastToViewers({
        type: 'update',
        client: clientId,
        name: current.name,
        data: nextReport,
        timestamp: now,
      }, next.hidden ? 'admin' : 'all');
    }
  }

  private async inferRegionFromPublicIp(ip: string): Promise<string> {
    const publicIp = ip.trim();
    if (!isPublicIpAddress(publicIp)) return '';
    const now = Date.now();
    const cached = this.geoRegionCache.get(publicIp);
    if (cached && cached.expiresAt > now) return cached.region;

    const response = await fetch(`https://get.geojs.io/v1/ip/geo/${encodeURIComponent(publicIp)}.json`, {
      signal: AbortSignal.timeout(1500),
    }).catch(() => null);
    if (!response?.ok) return '';
    const body = await response.json().catch(() => null);
    const region = regionFromGeoJsBody(body);
    if (!this.isUsefulRegion(region)) return '';
    this.geoRegionCache.set(publicIp, { region, expiresAt: now + GEO_REGION_CACHE_MS });
    return region;
  }

  private rememberAgentReportAttachment(
    ws: WebSocket,
    clientId: string,
    clientName: string,
    hidden: boolean,
    report: MonitorReportPayload,
    now: number,
    expiresAt?: number,
  ): void {
    const previous = this.getSessionAttachment(ws);
    const attachment: SessionAttachment = {
      role: 'agent',
      clientId,
      clientName: clientName.slice(0, 256),
      hidden,
      ...(previous?.reportRetry ? { reportRetry: true } : {}),
      ...(previous?.sourceIp ? { sourceIp: previous.sourceIp } : {}),
      ...(previous?.region ? { region: previous.region } : {}),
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
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || !Number.isInteger(parsed)) return fallback;
    return Math.min(Math.max(parsed, min), max);
  }

  private async getAgentPolicySettings(now: number, forceRefresh = false): Promise<AgentPolicySettings> {
    const database = this.getQueryDatabase();
    if (!database) return this.policySettings;
    if (!forceRefresh && now - this.policySettingsCheckedAt < POLICY_SETTING_CACHE_MS) {
      return this.policySettings;
    }
    if (!forceRefresh && this.policySettingsPending) return this.policySettingsPending;

    const pending = (async () => {
      const settings = buildAdminSettings(await db.getSettingsByKeys(database, AGENT_POLICY_SETTING_KEYS));
      const previousIntervalSec = this.policySettings.activeIntervalSec;
      this.policySettings = {
        activeIntervalSec: this.boundIntegerSetting(settings.live_poll_active_interval_sec, 3, 2, 300),
        idleIntervalSec: this.boundIntegerSetting(settings.live_poll_idle_interval_sec, 120, 60, 3600),
        viewerHoldSec: this.boundIntegerSetting(settings.live_poll_active_max_duration_sec, 120, 60, 3600),
        pingIntervalSec: this.boundIntegerSetting(settings.ping_record_persist_interval_sec, 120, 60, 3600),
      };
      this.policySettingsCheckedAt = now;
      if (previousIntervalSec !== this.policySettings.activeIntervalSec && this.hasOpenMonitorSubscriber()) {
        // 尾帧与保活都只存在内存里，改间隔只需重排下一次闹钟。
        if (this.monitorFramePendingAt) {
          this.monitorFramePendingAt = this.monitorFrameAt + this.policySettings.activeIntervalSec * 1000;
        }
        this.state.waitUntil(this.scheduleExpiryAlarm(Date.now()));
      }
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

    const pending = Promise.all([
      db.listPingTasks(database),
      typeof db.listPingTaskClientTimeouts === 'function' ? db.listPingTaskClientTimeouts(database) : [],
    ]).then(([tasks, timeouts]) => {
      this.pingTaskTimeouts = timeouts;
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

  private pingTasksForClient(tasks: db.PingTask[], clientId?: string): db.PingTask[] {
    if (!clientId) return [];
    return agentPingTasksForClient(tasks, this.pingTaskTimeouts, clientId, this.policySettings.pingIntervalSec);
  }

  private invalidatePingTasksCache(): void {
    this.pingTasksCache = null;
    this.pingTasksPending = null;
  }

  private activeViewerCount(now = Date.now()): number {
    let count = 0;
    for (const [id, role] of this.sessionRoles) {
      // Monitor-compatible pages also represent active human viewers. They use
      // their own full-snapshot protocol, but must still activate fast Agent
      // sampling just like the built-in viewer sockets.
      if (role !== 'viewer' && role !== 'monitor') continue;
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
  // 这里约每 2 分钟（与 ping record 同节奏）把样本交给数据库，由它换算增量、累加到 Agent 本地日期的日桶，
  // 并返回当前计费周期 [重置日, 今天] 的合计；用这个合计覆盖 report 的 net_total_up/down，
  // 下游（实时推送、records 落库、公开接口）看到的就是合成好的月度流量。
  //   * 两次落库之间，合计 = 数据库上次返回的合计 + 本份样本相对上次落库样本的增量（只在内存里估算，规则与 SQL 一致），
  //     所以月度总量随每份 report 刷新；写库节奏不变；
  //   * 落库失败只丢这一次样本（读数是累计的，下一次差值会把空档补上），report 本身照常接收；
  //   * 不带 traffic_sample 的 report（旧版 Agent）原样放行，其 net_total_* 本来就是 Agent 自己算的。
  // 同时处理旧版 Agent 的一次性本地历史导入（traffic_import），成功后返回 imported=true，随 ack 回给 Agent。
  private async applyTraffic(
    clientId: string,
    reports: JsonObject[],
    nowMs: number,
  ): Promise<{ reports: JsonObject[]; imported: boolean; periodStart: string | null }> {
    if (!reports.some(report => 'traffic_sample' in report || 'traffic_import' in report)) {
      // Legacy values are not synthesized from our cached totals. Do not attach
      // their period, or accept an Agent-supplied label for these values.
      const safeReports = reports.map((report) => {
        const { traffic_period_start: _untrustedPeriodStart, ...rest } = report;
        return rest;
      });
      return { reports: safeReports, imported: false, periodStart: null };
    }
    const database = this.getQueryDatabase();
    let imported = false;
    const legacy = parseTrafficImport(reports);
    if (database && legacy) {
      try {
        await db.importTrafficHistory(database, clientId, legacy.days, legacy.baseline);
        imported = true;
        // 导入改变了历史：丢掉旧合计，让紧接着的第一个样本立刻重新取一次。
        this.trafficTotals.delete(clientId);
      } catch (error) {
        this.noteTrafficError(database, clientId, 'import', error);
      }
    }

    const samples = database ? collectTrafficSamples(reports, report => this.reportTimestamp(report, nowMs)) : [];
    let state = this.trafficTotals.get(clientId);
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
      const due = selectDueSamples(samples, current.lastAppliedTs, TRAFFIC_APPLY_MIN_GAP_MS);
      // 重置日被修改 / 跨过周期边界：即使没有到期的样本也要立刻刷新合计（空样本只读不写）。
      const periodChanged = current.periodStart !== periodStart;
      if (!current.inFlight && (due.length > 0 || periodChanged)) {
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
          .catch(error => this.noteTrafficError(database, clientId, 'apply', error))
          .finally(() => { current.inFlight = false; });
        // 还没有可用合计（首次 / 周期变了）时等结果，让这份 report 就带上正确的数字；否则放到后台，不拖慢上报。
        if (periodChanged) await task;
        else this.runBackground('do_record_persistence', task);
      }
    }

    const totals = this.trafficTotals.get(clientId);
    const prepared = reports.map(report => {
      const {
        traffic_sample: sample,
        traffic_import: _legacy,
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
    return { reports: prepared, imported, periodStart: typeof finalPeriod === 'string' ? finalPeriod : null };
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

  private noteTrafficError(database: db.QueryDatabase, clientId: string, phase: 'import' | 'apply', error: unknown): void {
    const key = `${clientId}:${phase}`;
    const now = Date.now();
    if (now - (this.trafficErrorAt.get(key) ?? 0) < 10 * 60_000) return;
    this.trafficErrorAt.set(key, now);
    this.runBackground('do_record_persistence', bestEffortRecordHealthEvent(
      database,
      'do_record_persistence',
      'error',
      `traffic ${phase} failed for ${clientId}: ${errorDetail(error)}`,
      { auditAction: 'traffic_error' },
    ));
  }

  // 节点的流量重置日来自后台快照。返回 undefined 表示「后台没有这个节点的记录」，
  // 此时不下发该字段，让探针保留安装时的取值。
  private async trafficResetDayFor(clientId?: string): Promise<number | undefined> {
    if (!clientId) return undefined;
    const snapshotAt = this.adminClientsUpdatedAt || 0;
    if (this.trafficResetDaysAt === 0 || snapshotAt > this.trafficResetDaysAt) {
      const snapshot = await this.readAdminClientsSnapshot();
      const next = new Map<string, number>();
      for (const client of snapshot?.clients || []) {
        const uuid = String(client.uuid || '');
        const day = Number(client.traffic_reset_day);
        if (uuid && Number.isFinite(day) && day >= 1 && day <= 31) next.set(uuid, Math.trunc(day));
      }
      this.trafficResetDays = next;
      this.trafficResetDaysAt = Math.max(snapshotAt, Date.now());
    }
    return this.trafficResetDays.get(clientId);
  }

  private async buildAgentPolicy(
    now: number,
    reportNow: boolean,
    forceRefreshSettings = false,
    clientId?: string,
  ): Promise<AgentPolicyMessage> {
    const settings = await this.getAgentPolicySettings(now, forceRefreshSettings);
    const pingTasks = this.pingTasksForClient(await this.getPingTasks(now), clientId);
    const version = await pingPolicyVersion(pingTasks, settings.pingIntervalSec);
    const trafficResetDay = await this.trafficResetDayFor(clientId);
    // 外部查询可能跨过宽限期终点；下发时按当前观看状态决定模式。
    now = Date.now();
    const viewerCount = this.activeViewerCount();
    const mode: AgentPolicyMode = viewerCount > 0 || now < this.viewerHoldDeadline() ? 'active' : 'idle';
    return {
      type: 'policy',
      mode,
      sample_interval_sec: mode === 'active' ? settings.activeIntervalSec : settings.idleIntervalSec,
      report_interval_sec: mode === 'active' ? settings.activeIntervalSec : settings.idleIntervalSec,
      report_now: mode === 'active' && reportNow,
      viewer_count: viewerCount,
      // 兼容 Agent 的原有字段名；语义为无人观看后的保持时长。
      viewer_ttl_sec: settings.viewerHoldSec,
      ping_interval_sec: settings.pingIntervalSec,
      ping_policy_version: version,
      ping_tasks: pingTasks,
      policy_ttl_sec: mode === 'active' ? 30 : 120,
      idle_policy_ttl_sec: 120,
      traffic_reset_day: trafficResetDay,
      timestamp: now,
    };
  }

  private sendAgentPolicy(session: WebSocket, policy: AgentPolicyMessage): void {
    if (session.readyState !== WebSocket.READY_STATE_OPEN) return;
    try {
      session.send(JSON.stringify(policy));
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
    this.sendAgentPolicy(session, policy);
  }

  private async broadcastAgentPolicy(
    now: number,
    reportNow = false,
    forceRefreshSettings = false,
  ): Promise<void> {
    for (const [id, session] of this.sessions) {
      if (this.sessionRoles.get(id) !== 'agent') continue;
      this.sendAgentPolicy(session, await this.buildAgentPolicy(now, reportNow, forceRefreshSettings, id));
    }
  }

  private async removeExpiredClients(now: number) {
    for (const [uuid, client] of this.clients) {
      if (!client.expiresAt || client.expiresAt > now) continue;

      this.clients.delete(uuid);
      this.broadcastOfflineClient(client, now);
    }

  }

  private broadcastOfflineClient(client: ClientState, now: number): void {
    const current = this.controlledClientState(client);
    if (!current) return;
    this.broadcastToViewers({
      type: 'remove', client: current.uuid, reason: 'offline', timestamp: now,
      last_known: this.projectSnapshotClient(current, true, true),
    }, current.hidden ? 'admin' : 'all');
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
      for (const dueAt of this.pingRetryDueAt.values()) expiries.push(dueAt);
      const holdUntil = this.viewerHoldDeadline();
      if (this.activeViewerCount(now) === 0 && holdUntil > now) expiries.push(holdUntil);
      const nextExpiry = expiries.sort((a, b) => a - b)[0];

      if (nextExpiry === undefined) {
        await this.state.storage.deleteAlarm();
        return;
      }

      const minimumDelay = nextExpiry === this.monitorFramePendingAt ? 1 : 1000;
      await this.state.storage.setAlarm(Math.max(nextExpiry, now + minimumDelay));
    } catch {
      // Alarm scheduling is best effort; snapshots still filter expired HTTP clients.
    }
  }

  private broadcastToViewers(message: JsonObject, audience: 'all' | 'public' | 'admin' = 'all') {
    // monitor 主题的 /api/ws 也靠这些实时事件驱动；帧是全量快照，节流在内部。
    this.broadcastMonitorFrame();
    let publicPayload = '';
    let adminPayload = '';
    for (const [id, session] of this.sessions) {
      if (this.sessionRoles.get(id) !== 'viewer' || session.readyState !== WebSocket.READY_STATE_OPEN) {
        continue;
      }
      const includeHidden = this.getSessionAttachment(session)?.includeHidden === true;
      if (audience === 'admin' && !includeHidden) continue;
      if (audience === 'public' && includeHidden) continue;
      this.state.waitUntil(this.sendViewerMessage(session, () => {
        if (includeHidden) {
          adminPayload ||= JSON.stringify(message.type === 'update' && isObjectPayload(message.data)
            ? { ...message, data: this.projectViewerReport(String(message.client), message.data as MonitorReportPayload, true) }
            : message);
          return adminPayload;
        } else {
          publicPayload ||= JSON.stringify(message.type === 'update' && isObjectPayload(message.data)
            ? { ...message, data: this.projectViewerReport(String(message.client), message.data as MonitorReportPayload, false) }
            : message);
          return publicPayload;
        }
      }));
    }
  }

  private broadcastMetadataChanged(detail: JsonObject = {}, audience: 'all' | 'public' | 'admin' = 'all') {
    // 节点增删/改名后静态投影要重建：标记过期，广播时的刷新会重建并补帧。
    this.invalidateMonitorData();
    const timestamp = Date.now();
    for (const target of ['public', 'admin'] as const) {
      if (audience !== 'all' && audience !== target) continue;
      let projected = detail;
      if (isObjectPayload(detail.clients)) {
        const patch = detail.clients;
        const upserts = Array.isArray(patch.upsert) ? patch.upsert.filter(isObjectPayload) : [];
        const remove = new Set(Array.isArray(patch.remove)
          ? patch.remove.filter((uuid): uuid is string => typeof uuid === 'string')
          : []);
        if (target === 'public') {
          for (const client of upserts) {
            if (client.hidden && typeof client.uuid === 'string') remove.add(client.uuid);
          }
        }
        projected = {
          ...detail,
          clients: {
            ...(Array.isArray(patch.upsert) ? {
              upsert: upserts.filter(client => target === 'admin' || !client.hidden)
                .map(client => projectClientMetadata(client, target === 'admin')),
            } : {}),
            ...(remove.size ? { remove: [...remove] } : {}),
          },
        };
      }
      this.broadcastToViewers({ type: 'metadata_changed', ...projected, timestamp }, target);
    }
  }

  private countViewers(viewerIp?: string): { total: number; sameIp: number } {
    let total = 0;
    let sameIp = 0;
    const now = Date.now();
    for (const ws of this.sessions.values()) {
      const attachment = this.getSessionAttachment(ws);
      if (!attachment || (attachment.role !== 'viewer' && attachment.role !== 'monitor')) continue;
      if (ws.readyState !== WebSocket.READY_STATE_OPEN) continue;
      if (attachment.viewerExpiresAt && attachment.viewerExpiresAt <= now) continue;
      total += 1;
      if (viewerIp && normalizeViewerIp(attachment.viewerIp) === viewerIp) {
        sameIp += 1;
      }
    }
    return { total, sameIp };
  }

  private enforceViewerConnectionLimit(viewerIp?: string, admin = false): Response | null {
    this.removeExpiredViewers(Date.now());
    let counts = this.countViewers(viewerIp);
    if (viewerIp && counts.sameIp >= VIEWER_MAX_SESSIONS_PER_IP) {
      return Response.json({ error: 'Too many live viewers from this IP' }, {
        status: 429, headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' },
      });
    }
    const maximum = admin ? VIEWER_MAX_TOTAL_SESSIONS : VIEWER_MAX_TOTAL_SESSIONS - VIEWER_ADMIN_RESERVED_SESSIONS;
    if (counts.total >= maximum) {
      const now = Date.now();
      const idle = [...this.sessions.entries()].filter(([, ws]) => {
        const attachment = this.getSessionAttachment(ws);
        return attachment && (attachment.role === 'viewer' || attachment.role === 'monitor') &&
          !attachment.admin && !attachment.includeHidden && attachment.viewerExpiresAt &&
          attachment.viewerExpiresAt <= now + VIEWER_LEASE_TIMEOUT_MS / 2;
      }).sort((a, b) => (this.getSessionAttachment(a[1])?.viewerExpiresAt || 0) - (this.getSessionAttachment(b[1])?.viewerExpiresAt || 0));
      if (idle[0]) this.expireViewer(idle[0][0], idle[0][1], now);
      counts = this.countViewers(viewerIp);
    }
    if (counts.total >= maximum) {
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
      this.broadcastOfflineClient(existing, Date.now());
    }
    return true;
  }

  private async upsertAgentAuthSnapshot(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const client = normalizeAgentAuthSnapshot(parsed.body.client || parsed.body);
    if (!client) {
      return Response.json({ error: 'Invalid agent auth snapshot' }, { status: 400 });
    }
    const previousHash = await this.state.storage.get<string>(`${AGENT_AUTH_UUID_PREFIX}${client.uuid}`);
    if (previousHash && previousHash !== client.token_hash) {
      await this.state.storage.delete(`${AGENT_AUTH_SNAPSHOT_PREFIX}${previousHash}`);
    }
    await this.state.storage.put({
      [`${AGENT_AUTH_SNAPSHOT_PREFIX}${client.token_hash}`]: client,
      [`${AGENT_AUTH_UUID_PREFIX}${client.uuid}`]: client.token_hash,
    });
    await this.bumpAgentAuthEpoch();
    return Response.json({ success: true });
  }

  private async lookupAgentAuthSnapshot(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const tokenHash = stringField(parsed.body, 'token_hash').trim();
    if (!tokenHash) return Response.json({ error: 'Invalid token hash' }, { status: 400 });
    const client = await this.state.storage.get<AgentAuthSnapshot>(`${AGENT_AUTH_SNAPSHOT_PREFIX}${tokenHash}`);
    const currentHash = client
      ? await this.state.storage.get<string>(`${AGENT_AUTH_UUID_PREFIX}${client.uuid}`)
      : undefined;
    if (client && currentHash !== tokenHash) {
      await this.state.storage.delete(`${AGENT_AUTH_SNAPSHOT_PREFIX}${tokenHash}`);
    }
    return client && currentHash === tokenHash
      ? Response.json({ client })
      : Response.json({ error: 'Snapshot missing' }, { status: 404 });
  }

  private async removeAgentAuthByUuid(uuid: string): Promise<void> {
    const tokenHash = await this.state.storage.get<string>(`${AGENT_AUTH_UUID_PREFIX}${uuid}`);
    if (tokenHash) await this.state.storage.delete(`${AGENT_AUTH_SNAPSHOT_PREFIX}${tokenHash}`);
    await this.state.storage.delete(`${AGENT_AUTH_UUID_PREFIX}${uuid}`);
    // 即使 DO 里没有快照（旧部署或同步失败），其他 isolate 的本地缓存也可能缓存过
    // 这条 DB 记录；删除节点时同样要推进 epoch 才能让它们丢弃。
    await this.bumpAgentAuthEpoch();
  }

  // Worker isolate 的本地鉴权缓存靠这个版本号感知其他 isolate 的轮换/删除。
  private async readAgentAuthEpoch(): Promise<number> {
    return (await this.state.storage.get<number>(AGENT_AUTH_EPOCH_KEY)) || 0;
  }

  private async bumpAgentAuthEpoch(): Promise<void> {
    await this.state.storage.put(AGENT_AUTH_EPOCH_KEY, await this.readAgentAuthEpoch() + 1);
  }

  private async patchAgentAuthMetadata(uuid: string, patch: JsonObject): Promise<void> {
    const hash = await this.state.storage.get<string>(`${AGENT_AUTH_UUID_PREFIX}${uuid}`);
    if (!hash) return;
    const key = `${AGENT_AUTH_SNAPSHOT_PREFIX}${hash}`;
    const client = await this.state.storage.get<AgentAuthSnapshot>(key);
    if (client) await this.state.storage.put(key, { ...client, ...projectAgentClientMetadata(patch) });
  }

  private async removeAgentAuthSnapshot(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const uuid = stringField(parsed.body, 'uuid').trim();
    const tokenHash = stringField(parsed.body, 'token_hash').trim();
    if (tokenHash) await this.state.storage.delete(`${AGENT_AUTH_SNAPSHOT_PREFIX}${tokenHash}`);
    if (uuid) {
      await this.removeAgentAuthByUuid(uuid);
    } else if (tokenHash) {
      await this.bumpAgentAuthEpoch();
    }
    return Response.json({ success: true });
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
      const client = await this.upsertAdminClientSnapshot({ uuid, ...patch }, true);
      await this.patchAgentAuthMetadata(uuid, patch);
      if (client) this.broadcastMetadataChanged({ clients: { upsert: [client] } });
      return Response.json({ success: true });
    }
    const previous = this.clients.get(uuid) || this.lastKnownClients.get(uuid);
    const client = isObjectPayload(meta.client)
      ? meta.client
      : { uuid, name: typeof meta.name === 'string' ? meta.name : previous?.name || uuid, hidden: booleanField(meta, 'hidden') };
    // The durable control row owns name/visibility for both live and retained
    // reports, so rewriting a possibly newer metric snapshot is unnecessary.
    await this.upsertAdminClientSnapshot(client);
    const cached = this.clients.get(uuid);
    const current = cached && (!cached.expiresAt || cached.expiresAt > Date.now()) ? cached : undefined;
    if (cached && !current) this.clients.delete(uuid);
    const retained = cached || this.lastKnownClients.get(uuid);
    const next = retained ? this.controlledClientState(retained) : null;
    if (next) {
      this.lastKnownClients.set(uuid, { ...next, lastReport: compactLiveReport(next.lastReport) });
      if (current) this.clients.set(uuid, next);
      const session = this.sessions.get(uuid);
      if (current && session?.readyState === WebSocket.READY_STATE_OPEN) {
        this.rememberAgentReportAttachment(
          session,
          uuid,
          next.name,
          next.hidden,
          next.lastReport,
          next.lastReportTime,
          next.expiresAt,
        );
      }

      if (next.hidden) {
        this.broadcastToViewers({
          type: 'remove',
          client: uuid,
          timestamp: Date.now(),
        }, 'public');
        if (current) {
          this.broadcastToViewers({
            type: 'update',
            client: uuid,
            name: next.name,
            data: next.lastReport,
            timestamp: next.lastReportTime,
          }, 'admin');
        } else {
          this.broadcastOfflineClient(next, Date.now());
        }
      } else if (current) {
        this.broadcastToViewers({
          type: 'update',
          client: uuid,
          name: next.name,
          data: next.lastReport,
          timestamp: next.lastReportTime,
        }, 'all');
      } else {
        this.broadcastOfflineClient(next, Date.now());
      }
    }
    this.broadcastMetadataChanged({
      clients: { upsert: [{ ...client, hidden: booleanField(meta, 'hidden') }] },
    });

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
    await this.state.storage.delete(`${HTTP_LIVE_STATE_PREFIX}${meta.uuid}`);
    await this.removeAgentAuthByUuid(String(meta.uuid));
    if (!keepMetadata) {
      this.basicInfoSignatures.delete(meta.uuid);
      this.networkMetadataSignatures.delete(meta.uuid);
      this.trafficTotals.delete(meta.uuid);
      this.trafficResetDays.delete(meta.uuid);
      this.trafficErrorAt.delete(meta.uuid);
      this.pingRetryDueAt.delete(meta.uuid);
      delete this.monitorTrafficTotals[meta.uuid];
      this.recordLastPersistAt.delete(meta.uuid);
      this.recordPersistBackoffUntil.delete(meta.uuid);
      this.recordPersistFailures.delete(meta.uuid);
      this.clientSnapshotLastWriteAt.delete(meta.uuid);
      this.clientSnapshotSignatures.delete(meta.uuid);
      const pingPrefix = `${PING_RESULT_STORAGE_PREFIX}${meta.uuid}:`;
      for (const key of this.pingResultStateCache.keys()) {
        if (key.startsWith(pingPrefix)) this.pingResultStateCache.delete(key);
      }
      const pingState = await this.state.storage.list({ prefix: pingPrefix });
      const keys = [`record:persist:${meta.uuid}`, `offline:streak:${meta.uuid}`, `${PING_RETRY_PREFIX}${meta.uuid}`, ...pingState.keys()];
      for (let offset = 0; offset < keys.length; offset += 128) {
        await this.state.storage.delete(keys.slice(offset, offset + 128));
      }
      await this.removeAdminClientSnapshot(String(meta.uuid));
    }
    if (existing) {
      this.broadcastToViewers({
        type: 'remove',
        client: meta.uuid,
        timestamp: Date.now(),
      }, existing.hidden ? 'admin' : 'all');
    }
    if (!keepMetadata) {
      this.broadcastMetadataChanged({ clients: { remove: [String(meta.uuid)] } });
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

  private async readAdminClientsSnapshot(): Promise<AdminClientsSnapshot | null> {
    const snapshot = await this.state.storage.get<AdminClientsSnapshot>(ADMIN_CLIENTS_SNAPSHOT_KEY);
    if (!snapshot || !Array.isArray(snapshot.clients)) {
      this.adminClientsUpdatedAt = 0;
      this.adminClientsSnapshot = null;
      this.adminClientMetadata.clear();
      return null;
    }
    const normalized = {
      clients: snapshot.clients.filter(isObjectPayload),
      complete: snapshot.complete !== false,
      updatedAt: Number(snapshot.updatedAt || 0),
      removed: Array.isArray(snapshot.removed)
        ? snapshot.removed.filter((uuid): uuid is string => typeof uuid === 'string' && uuid.trim() !== '')
        : [],
    };
    this.rememberAdminClientsSnapshot(normalized);
    return normalized;
  }

  private rememberAdminClientsSnapshot(snapshot: AdminClientsSnapshot): void {
    this.adminClientsSnapshot = snapshot;
    this.adminClientsUpdatedAt = snapshot.updatedAt;
    this.adminClientMetadata = new Map(snapshot.clients.map(client => [String(client.uuid), client]));
  }

  private async storeAdminClientsSnapshot(snapshot: AdminClientsSnapshot): Promise<void> {
    await this.state.storage.put(ADMIN_CLIENTS_SNAPSHOT_KEY, snapshot);
    this.rememberAdminClientsSnapshot(snapshot);
    // 元数据是 monitor 静态投影的来源，写入后让下一帧重建。
    this.invalidateMonitorData();
  }

  private async writeAdminClientsSnapshot(request: Request): Promise<Response> {
    const parsed = await parseJsonRequestWithLimit(request, HTTP_ADMIN_CLIENTS_SNAPSHOT_MAX_BODY_BYTES);
    if ('response' in parsed) return parsed.response;
    const clients = Array.isArray(parsed.body.clients)
      ? parsed.body.clients.filter(isObjectPayload).map(client => this.sanitizeAdminClientSnapshotItem(client)).filter((client): client is JsonObject => Boolean(client))
      : [];
    const previous = await this.readAdminClientsSnapshot();
    const reorder = parsed.body.mode === 'reorder';
    // A cache read cannot replace changes that committed after its read began.
    // Unversioned writes only seed an object that has no management snapshot.
    if (!reorder && (previous || Object.hasOwn(parsed.body, 'expected_version')) &&
      parsed.body.expected_version !== (previous?.updatedAt ?? null)) {
      return Response.json({ error: 'Client metadata changed while the database was being read' }, { status: 409 });
    }
    const confirmed = new Set(!reorder && Array.isArray(parsed.body.confirmed_removed)
      ? parsed.body.confirmed_removed.filter((uuid): uuid is string => typeof uuid === 'string') : []);
    const removed = (previous?.removed || []).filter(uuid => !confirmed.has(uuid));
    const removedSet = new Set(previous?.removed || []);
    let nextClients = clients.filter(client => !removedSet.has(String(client.uuid)));
    if (reorder && previous) {
      const orders = new Map(clients.map(client => [String(client.uuid), client.sort_order]));
      nextClients = previous.clients.map(client => {
        const order = orders.get(String(client.uuid));
        return typeof order === 'number' && Number.isSafeInteger(order) && order > 0
          ? { ...client, sort_order: order } : client;
      });
    }
    const updatedAt = Math.max(Date.now(), (previous?.updatedAt || 0) + 1);
    await this.storeAdminClientsSnapshot({
      clients: nextClients, updatedAt, removed, complete: reorder && previous ? previous.complete !== false : true,
    });
    return Response.json({ success: true, count: nextClients.length });
  }

  private async upsertAdminClientSnapshot(client: JsonObject, fromAgent = false): Promise<JsonObject | null> {
    const safe = this.sanitizeAdminClientSnapshotItem(client);
    if (!safe) return null;
    const snapshot = await this.readAdminClientsSnapshot();
    if (!snapshot) {
      if (!fromAgent) {
        const updatedAt = Math.max(Date.now(), (this.adminClientsUpdatedAt || 0) + 1);
        await this.storeAdminClientsSnapshot({
          clients: [safe], updatedAt, removed: [], complete: false,
        });
        return safe;
      }
      // No management snapshot yet: only a currently live node can supply the
      // visibility/name. Captured values from before external I/O may be stale.
      const current = this.clients.get(String(safe.uuid));
      return fromAgent && current ? { ...safe, name: current.name, hidden: current.hidden } : null;
    }
    const clients = snapshot.clients;
    const byUuid = new Map(clients.map(item => [String(item.uuid || ''), item]));
    const previous = byUuid.get(String(safe.uuid));
    // An Agent can update technical fields, but cannot recreate deleted metadata
    // or clear a tombstone after an administrator removed the node during I/O.
    if (fromAgent && (!previous || snapshot.removed?.includes(String(safe.uuid)))) return null;
    const merged = { ...(previous || {}), ...safe };
    byUuid.set(String(safe.uuid), merged);
    const updatedAt = Math.max(Date.now(), (snapshot.updatedAt || 0) + 1);
    await this.storeAdminClientsSnapshot({
      clients: [...byUuid.values()],
      updatedAt,
      removed: (snapshot?.removed || []).filter(item => item !== safe.uuid),
      complete: snapshot.complete !== false,
    });
    return merged;
  }

  private async removeAdminClientSnapshot(uuid: string): Promise<void> {
    const snapshot = await this.readAdminClientsSnapshot();
    const updatedAt = Math.max(Date.now(), (snapshot?.updatedAt || 0) + 1);
    await this.storeAdminClientsSnapshot({
      clients: (snapshot?.clients || []).filter(client => client.uuid !== uuid),
      updatedAt,
      removed: [uuid, ...(snapshot?.removed || []).filter(item => item !== uuid)].slice(0, 200),
      complete: snapshot ? snapshot.complete !== false : false,
    });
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
      const network: ReportNetworkMetadata = {
        sourceIp: stringField(payload, 'source_ip'),
        region: stringField(payload, 'region'),
      };
      const now = lifecycle.receivedAt;
      const ttlMs = this.boundedHttpTtlMs(payload.ttl_ms);
      const control = await this.resolveReportClientControl(clientId,
        typeof payload.name === 'string' && payload.name.trim() !== '' ? payload.name.trim() : clientId,
        booleanField(payload, 'hidden'));
      this.assertReportCurrent(lifecycle);
      const clientName = control.name;
      const hidden = control.hidden;
      const traffic = await this.applyTraffic(clientId, reports, now);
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
          lifecycle, clientName, hidden, finalReport.report, now + ttlMs, undefined, network,
          traffic.periodStart ?? undefined, payload.metadata_external !== true,
        );
        reportsToPersist.push({ report, reportTime: finalReport.reportTime });
      }

      await this.scheduleExpiryAlarm(now);
      this.assertReportCurrent(lifecycle);
      const basicInfoReport = this.latestBasicInfoReport(reports);
      if (basicInfoReport && payload.metadata_external !== true) {
        this.runReportBackground(clientId, () => this.syncBasicInfoFromReport(clientId, clientName, hidden, basicInfoReport, lifecycle));
      }
      this.runReportBackground(clientId, () => this.persistPingResultsFromReports(clientId, pingRounds, now, lifecycle));
      this.runBackground('do_record_persistence', this.persistReportsSequential(clientId, reportsToPersist));

      return Response.json({
        success: true,
        persisted: false,
        queued: true,
        ...(traffic.imported ? { traffic_imported: true } : {}),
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

  private async syncBasicInfoFromReport(clientId: string, _clientName: string, _hidden: boolean, report: JsonObject, lifecycle?: ReportLifecycle): Promise<void> {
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
        const clientPatch = await this.upsertAdminClientSnapshot({ uuid: clientId, ...patch }, true);
        await this.patchAgentAuthMetadata(clientId, patch);
        this.basicInfoSignatures.set(clientId, signature);
        if (clientPatch) this.broadcastMetadataChanged({ clients: { upsert: [clientPatch] } });
        await notifyReportedIpChange(database, clientId, _clientName, previousClient, basicInfo).catch(error =>
          bestEffortRecordHealthEvent(database, 'do_basic_info_sync', 'error', errorDetail(error)));
      });
    } catch (error) {
      console.error('[live-data] basic info sync failed:', clientId, errorDetail(error));
      // No successful signature was committed: the unacknowledged report retries.
      const database = this.getQueryDatabase();
      if (database) {
        await bestEffortRecordHealthEvent(database, 'do_basic_info_sync', 'error',
          `basic info persist failed for ${clientId}: ${errorDetail(error)}`, { auditAction: 'do_basic_info_sync_error' });
      }
      throw error;
    }
  }

  private async persistPingResultsFromReports(
    clientId: string,
    reports: Array<{ report: JsonObject; reportTime: number }>,
    nowMs: number,
    lifecycle?: ReportLifecycle,
  ): Promise<void> {
    if (!reports.some(({ report }) => this.pingResultsFromReport(report).length > 0)) return;
    await this.runPingWrite(clientId, async () => {
      try {
        await this.persistQueuedPingRounds(clientId, reports, nowMs, lifecycle);
      } catch (error) {
        // The Agent already received its ACK and will not resend this batch.
        // Keep it in storage so a transient database failure does not punch a
        // hole in Ping history. New batches still persist immediately; replay
        // writes directly by (client, time), so it stays idempotent even after
        // newer observations advance the interval state.
        if (!lifecycle || this.isReportCurrent(lifecycle)) {
          await this.enqueuePingRetry(clientId, reports, nowMs);
        }
        throw error;
      }
    });
  }

  private pingRetryDelayMs(attempts: number): number {
    return Math.min(PING_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempts), PING_RETRY_MAX_DELAY_MS);
  }

  /** Merge a failed batch into the bounded, storage-backed retry queue. */
  private async enqueuePingRetry(
    clientId: string,
    reports: Array<{ report: JsonObject; reportTime: number }>,
    nowMs: number,
  ): Promise<void> {
    const key = `${PING_RETRY_PREFIX}${clientId}`;
    const previous = await this.state.storage.get<PingRetrySnapshot>(key);
    const attempts = Number(previous?.attempts) || 0;
    if (attempts >= PING_RETRY_MAX_ATTEMPTS) {
      await this.state.storage.delete(key);
      this.pingRetryDueAt.delete(clientId);
      return;
    }
    const rounds: PingRetryRound[] = Array.isArray(previous?.rounds) ? [...previous.rounds] : [];
    for (const { report, reportTime } of reports) {
      const results = this.pingResultsFromReport(report)
        .filter(isObjectPayload)
        .map(result => ({
          task_id: result.task_id,
          value: result.value,
          ...(result.timestamp === undefined ? {} : { timestamp: result.timestamp }),
        }));
      if (results.length) rounds.push({ reportTime, results });
    }
    if (rounds.length === 0) return;
    let totalResults = rounds.reduce((total, round) => total + round.results.length, 0);
    while (rounds.length > 1 && totalResults > PING_RETRY_MAX_RESULTS) {
      totalResults -= rounds[0].results.length;
      rounds.shift();
    }
    const nextAttemptAt = Date.now() + this.pingRetryDelayMs(attempts);
    await this.state.storage.put(key, {
      attempts,
      nextAttemptAt,
      receivedAt: Math.max(Number(previous?.receivedAt) || 0, nowMs),
      rounds,
    } satisfies PingRetrySnapshot);
    this.pingRetryDueAt.set(clientId, nextAttemptAt);
    await this.scheduleExpiryAlarm(nowMs);
  }

  private async retryPingPersistence(nowMs: number): Promise<void> {
    if (this.pingRetryDueAt.size === 0) return;
    for (const [clientId, dueAt] of [...this.pingRetryDueAt]) {
      if (dueAt > nowMs) continue;
      try {
        await this.retryPingPersistenceForClient(clientId, nowMs);
      } catch (error) {
        console.warn('[live-data] Ping retry drain failed:', clientId, errorDetail(error));
      }
    }
  }

  private async retryPingPersistenceForClient(clientId: string, nowMs: number): Promise<void> {
    await this.runPingWrite(clientId, async () => {
      const key = `${PING_RETRY_PREFIX}${clientId}`;
      const snapshot = await this.state.storage.get<PingRetrySnapshot>(key);
      if (!snapshot || !Array.isArray(snapshot.rounds) || snapshot.rounds.length === 0) {
        await this.state.storage.delete(key);
        this.pingRetryDueAt.delete(clientId);
        return;
      }
      try {
        // Reuse the original receive time so legacy results without an Agent
        // timestamp keep the same interval baseline as the first attempt.
        await this.replayQueuedPingRounds(clientId, snapshot.rounds, Number(snapshot.receivedAt) || nowMs, nowMs);
        await this.state.storage.delete(key);
        this.pingRetryDueAt.delete(clientId);
      } catch (error) {
        const attempts = (Number(snapshot.attempts) || 0) + 1;
        if (attempts >= PING_RETRY_MAX_ATTEMPTS) {
          console.error('[live-data] Ping persistence retries exhausted:', clientId, errorDetail(error));
          await this.state.storage.delete(key);
          this.pingRetryDueAt.delete(clientId);
          return;
        }
        const nextAttemptAt = Date.now() + this.pingRetryDelayMs(attempts);
        await this.state.storage.put(key, { ...snapshot, attempts, nextAttemptAt } satisfies PingRetrySnapshot);
        this.pingRetryDueAt.set(clientId, nextAttemptAt);
        await this.scheduleExpiryAlarm(nowMs);
      }
    });
  }

  /**
   * Replay a failed batch by writing the collected rounds directly. Newer live
   * writes may already have advanced the interval state, so the normal filter
   * would drop these older samples; the (client, time) snapshot upsert keeps a
   * replay idempotent even if some rounds were already committed.
   */
  private async replayQueuedPingRounds(
    clientId: string,
    rounds: PingRetryRound[],
    receivedAt: number,
    nowMs: number,
  ): Promise<void> {
    const database = this.getQueryDatabase();
    if (!database) throw new Error('database unavailable');
    if (!(await this.isRecordPersistenceEnabled(nowMs))) return;
    if (!(await this.canPersistWithinCapacity(nowMs))) return;

    const tasks = await this.getPingTasks(nowMs);
    const grouped = new Map<number, Map<number, PingPersistenceResult>>();
    const acceptedForState: PingPersistenceResult[] = [];
    for (const round of rounds) {
      const validated = validatePingResults({ results: round.results }, tasks, clientId);
      if (!validated.ok) continue;
      const normalized = this.normalizePingObservedAt(validated.results, round.reportTime);
      for (const result of normalized) {
        const roundTime = result.observedAtMs ?? round.reportTime;
        let byTask = grouped.get(roundTime);
        if (!byTask) {
          byTask = new Map();
          grouped.set(roundTime, byTask);
        }
        byTask.set(result.taskId, result);
        acceptedForState.push(result);
      }
    }
    if (acceptedForState.length === 0) return;
    for (const [roundTime, byTask] of grouped) {
      await db.insertPingSnapshot(database, clientId, new Date(roundTime).toISOString(), [...byTask.values()]);
    }
    await this.markPingResultsPersisted(clientId, acceptedForState, receivedAt);
  }

  // HTTP 请求处理（用于 Agent 上报数据）
  async fetch(request: Request): Promise<Response> {
    await this.httpClientsReady;
    const url = new URL(request.url);

    if (request.method === 'POST' && url.pathname === '/client-meta') {
      return this.updateClientMeta(request);
    }

    if (request.method === 'POST' && url.pathname === '/client-remove') {
      return this.removeClient(request);
    }

    if (request.method === 'POST' && url.pathname === '/agent-auth') {
      return this.upsertAgentAuthSnapshot(request);
    }

    if (request.method === 'POST' && url.pathname === '/agent-auth/lookup') {
      return this.lookupAgentAuthSnapshot(request);
    }

    if (request.method === 'GET' && url.pathname === '/agent-auth/epoch') {
      return Response.json({ epoch: await this.readAgentAuthEpoch() });
    }

    if (request.method === 'POST' && url.pathname === '/agent-auth/remove') {
      return this.removeAgentAuthSnapshot(request);
    }

    if (request.method === 'POST' && url.pathname === '/offline-evaluate') {
      return this.evaluateOfflineLiveness(request);
    }

    if (request.method === 'GET' && url.pathname === '/admin-clients-snapshot') {
      const snapshot = await this.readAdminClientsSnapshot();
      return snapshot
        ? Response.json(snapshot)
        : Response.json({ error: 'Snapshot missing' }, { status: 404 });
    }

    if (request.method === 'PUT' && url.pathname === '/admin-clients-snapshot') {
      return this.writeAdminClientsSnapshot(request);
    }

    if (request.method === 'POST' && url.pathname === '/client-report') {
      return this.updateHttpClientReport(request);
    }

    if (request.method === 'POST' && url.pathname === '/policy-refresh') {
      // 即使当前没有 WS Agent，也要加载设置并更新宽限期 alarm，供 HTTP Agent 使用。
      await this.getAgentPolicySettings(Date.now(), true);
      await this.broadcastAgentPolicy(Date.now(), false);
      await this.scheduleExpiryAlarm(Date.now());
      return Response.json({ success: true });
    }

    if (request.method === 'POST' && url.pathname === '/record-settings-refresh') {
      await this.isRecordPersistenceEnabled(Date.now(), true);
      this.invalidateRecordCapacityMemorySnapshot();
      return Response.json({ success: true });
    }

    if (request.method === 'POST' && url.pathname === '/ping-tasks-refresh') {
      this.invalidatePingTasksCache();
      await this.broadcastAgentPolicy(Date.now(), false, true);
      return Response.json({ success: true });
    }

    if (request.method === 'POST' && url.pathname === '/metadata-refresh') {
      const parsed = await parseJsonRequestWithLimit(request, HTTP_CLIENT_META_MAX_BODY_BYTES);
      if ('response' in parsed) return parsed.response;
      // audience 只用于投递范围，不进广播载荷
      const { audience, ...detail } = parsed.body as JsonObject & { audience?: unknown };
      const target = audience === 'public' || audience === 'admin' ? audience : 'all';
      if (isObjectPayload(detail.clients)) {
        const snapshot = await this.readAdminClientsSnapshot();
        if (snapshot) {
          const current = new Map(snapshot.clients.map(client => [String(client.uuid), client]));
          const removed = new Set(snapshot.removed || []);
          const patch = detail.clients;
          detail.clients = {
            ...(Array.isArray(patch.upsert) ? { upsert: patch.upsert.filter(isObjectPayload)
              .map(client => removed.has(String(client.uuid)) ? undefined : current.get(String(client.uuid)))
              .filter((client): client is JsonObject => Boolean(client)) } : {}),
            ...(Array.isArray(patch.remove) ? { remove: patch.remove.filter((uuid): uuid is string =>
              typeof uuid === 'string' && (!current.has(uuid) || removed.has(uuid))) } : {}),
          };
        }
      }
      this.broadcastMetadataChanged(detail, target);
      return Response.json({ success: true });
    }

    if (request.method === 'GET' && url.pathname === '/policy') {
      return Response.json(await this.buildAgentPolicy(Date.now(), false));
    }

    // WebSocket 升级
    if (request.headers.get('Upgrade') === 'websocket') {
      const clientId = url.searchParams.get('id') || crypto.randomUUID();
      const clientName = url.searchParams.get('name') || clientId;
      const hidden = url.searchParams.get('hidden') === '1' || url.searchParams.get('hidden') === 'true';
      const roleParam = url.searchParams.get('role');
      const role: SessionRole = roleParam === 'agent'
        ? 'agent'
        : roleParam === 'monitor' ? 'monitor' : 'viewer';
      const viewerIp = normalizeViewerIp(url.searchParams.get('viewer_ip') || undefined);
      const privateViewer = role === 'monitor' ? url.searchParams.get('admin') === '1'
        : role === 'viewer' && ['1', 'true'].includes(url.searchParams.get('include_hidden') || '');
      const sourceIp = url.searchParams.get('source_ip') || undefined;
      const region = url.searchParams.get('region') || undefined;
      const now = Date.now();
      const activeViewersBefore = this.activeViewerCount();

      if (role === 'viewer' || role === 'monitor') {
        const limitResponse = this.enforceViewerConnectionLimit(viewerIp, privateViewer);
        if (limitResponse) return limitResponse;
        await this.getAgentPolicySettings(now);
        if (role === 'monitor') {
          await this.readyMonitorData();
          if (this.monitorStaticNodes === null) {
            return Response.json({ error: 'Monitor data is temporarily unavailable' }, {
              status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': '5' },
            });
          }
        }
        // A settings read can yield to another upgrade; recheck immediately
        // before registering, with no await between admission and registration.
        const afterSettings = this.enforceViewerConnectionLimit(viewerIp, privateViewer);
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
        hidden,
        ...(role === 'agent' && request.headers.get('X-CF-Monitor-Report-Retry') === '1' ? { reportRetry: true } : {}),
        ...((role === 'viewer' || role === 'monitor') && viewerIp ? { viewerIp } : {}),
        ...(role === 'viewer' && (url.searchParams.get('include_hidden') === '1' || url.searchParams.get('include_hidden') === 'true') ? { includeHidden: true } : {}),
        ...(role === 'agent' && sourceIp && isPublicIpAddress(sourceIp) ? { sourceIp } : {}),
        ...(role === 'agent' && region && this.isUsefulRegion(region) ? { region } : {}),
        ...(role === 'monitor' && url.searchParams.get('gzip') === '1' ? { gzip: true } : {}),
        ...(role === 'monitor' && url.searchParams.get('admin') === '1' ? { admin: true } : {}),
        ...((role === 'monitor' && url.searchParams.get('admin') === '1'
          || role === 'viewer' && (url.searchParams.get('include_hidden') === '1' || url.searchParams.get('include_hidden') === 'true'))
          ? { adminToken: request.headers.get('X-CF-Monitor-Admin-Token') || '' } : {}),
      };
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      this.registerSession(server, attachment);
      this.state.acceptWebSocket(server);

      if (role === 'viewer') {
        this.sendSnapshot(server);
        this.runBackground('do_viewer_expiry', this.scheduleExpiryAlarm(now));
        if (activeViewersBefore === 0) {
          this.runBackground('do_agent_policy', this.broadcastAgentPolicy(now, true));
        }
      } else if (role === 'monitor') {
        // 数据已在配额准入前准备好，首帧无需再次读库。
        this.state.waitUntil(this.sendMonitorFrame(server));
        this.state.waitUntil(this.scheduleExpiryAlarm(now));
        if (activeViewersBefore === 0) {
          this.runBackground('do_agent_policy', this.broadcastAgentPolicy(now, true));
        }
      } else {
        this.runBackground('do_agent_policy', this.sendCurrentPolicyToAgent(server, now, false, false, clientId));
      }

      const requestedProtocols = (request.headers.get('Sec-WebSocket-Protocol') || '')
        .split(',')
        .map(protocol => protocol.trim());
      const headers = requestedProtocols.includes(LIVE_VIEWER_WS_PROTOCOL)
        ? { 'Sec-WebSocket-Protocol': LIVE_VIEWER_WS_PROTOCOL }
        : undefined;
      return new Response(null, { status: 101, webSocket: client, headers });
    }

    // HTTP GET - 获取缓存的实时数据
    if (request.method === 'GET') {
      const includeHidden = url.searchParams.get('include_hidden') === '1' || url.searchParams.get('include_hidden') === 'true';
      return new Response(JSON.stringify(await this.buildSnapshotWithMetadataVersion(includeHidden)), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('Not Found', { status: 404 });
  }

  private async handleMessage(clientId: string, clientName: string, hidden: boolean, data: Record<string, unknown>, ws: WebSocket) {
    if (data?.type !== 'report' && data?.type !== 'reports') {
      throw new Error('Unsupported Agent message type');
    }
    return this.runClientReport(clientId, async lifecycle => {
      const now = lifecycle.receivedAt;
      const control = await this.resolveReportClientControl(clientId, clientName, hidden);
      this.assertReportCurrent(lifecycle);
      clientName = control.name;
      hidden = control.hidden;
      const received = data?.type === 'reports' && Array.isArray(data.reports)
        ? data.reports.slice(0, AGENT_REPORT_MAX_BATCH).filter(isObjectPayload)
        : [unwrapMonitorReportEnvelope(data)];
      const traffic = await this.applyTraffic(clientId, received, now);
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
          lifecycle, clientName, hidden, finalReport.report, undefined, ws, undefined,
          traffic.periodStart ?? undefined,
        );
        reportsToPersist.push({ report, reportTime: finalReport.reportTime });
      }

      const basicInfoReport = this.latestBasicInfoReport(reports);
      if (basicInfoReport) await this.syncBasicInfoFromReport(clientId, clientName, hidden, basicInfoReport, lifecycle);
      this.assertReportCurrent(lifecycle);
      if (this.sessions.get(clientId) === ws && ws.readyState === WebSocket.READY_STATE_OPEN) {
        try {
          ws.send(JSON.stringify({
            type: 'ack',
            timestamp: now,
            ...(traffic.imported ? { traffic_imported: true } : {}),
          }));
        } catch (error) {
          console.warn('[live-data] report ACK send failed:', clientId, errorDetail(error));
        }
      }
      this.runBackground('do_agent_policy', this.sendCurrentPolicyToAgent(ws, now, false, false, clientId));
      this.runReportBackground(clientId, () => this.persistPingResultsFromReports(clientId, pingRounds, now, lifecycle));
      this.runBackground('do_record_persistence', this.persistReportsSequential(clientId, reportsToPersist));
    });
  }

  async webSocketMessage(ws: WebSocket, message: ArrayBuffer | string): Promise<void> {
    await this.httpClientsReady;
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
      if ((attachment.includeHidden || attachment.admin) && !await this.validatePrivateViewer(ws, attachment)) return;
      // Re-read after asynchronous authorization so a closed connection cannot revive.
      const current = this.getSessionAttachment(ws);
      if (!current || current.viewerDisconnected || this.sessions.get(current.clientId) !== ws ||
        ws.readyState !== WebSocket.READY_STATE_OPEN) return;
      if (current.viewerExpiresAt && current.viewerExpiresAt <= Date.now()) {
        this.expireViewer(current.clientId, ws, Date.now());
        await this.scheduleExpiryAlarm(Date.now());
        await this.broadcastAgentPolicy(Date.now(), false);
        return;
      }
      const expiresAt = Date.now() + VIEWER_LEASE_TIMEOUT_MS;
      ws.serializeAttachment({ ...current, viewerLeaseVersion: 1, viewerExpiresAt: expiresAt });
      this.viewerExpiresAt.set(current.clientId, expiresAt);
      await this.scheduleExpiryAlarm(Date.now());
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
      try { ws.send(JSON.stringify({ type: 'error', code: 'REPORT_REJECTED', retryable: false, error: 'Invalid or unsupported Agent report' })); } catch { /* Best effort. */ }
      return;
    }
    try {
      await this.handleMessage(attachment.clientId, attachment.clientName, attachment.hidden, data as Record<string, unknown>, ws);
    } catch (error) {
      console.error('[live-data] WebSocket report failed:', attachment.clientId, errorDetail(error));
      if (ws.readyState === WebSocket.READY_STATE_OPEN) {
        try {
          ws.send(JSON.stringify({ type: 'error', code: 'REPORT_TEMPORARY_FAILURE', retryable: true, retry_after_ms: 1000,
            error: 'Report temporarily unavailable; retry the unacknowledged batch' }));
          // Older Agents ignore unknown error codes; 1013 uses their existing
          // reconnect backoff and retained unacknowledged batch instead of stalling.
          if (!attachment.reportRetry) ws.close(1013, 'Report temporarily unavailable');
        } catch { /* Best effort. */ }
      }
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    await this.httpClientsReady;
    const attachment = this.getSessionAttachment(ws);
    if (attachment) {
      if (!await this.cleanupSession(ws, attachment)) return;
      if ((attachment.role === 'viewer' || attachment.role === 'monitor')
        && this.activeViewerCount() === 0) {
        await this.scheduleExpiryAlarm(Date.now());
        await this.broadcastAgentPolicy(Date.now(), false);
      } else if (attachment.role === 'monitor') {
        await this.scheduleExpiryAlarm(Date.now());
      }
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    await this.webSocketClose(ws);
  }

  async alarm(): Promise<void> {
    await this.httpClientsReady;
    if (this.hasOpenMonitorSubscriber()) await this.getAgentPolicySettings(Date.now());
    const now = Date.now();
    await this.retryPingPersistence(now);
    await this.removeExpiredClients(now);
    this.removeExpiredViewers(now);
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

  /**
   * 离线判活。
   *
   * 为什么不能沿用 `max(records.time)`：那是被落库节流过滤后的历史数据，
   * 每客户端每 120 秒最多写一行，且重连补发的那条通常会被节流吃掉，
   * 于是「最后一条记录的时间」会比「最后一次上报」落后 100~330 秒，
   * 撞上宽限期就产生误报。而 `this.clients` 里的 `lastReportTime`
   * **每条上报都会刷新**，且随 WebSocket attachment 一起持久化，休眠重建不丢。
   *
   * 连续确认：单次判定可能因为 DO 刚重启、attachment 尚未恢复而偏悲观，
   * 因此这里维护每客户端的连续离线次数，由调用方决定达到几次才真正告警。
   * 只要有一次判定在线，计数立即清零。
   */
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

  private async isPersistDue(clientId: string, now: number): Promise<boolean> {
    const storageKey = `record:persist:${clientId}`;
    let lastPersist = this.recordLastPersistAt.get(clientId);
    if (lastPersist === undefined) {
      lastPersist = Number(await this.state.storage.get<number>(storageKey) || 0);
      this.recordLastPersistAt.set(clientId, lastPersist);
    }
    // 用带提前量的判定：上报间隔与落库间隔相等时，抖动导致的「早到几毫秒」
    // 不应跳过本轮落库，否则 last_time 会拉开到两倍间隔并误报离线。
    return isRecordPersistDue(now - lastPersist, this.recordPersistIntervalMs);
  }

  private async markPersistSuccess(clientId: string, now: number): Promise<void> {
    const storageKey = `record:persist:${clientId}`;
    await this.state.storage.put(storageKey, now);
    this.recordLastPersistAt.set(clientId, now);
  }

  private async persistReportsSequential(
    clientId: string,
    reports: Array<{ report: JsonObject; reportTime: number }>,
  ): Promise<void> {
    for (const item of reports) {
      await this.persistReport(clientId, item.report, item.reportTime);
    }
  }

  private async isRecordPersistenceEnabled(now: number, forceRefresh = false): Promise<boolean> {
    const database = this.getQueryDatabase();
    if (!database) return false;
    if (!forceRefresh && now - this.recordPersistenceCheckedAt < RECORD_SETTING_CACHE_MS) {
      return this.recordPersistenceEnabled;
    }

    try {
      const settings = buildAdminSettings(await db.getSettingsByKeys(database, RECORD_PERSISTENCE_SETTING_KEYS));
      this.recordPersistenceEnabled = normalizeRecordPersistenceEnabled(settings);
      const intervalSec = Number(settings.record_persist_interval_sec);
      const boundedIntervalSec = Number.isFinite(intervalSec)
        ? Math.min(Math.max(Math.floor(intervalSec), 3), 3600)
        : RECORD_PERSIST_INTERVAL_MS / 1000;
      this.recordPersistIntervalMs = Math.min(
        Math.max(boundedIntervalSec * 1000, MIN_RECORD_PERSIST_INTERVAL_MS),
        MAX_RECORD_PERSIST_INTERVAL_MS,
      );
      const pingIntervalSec = Number(settings.ping_record_persist_interval_sec);
      const boundedPingIntervalSec = Number.isFinite(pingIntervalSec)
        ? Math.min(Math.max(Math.floor(pingIntervalSec), 60), 3600)
        : PING_RECORD_PERSIST_INTERVAL_MS / 1000;
      this.pingRecordPersistIntervalMs = Math.min(
        Math.max(boundedPingIntervalSec * 1000, MIN_PING_RECORD_PERSIST_INTERVAL_MS),
        MAX_PING_RECORD_PERSIST_INTERVAL_MS,
      );
      const pingRetentionHours = Number(settings.ping_record_preserve_time);
      const boundedPingRetentionHours = Number.isFinite(pingRetentionHours)
        ? Math.min(Math.max(Math.floor(pingRetentionHours), RAW_RETENTION_MIN_HOURS), PING_RAW_RETENTION_MAX_HOURS)
        : PING_RAW_RETENTION_DEFAULT_HOURS;
      this.pingObservedMaxAgeMs = (boundedPingRetentionHours - 24) * 60 * 60 * 1000;
      const highWatermarkRows = Number(settings.record_high_watermark_rows);
      this.recordHighWatermarkRows = Number.isFinite(highWatermarkRows)
        ? Math.min(
          Math.max(Math.floor(highWatermarkRows), RECORD_HIGH_WATERMARK_MIN_ROWS),
          RECORD_HIGH_WATERMARK_MAX_ROWS,
        )
        : RECORD_HIGH_WATERMARK_DEFAULT_ROWS;
      this.recordPersistenceCheckedAt = now;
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

  private capacityCheckDelayMs(): number {
    if (this.recordCapacityBlocked) return RECORD_CAPACITY_CACHE_CRITICAL_MS;
    if (this.recordHighWatermarkRows <= 0) return RECORD_CAPACITY_CACHE_NEAR_MS;
    const ratio = this.recordCapacityRows / this.recordHighWatermarkRows;
    if (ratio >= 0.95) return RECORD_CAPACITY_CACHE_CRITICAL_MS;
    if (ratio >= 0.8) return RECORD_CAPACITY_CACHE_NEAR_MS;
    return RECORD_CAPACITY_CACHE_FAR_MS;
  }

  private applyRecordCapacitySnapshot(snapshot: RecordCapacitySnapshot): void {
    this.recordCapacityRows = snapshot.rows;
    this.recordCapacityBlocked = snapshot.blocked;
    this.recordCapacityNextCheckAt = snapshot.nextCheckAt;
  }

  private normalizeRecordCapacitySnapshot(raw: unknown): RecordCapacitySnapshot | null {
    if (!raw || typeof raw !== 'object') return null;
    const value = raw as Partial<RecordCapacitySnapshot>;
    const rows = Number(value.rows);
    const checkedAt = Number(value.checkedAt);
    const nextCheckAt = Number(value.nextCheckAt);
    const highWatermarkRows = Number(value.highWatermarkRows);
    if (
      value.measurement !== 'live-rows' ||
      !Number.isFinite(rows) ||
      rows < 0 ||
      !Number.isFinite(highWatermarkRows) ||
      highWatermarkRows < RECORD_HIGH_WATERMARK_MIN_ROWS ||
      highWatermarkRows > RECORD_HIGH_WATERMARK_MAX_ROWS ||
      !Number.isFinite(checkedAt) ||
      checkedAt <= 0 ||
      !Number.isFinite(nextCheckAt) ||
      nextCheckAt <= checkedAt
    ) {
      return null;
    }
    return {
      measurement: 'live-rows',
      rows,
      blocked: Boolean(value.blocked),
      checkedAt,
      nextCheckAt,
      highWatermarkRows,
    };
  }

  private isReusableRecordCapacitySnapshot(snapshot: RecordCapacitySnapshot, now: number): boolean {
    return snapshot.highWatermarkRows === this.recordHighWatermarkRows
      && snapshot.nextCheckAt > now;
  }

  private async readReusableRecordCapacitySnapshot(now: number): Promise<RecordCapacitySnapshot | null> {
    try {
      const snapshot = this.normalizeRecordCapacitySnapshot(
        await this.state.storage.get(RECORD_CAPACITY_SNAPSHOT_KEY),
      );
      if (snapshot && snapshot.highWatermarkRows === this.recordHighWatermarkRows) {
        // Preserve hysteresis across cold starts even when a new measurement is due.
        this.recordCapacityBlocked = snapshot.blocked;
      }
      if (!snapshot || !this.isReusableRecordCapacitySnapshot(snapshot, now)) return null;
      return snapshot;
    } catch {
      return null;
    }
  }

  private async writeRecordCapacitySnapshot(snapshot: RecordCapacitySnapshot): Promise<void> {
    try {
      await this.state.storage.put(RECORD_CAPACITY_SNAPSHOT_KEY, snapshot);
    } catch {
      // The in-memory snapshot still protects the current DO instance; the next cold start can safely recount.
    }
  }

  private invalidateRecordCapacityMemorySnapshot(): void {
    this.recordCapacityNextCheckAt = 0;
    this.recordCapacityRows = 0;
    this.recordCapacityBlocked = false;
  }

  private async canPersistWithinCapacity(now: number): Promise<boolean> {
    const database = this.getQueryDatabase();
    if (!database) return false;
    if (now < this.recordCapacityNextCheckAt) {
      return !this.recordCapacityBlocked;
    }

    const storedSnapshot = await this.readReusableRecordCapacitySnapshot(now);
    if (storedSnapshot) {
      this.applyRecordCapacitySnapshot(storedSnapshot);
      return !this.recordCapacityBlocked;
    }

    try {
      const usage = await db.getHistoryStorageBytes(database);
      this.recordCapacityRows = usage.live_rows;
      const decision = evaluateHistoryCapacity(usage, {
        rowLimit: this.recordHighWatermarkRows,
        wasBlocked: this.recordCapacityBlocked,
      });
      this.recordCapacityBlocked = decision.blocked;
      this.recordCapacityNextCheckAt = now + this.capacityCheckDelayMs();
      await this.writeRecordCapacitySnapshot({
        measurement: 'live-rows',
        rows: this.recordCapacityRows,
        blocked: this.recordCapacityBlocked,
        checkedAt: now,
        nextCheckAt: this.recordCapacityNextCheckAt,
        highWatermarkRows: this.recordHighWatermarkRows,
      });
      if (this.recordCapacityBlocked && now - this.recordCapacityLastAuditAt >= RECORD_CAPACITY_AUDIT_THROTTLE_MS) {
        this.recordCapacityLastAuditAt = now;
        // 写清楚是哪条线跳的：只报一个总数会让人对着错的旋钮调半天。
        await bestEffortRecordHealthEvent(
          database,
          'do_record_persistence',
          'error',
          `record persistence paused by history live rows: `
          + `${this.recordCapacityRows}/${this.recordHighWatermarkRows} rows; `
          + 'live data continues without history writes',
          { auditAction: 'do_record_capacity_high_watermark' },
        );
      }
    } catch (error) {
      this.recordCapacityNextCheckAt = now + RECORD_CAPACITY_CACHE_NEAR_MS;
      console.error('[live-data] record capacity check failed:', errorDetail(error));
      await bestEffortRecordHealthEvent(
        database,
        'do_record_persistence',
        'error',
        `record capacity check failed: ${errorDetail(error)}`,
        { auditAction: 'do_record_capacity_error' },
      );
      return !this.recordCapacityBlocked;
    }

    return !this.recordCapacityBlocked;
  }

  private async recordHotPathHealthOk(component: StoredHealthComponent, detail: string, now: number): Promise<void> {
    const previous = this.healthOkLastWriteAt.get(component) || 0;
    if (now - previous < HOT_PATH_HEALTH_OK_THROTTLE_MS) return;
    this.healthOkLastWriteAt.set(component, now);
    const database = this.getQueryDatabase();
    if (!database) return;
    await bestEffortRecordHealthEvent(database, component, 'ok', detail, {
      successThrottleMs: HOT_PATH_HEALTH_OK_THROTTLE_MS,
    });
  }

  private pingResultStateKey(clientId: string, taskId: number): string {
    return `${PING_RESULT_STORAGE_PREFIX}${clientId}:${taskId}`;
  }

  private normalizePingResultState(raw: unknown): PingResultState {
    if (typeof raw === 'number' && Number.isFinite(raw)) {
      return { lastAcceptedMs: raw };
    }
    if (!raw || typeof raw !== 'object') {
      return { lastAcceptedMs: 0 };
    }
    const value = raw as Partial<PingResultState>;
    const lastAcceptedMs = Number(value.lastAcceptedMs || 0);
    return { lastAcceptedMs: Number.isFinite(lastAcceptedMs) ? lastAcceptedMs : 0 };
  }

  private async readPingResultState(key: string): Promise<PingResultState> {
    const cached = this.pingResultStateCache.get(key);
    if (cached) return cached;

    const state = this.normalizePingResultState(await this.state.storage.get(key));
    this.pingResultStateCache.set(key, state);
    return state;
  }

  private async markPingResultsPersisted(clientId: string, results: PingPersistenceResult[], nowMs: number): Promise<void> {
    const updates: Record<string, PingResultState> = {};
    for (const result of results) {
      const key = this.pingResultStateKey(clientId, result.taskId);
      const acceptedAtMs = result.observedAtMs ?? nowMs;
      const previous = this.pingResultStateCache.get(key) || { lastAcceptedMs: acceptedAtMs };
      updates[key] = {
        ...previous,
        lastAcceptedMs: Math.max(previous.lastAcceptedMs, acceptedAtMs),
      };
    }
    // At most 50 results. Commit their interval state together so a failed
    // local write cannot turn a retried SQL batch into a different subset.
    await this.state.storage.put(updates);
    for (const [key, state] of Object.entries(updates)) {
      this.pingResultStateCache.set(key, state);
    }
  }

  private async persistReport(clientId: string, report: JsonObject, nowMs: number, force = false): Promise<boolean> {
    if (!force && nowMs < (this.recordPersistBackoffUntil.get(clientId) || 0)) return false;
    if (this.recordWritesInFlight.has(clientId)) return false;
    this.recordWritesInFlight.add(clientId);
    try {
      return await this.persistReservedReport(clientId, report, nowMs, force);
    } finally {
      this.recordWritesInFlight.delete(clientId);
    }
  }

  private async persistReservedReport(clientId: string, report: JsonObject, nowMs: number, force: boolean): Promise<boolean> {
    const database = this.getQueryDatabase();
    if (!database || !report || report.type === 'ping' || report.type === 'pong' || report.type === 'ping_result') {
      return false;
    }

    if (!(await this.isRecordPersistenceEnabled(nowMs))) {
      return false;
    }

    if (!force && !(await this.isPersistDue(clientId, nowMs))) {
      return false;
    }

    if (!(await this.canPersistWithinCapacity(nowMs))) {
      return false;
    }

    const time = new Date(nowMs).toISOString();
    try {
      const normalizedReport = normalizeMonitorReport(report);
      const record = toMonitorRecord(clientId, time, normalizedReport);
      await db.insertRecord(database, record);
      if (!force) await this.markPersistSuccess(clientId, nowMs);
      this.recordPersistFailures.delete(clientId);
      this.recordPersistBackoffUntil.delete(clientId);

      await this.recordHotPathHealthOk(
        'do_record_persistence',
        `record persisted for ${clientId}`,
        nowMs,
      );
      return true;
    } catch (error) {
      const failures = (this.recordPersistFailures.get(clientId) || 0) + 1;
      this.recordPersistFailures.set(clientId, failures);
      // 第一次失败保留立即重试的机会（多为瞬时抖动）；连续失败后才启用
      // 指数退避，避免数据库故障期间每个上报都打一次写库。
      if (failures >= 2) {
        const backoff = Math.min(
          RECORD_PERSIST_BACKOFF_BASE_MS * (2 ** Math.min(failures - 2, 6)),
          RECORD_PERSIST_BACKOFF_MAX_MS,
        );
        this.recordPersistBackoffUntil.set(clientId, nowMs + backoff);
      }
      console.error('[live-data] record persistence failed:', clientId, errorDetail(error));
      await bestEffortRecordHealthEvent(
        database,
        'do_record_persistence',
        'error',
        `record persist failed for ${clientId}: ${errorDetail(error)}`,
        { auditAction: 'do_record_persistence_error' },
      );
      // DO 内部写库失败不应中断实时广播
      return false;
    }
  }

  private async runPingWrite<T>(clientId: string, write: () => Promise<T>): Promise<T> {
    const previous = this.pingWriteQueues.get(clientId);
    const pending = (previous || Promise.resolve()).catch(() => {}).then(write);
    this.pingWriteQueues.set(clientId, pending);
    try {
      return await pending;
    } finally {
      if (this.pingWriteQueues.get(clientId) === pending) this.pingWriteQueues.delete(clientId);
    }
  }

  /**
   * Persist all Ping results collected from one report batch. A SQL snapshot is
   * keyed by (client, time), so reports at the same timestamp must be merged
   * before calling the upsert RPC or later reports overwrite earlier task keys.
   * Interval state stays pending in memory until every SQL upsert succeeds.
   */
  private async persistQueuedPingRounds(
    clientId: string,
    reports: Array<{ report: JsonObject; reportTime: number }>,
    nowMs: number,
    lifecycle?: ReportLifecycle,
  ): Promise<void> {
    const database = this.getQueryDatabase();
    if (!database) return;

    try {
      if (!(await this.isRecordPersistenceEnabled(nowMs))) return;
      if (!(await this.canPersistWithinCapacity(nowMs))) return;
      if (lifecycle) this.assertReportCurrent(lifecycle);

      const tasks = await this.getPingTasks(nowMs);
      const pending = new Map<string, number>();
      const rounds = new Map<number, Map<number, PingPersistenceResult>>();
      const acceptedForState: PingPersistenceResult[] = [];

      for (const { report, reportTime } of reports) {
        const rawResults = this.pingResultsFromReport(report);
        if (rawResults.length === 0) continue;
        const validated = validatePingResults({ results: rawResults }, tasks, clientId);
        if (!validated.ok) continue;
        const normalized = this.normalizePingObservedAt(validated.results, reportTime);
        const accepted = await this.filterPingResultsByInterval(clientId, normalized, tasks, reportTime, pending);
        if (accepted.length === 0) continue;

        for (const result of accepted) {
          // Agent backlog queues need not have equal lengths. Each task owns
          // its probe time; the latest item in a report is not a shared round.
          const roundTime = result.observedAtMs ?? reportTime;
          let byTask = rounds.get(roundTime);
          if (!byTask) {
            byTask = new Map();
            rounds.set(roundTime, byTask);
          }
          byTask.set(result.taskId, result);
          acceptedForState.push(result);
        }
      }

      if (acceptedForState.length === 0) return;
      for (const [roundTime, byTask] of rounds) {
        if (lifecycle) this.assertReportCurrent(lifecycle);
        await db.insertPingSnapshot(database, clientId, new Date(roundTime).toISOString(), [...byTask.values()]);
      }
      if (lifecycle) this.assertReportCurrent(lifecycle);
      await this.markPingResultsPersisted(clientId, acceptedForState, nowMs);
      await this.recordHotPathHealthOk(
        'ping_persistence',
        `ping batch persisted for ${clientId}`,
        nowMs,
      );
    } catch (error) {
      console.error('[live-data] Ping persistence failed:', clientId, errorDetail(error));
      await bestEffortRecordHealthEvent(
        database,
        'ping_persistence',
        'error',
        `ping batch persist failed for ${clientId}: ${errorDetail(error)}`,
        { auditAction: 'ping_persistence_error' },
      );
      throw error;
    }
  }

  private pingResultIntervalMs(intervalSec?: number): number {
    const seconds = Number(intervalSec);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(Math.max(Math.floor(seconds), 3), 3600) * 1000;
    }
    return this.pingRecordPersistIntervalMs;
  }

  private async filterPingResultsByInterval(
    clientId: string,
    results: PingPersistenceResult[],
    tasks: db.PingTask[],
    nowMs: number,
    pending?: Map<string, number>,
  ): Promise<PingPersistenceResult[]> {
    const taskMap = new Map<number, db.PingTask>();
    for (const task of tasks) {
      if (typeof task.id === 'number') taskMap.set(task.id, task);
    }

    return this.filterTrustedPingResultsByInterval(clientId, results.map(result => ({
      ...result,
      intervalSec: result.intervalSec ?? taskMap.get(result.taskId)?.interval_sec,
    })), nowMs, pending);
  }

  /**
   * Agent 会把探测结果先积压在本地、随下一次上报一起发来，所以带探测时间的结果
   * 应按它自己的探测时间记录。晚于收到时间的略微钳到收到时间；早于保留期的直接丢弃
   * （写进去也会马上被清理）。老版本 Agent 不带时间，保持原样。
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

  private async filterTrustedPingResultsByInterval(
    clientId: string,
    results: PingPersistenceResult[],
    nowMs: number,
    pending?: Map<string, number>,
  ): Promise<PingPersistenceResult[]> {
    const accepted: PingPersistenceResult[] = [];
    for (const result of results) {
      const minIntervalMs = this.pingResultIntervalMs(result.intervalSec);
      const key = this.pingResultStateKey(clientId, result.taskId);
      const state = await this.readPingResultState(key);
      const lastAcceptedMs = Math.max(state.lastAcceptedMs, pending?.get(key) || 0);
      // 按探测时间比较时，相邻两次的间隔等于 Agent 的探测间隔，抖动几毫秒就会被零容差误判为过密，
      // 所以与监控落库一样留一点提前量。
      const atMs = result.observedAtMs ?? nowMs;
      const thresholdMs = result.observedAtMs === undefined ? minIntervalMs : recordPersistThresholdMs(minIntervalMs);
      if (lastAcceptedMs && atMs - lastAcceptedMs < thresholdMs) {
        continue;
      }
      accepted.push(result);
      pending?.set(key, Math.max(lastAcceptedMs, atMs));
    }
    return accepted;
  }
}
