import type {
  AgentPolicyRow,
  MonitorTrafficMonth,
  MonitorTrafficTotals,
  AlertKind,
  AlertRule,
  AlertRuleInput,
  AlertScope,
  AlertState,
  AuditLogEntry,
  AuditLogsFilter,
  AuditLogsPage,
  ClientReferenceCleanupResult,
  DeleteOldRowsOptions,
  PolicyScope,
  User,
  Client,
  ClientIdentity,
  ClientPingAssignmentResult,
  MarkClientTokenUsedResult,
  PingTask,
  PublicClientRow,
  ScheduledClientRow,
} from '../types';
import { hashAgentToken } from '../../utils/client';
import { normalizeOfflineRuleParams } from '../../utils/offline-notification';

interface D1PreparedStatementLike {
  bind(...values: unknown[]): D1PreparedStatementLike;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[]; success: boolean; meta?: unknown }>;
  run<T = Record<string, unknown>>(): Promise<{
    results?: T[];
    success: boolean;
    meta: { changes?: number; last_row_id?: number };
  }>;
}

export type D1SessionConstraintLike = 'first-primary' | 'first-unconstrained';

export interface D1DatabaseSessionLike {
  prepare(query: string): D1PreparedStatementLike;
  batch?<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<
    Array<{
      results?: T[];
      success: boolean;
      meta?: { changes?: number; last_row_id?: number };
    }>
  >;
  getBookmark?(): string | null;
}

export interface D1DatabaseLike {
  prepare(query: string): D1PreparedStatementLike;
  batch?<T = Record<string, unknown>>(statements: D1PreparedStatementLike[]): Promise<
    Array<{
      results?: T[];
      success: boolean;
      meta?: { changes?: number; last_row_id?: number };
    }>
  >;
  withSession?(constraintOrBookmark?: D1SessionConstraintLike | string): D1DatabaseSessionLike;
}

const ENCRYPTED_CREDENTIAL_SETTING_KEYS = new Set([
  'telegram_bot_token',
  'telegram_chat_id',
  'webhook_url',
  'webhook_secret',
  'webhook_password',
  'webhook_headers_json',
  'webhook_body_template',
  'webhook_username',
  'turnstile_secret_key',
]);

const RETENTION_SETTING_KEYS = new Set([
  'record_preserve_time',
  'ping_record_preserve_time',
  'rollup_preserve_time',
]);

export function pickRetentionSettings(settings: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings)) {
    if (RETENTION_SETTING_KEYS.has(key)) {
      out[key] = value;
    }
  }
  return out;
}

function nowIso(): string {
  return new Date().toISOString();
}

function parseJsonObject(raw: unknown, fallback: Record<string, unknown> = {}): Record<string, unknown> {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    return raw as Record<string, unknown>;
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return fallback;
    }
  }
  return fallback;
}

function parseJsonStringArray(raw: unknown): string[] {
  if (Array.isArray(raw)) {
    return raw.map(item => String(item));
  }
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.map(item => String(item));
      }
    } catch {
      return [];
    }
  }
  return [];
}

function normalizeUserRow(row: Record<string, unknown> | null): User | null {
  if (!row) return null;
  return {
    uuid: String(row.uuid ?? ''),
    username: String(row.username ?? ''),
    passwd: String(row.passwd ?? ''),
    session_version: Number(row.session_version ?? 1),
    password_changed_at: row.password_changed_at == null ? null : String(row.password_changed_at),
    totp_secret_enc: row.totp_secret_enc == null ? null : String(row.totp_secret_enc),
    totp_enabled_at: row.totp_enabled_at == null ? null : String(row.totp_enabled_at),
    totp_last_used_step: Number(row.totp_last_used_step ?? -1),
    recovery_code_hashes: parseJsonStringArray(row.recovery_code_hashes),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function normalizeAlertScope(raw: unknown): AlertScope {
  const obj = parseJsonObject(raw, { mode: 'all', ids: [] });
  const mode = obj.mode === 'groups' || obj.mode === 'servers' ? obj.mode : 'all';
  const ids = Array.isArray(obj.ids) ? obj.ids.map(item => String(item)).filter(Boolean) : [];
  return { mode, ids };
}

function normalizeAlertRuleRow(row: Record<string, unknown>): AlertRule {
  const kindRaw = String(row.kind ?? 'offline');
  const kind: AlertKind =
    kindRaw === 'expiry' || kindRaw === 'load' || kindRaw === 'ip_change' ? kindRaw : 'offline';
  const params = parseJsonObject(row.params, {});
  return {
    id: Number(row.id),
    kind,
    name: String(row.name ?? ''),
    enabled: Number(row.enabled ?? 1) !== 0,
    scope: normalizeAlertScope(row.scope),
    params: kind === 'offline' ? normalizeOfflineRuleParams(params) : params,
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function normalizeAlertStateRow(row: Record<string, unknown>): AlertState {
  return {
    rule_id: Number(row.rule_id),
    client: String(row.client ?? ''),
    last_notified: row.last_notified == null || row.last_notified === '' ? null : String(row.last_notified),
    state: parseJsonObject(row.state, {}),
    updated_at: String(row.updated_at ?? ''),
  };
}

function normalizeAgentPolicyRow(row: Record<string, unknown>): AgentPolicyRow {
  const scope: PolicyScope = row.scope === 'server' ? 'server' : 'global';
  return {
    scope,
    scope_id: String(row.scope_id ?? ''),
    patch: parseJsonObject(row.patch, {}),
    updated_at: String(row.updated_at ?? ''),
  };
}

function normalizeIds(uuids: string[]): string[] {
  const seen = new Set<string>();
  for (const raw of uuids) {
    const trimmed = String(raw ?? '').trim();
    if (trimmed) seen.add(trimmed);
  }
  return [...seen];
}

function buildInPlaceholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(', ');
}

function escapeSqlLike(input: string): string {
  return input.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function toIsoTimestamp(value: string): string {
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : value;
}


const D1_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS clients (
    uuid TEXT PRIMARY KEY,
    token_hash TEXT UNIQUE,
    token_last_used_at TEXT,
    token_last_used_ip TEXT NOT NULL DEFAULT '',
    token_rotated_at TEXT,
    pending_token_hash TEXT UNIQUE,
    name TEXT NOT NULL DEFAULT '',
    cpu_name TEXT NOT NULL DEFAULT '',
    virtualization TEXT NOT NULL DEFAULT '',
    arch TEXT NOT NULL DEFAULT '',
    cpu_cores INTEGER NOT NULL DEFAULT 0,
    os TEXT NOT NULL DEFAULT '',
    kernel_version TEXT NOT NULL DEFAULT '',
    gpu_name TEXT NOT NULL DEFAULT '',
    ipv4 TEXT NOT NULL DEFAULT '',
    ipv6 TEXT NOT NULL DEFAULT '',
    region TEXT NOT NULL DEFAULT '',
    public_remark TEXT NOT NULL DEFAULT '',
    mem_total INTEGER NOT NULL DEFAULT 0,
    swap_total INTEGER NOT NULL DEFAULT 0,
    disk_total INTEGER NOT NULL DEFAULT 0,
    version TEXT NOT NULL DEFAULT '',
    price REAL NOT NULL DEFAULT 0,
    billing_cycle INTEGER NOT NULL DEFAULT 0,
    auto_renewal INTEGER NOT NULL DEFAULT 0,
    currency TEXT NOT NULL DEFAULT '$',
    expired_at TEXT,
    "group" TEXT NOT NULL DEFAULT '',
    tags TEXT NOT NULL DEFAULT '',
    hidden INTEGER NOT NULL DEFAULT 0,
    traffic_limit INTEGER NOT NULL DEFAULT 0,
    traffic_limit_type TEXT NOT NULL DEFAULT 'sum',
    traffic_reset_day INTEGER NOT NULL DEFAULT 1 CHECK (traffic_reset_day BETWEEN 1 AND 31),
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE INDEX IF NOT EXISTS idx_clients_sort_order ON clients(sort_order, name)`,
  `CREATE TABLE IF NOT EXISTS enrollment_tokens (
    token_hash TEXT PRIMARY KEY,
    client TEXT NOT NULL REFERENCES clients(uuid) ON DELETE CASCADE,
    expires_at TEXT NOT NULL,
    used_at TEXT
  )`,
  `CREATE TABLE IF NOT EXISTS ping_tasks (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    clients TEXT NOT NULL DEFAULT '[]',
    all_clients INTEGER NOT NULL DEFAULT 0,
    type TEXT NOT NULL DEFAULT 'icmp',
    target TEXT NOT NULL,
    interval_sec INTEGER NOT NULL DEFAULT 60,
    timeout_ms INTEGER NOT NULL DEFAULT 1000 CHECK (timeout_ms BETWEEN 100 AND 5000),
    sort_order INTEGER NOT NULL DEFAULT 0
  )`,
  `CREATE INDEX IF NOT EXISTS idx_ping_tasks_sort_order ON ping_tasks(sort_order, id)`,
  `PRAGMA foreign_keys = ON`,
  `CREATE TABLE IF NOT EXISTS users (
    uuid TEXT PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    passwd TEXT NOT NULL,
    session_version INTEGER NOT NULL DEFAULT 1,
    password_changed_at TEXT,
    totp_secret_enc TEXT,
    totp_enabled_at TEXT,
    totp_last_used_step INTEGER NOT NULL DEFAULT -1,
    recovery_code_hashes TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL DEFAULT ''
  )`,
  `INSERT OR IGNORE INTO settings (key, value) VALUES
    ('site_title', 'CF VPS Monitor'),
    ('site_description', '服务器监控探针'),
    ('record_enabled', 'true'),
    ('record_preserve_time', '72'),
    ('ping_record_preserve_time', '72'),
    ('rollup_preserve_time', '360'),
    ('audit_log_preserve_time', '360'),
    ('notification_method', 'telegram'),
    ('turnstile_enabled', 'false'),
    ('turnstile_site_key', ''),
    ('turnstile_secret_key', ''),
    ('telegram_bot_token', ''),
    ('telegram_chat_id', '')`,
  `CREATE TABLE IF NOT EXISTS agent_policy (
    scope TEXT NOT NULL CHECK (scope IN ('global', 'server')),
    scope_id TEXT NOT NULL DEFAULT '',
    patch TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (scope, scope_id)
  )`,
  `CREATE TABLE IF NOT EXISTS alert_rules (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    kind TEXT NOT NULL CHECK (kind IN ('offline', 'expiry', 'load', 'ip_change')),
    name TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1,
    scope TEXT NOT NULL DEFAULT '{"mode":"all","ids":[]}',
    params TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
  )`,
  `CREATE TABLE IF NOT EXISTS alert_state (
    rule_id INTEGER NOT NULL REFERENCES alert_rules(id) ON DELETE CASCADE,
    client TEXT NOT NULL,
    last_notified TEXT,
    state TEXT NOT NULL DEFAULT '{}',
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (rule_id, client)
  )`,
  `CREATE TABLE IF NOT EXISTS audit_logs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    time TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    user TEXT NOT NULL DEFAULT '',
    action TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '',
    level TEXT NOT NULL DEFAULT 'info'
  )`,
  `CREATE INDEX IF NOT EXISTS idx_audit_logs_time ON audit_logs(time)`,
  `CREATE TABLE IF NOT EXISTS schema_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS traffic_daily (
    client TEXT NOT NULL,
    day TEXT NOT NULL,
    up INTEGER NOT NULL DEFAULT 0,
    down INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (client, day)
  ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS traffic_counter_state (
    client TEXT PRIMARY KEY,
    scope TEXT NOT NULL DEFAULT '',
    boot INTEGER NOT NULL DEFAULT 0,
    interfaces_json TEXT NOT NULL DEFAULT '{}',
    last_ts INTEGER NOT NULL DEFAULT 0,
    total_up INTEGER NOT NULL DEFAULT 0,
    total_down INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL
  ) WITHOUT ROWID`,
];

// 建表语句集合的内容指纹：改动任何一条语句都会得到新版本号，无需手工维护。
function fingerprintStatements(statements: readonly string[]): string {
  const text = statements.join('\n');
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `v1:${hash.toString(16).padStart(8, '0')}`;
}

let d1SchemaVersionCache: string | undefined;
function getD1SchemaVersion(): string {
  return (d1SchemaVersionCache ??= fingerprintStatements(D1_SCHEMA_STATEMENTS));
}
const D1_SCHEMA_META_KEY = 'd1_schema';

// 只读查询使用 D1 Sessions API（first-unconstrained）以命中就近只读副本；
// schema 初始化、鉴权/令牌/会话校验、告警去重状态及写入/修改后回读继续直接走主库 binding。
export function getD1ReadSession(d1: D1DatabaseLike): D1DatabaseSessionLike {
  return typeof d1.withSession === 'function' ? d1.withSession('first-unconstrained') : d1;
}

const D1_BATCH_CHUNK_SIZE = 100;

export async function runD1Batch(
  d1: D1DatabaseLike,
  statements: D1PreparedStatementLike[],
): Promise<void> {
  if (statements.length === 0) return;
  if (typeof d1.batch === 'function') {
    for (let i = 0; i < statements.length; i += D1_BATCH_CHUNK_SIZE) {
      await d1.batch(statements.slice(i, i + D1_BATCH_CHUNK_SIZE));
    }
    return;
  }
  for (const stmt of statements) {
    await stmt.run();
  }
}

/**
 * 按分组打包执行 d1.batch，确保同一个分组（如同一台机器的日流量和游标更新）
 * 不会被拆到两个独立事务中。单个分组本身超过上限时单独提交。
 */
export async function runD1BatchGrouped(
  d1: D1DatabaseLike,
  groups: D1PreparedStatementLike[][],
): Promise<void> {
  const nonEmpty = groups.filter(group => group.length > 0);
  if (nonEmpty.length === 0) return;
  if (typeof d1.batch !== 'function') {
    for (const group of nonEmpty) {
      for (const stmt of group) {
        await stmt.run();
      }
    }
    return;
  }
  let current: D1PreparedStatementLike[] = [];
  for (const group of nonEmpty) {
    if (current.length > 0 && current.length + group.length > D1_BATCH_CHUNK_SIZE) {
      await d1.batch(current);
      current = [];
    }
    if (group.length >= D1_BATCH_CHUNK_SIZE) {
      await d1.batch(group);
      continue;
    }
    current.push(...group);
  }
  if (current.length > 0) {
    await d1.batch(current);
  }
}

export function isD1NoSuchTableError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such table/i.test(message);
}

export function isD1NoSuchColumnError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? '');
  return /no such column/i.test(message);
}

const d1SchemaInitPromises = new WeakMap<object, Promise<void>>();

async function readStoredD1SchemaVersion(d1: D1DatabaseLike): Promise<string | null> {
  try {
    const row = await d1
      .prepare('SELECT value FROM schema_meta WHERE key = ?')
      .bind(D1_SCHEMA_META_KEY)
      .first<{ value: string }>();
    return row?.value ?? null;
  } catch (error) {
    // 旧库还没有 schema_meta：视为未初始化，走一次完整建表后补上版本记录。
    if (isD1NoSuchTableError(error)) return null;
    throw error;
  }
}

async function ensureTrafficTotalColumns(d1: D1DatabaseLike): Promise<void> {
  for (const sql of [
    `ALTER TABLE traffic_counter_state ADD COLUMN total_up INTEGER NOT NULL DEFAULT 0`,
    `ALTER TABLE traffic_counter_state ADD COLUMN total_down INTEGER NOT NULL DEFAULT 0`,
  ]) {
    try {
      await d1.prepare(sql).run();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error ?? '');
      if (!/duplicate column name/i.test(msg)) throw error;
    }
  }
}

async function ensureClientHiddenColumn(d1: D1DatabaseLike): Promise<void> {
  try {
    await d1.prepare(`ALTER TABLE clients ADD COLUMN hidden INTEGER NOT NULL DEFAULT 0`).run();
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error ?? '');
    if (!/duplicate column name/i.test(msg)) throw error;
  }
}

async function initD1Schema(d1: D1DatabaseLike, force: boolean): Promise<void> {
  // 版本一致时跳过建表和列升级。
  if (!force && await readStoredD1SchemaVersion(d1) === getD1SchemaVersion()) return;
  await runD1Batch(d1, D1_SCHEMA_STATEMENTS.map(sql => d1.prepare(sql)));
  await ensureTrafficTotalColumns(d1);
  await ensureClientHiddenColumn(d1);
  await d1
    .prepare(
      `INSERT INTO schema_meta (key, value) VALUES (?, ?)
       ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
    )
    .bind(D1_SCHEMA_META_KEY, getD1SchemaVersion())
    .run();
}

/**
 * 保证主库表结构就绪。同一 isolate 内只检查一次；`force` 用于「no such table」兜底，
 * 跳过版本检查并强制重跑建表（例如表被手工删除后）。
 */
export async function ensureD1Schema(d1: D1DatabaseLike, force = false): Promise<void> {
  const key = d1 as unknown as object;
  if (force) d1SchemaInitPromises.delete(key);
  let pending = d1SchemaInitPromises.get(key);
  if (!pending) {
    pending = initD1Schema(d1, force).catch(error => {
      d1SchemaInitPromises.delete(key);
      throw error;
    });
    d1SchemaInitPromises.set(key, pending);
  }
  await pending;
}

async function withD1SchemaFallback<T>(
  d1: D1DatabaseLike,
  read: () => Promise<T>,
  onFallbackMs?: (ms: number) => void,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isD1NoSuchTableError(error) && !isD1NoSuchColumnError(error)) throw error;
    const started = performance.now();
    await ensureD1Schema(d1, true);
    onFallbackMs?.(performance.now() - started);
    return await read();
  }
}

// ---------- Settings ----------

export async function getD1SettingsByKeys(d1: D1DatabaseLike, keys: string[]): Promise<Record<string, string>> {
  const uniqueKeys = [...new Set(keys)].filter(Boolean);
  if (uniqueKeys.length === 0) return {};
  const placeholders = buildInPlaceholders(uniqueKeys.length);
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare(`SELECT key, value FROM settings WHERE key IN (${placeholders})`)
      .bind(...uniqueKeys)
      .all<{ key: string; value: string }>(),
  );
  const out: Record<string, string> = {};
  for (const row of results) {
    out[String(row.key)] = String(row.value ?? '');
  }
  return out;
}

export async function getD1AllSettings(d1: D1DatabaseLike): Promise<Record<string, string>> {
  const { results } = await withD1SchemaFallback(d1, () =>
    d1
      .prepare('SELECT key, value FROM settings')
      .all<{ key: string; value: string }>(),
  );
  const out: Record<string, string> = {};
  for (const row of results) {
    out[String(row.key)] = String(row.value ?? '');
  }
  return out;
}

export async function setD1Settings(d1: D1DatabaseLike, settings: Record<string, string>): Promise<void> {
  await ensureD1Schema(d1);
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
    throw new Error('input_settings must be a JSON object');
  }
  const entries = Object.entries(settings);
  if (entries.length === 0) return;

  for (const [key, value] of entries) {
    const strValue = String(value ?? '');
    if (
      ENCRYPTED_CREDENTIAL_SETTING_KEYS.has(key) &&
      strValue !== '' &&
      !strValue.startsWith('enc:settings:v1:')
    ) {
      throw new Error('encrypted credential update must use Worker settings API');
    }
  }

  const statements = entries.map(([key, value]) =>
    d1
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
      )
      .bind(key, String(value ?? '')),
  );
  await runD1Batch(d1, statements);
}

// ---------- Users ----------

export async function countD1Users(d1: D1DatabaseLike): Promise<number> {
  const row = await withD1SchemaFallback(d1, () =>
    d1.prepare('SELECT COUNT(*) AS count FROM users').first<{ count: number }>(),
  );
  return Number(row?.count ?? 0);
}

export async function createD1InitialAdmin(
  d1: D1DatabaseLike,
  uuid: string,
  username: string,
  passwordHash: string,
): Promise<boolean> {
  await ensureD1Schema(d1);
  if (!uuid.trim() || !username.trim() || !passwordHash) {
    throw new Error('user uuid, username, and password hash are required');
  }
  const existingCount = await countD1Users(d1);
  if (existingCount > 0) return false;

  const now = nowIso();
  try {
    await d1
      .prepare(
        `INSERT INTO users (uuid, username, passwd, password_changed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(uuid, username, passwordHash, now, now, now)
      .run();
    return true;
  } catch (error) {
    if ((await countD1Users(d1)) > 0) {
      return false;
    }
    throw error;
  }
}

export async function recoverD1SingleAdmin(
  d1: D1DatabaseLike,
  user: { uuid: string; username: string; hashedPassword: string },
): Promise<User> {
  await ensureD1Schema(d1);
  if (!user.uuid.trim() || !user.username.trim() || !user.hashedPassword) {
    throw new Error('user uuid, username, and password hash are required');
  }
  const { results } = await d1.prepare('SELECT uuid FROM users LIMIT 2').all<{ uuid: string }>();
  const now = nowIso();

  if (results.length === 0) {
    await d1
      .prepare(
        `INSERT INTO users (uuid, username, passwd, password_changed_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .bind(user.uuid, user.username, user.hashedPassword, now, now, now)
      .run();
    const created = await getD1UserByUuid(d1, user.uuid);
    if (!created) throw new Error('failed to create recovered admin user');
    return created;
  }

  if (results.length === 1) {
    const targetUuid = String(results[0].uuid);
    await d1
      .prepare(
        `UPDATE users
         SET username = ?,
             passwd = ?,
             session_version = session_version + 1,
             password_changed_at = ?,
             totp_secret_enc = NULL,
             totp_enabled_at = NULL,
             totp_last_used_step = -1,
             recovery_code_hashes = '[]',
             updated_at = ?
         WHERE uuid = ?`,
      )
      .bind(user.username, user.hashedPassword, now, now, targetUuid)
      .run();
    const updated = await getD1UserByUuid(d1, targetUuid);
    if (!updated) throw new Error('failed to load recovered admin user');
    return updated;
  }

  throw new Error('admin recovery supports exactly one admin user');
}

export async function getD1UserByUsername(d1: D1DatabaseLike, username: string): Promise<User | null> {
  const row = await withD1SchemaFallback(d1, () =>
    d1
      .prepare(
        `SELECT uuid, username, passwd, session_version, password_changed_at,
                totp_secret_enc, totp_enabled_at, totp_last_used_step, recovery_code_hashes,
                created_at, updated_at
         FROM users
         WHERE username = ?
         LIMIT 1`,
      )
      .bind(username)
      .first<Record<string, unknown>>(),
  );
  return normalizeUserRow(row);
}

export async function getD1UserByUuid(d1: D1DatabaseLike, uuid: string): Promise<User | null> {
  const row = await withD1SchemaFallback(d1, () =>
    d1
      .prepare(
        `SELECT uuid, username, passwd, session_version, password_changed_at,
                totp_secret_enc, totp_enabled_at, totp_last_used_step, recovery_code_hashes,
                created_at, updated_at
         FROM users
         WHERE uuid = ?
         LIMIT 1`,
      )
      .bind(uuid)
      .first<Record<string, unknown>>(),
  );
  return normalizeUserRow(row);
}

export async function validateD1AdminSession(
  d1: D1DatabaseLike,
  uuid: string,
  expectedSessionVersion: number,
): Promise<Pick<User, 'uuid' | 'username' | 'session_version'> | null> {
  const row = await withD1SchemaFallback(d1, () =>
    d1
      .prepare(
        `SELECT uuid, username, session_version
         FROM users
         WHERE uuid = ? AND session_version = ?
         LIMIT 1`,
      )
      .bind(uuid, expectedSessionVersion)
      .first<{ uuid: string; username: string; session_version: number }>(),
  );
  if (!row) return null;
  return {
    uuid: String(row.uuid),
    username: String(row.username),
    session_version: Number(row.session_version),
  };
}

export async function enableD1UserTotp(
  d1: D1DatabaseLike,
  uuid: string,
  secretEnc: string,
  recoveryCodeHashes: string[],
  usedStep: number,
): Promise<User | null> {
  await ensureD1Schema(d1);
  if (
    !uuid.trim() ||
    !secretEnc.trim() ||
    usedStep < 0 ||
    !Array.isArray(recoveryCodeHashes) ||
    recoveryCodeHashes.length !== 8
  ) {
    throw new Error('invalid TOTP enrollment data');
  }
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET totp_secret_enc = ?,
           totp_enabled_at = ?,
           totp_last_used_step = ?,
           recovery_code_hashes = ?,
           session_version = session_version + 1,
           updated_at = ?
       WHERE uuid = ?`,
    )
    .bind(secretEnc, now, usedStep, JSON.stringify(recoveryCodeHashes), now, uuid)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return getD1UserByUuid(d1, uuid);
}

export async function disableD1UserTotp(d1: D1DatabaseLike, uuid: string): Promise<User | null> {
  await ensureD1Schema(d1);
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET totp_secret_enc = NULL,
           totp_enabled_at = NULL,
           totp_last_used_step = -1,
           recovery_code_hashes = '[]',
           session_version = session_version + 1,
           updated_at = ?
       WHERE uuid = ?`,
    )
    .bind(now, uuid)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return getD1UserByUuid(d1, uuid);
}

export async function replaceD1UserRecoveryCodes(
  d1: D1DatabaseLike,
  uuid: string,
  recoveryCodeHashes: string[],
): Promise<User | null> {
  await ensureD1Schema(d1);
  if (!Array.isArray(recoveryCodeHashes) || recoveryCodeHashes.length !== 8) {
    throw new Error('exactly eight recovery code hashes are required');
  }
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET recovery_code_hashes = ?,
           session_version = session_version + 1,
           updated_at = ?
       WHERE uuid = ? AND totp_enabled_at IS NOT NULL`,
    )
    .bind(JSON.stringify(recoveryCodeHashes), now, uuid)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return getD1UserByUuid(d1, uuid);
}

export async function consumeD1TotpStep(d1: D1DatabaseLike, uuid: string, step: number): Promise<boolean> {
  await ensureD1Schema(d1);
  if (step < 0) return false;
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET totp_last_used_step = ?,
           updated_at = ?
       WHERE uuid = ?
         AND totp_enabled_at IS NOT NULL
         AND totp_secret_enc IS NOT NULL
         AND totp_last_used_step < ?`,
    )
    .bind(step, now, uuid, step)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function consumeD1RecoveryCode(
  d1: D1DatabaseLike,
  uuid: string,
  codeHash: string,
): Promise<boolean> {
  await ensureD1Schema(d1);
  if (!/^[A-Za-z0-9_-]{43}$/.test(codeHash)) return false;
  const row = await d1
    .prepare(
      `SELECT recovery_code_hashes
       FROM users
       WHERE uuid = ? AND totp_enabled_at IS NOT NULL
       LIMIT 1`,
    )
    .bind(uuid)
    .first<{ recovery_code_hashes: string }>();
  if (!row) return false;

  const currentHashes = parseJsonStringArray(row.recovery_code_hashes);
  if (!currentHashes.includes(codeHash)) return false;

  const nextHashes = currentHashes.filter(item => item !== codeHash);
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET recovery_code_hashes = ?,
           updated_at = ?
       WHERE uuid = ?
         AND totp_enabled_at IS NOT NULL
         AND recovery_code_hashes = ?`,
    )
    .bind(JSON.stringify(nextHashes), now, uuid, row.recovery_code_hashes)
    .run();
  return (res.meta.changes ?? 0) > 0;
}

export async function updateD1UserUsernameAndRotateSession(
  d1: D1DatabaseLike,
  uuid: string,
  username: string,
): Promise<User | null> {
  await ensureD1Schema(d1);
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET username = ?,
           session_version = session_version + 1,
           updated_at = ?
       WHERE uuid = ?`,
    )
    .bind(username, now, uuid)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return getD1UserByUuid(d1, uuid);
}

export async function updateD1UserPasswordAndRotateSession(
  d1: D1DatabaseLike,
  uuid: string,
  hashedPassword: string,
): Promise<User | null> {
  await ensureD1Schema(d1);
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE users
       SET passwd = ?,
           session_version = session_version + 1,
           password_changed_at = ?,
           updated_at = ?
       WHERE uuid = ?`,
    )
    .bind(hashedPassword, now, now, uuid)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return getD1UserByUuid(d1, uuid);
}

// ---------- Agent Policy ----------

export async function listD1AgentPolicies(d1: D1DatabaseLike): Promise<AgentPolicyRow[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare('SELECT scope, scope_id, patch, updated_at FROM agent_policy ORDER BY scope ASC, scope_id ASC')
      .all<Record<string, unknown>>(),
  );
  return results.map(normalizeAgentPolicyRow);
}

export async function setD1AgentPolicy(
  d1: D1DatabaseLike,
  scope: PolicyScope,
  scopeId: string,
  patch: Record<string, unknown> | null,
): Promise<AgentPolicyRow & { deleted?: boolean }> {
  await ensureD1Schema(d1);
  const normalizedScope = String(scope ?? '').trim();
  const normalizedId = normalizedScope === 'global' ? '' : String(scopeId ?? '').trim();

  if (normalizedScope !== 'global' && normalizedScope !== 'server') {
    throw new Error('invalid policy scope');
  }
  if (normalizedScope !== 'global' && normalizedId === '') {
    throw new Error('scope_id is required for non-global policy');
  }

  if (patch === null || (typeof patch === 'object' && !Array.isArray(patch) && Object.keys(patch).length === 0)) {
    await d1
      .prepare('DELETE FROM agent_policy WHERE scope = ? AND scope_id = ?')
      .bind(normalizedScope, normalizedId)
      .run();
    return {
      scope: normalizedScope,
      scope_id: normalizedId,
      patch: {},
      updated_at: nowIso(),
      deleted: true,
    };
  }

  if (typeof patch !== 'object' || Array.isArray(patch)) {
    throw new Error('patch must be a JSON object');
  }

  const now = nowIso();
  const patchJson = JSON.stringify(patch);
  await d1
    .prepare(
      `INSERT INTO agent_policy (scope, scope_id, patch, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT (scope, scope_id) DO UPDATE SET
         patch = excluded.patch,
         updated_at = excluded.updated_at`,
    )
    .bind(normalizedScope, normalizedId, patchJson, now)
    .run();

  return {
    scope: normalizedScope,
    scope_id: normalizedId,
    patch,
    updated_at: now,
  };
}

// ---------- Alert Rules & Alert State ----------

export async function listD1AlertRules(d1: D1DatabaseLike): Promise<AlertRule[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare('SELECT id, kind, name, enabled, scope, params, created_at, updated_at FROM alert_rules ORDER BY id ASC')
      .all<Record<string, unknown>>(),
  );
  return results.map(normalizeAlertRuleRow);
}

export async function createD1AlertRule(d1: D1DatabaseLike, rule: AlertRuleInput): Promise<AlertRule> {
  await ensureD1Schema(d1);
  const kind: AlertKind =
    rule.kind === 'expiry' || rule.kind === 'load' || rule.kind === 'ip_change' ? rule.kind : 'offline';
  const name = typeof rule.name === 'string' ? rule.name : '';
  const enabled = rule.enabled === undefined ? 1 : rule.enabled ? 1 : 0;
  const scope =
    rule.scope && typeof rule.scope === 'object' && !Array.isArray(rule.scope)
      ? rule.scope
      : { mode: 'all', ids: [] };
  const params =
    rule.params && typeof rule.params === 'object' && !Array.isArray(rule.params) ? rule.params : {};
  const now = nowIso();

  const res = await d1
    .prepare(
      `INSERT INTO alert_rules (kind, name, enabled, scope, params, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(kind, name, enabled, JSON.stringify(scope), JSON.stringify(params), now, now)
    .run();

  const createdId = Number(res.meta.last_row_id);
  const row = await d1
    .prepare('SELECT id, kind, name, enabled, scope, params, created_at, updated_at FROM alert_rules WHERE id = ?')
    .bind(createdId)
    .first<Record<string, unknown>>();
  if (!row) {
    throw new Error('failed to load created alert rule');
  }
  return normalizeAlertRuleRow(row);
}

export async function updateD1AlertRule(
  d1: D1DatabaseLike,
  id: number,
  patch: AlertRuleInput,
): Promise<AlertRule | null> {
  await ensureD1Schema(d1);
  const existing = await d1
    .prepare('SELECT id, kind, name, enabled, scope, params, created_at, updated_at FROM alert_rules WHERE id = ?')
    .bind(id)
    .first<Record<string, unknown>>();
  if (!existing) return null;

  const nextName = 'name' in patch ? (typeof patch.name === 'string' ? patch.name : '') : String(existing.name ?? '');
  const nextEnabled =
    'enabled' in patch ? (patch.enabled ? 1 : 0) : Number(existing.enabled ?? 1);
  const nextScope =
    'scope' in patch && patch.scope && typeof patch.scope === 'object' && !Array.isArray(patch.scope)
      ? JSON.stringify(patch.scope)
      : String(existing.scope ?? '{"mode":"all","ids":[]}');
  const nextParams =
    'params' in patch && patch.params && typeof patch.params === 'object' && !Array.isArray(patch.params)
      ? JSON.stringify(patch.params)
      : String(existing.params ?? '{}');
  const now = nowIso();

  await d1
    .prepare(
      `UPDATE alert_rules
       SET name = ?, enabled = ?, scope = ?, params = ?, updated_at = ?
       WHERE id = ?`,
    )
    .bind(nextName, nextEnabled, nextScope, nextParams, now, id)
    .run();

  const updated = await d1
    .prepare('SELECT id, kind, name, enabled, scope, params, created_at, updated_at FROM alert_rules WHERE id = ?')
    .bind(id)
    .first<Record<string, unknown>>();
  return updated ? normalizeAlertRuleRow(updated) : null;
}

export async function deleteD1AlertRule(d1: D1DatabaseLike, id: number): Promise<boolean> {
  await ensureD1Schema(d1);
  const res = await d1.prepare('DELETE FROM alert_rules WHERE id = ?').bind(id).run();
  return (res.meta.changes ?? 0) > 0;
}

export async function listD1AlertStates(d1: D1DatabaseLike, ruleId?: number): Promise<AlertState[]> {
  const { results } = await withD1SchemaFallback(d1, () => {
    const stmt =
      ruleId === undefined || ruleId === null
        ? d1.prepare('SELECT rule_id, client, last_notified, state, updated_at FROM alert_state ORDER BY rule_id ASC, client ASC')
        : d1
            .prepare(
              'SELECT rule_id, client, last_notified, state, updated_at FROM alert_state WHERE rule_id = ? ORDER BY rule_id ASC, client ASC',
            )
            .bind(ruleId);
    return stmt.all<Record<string, unknown>>();
  });
  return results.map(normalizeAlertStateRow);
}

/**
 * 更新或插入告警状态。`lastNotified` 为 `undefined` 时保留已有时间戳；
 * 传 `''` 或 `null` 时清空为 `NULL`。
 */
export async function upsertD1AlertState(
  d1: D1DatabaseLike,
  ruleId: number,
  client: string,
  lastNotified?: string | null,
  state?: Record<string, unknown> | null,
): Promise<void> {
  await ensureD1Schema(d1);
  const now = nowIso();
  const hasLastNotified = lastNotified !== undefined;
  const normalizedLastNotified =
    lastNotified === undefined ? null : lastNotified === null || lastNotified === '' ? null : lastNotified;
  const hasState = state !== undefined && state !== null;
  const stateJson = hasState ? JSON.stringify(state) : '{}';

  await d1
    .prepare(
      `INSERT INTO alert_state (rule_id, client, last_notified, state, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (rule_id, client) DO UPDATE SET
         last_notified = CASE WHEN ? = 1 THEN excluded.last_notified ELSE alert_state.last_notified END,
         state = CASE WHEN ? = 1 THEN excluded.state ELSE alert_state.state END,
         updated_at = excluded.updated_at`,
    )
    .bind(
      ruleId,
      client,
      normalizedLastNotified,
      stateJson,
      now,
      hasLastNotified ? 1 : 0,
      hasState ? 1 : 0,
    )
    .run();
}

async function deleteD1AlertStatesForClients(d1: D1DatabaseLike, uuids: string[]): Promise<number> {
  await ensureD1Schema(d1);
  const ids = normalizeIds(uuids);
  if (ids.length === 0) return 0;
  const placeholders = buildInPlaceholders(ids.length);
  const res = await d1
    .prepare(`DELETE FROM alert_state WHERE client IN (${placeholders})`)
    .bind(...ids)
    .run();
  return res.meta.changes ?? 0;
}

export async function pruneD1ClientReferencesForClients(
  d1: D1DatabaseLike,
  uuids: string[],
): Promise<ClientReferenceCleanupResult> {
  await ensureD1Schema(d1);
  const ids = normalizeIds(uuids);
  if (ids.length === 0) {
    return { ping_tasks_updated: 0, alert_rules_updated: 0, agent_policy_deleted: 0 };
  }
  const removeSet = new Set(ids);

  const rules = await listD1AlertRules(d1);
  let alertRulesUpdated = 0;
  const now = nowIso();
  for (const rule of rules) {
    if (rule.scope.mode !== 'servers') continue;
    const filteredIds = rule.scope.ids.filter(id => !removeSet.has(id));
    if (filteredIds.length === rule.scope.ids.length) continue;
    const nextScope: AlertScope = { ...rule.scope, ids: filteredIds };
    await d1
      .prepare('UPDATE alert_rules SET scope = ?, updated_at = ? WHERE id = ?')
      .bind(JSON.stringify(nextScope), now, rule.id)
      .run();
    alertRulesUpdated += 1;
  }

  const placeholders = buildInPlaceholders(ids.length);
  const policyRes = await d1
    .prepare(`DELETE FROM agent_policy WHERE scope = 'server' AND scope_id IN (${placeholders})`)
    .bind(...ids)
    .run();

  const tasks = await listD1PingTasks(d1);
  let pingTasksUpdated = 0;
  for (const task of tasks) {
    if (task.all_clients || !task.id) continue;
    const filtered = task.clients.filter(id => !removeSet.has(id));
    if (filtered.length === task.clients.length) continue;
    await d1
      .prepare('UPDATE ping_tasks SET clients = ? WHERE id = ?')
      .bind(JSON.stringify(filtered), task.id)
      .run();
    pingTasksUpdated += 1;
  }

  return {
    ping_tasks_updated: pingTasksUpdated,
    alert_rules_updated: alertRulesUpdated,
    agent_policy_deleted: policyRes.meta.changes ?? 0,
  };
}

// ---------- Audit Logs ----------

export async function listD1AuditLogsPaged(
  d1: D1DatabaseLike,
  page = 1,
  limit = 50,
  filter: AuditLogsFilter = {},
): Promise<AuditLogsPage> {
  const safePage = Math.max(Math.floor(page || 1), 1);
  const safeLimit = Math.min(Math.max(Math.floor(limit || 50), 1), 500);
  const actionFilter = (filter.action ?? '').trim();
  const searchText = (filter.search ?? '').trim().slice(0, 200);

  const whereClauses: string[] = [];
  const params: unknown[] = [];

  if (actionFilter) {
    whereClauses.push('action = ?');
    params.push(actionFilter);
  }
  if (searchText) {
    const pattern = `%${escapeSqlLike(searchText)}%`;
    whereClauses.push(
      "(CAST(id AS TEXT) LIKE ? ESCAPE '\\' OR user LIKE ? ESCAPE '\\' OR action LIKE ? ESCAPE '\\' OR detail LIKE ? ESCAPE '\\')",
    );
    params.push(pattern, pattern, pattern, pattern);
  }

  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(' AND ')}` : '';
  const offset = (safePage - 1) * safeLimit;
  const readDb = getD1ReadSession(d1);

  const { results: rawRows } = await withD1SchemaFallback(d1, () =>
    readDb
      .prepare(
        `SELECT id, time, user, action, detail, level
         FROM audit_logs
         ${whereSql}
         ORDER BY time DESC, id DESC
         LIMIT ? OFFSET ?`,
      )
      .bind(...params, safeLimit + 1, offset)
      .all<Record<string, unknown>>(),
  );

  const hasMore = rawRows.length > safeLimit;
  const logs: AuditLogEntry[] = rawRows.slice(0, safeLimit).map(row => ({
    id: Number(row.id),
    time: String(row.time ?? ''),
    user: String(row.user ?? ''),
    action: String(row.action ?? ''),
    detail: String(row.detail ?? ''),
    level: String(row.level ?? 'info'),
  }));

  // 本页已经到底时可直接推算总数，否则按同样的筛选条件计数。
  let total = offset + logs.length;
  if (hasMore || (offset > 0 && logs.length === 0)) {
    const row = await readDb
      .prepare(`SELECT COUNT(*) AS total FROM audit_logs ${whereSql}`)
      .bind(...params)
      .first<{ total: number }>();
    total = Number(row?.total ?? total);
  }

  const { results: actionRows } = await readDb
    .prepare("SELECT DISTINCT action FROM audit_logs WHERE action <> '' ORDER BY action ASC")
    .all<{ action: string }>();

  return {
    logs,
    total,
    has_more: hasMore,
    actions: actionRows.map(row => String(row.action)),
  };
}

export async function insertD1AuditLog(
  d1: D1DatabaseLike,
  user: string,
  action: string,
  detail: string,
  level = 'info',
): Promise<void> {
  await ensureD1Schema(d1);
  await d1
    .prepare('INSERT INTO audit_logs (time, user, action, detail, level) VALUES (?, ?, ?, ?, ?)')
    .bind(nowIso(), user ?? '', action ?? '', detail ?? '', level || 'info')
    .run();
}

export async function deleteD1OldAuditLogs(
  d1: D1DatabaseLike,
  beforeTime: string,
  options: DeleteOldRowsOptions = {},
): Promise<{ audit_logs: number; has_more: boolean }> {
  await ensureD1Schema(d1);
  const deleteLimit = Math.min(Math.max(Math.floor(options.maxBatches ?? 200), 1), 1000) * 100;
  const cutoffIso = toIsoTimestamp(beforeTime);

  const res = await d1
    .prepare(
      `DELETE FROM audit_logs
       WHERE id IN (
         SELECT id FROM audit_logs
         WHERE time < ?
         ORDER BY time ASC, id ASC
         LIMIT ?
       )`,
    )
    .bind(cutoffIso, deleteLimit)
    .run();

  const deleted = res.meta.changes ?? 0;
  let hasMore = false;
  if (deleted >= deleteLimit) {
    const remaining = await d1
      .prepare('SELECT 1 AS found FROM audit_logs WHERE time < ? LIMIT 1')
      .bind(cutoffIso)
      .first<{ found: number }>();
    hasMore = Boolean(remaining?.found);
  }

  return {
    audit_logs: deleted,
    has_more: hasMore,
  };
}


// ---------- Clients & Enrollment ----------

function normalizeClientRow(row: Record<string, unknown>): Client {
  return {
    uuid: String(row.uuid ?? ''),
    token_hash: String(row.token_hash ?? ''),
    token_last_used_at: row.token_last_used_at == null ? null : String(row.token_last_used_at),
    token_last_used_ip: String(row.token_last_used_ip ?? ''),
    token_rotated_at: row.token_rotated_at == null ? null : String(row.token_rotated_at),
    name: String(row.name ?? ''),
    cpu_name: String(row.cpu_name ?? ''),
    virtualization: String(row.virtualization ?? ''),
    arch: String(row.arch ?? ''),
    cpu_cores: Number(row.cpu_cores ?? 0),
    os: String(row.os ?? ''),
    kernel_version: String(row.kernel_version ?? ''),
    gpu_name: String(row.gpu_name ?? ''),
    ipv4: String(row.ipv4 ?? ''),
    ipv6: String(row.ipv6 ?? ''),
    region: String(row.region ?? ''),
    public_remark: String(row.public_remark ?? ''),
    mem_total: Number(row.mem_total ?? 0),
    swap_total: Number(row.swap_total ?? 0),
    disk_total: Number(row.disk_total ?? 0),
    version: String(row.version ?? ''),
    price: Number(row.price ?? 0),
    billing_cycle: Number(row.billing_cycle ?? 0),
    auto_renewal: Number(row.auto_renewal ?? 0) !== 0,
    currency: String(row.currency ?? '$'),
    expired_at: row.expired_at == null ? null : String(row.expired_at),
    group: String(row.group ?? ''),
    tags: String(row.tags ?? ''),
    hidden: Number(row.hidden ?? 0) !== 0,
    traffic_limit: Number(row.traffic_limit ?? 0),
    traffic_limit_type: String(row.traffic_limit_type ?? 'sum'),
    traffic_reset_day: Number(row.traffic_reset_day ?? 1),
    sort_order: Number(row.sort_order ?? 0),
    created_at: String(row.created_at ?? ''),
    updated_at: String(row.updated_at ?? ''),
  };
}

function normalizePublicClientRow(row: Record<string, unknown>): PublicClientRow {
  const full = normalizeClientRow(row);
  return {
    uuid: full.uuid,
    name: full.name,
    cpu_name: full.cpu_name,
    virtualization: full.virtualization,
    arch: full.arch,
    cpu_cores: full.cpu_cores,
    os: full.os,
    kernel_version: full.kernel_version,
    gpu_name: full.gpu_name,
    ipv4: full.ipv4,
    ipv6: full.ipv6,
    region: full.region,
    public_remark: full.public_remark,
    mem_total: full.mem_total,
    swap_total: full.swap_total,
    disk_total: full.disk_total,
    version: full.version,
    price: full.price,
    billing_cycle: full.billing_cycle,
    auto_renewal: full.auto_renewal,
    currency: full.currency,
    expired_at: full.expired_at,
    group: full.group,
    tags: full.tags,
    hidden: full.hidden,
    traffic_limit: full.traffic_limit,
    traffic_limit_type: full.traffic_limit_type,
    traffic_reset_day: full.traffic_reset_day,
    sort_order: full.sort_order,
    created_at: full.created_at,
    updated_at: full.updated_at,
  };
}

export async function createD1Enrollment(d1: D1DatabaseLike, uuid: string, code: string): Promise<boolean> {
  await ensureD1Schema(d1);
  const exists = await d1.prepare('SELECT 1 AS found FROM clients WHERE uuid = ? LIMIT 1').bind(uuid).first();
  if (!exists) return false;
  const hash = await hashAgentToken(code);
  const now = nowIso();
  const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
  await d1.prepare('DELETE FROM enrollment_tokens WHERE client = ? OR expires_at <= ?').bind(uuid, now).run();
  await d1
    .prepare('INSERT INTO enrollment_tokens (token_hash, client, expires_at) VALUES (?, ?, ?)')
    .bind(hash, uuid, expiresAt)
    .run();
  return true;
}

export async function enrollD1Client(d1: D1DatabaseLike, code: string, tokenHash: string): Promise<boolean> {
  await ensureD1Schema(d1);
  if (!/^sha256:[0-9a-f]{64}$/.test(tokenHash)) return false;
  const hash = await hashAgentToken(code);
  const now = nowIso();
  const tokenRow = await d1
    .prepare('SELECT client FROM enrollment_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? LIMIT 1')
    .bind(hash, now)
    .first<{ client: string }>();
  if (!tokenRow?.client) return false;

  const markRes = await d1
    .prepare('UPDATE enrollment_tokens SET used_at = ? WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?')
    .bind(now, hash, now)
    .run();
  if ((markRes.meta.changes ?? 0) === 0) return false;

  const clientRes = await d1
    .prepare('UPDATE clients SET pending_token_hash = ? WHERE uuid = ?')
    .bind(tokenHash, tokenRow.client)
    .run();
  return (clientRes.meta.changes ?? 0) > 0;
}

export async function getD1EnrollmentClientUuid(d1: D1DatabaseLike, code: string): Promise<string | null> {
  const hash = await hashAgentToken(code);
  const now = nowIso();
  const row = await withD1SchemaFallback(d1, () =>
    d1
      .prepare('SELECT client FROM enrollment_tokens WHERE token_hash = ? AND used_at IS NULL AND expires_at > ? LIMIT 1')
      .bind(hash, now)
      .first<{ client: string }>(),
  );
  return row?.client ?? null;
}

export async function rotateD1ClientToken(
  d1: D1DatabaseLike,
  uuid: string,
  tokenHash: string | null = null,
): Promise<Client | null> {
  await ensureD1Schema(d1);
  const now = nowIso();
  const res = await d1
    .prepare(
      `UPDATE clients
       SET pending_token_hash = NULL,
           token_hash = ?,
           token_last_used_at = NULL,
           token_last_used_ip = '',
           token_rotated_at = ?,
           updated_at = ?
       WHERE uuid = ?`,
    )
    .bind(tokenHash, now, now, uuid)
    .run();
  if ((res.meta.changes ?? 0) === 0) return null;
  return getD1Client(d1, uuid);
}

export async function getD1Client(d1: D1DatabaseLike, uuid: string): Promise<Client | null> {
  const row = await withD1SchemaFallback(d1, () =>
    d1.prepare('SELECT * FROM clients WHERE uuid = ? LIMIT 1').bind(uuid).first<Record<string, unknown>>(),
  );
  return row ? normalizeClientRow(row) : null;
}

export async function getD1ClientsByIds(d1: D1DatabaseLike, uuids: string[]): Promise<Client[]> {
  const ids = normalizeIds(uuids);
  if (ids.length === 0) return [];
  const placeholders = buildInPlaceholders(ids.length);
  const { results } = await withD1SchemaFallback(d1, () =>
    d1
      .prepare(`SELECT * FROM clients WHERE uuid IN (${placeholders})`)
      .bind(...ids)
      .all<Record<string, unknown>>(),
  );
  const map = new Map(results.map(r => [String(r.uuid), normalizeClientRow(r)]));
  return ids.map(id => map.get(id)).filter((c): c is Client => Boolean(c));
}

export async function getD1ClientIdentityByToken(d1: D1DatabaseLike, token: string): Promise<ClientIdentity | null> {
  const tokenHash = await hashAgentToken(token);
  if (!tokenHash) return null;

  const row = await withD1SchemaFallback(d1, () =>
    d1
      .prepare(
        `SELECT uuid, token_last_used_ip, token_rotated_at, created_at, name, "group", pending_token_hash
         FROM clients
         WHERE token_hash = ? OR pending_token_hash = ?
         LIMIT 1`,
      )
      .bind(tokenHash, tokenHash)
      .first<Record<string, unknown>>(),
  );
  if (!row) return null;

  let tokenRotatedAt = row.token_rotated_at == null ? null : String(row.token_rotated_at);
  if (row.pending_token_hash === tokenHash) {
    const now = nowIso();
    await d1
      .prepare(
        `UPDATE clients
         SET token_hash = pending_token_hash,
             pending_token_hash = NULL,
             token_rotated_at = ?,
             updated_at = ?
         WHERE uuid = ? AND pending_token_hash = ?`,
      )
      .bind(now, now, String(row.uuid ?? ''), tokenHash)
      .run();
    tokenRotatedAt = now;
  }

  return {
    uuid: String(row.uuid ?? ''),
    token_last_used_ip: String(row.token_last_used_ip ?? ''),
    token_rotated_at: tokenRotatedAt,
    created_at: String(row.created_at ?? ''),
    name: String(row.name ?? ''),
    group: String(row.group ?? ''),
  };
}

export async function getD1ClientCreateConflict(
  d1: D1DatabaseLike,
  uuid: string,
  token: string,
): Promise<'uuid' | 'token' | null> {
  const uuidHit = await withD1SchemaFallback(d1, () =>
    d1.prepare('SELECT 1 FROM clients WHERE uuid = ? LIMIT 1').bind(uuid).first(),
  );
  if (uuidHit) return 'uuid';
  const tokenHash = await hashAgentToken(token);
  if (tokenHash) {
    const tokenHit = await d1.prepare('SELECT 1 FROM clients WHERE token_hash = ? LIMIT 1').bind(tokenHash).first();
    if (tokenHit) return 'token';
  }
  return null;
}

export async function listD1Clients(d1: D1DatabaseLike): Promise<Client[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    d1
      .prepare('SELECT * FROM clients ORDER BY sort_order ASC, LOWER(name) ASC, created_at ASC')
      .all<Record<string, unknown>>(),
  );
  return results.map(r => ({ ...normalizeClientRow(r), token_hash: '' }));
}

const PUBLIC_CLIENT_COLUMNS = [
  'uuid', 'name', 'cpu_name', 'virtualization', 'arch', 'cpu_cores',
  'os', 'kernel_version', 'gpu_name', 'ipv4', 'ipv6', 'region',
  'public_remark', 'mem_total', 'swap_total', 'disk_total', 'version',
  'price', 'billing_cycle', 'auto_renewal', 'currency', 'expired_at',
  '"group"', 'tags', 'hidden', 'traffic_limit', 'traffic_limit_type',
  'traffic_reset_day', 'sort_order', 'created_at', 'updated_at',
].join(', ');

export async function listD1PublicClientRows(d1: D1DatabaseLike): Promise<PublicClientRow[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare(`SELECT ${PUBLIC_CLIENT_COLUMNS} FROM clients WHERE hidden = 0 ORDER BY sort_order ASC, LOWER(name) ASC, created_at ASC`)
      .all<Record<string, unknown>>(),
  );
  return results.map(normalizePublicClientRow);
}

export async function listD1ScheduledClientRows(d1: D1DatabaseLike): Promise<ScheduledClientRow[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare('SELECT uuid, name, created_at, expired_at, "group" FROM clients ORDER BY sort_order ASC, LOWER(name) ASC, created_at ASC')
      .all<Record<string, unknown>>(),
  );
  return results.map(r => ({
    uuid: String(r.uuid ?? ''),
    name: String(r.name ?? ''),
    created_at: String(r.created_at ?? ''),
    expired_at: r.expired_at == null ? null : String(r.expired_at),
    group: String(r.group ?? ''),
  }));
}

export async function getD1ScheduledClientRowsByIds(d1: D1DatabaseLike, uuids: string[]): Promise<ScheduledClientRow[]> {
  const ids = normalizeIds(uuids);
  if (ids.length === 0) return [];
  const placeholders = buildInPlaceholders(ids.length);
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare(`SELECT uuid, name, created_at, expired_at, "group" FROM clients WHERE uuid IN (${placeholders})`)
      .bind(...ids)
      .all<Record<string, unknown>>(),
  );
  const map = new Map(
    results.map(r => [
      String(r.uuid ?? ''),
      {
        uuid: String(r.uuid ?? ''),
        name: String(r.name ?? ''),
        created_at: String(r.created_at ?? ''),
        expired_at: r.expired_at == null ? null : String(r.expired_at),
        group: String(r.group ?? ''),
      },
    ]),
  );
  return ids.map(id => map.get(id)).filter((r): r is ScheduledClientRow => Boolean(r));
}

export async function listD1ClientIds(d1: D1DatabaseLike): Promise<string[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    d1.prepare('SELECT uuid FROM clients').all<{ uuid: string }>(),
  );
  return results.map(r => String(r.uuid));
}

export async function createD1Client(d1: D1DatabaseLike, client: Partial<Client>): Promise<Client> {
  await ensureD1Schema(d1);
  const uuid = (client.uuid || '').trim() || crypto.randomUUID();
  const tokenHash =
    typeof client.token_hash === 'string' && /^sha256:[0-9a-f]{64}$/.test(client.token_hash)
      ? client.token_hash
      : null;
  const maxOrderRow = await d1.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM clients').first<{ next_order: number }>();
  const sortOrder = typeof client.sort_order === 'number' && Number.isFinite(client.sort_order)
    ? Math.trunc(client.sort_order)
    : Number(maxOrderRow?.next_order ?? 1);
  const resetDay = Math.min(Math.max(Math.trunc(Number(client.traffic_reset_day ?? 1)), 1), 31);
  const now = nowIso();

  await d1
    .prepare(
      `INSERT INTO clients (
         uuid, token_hash, token_rotated_at, name, "group", hidden, sort_order,
         traffic_limit_type, traffic_reset_day, created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      uuid,
      tokenHash,
      now,
      String(client.name ?? ''),
      String(client.group ?? ''),
      client.hidden ? 1 : 0,
      sortOrder,
      (client.traffic_limit_type || 'sum').trim() || 'sum',
      resetDay,
      now,
      now,
    )
    .run();

  const created = await getD1Client(d1, uuid);
  if (!created) throw new Error('failed to load created client');
  return created;
}

export async function updateD1ClientAndReturn(
  d1: D1DatabaseLike,
  uuid: string,
  data: Partial<Client> | Record<string, unknown>,
): Promise<Client | null> {
  await ensureD1Schema(d1);
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null;
  const existing = await getD1Client(d1, uuid);
  if (!existing) return null;

  const patch = data as Record<string, unknown>;
  const sets: string[] = [];
  const vals: unknown[] = [];

  const textFields = [
    'name', 'cpu_name', 'virtualization', 'arch', 'os', 'kernel_version',
    'gpu_name', 'ipv4', 'ipv6', 'region', 'public_remark', 'version',
    'currency', 'group', 'tags', 'traffic_limit_type',
  ];
  for (const field of textFields) {
    if (field in patch) {
      sets.push(field === 'group' ? '"group" = ?' : `${field} = ?`);
      vals.push(patch[field] == null ? '' : String(patch[field]));
    }
  }
  const intFields = ['cpu_cores', 'mem_total', 'swap_total', 'disk_total', 'billing_cycle', 'traffic_limit', 'sort_order'];
  for (const field of intFields) {
    if (field in patch) {
      sets.push(`${field} = ?`);
      const n = Number(patch[field] ?? 0);
      vals.push(Number.isFinite(n) ? Math.trunc(n) : 0);
    }
  }
  if ('price' in patch) {
    sets.push('price = ?');
    const n = Number(patch.price ?? 0);
    vals.push(Number.isFinite(n) ? n : 0);
  }
  if ('auto_renewal' in patch) {
    sets.push('auto_renewal = ?');
    const v = patch.auto_renewal;
    vals.push(v === true || v === 1 || v === 'true' || v === '1' ? 1 : 0);
  }
  if ('hidden' in patch) {
    sets.push('hidden = ?');
    const v = patch.hidden;
    vals.push(v === true || v === 1 || v === 'true' || v === '1' ? 1 : 0);
  }
  if ('expired_at' in patch) {
    sets.push('expired_at = ?');
    vals.push(patch.expired_at == null || patch.expired_at === '' ? null : String(patch.expired_at));
  }
  if ('traffic_reset_day' in patch) {
    sets.push('traffic_reset_day = ?');
    const n = Math.trunc(Number(patch.traffic_reset_day ?? 1));
    vals.push(Math.min(Math.max(Number.isFinite(n) ? n : 1, 1), 31));
  }

  sets.push('updated_at = ?');
  vals.push(nowIso());
  vals.push(uuid);

  await d1.prepare(`UPDATE clients SET ${sets.join(', ')} WHERE uuid = ?`).bind(...vals).run();
  return getD1Client(d1, uuid);
}

export async function updateD1Client(
  d1: D1DatabaseLike,
  uuid: string,
  data: Partial<Client> | Record<string, unknown>,
): Promise<boolean> {
  return (await updateD1ClientAndReturn(d1, uuid, data)) !== null;
}

export async function markD1ClientTokenUsed(
  d1: D1DatabaseLike,
  uuid: string,
  ip = '',
): Promise<MarkClientTokenUsedResult> {
  await ensureD1Schema(d1);
  const row = await d1
    .prepare('SELECT token_last_used_at, token_last_used_ip FROM clients WHERE uuid = ? LIMIT 1')
    .bind(uuid)
    .first<{ token_last_used_at: string | null; token_last_used_ip: string }>();
  if (!row) return { updated: false, previous_ip: null };

  const lastUsedMs = row.token_last_used_at ? Date.parse(row.token_last_used_at) : 0;
  if (lastUsedMs && Date.now() - lastUsedMs < 15 * 60 * 1000) {
    return { updated: false, previous_ip: null };
  }

  const normalizedIp = ip.trim().slice(0, 128);
  const nextIp = normalizedIp || row.token_last_used_ip || '';
  const res = await d1
    .prepare('UPDATE clients SET token_last_used_at = ?, token_last_used_ip = ? WHERE uuid = ?')
    .bind(nowIso(), nextIp, uuid)
    .run();
  return {
    updated: (res.meta.changes ?? 0) > 0,
    previous_ip: row.token_last_used_ip ? String(row.token_last_used_ip) : null,
  };
}

export async function deleteD1Clients(d1: D1DatabaseLike, uuids: string[]): Promise<number> {
  await ensureD1Schema(d1);
  const ids = normalizeIds(uuids);
  if (ids.length === 0) return 0;
  const placeholders = buildInPlaceholders(ids.length);
  await deleteD1AlertStatesForClients(d1, ids);
  await deleteD1TrafficForClients(d1, ids);
  const res = await d1.prepare(`DELETE FROM clients WHERE uuid IN (${placeholders})`).bind(...ids).run();
  return res.meta.changes ?? 0;
}

export async function reorderD1Clients(d1: D1DatabaseLike, orderedUuids: string[]): Promise<number> {
  await ensureD1Schema(d1);
  const ids = normalizeIds(orderedUuids);
  if (ids.length === 0) return 0;
  const all = await listD1Clients(d1);
  const allIds = new Set(all.map(c => c.uuid));
  for (const id of ids) {
    if (!allIds.has(id)) throw new Error('Client uuid does not exist');
  }
  const rest = all.filter(c => !ids.includes(c.uuid)).map(c => c.uuid);
  const finalOrder = [...ids, ...rest];
  const currentOrder = new Map(all.map(c => [c.uuid, c.sort_order ?? 0]));
  const now = nowIso();
  const statements: D1PreparedStatementLike[] = [];
  for (let i = 0; i < finalOrder.length; i += 1) {
    const id = finalOrder[i];
    const nextOrder = i + 1;
    if (currentOrder.get(id) !== nextOrder) {
      statements.push(
        d1.prepare('UPDATE clients SET sort_order = ?, updated_at = ? WHERE uuid = ?').bind(nextOrder, now, id),
      );
    }
  }
  await runD1Batch(d1, statements);
  return statements.length;
}

// ---------- Ping Tasks ----------

function normalizePingTaskRow(row: Record<string, unknown>): PingTask {
  return {
    id: Number(row.id),
    name: String(row.name ?? ''),
    clients: parseJsonStringArray(row.clients),
    all_clients: Number(row.all_clients ?? 0) !== 0,
    type: String(row.type ?? 'icmp'),
    target: String(row.target ?? ''),
    interval_sec: Number(row.interval_sec ?? 60),
    timeout_ms: Number(row.timeout_ms ?? 1000),
    sort_order: Number(row.sort_order ?? 0),
  };
}

export async function listD1PingTasks(d1: D1DatabaseLike): Promise<PingTask[]> {
  const { results } = await withD1SchemaFallback(d1, () =>
    getD1ReadSession(d1)
      .prepare('SELECT id, name, clients, all_clients, type, target, interval_sec, timeout_ms, sort_order FROM ping_tasks ORDER BY sort_order ASC, id ASC')
      .all<Record<string, unknown>>(),
  );
  return results.map(normalizePingTaskRow);
}

export async function createD1PingTask(d1: D1DatabaseLike, task: PingTask): Promise<PingTask> {
  await ensureD1Schema(d1);
  const maxRow = await d1.prepare('SELECT COALESCE(MAX(sort_order), 0) + 1 AS next_order FROM ping_tasks').first<{ next_order: number }>();
  const sortOrder = task.sort_order && task.sort_order > 0 ? Math.trunc(task.sort_order) : Number(maxRow?.next_order ?? 1);
  const timeoutMs = Math.min(Math.max(Math.trunc(Number(task.timeout_ms ?? 1000)), 100), 5000);
  const res = await d1
    .prepare(
      `INSERT INTO ping_tasks (name, clients, all_clients, type, target, interval_sec, timeout_ms, sort_order)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      String(task.name ?? ''),
      JSON.stringify(Array.isArray(task.clients) ? task.clients : []),
      task.all_clients ? 1 : 0,
      String(task.type || 'icmp'),
      String(task.target ?? ''),
      Math.trunc(Number(task.interval_sec ?? 60)),
      timeoutMs,
      sortOrder,
    )
    .run();
  const row = await d1
    .prepare('SELECT * FROM ping_tasks WHERE id = ? LIMIT 1')
    .bind(Number(res.meta.last_row_id))
    .first<Record<string, unknown>>();
  if (!row) throw new Error('failed to load created ping task');
  return normalizePingTaskRow(row);
}

export async function updateD1PingTaskAndReturn(
  d1: D1DatabaseLike,
  id: number,
  task: Partial<PingTask>,
): Promise<PingTask | null> {
  await ensureD1Schema(d1);
  const existingRow = await d1.prepare('SELECT * FROM ping_tasks WHERE id = ? LIMIT 1').bind(id).first<Record<string, unknown>>();
  if (!existingRow) return null;
  const existing = normalizePingTaskRow(existingRow);

  const nextName = task.name !== undefined ? String(task.name) : existing.name;
  const nextClients = Array.isArray(task.clients) ? task.clients : existing.clients;
  const nextAllClients = task.all_clients !== undefined ? Boolean(task.all_clients) : existing.all_clients;
  const nextType = task.type !== undefined ? String(task.type) : existing.type;
  const nextTarget = task.target !== undefined ? String(task.target) : existing.target;
  const nextInterval = task.interval_sec !== undefined ? Math.trunc(Number(task.interval_sec)) : existing.interval_sec;
  const nextTimeout = Math.min(
    Math.max(task.timeout_ms !== undefined ? Math.trunc(Number(task.timeout_ms)) : existing.timeout_ms, 100),
    5000,
  );

  await d1
    .prepare(
      `UPDATE ping_tasks
       SET name = ?, clients = ?, all_clients = ?, type = ?, target = ?, interval_sec = ?, timeout_ms = ?
       WHERE id = ?`,
    )
    .bind(nextName, JSON.stringify(nextClients), nextAllClients ? 1 : 0, nextType, nextTarget, nextInterval, nextTimeout, id)
    .run();
  const updated = await d1.prepare('SELECT * FROM ping_tasks WHERE id = ? LIMIT 1').bind(id).first<Record<string, unknown>>();
  return updated ? normalizePingTaskRow(updated) : null;
}

export async function setD1ClientPingAssignment(
  d1: D1DatabaseLike,
  client: string,
  desired: number[],
  base: number[],
): Promise<ClientPingAssignmentResult> {
  await ensureD1Schema(d1);
  const trimmedClient = String(client ?? '').trim();
  if (!trimmedClient || !Array.isArray(desired) || !Array.isArray(base)) {
    return { ok: false, status: 400, error: '任务列表格式不对' };
  }
  const desiredSet = new Set(desired.map(Number).filter(n => Number.isInteger(n) && n > 0));
  const baseSet = new Set(base.map(Number).filter(n => Number.isInteger(n) && n > 0));
  const changedIds = [...new Set([...desiredSet, ...baseSet])].filter(id => desiredSet.has(id) !== baseSet.has(id)).sort((a, b) => a - b);
  if (changedIds.length > 40) {
    return { ok: false, status: 400, error: '一次最多调整 40 个任务' };
  }

  const clientExists = await d1.prepare('SELECT 1 FROM clients WHERE uuid = ? LIMIT 1').bind(trimmedClient).first();
  if (!clientExists) {
    return { ok: false, status: 404, error: '服务器不存在，可能已被删除' };
  }

  const allTasks = await listD1PingTasks(d1);
  const taskMap = new Map(allTasks.map(t => [t.id!, t]));

  for (const taskId of changedIds) {
    const task = taskMap.get(taskId);
    if (!task) {
      if (desiredSet.has(taskId)) {
        return { ok: false, status: 400, error: '有任务已被删除，请刷新后重试' };
      }
      continue;
    }
    if (task.all_clients) {
      return { ok: false, status: 400, error: '全局任务不能按服务器调整' };
    }
    if (desiredSet.has(taskId) && !task.clients.includes(trimmedClient) && task.clients.length >= 500) {
      return { ok: false, status: 400, error: '任务最多绑定 500 台服务器' };
    }
  }

  const updated: PingTask[] = [];
  const statements: D1PreparedStatementLike[] = [];
  for (const taskId of changedIds) {
    const task = taskMap.get(taskId);
    if (!task) continue;
    const hasClient = task.clients.includes(trimmedClient);
    let nextClients: string[] | null = null;
    if (desiredSet.has(taskId) && !hasClient) {
      nextClients = [...task.clients, trimmedClient];
    } else if (!desiredSet.has(taskId) && hasClient) {
      nextClients = task.clients.filter(c => c !== trimmedClient);
    }
    if (nextClients !== null) {
      statements.push(
        d1.prepare('UPDATE ping_tasks SET clients = ? WHERE id = ?').bind(JSON.stringify(nextClients), taskId),
      );
      updated.push({ ...task, clients: nextClients });
    }
  }
  await runD1Batch(d1, statements);

  return { ok: true, tasks: updated };
}

export async function reorderD1PingTasks(d1: D1DatabaseLike, orderedIds: number[]): Promise<number> {
  await ensureD1Schema(d1);
  const seen = new Set<number>();
  const finalIds: number[] = [];
  for (const raw of orderedIds) {
    const id = Math.trunc(Number(raw));
    if (id > 0 && !seen.has(id)) {
      seen.add(id);
      finalIds.push(id);
    }
  }
  if (finalIds.length === 0) return 0;

  const all = await listD1PingTasks(d1);
  const existingMap = new Map(all.map(t => [t.id!, t.sort_order ?? 0]));
  for (const id of finalIds) {
    if (!existingMap.has(id)) throw new Error('Ping task id does not exist');
  }
  for (const task of all) {
    if (task.id && !seen.has(task.id)) finalIds.push(task.id);
  }

  const statements: D1PreparedStatementLike[] = [];
  for (let i = 0; i < finalIds.length; i += 1) {
    const id = finalIds[i];
    const nextOrder = i + 1;
    if (existingMap.get(id) !== nextOrder) {
      statements.push(
        d1.prepare('UPDATE ping_tasks SET sort_order = ? WHERE id = ?').bind(nextOrder, id),
      );
    }
  }
  await runD1Batch(d1, statements);
  return statements.length;
}

export async function deleteD1PingTask(d1: D1DatabaseLike, id: number): Promise<PingTask | null> {
  await ensureD1Schema(d1);
  const row = await d1.prepare('SELECT * FROM ping_tasks WHERE id = ? LIMIT 1').bind(id).first<Record<string, unknown>>();
  if (!row) return null;
  await d1.prepare('DELETE FROM ping_tasks WHERE id = ?').bind(id).run();
  return normalizePingTaskRow(row);
}

// ============ 流量统计（主业务库 DB） ============

const TRAFFIC_DAILY_RETENTION_DAYS = 62;
const TRAFFIC_IN_CLAUSE_CHUNK_SIZE = 90;
const MAX_TRAFFIC_SAMPLES_PER_CALL = 500;
const MAX_TRAFFIC_INTERFACES = 128;
const MAX_TRAFFIC_COUNTER = 1_000_000_000_000_000;

export interface D1TrafficSamplePayload {
  ts: number;
  boot: number;
  scope: string;
  utc_offset: number;
  interfaces: Record<string, { up: number; down: number }>;
}

function trafficSafeInt(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function trafficNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function trafficDateWithOffset(tsMs: number, offsetSec: number): string {
  const clampedOffset = Math.min(Math.max(Math.trunc(offsetSec || 0), -43_200), 50_400);
  return new Date(tsMs + clampedOffset * 1000).toISOString().slice(0, 10);
}

function trafficDateDaysAgo(nowMs: number, days: number): string {
  return new Date(nowMs - days * 86_400_000).toISOString().slice(0, 10);
}

function chunkClientIds(items: string[], size: number): string[][] {
  const chunks: string[][] = [];
  for (let i = 0; i < items.length; i += size) {
    chunks.push(items.slice(i, i + size));
  }
  return chunks;
}

function parseTrafficInterfacesJson(raw: string | null | undefined): Record<string, { up: number; down: number }> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, { up: number; down: number }> = {};
    for (const [name, entry] of Object.entries(parsed as Record<string, unknown>)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const rec = entry as { up?: unknown; down?: unknown };
      const up = trafficNullableNumber(rec.up);
      const down = trafficNullableNumber(rec.down);
      if (up === null || down === null) continue;
      out[name] = {
        up: Math.min(Math.max(Math.trunc(up), 0), MAX_TRAFFIC_COUNTER),
        down: Math.min(Math.max(Math.trunc(down), 0), MAX_TRAFFIC_COUNTER),
      };
    }
    return out;
  } catch {
    return {};
  }
}

export async function deleteD1TrafficForClients(d1: D1DatabaseLike, uuids: string[]): Promise<void> {
  const ids = normalizeIds(uuids);
  if (ids.length === 0) return;
  const statements: D1PreparedStatementLike[] = [];
  for (const chunk of chunkClientIds(ids, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = buildInPlaceholders(chunk.length);
    statements.push(
      d1.prepare(`DELETE FROM traffic_daily WHERE client IN (${placeholders})`).bind(...chunk),
      d1.prepare(`DELETE FROM traffic_counter_state WHERE client IN (${placeholders})`).bind(...chunk),
    );
  }
  await runD1Batch(d1, statements);
}

export async function pruneD1TrafficDaily(
  d1: D1DatabaseLike,
  now: string,
  retentionDays = TRAFFIC_DAILY_RETENTION_DAYS,
): Promise<number> {
  await ensureD1Schema(d1);
  const nowMs = Date.parse(now) || Date.now();
  const cutoff = trafficDateDaysAgo(nowMs, Math.max(1, Math.trunc(retentionDays)));
  const res = await d1
    .prepare(`DELETE FROM traffic_daily WHERE day < ?`)
    .bind(cutoff)
    .run();
  return Number(res.meta?.changes || 0);
}

export interface D1TrafficSamplesBatchItem {
  client: string;
  samples: D1TrafficSamplePayload[];
  from: string;
  to: string;
}

export async function applyD1TrafficSamplesBatch(
  d1: D1DatabaseLike,
  items: readonly D1TrafficSamplesBatchItem[],
): Promise<Record<string, { up: number; down: number; applied: number }>> {
  const out: Record<string, { up: number; down: number; applied: number }> = {};
  const validItems = items
    .map(item => ({
      client: item.client.trim(),
      samples: Array.isArray(item.samples) ? item.samples : [],
      from: item.from.trim(),
      to: item.to.trim(),
    }))
    .filter(item => item.client && item.from && item.to);
  if (validItems.length === 0) return out;

  await ensureD1Schema(d1);
  const nowMs = Date.now();
  const updatedAt = new Date(nowMs).toISOString();

  // 1) 一次 IN (...) 读取需要更新游标的节点状态
  const clientsWithSamples = [...new Set(validItems.filter(item => item.samples.length > 0).map(item => item.client))];
  const stateMap = new Map<string, { scope: string; boot: number; interfaces_json: string; last_ts: number; total_up: number; total_down: number }>();
  if (clientsWithSamples.length > 0) {
    for (const chunk of chunkClientIds(clientsWithSamples, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
      const placeholders = buildInPlaceholders(chunk.length);
      const res = await d1
        .prepare(`SELECT client, scope, boot, interfaces_json, last_ts, total_up, total_down FROM traffic_counter_state WHERE client IN (${placeholders})`)
        .bind(...chunk)
        .all<{ client: string; scope: string; boot: number; interfaces_json: string; last_ts: number; total_up: number; total_down: number }>();
      for (const row of res.results || []) {
        stateMap.set(row.client, row);
      }
    }
  }

  // 2) 在内存里计算所有节点的日增量与终身累计增量，按机器分组提交保证单机原子性
  const statementGroups: D1PreparedStatementLike[][] = [];
  const appliedByClient = new Map<string, number>();

  for (const item of validItems) {
    const { client, samples } = item;
    let applied = 0;
    if (samples.length > 0) {
      if (samples.length > MAX_TRAFFIC_SAMPLES_PER_CALL) {
        throw new Error('too_many_samples');
      }
      const stateRow = stateMap.get(client);
      let stScope = stateRow?.scope ?? '';
      let stBoot = trafficSafeInt(stateRow?.boot, 0);
      let stIfaces = parseTrafficInterfacesJson(stateRow?.interfaces_json);
      let stLastTs = trafficSafeInt(stateRow?.last_ts, 0);
      let addedUp = 0;
      let addedDown = 0;
      const dayDeltas = new Map<string, { up: number; down: number }>();

      for (const sample of samples) {
        if (!sample || typeof sample !== 'object' || Array.isArray(sample)) continue;
        if (typeof sample.ts !== 'number' || !Number.isFinite(sample.ts)) continue;
        if (typeof sample.scope !== 'string') continue;
        if (!sample.interfaces || typeof sample.interfaces !== 'object' || Array.isArray(sample.interfaces)) continue;

        const vTs = Math.floor(sample.ts);
        if (vTs <= 0 || vTs > nowMs + 3_600_000) continue;
        const ifaceEntries = Object.entries(sample.interfaces);
        if (ifaceEntries.length > MAX_TRAFFIC_INTERFACES) continue;
        if (vTs <= stLastTs) continue;

        const vScope = sample.scope;
        const vBoot = typeof sample.boot === 'number' && Number.isFinite(sample.boot)
          ? Math.max(Math.floor(sample.boot), 0)
          : 0;
        const vOffset = typeof sample.utc_offset === 'number' && Number.isFinite(sample.utc_offset)
          ? Math.min(Math.max(Math.floor(sample.utc_offset), -43_200), 50_400)
          : 0;
        const vDay = trafficDateWithOffset(vTs, vOffset);

        const cleanIfaces: Record<string, { up: number; down: number }> = {};
        for (const [name, cur] of ifaceEntries) {
          if (!cur || typeof cur !== 'object') continue;
          const curUp = trafficNullableNumber(cur.up);
          const curDown = trafficNullableNumber(cur.down);
          if (curUp === null || curDown === null) continue;
          cleanIfaces[name] = {
            up: Math.min(Math.max(Math.floor(curUp), 0), MAX_TRAFFIC_COUNTER),
            down: Math.min(Math.max(Math.floor(curDown), 0), MAX_TRAFFIC_COUNTER),
          };
        }

        let dUp = 0;
        let dDown = 0;
        if (stLastTs > 0 && stScope === vScope) {
          let counterRegressed = false;
          for (const [name, cur] of Object.entries(cleanIfaces)) {
            const prev = stIfaces[name];
            if (!prev) continue;
            if (cur.up < prev.up || cur.down < prev.down) {
              counterRegressed = true;
              break;
            }
          }
          const isReboot = vBoot > 0 && stBoot > 0 && Math.abs(vBoot - stBoot) > 60
            && (counterRegressed || (Math.floor(vTs / 1000) - vBoot >= 0 && Math.floor(vTs / 1000) - vBoot <= 600));

          for (const [name, cur] of Object.entries(cleanIfaces)) {
            if (isReboot) {
              dUp += cur.up;
              dDown += cur.down;
            } else {
              const prev = stIfaces[name];
              if (prev) {
                dUp += cur.up >= prev.up ? cur.up - prev.up : cur.up;
                dDown += cur.down >= prev.down ? cur.down - prev.down : cur.down;
              }
            }
          }
        }

        if (dUp > 0 || dDown > 0) {
          const existing = dayDeltas.get(vDay) ?? { up: 0, down: 0 };
          existing.up += dUp;
          existing.down += dDown;
          dayDeltas.set(vDay, existing);
          addedUp += dUp;
          addedDown += dDown;
        }

        stScope = vScope;
        if (vBoot > 0) stBoot = vBoot;
        stIfaces = cleanIfaces;
        stLastTs = vTs;
        applied += 1;
      }

      if (applied > 0) {
        const clientStatements: D1PreparedStatementLike[] = [];
        for (const [day, delta] of dayDeltas) {
          clientStatements.push(
            d1.prepare(
              `INSERT INTO traffic_daily (client, day, up, down, updated_at)
               VALUES (?, ?, ?, ?, ?)
               ON CONFLICT(client, day) DO UPDATE SET
                 up = traffic_daily.up + excluded.up,
                 down = traffic_daily.down + excluded.down,
                 updated_at = excluded.updated_at`,
            ).bind(client, day, delta.up, delta.down, updatedAt),
          );
        }
        clientStatements.push(
          d1.prepare(
            `INSERT INTO traffic_counter_state (client, scope, boot, interfaces_json, last_ts, total_up, total_down, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(client) DO UPDATE SET
               scope = excluded.scope,
               boot = excluded.boot,
               interfaces_json = excluded.interfaces_json,
               last_ts = excluded.last_ts,
               total_up = traffic_counter_state.total_up + excluded.total_up,
               total_down = traffic_counter_state.total_down + excluded.total_down,
               updated_at = excluded.updated_at`,
          ).bind(client, stScope, stBoot, JSON.stringify(stIfaces), stLastTs, addedUp, addedDown, updatedAt),
        );
        statementGroups.push(clientStatements);
      }
    }
    appliedByClient.set(client, applied);
  }

  if (statementGroups.length > 0) {
    await runD1BatchGrouped(d1, statementGroups);
  }

  // 3) 一次 GROUP BY 求和（当所有节点账期区间一致时）；账期不同时按 [minFrom, maxTo] 单次拉取后聚合，固定 1 次 RTT。
  const allClients = validItems.map(item => item.client);
  const uniqueFroms = new Set(validItems.map(item => item.from));
  const uniqueTos = new Set(validItems.map(item => item.to));
  const totalsByClient = new Map<string, { up: number; down: number }>();

  if (uniqueFroms.size === 1 && uniqueTos.size === 1) {
    const sharedFrom = validItems[0].from;
    const sharedTo = validItems[0].to;
    for (const chunk of chunkClientIds(allClients, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
      const placeholders = buildInPlaceholders(chunk.length);
      const res = await d1
        .prepare(
          `SELECT client, COALESCE(SUM(up), 0) AS total_up, COALESCE(SUM(down), 0) AS total_down
           FROM traffic_daily
           WHERE client IN (${placeholders}) AND day >= ? AND day <= ?
           GROUP BY client`,
        )
        .bind(...chunk, sharedFrom, sharedTo)
        .all<{ client: string; total_up: number; total_down: number }>();
      for (const row of res.results || []) {
        totalsByClient.set(row.client, {
          up: Math.max(0, trafficSafeInt(row.total_up, 0)),
          down: Math.max(0, trafficSafeInt(row.total_down, 0)),
        });
      }
    }
  } else {
    const rangeByClient = new Map(validItems.map(item => [item.client, { from: item.from, to: item.to }]));
    const minFrom = validItems.reduce((acc, item) => (item.from < acc ? item.from : acc), validItems[0].from);
    const maxTo = validItems.reduce((acc, item) => (item.to > acc ? item.to : acc), validItems[0].to);
    for (const chunk of chunkClientIds(allClients, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
      const placeholders = buildInPlaceholders(chunk.length);
      const res = await d1
        .prepare(
          `SELECT client, day, up, down
           FROM traffic_daily
           WHERE client IN (${placeholders}) AND day >= ? AND day <= ?`,
        )
        .bind(...chunk, minFrom, maxTo)
        .all<{ client: string; day: string; up: number; down: number }>();
      for (const row of res.results || []) {
        const range = rangeByClient.get(row.client);
        if (!range || row.day < range.from || row.day > range.to) continue;
        const acc = totalsByClient.get(row.client) ?? { up: 0, down: 0 };
        acc.up += Math.max(0, trafficSafeInt(row.up, 0));
        acc.down += Math.max(0, trafficSafeInt(row.down, 0));
        totalsByClient.set(row.client, acc);
      }
    }
  }

  for (const item of validItems) {
    const total = totalsByClient.get(item.client) ?? { up: 0, down: 0 };
    out[item.client] = {
      up: total.up,
      down: total.down,
      applied: appliedByClient.get(item.client) ?? 0,
    };
  }
  return out;
}

export async function applyD1TrafficSamples(
  d1: D1DatabaseLike,
  client: string,
  samples: D1TrafficSamplePayload[],
  from: string,
  to: string,
): Promise<{ up: number; down: number; applied: number }> {
  const result = await applyD1TrafficSamplesBatch(d1, [{ client, samples, from, to }]);
  return result[client.trim()] ?? { up: 0, down: 0, applied: 0 };
}

export interface D1QueryMetaInfo {
  sqlMs?: number;
  servedByPrimary?: boolean;
  servedByRegion?: string;
  servedByColo?: string;
}

export function extractD1QueryMeta(raw: unknown): D1QueryMetaInfo | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const meta = raw as Record<string, unknown>;
  const info: D1QueryMetaInfo = {};
  if (typeof meta.duration === 'number' && Number.isFinite(meta.duration)) {
    info.sqlMs = meta.duration;
  }
  if (typeof meta.served_by_primary === 'boolean') {
    info.servedByPrimary = meta.served_by_primary;
  }
  if (typeof meta.served_by_region === 'string' && meta.served_by_region.trim()) {
    info.servedByRegion = meta.served_by_region.trim();
  }
  if (typeof meta.served_by_colo === 'string' && meta.served_by_colo.trim()) {
    info.servedByColo = meta.served_by_colo.trim();
  }
  return info.sqlMs !== undefined || info.servedByPrimary !== undefined || info.servedByRegion !== undefined || info.servedByColo !== undefined
    ? info
    : undefined;
}

export function formatD1MetaDesc(meta?: D1QueryMetaInfo, extra?: string): string {
  const parts: string[] = [];
  if (extra) parts.push(extra);
  if (meta?.sqlMs !== undefined) parts.push(`sql=${meta.sqlMs.toFixed(1)}`);
  if (meta?.servedByPrimary !== undefined) parts.push(`pri=${meta.servedByPrimary ? 1 : 0}`);
  if (meta?.servedByRegion) parts.push(`reg=${meta.servedByRegion}`);
  if (meta?.servedByColo) parts.push(`colo=${meta.servedByColo}`);
  return parts.length > 0 ? `;desc="${parts.join(',')}"` : '';
}

export interface TrafficQueryTimings {
  schemaMs?: number;
  queryMs?: number;
  meta?: D1QueryMetaInfo;
}

export async function getD1TrafficTotals(
  d1: D1DatabaseLike,
  clients: readonly string[],
  timings?: TrafficQueryTimings,
): Promise<Record<string, MonitorTrafficTotals>> {
  const unique = [...new Set(clients.map(c => c.trim()).filter(Boolean))];
  if (unique.length === 0) return {};
  let schemaMs = 0;

  const queryStarted = performance.now();
  const reader = getD1ReadSession(d1);
  const nowMs = Date.now();
  const minDay = trafficDateDaysAgo(nowMs, 1);
  const maxDay = trafficDateDaysAgo(nowMs, -1);
  const grouped = new Map<string, Array<{ day: string; up: number; down: number }>>();

  for (const chunk of chunkClientIds(unique, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = buildInPlaceholders(chunk.length);
    const res = await withD1SchemaFallback(
      d1,
      () =>
        reader
          .prepare(`SELECT client, day, up, down FROM traffic_daily WHERE client IN (${placeholders})`)
          .bind(...chunk)
          .all<{ client: string; day: string; up: number; down: number }>(),
      ms => { schemaMs += ms; },
    );
    if (timings && !timings.meta) timings.meta = extractD1QueryMeta(res.meta);
    for (const row of res.results || []) {
      const list = grouped.get(row.client);
      if (list) list.push(row);
      else grouped.set(row.client, [row]);
    }
  }

  const out: Record<string, MonitorTrafficTotals> = {};
  for (const [client, rows] of grouped) {
    let totalUp = 0;
    let totalDown = 0;
    let latestDay = '';
    for (const row of rows) {
      totalUp += trafficSafeInt(row.up, 0);
      totalDown += trafficSafeInt(row.down, 0);
      if (row.day > latestDay) latestDay = row.day;
    }

    let dayUp = 0;
    let dayDown = 0;
    if (latestDay && latestDay >= minDay && latestDay <= maxDay) {
      for (const row of rows) {
        if (row.day === latestDay) {
          dayUp += trafficSafeInt(row.up, 0);
          dayDown += trafficSafeInt(row.down, 0);
        }
      }
    }

    out[client] = {
      day_rx: dayDown,
      day_tx: dayUp,
      total_rx: totalDown,
      total_tx: totalUp,
    };
  }
  if (timings) {
    timings.schemaMs = schemaMs;
    timings.queryMs = Math.max(0, performance.now() - queryStarted - schemaMs);
  }
  return out;
}

export async function getD1TrafficSnapshot(
  d1: D1DatabaseLike,
  clients: readonly string[],
  monthFrom: string,
  monthTo: string,
  timings?: TrafficQueryTimings,
): Promise<{ totals: Record<string, MonitorTrafficTotals>; monthTotals: Record<string, MonitorTrafficMonth> }> {
  const unique = [...new Set(clients.map(c => c.trim()).filter(Boolean))];
  if (unique.length === 0) return { totals: {}, monthTotals: {} };
  let schemaMs = 0;

  const queryStarted = performance.now();
  const reader = getD1ReadSession(d1);
  const nowMs = Date.now();
  const minDay = trafficDateDaysAgo(nowMs, 1);
  const maxDay = trafficDateDaysAgo(nowMs, -1);
  const queryFrom = monthFrom && monthFrom < minDay ? monthFrom : minDay;
  const queryTo = monthTo && monthTo > maxDay ? monthTo : maxDay;

  const lifetimeMap = new Map<string, { up: number; down: number }>();
  const dailyByClient = new Map<string, Array<{ day: string; up: number; down: number }>>();

  for (const chunk of chunkClientIds(unique, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = buildInPlaceholders(chunk.length);
    const runBatchQuery = async () => {
      const stmts = [
        reader
          .prepare(`SELECT client, total_up, total_down FROM traffic_counter_state WHERE client IN (${placeholders})`)
          .bind(...chunk),
        reader
          .prepare(`SELECT client, day, up, down FROM traffic_daily WHERE client IN (${placeholders}) AND day >= ? AND day <= ?`)
          .bind(...chunk, queryFrom, queryTo),
      ];
      if (typeof reader.batch === 'function') {
        return reader.batch(stmts);
      }
      return [await stmts[0].all(), await stmts[1].all()];
    };
    const [stateRes, dailyRes] = await withD1SchemaFallback(d1, runBatchQuery, ms => { schemaMs += ms; });
    if (timings && !timings.meta) timings.meta = extractD1QueryMeta((dailyRes as { meta?: unknown })?.meta);

    for (const row of ((stateRes as { results?: Array<{ client: string; total_up: number; total_down: number }> })?.results || [])) {
      lifetimeMap.set(row.client, {
        up: trafficSafeInt(row.total_up, 0),
        down: trafficSafeInt(row.total_down, 0),
      });
    }
    for (const row of ((dailyRes as { results?: Array<{ client: string; day: string; up: number; down: number }> })?.results || [])) {
      const list = dailyByClient.get(row.client);
      if (list) list.push(row);
      else dailyByClient.set(row.client, [row]);
    }
  }

  const totals: Record<string, MonitorTrafficTotals> = {};
  const monthTotals: Record<string, MonitorTrafficMonth> = {};

  for (const client of unique) {
    const rows = dailyByClient.get(client) ?? [];
    const lifetime = lifetimeMap.get(client);
    let latestDay = '';
    let monthUp = 0;
    let monthDown = 0;
    for (const row of rows) {
      const up = trafficSafeInt(row.up, 0);
      const down = trafficSafeInt(row.down, 0);
      if (row.day > latestDay) latestDay = row.day;
      if (monthFrom && monthTo && row.day >= monthFrom && row.day <= monthTo) {
        monthUp += up;
        monthDown += down;
      }
    }
    let dayUp = 0;
    let dayDown = 0;
    if (latestDay && latestDay >= minDay && latestDay <= maxDay) {
      for (const row of rows) {
        if (row.day === latestDay) {
          dayUp += trafficSafeInt(row.up, 0);
          dayDown += trafficSafeInt(row.down, 0);
        }
      }
    }
    if (lifetime || rows.length > 0) {
      totals[client] = {
        day_rx: dayDown,
        day_tx: dayUp,
        total_rx: lifetime?.down ?? 0,
        total_tx: lifetime?.up ?? 0,
      };
    }
    if (monthUp > 0 || monthDown > 0 || rows.length > 0) {
      monthTotals[client] = { rx: monthDown, tx: monthUp };
    }
  }

  if (timings) {
    timings.schemaMs = schemaMs;
    timings.queryMs = Math.max(0, performance.now() - queryStarted - schemaMs);
  }
  return { totals, monthTotals };
}

export async function getD1TrafficMonth(
  d1: D1DatabaseLike,
  clients: readonly string[],
  from: string,
  to: string,
  timings?: TrafficQueryTimings,
): Promise<Record<string, MonitorTrafficMonth>> {
  const unique = [...new Set(clients.map(c => c.trim()).filter(Boolean))];
  if (unique.length === 0 || !from || !to || from > to) return {};
  let schemaMs = 0;

  const queryStarted = performance.now();
  const reader = getD1ReadSession(d1);
  const out: Record<string, MonitorTrafficMonth> = {};
  for (const chunk of chunkClientIds(unique, TRAFFIC_IN_CLAUSE_CHUNK_SIZE)) {
    const placeholders = buildInPlaceholders(chunk.length);
    const res = await withD1SchemaFallback(
      d1,
      () =>
        reader
          .prepare(
            `SELECT client, COALESCE(SUM(up), 0) AS tx, COALESCE(SUM(down), 0) AS rx
             FROM traffic_daily
             WHERE client IN (${placeholders}) AND day >= ? AND day <= ?
             GROUP BY client`,
          )
          .bind(...chunk, from, to)
          .all<{ client: string; tx: number; rx: number }>(),
      ms => { schemaMs += ms; },
    );
    if (timings && !timings.meta) timings.meta = extractD1QueryMeta(res.meta);
    for (const row of res.results || []) {
      out[row.client] = {
        rx: trafficSafeInt(row.rx, 0),
        tx: trafficSafeInt(row.tx, 0),
      };
    }
  }
  if (timings) {
    timings.schemaMs = schemaMs;
    timings.queryMs = Math.max(0, performance.now() - queryStarted - schemaMs);
  }
  return out;
}
