import { extractD1QueryMeta, getD1ReadSession, isD1NoSuchTableError, type D1DatabaseLike, type D1DatabaseSessionLike, type D1QueryMetaInfo } from './client';

type D1PreparedStatementLike = ReturnType<D1DatabaseLike['prepare']>;

async function runBatch(d1: D1DatabaseLike, statements: D1PreparedStatementLike[]): Promise<void> {
  if (statements.length === 0) return;
  if (typeof d1.batch === 'function') {
    await d1.batch(statements);
    return;
  }
  for (const stmt of statements) {
    await stmt.run();
  }
}
import type {
  HistoryMaintenanceResult,
  HistoryMaintenanceStatus,
  MonitorMetricsBucket,
  MonitorRecord,
  PingHistoryRecord,
  PingTaskStats,
} from '../types';
import type {
  PersistClientReportInput,
  PersistClientReportsBatchItemResult,
} from '../supabase-api/client';

/**
 * Cloudflare D1 RAW_DB 适配器（与 Hyperdrive Postgres 原始层适配器语义对齐）。
 *
 * 写入优化策略（不牺牲任何原始数据精度）：
 * 1. records / ping_snapshots 均使用 WITHOUT ROWID + 复合主键 (client, time_ms)，不建二级索引，
 *    将每条插入的 D1 写入行数从 2 降到 1。
 * 2. 采用双表轮换（records / records_old、ping_snapshots / ping_snapshots_old），
 *    维护时直接 DROP 旧表替代逐行 DELETE，消除稳态下 2× 的删除写入开销。
 */

const DEFAULT_RAW_PRESERVE_HOURS = 168;
const MIN_RAW_PRESERVE_HOURS = 48;
const MAX_RAW_PRESERVE_HOURS = 720;
const META_TTL_MS = 5 * 60 * 1000;
const MAX_FUTURE_MS = 24 * 60 * 60 * 1000;

function createRecordsTableSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
    client TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    cpu REAL NOT NULL DEFAULT 0,
    gpu REAL,
    ram INTEGER NOT NULL DEFAULT 0,
    ram_total INTEGER NOT NULL DEFAULT 0,
    swap INTEGER NOT NULL DEFAULT 0,
    swap_total INTEGER NOT NULL DEFAULT 0,
    load REAL,
    load5 REAL,
    load15 REAL,
    temp REAL,
    disk INTEGER,
    disk_total INTEGER,
    net_in INTEGER NOT NULL DEFAULT 0,
    net_out INTEGER NOT NULL DEFAULT 0,
    net_total_up INTEGER NOT NULL DEFAULT 0,
    net_total_down INTEGER NOT NULL DEFAULT 0,
    process_count INTEGER NOT NULL DEFAULT 0,
    connections INTEGER NOT NULL DEFAULT 0,
    connections_udp INTEGER NOT NULL DEFAULT 0,
    uptime INTEGER,
    PRIMARY KEY (client, time_ms)
  ) WITHOUT ROWID`;
}

function createPingSnapshotsTableSql(tableName: string): string {
  return `CREATE TABLE IF NOT EXISTS ${tableName} (
    client TEXT NOT NULL,
    time_ms INTEGER NOT NULL,
    values_json TEXT NOT NULL DEFAULT '{}',
    PRIMARY KEY (client, time_ms)
  ) WITHOUT ROWID`;
}

const RAW_SCHEMA_STATEMENTS: readonly string[] = [
  createRecordsTableSql('records'),
  createPingSnapshotsTableSql('ping_snapshots'),
  `CREATE TABLE IF NOT EXISTS raw_meta (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  )`,
];

const RECORD_COLUMNS =
  'client, time_ms, cpu, gpu, ram, ram_total, swap, swap_total, load, load5, load15, temp, disk, disk_total, net_in, net_out, net_total_up, net_total_down, process_count, connections, connections_udp, uptime';

interface RawTableMeta {
  hasRecordsOld: boolean;
  hasPingOld: boolean;
  checkedAt: number;
}

const rawSchemaInitPromises = new WeakMap<object, Promise<void>>();
const rawMetaCache = new WeakMap<object, RawTableMeta>();

function clampHours(raw: number | undefined): number {
  const n = Math.floor(Number(raw) || DEFAULT_RAW_PRESERVE_HOURS);
  return Math.min(Math.max(n, MIN_RAW_PRESERVE_HOURS), MAX_RAW_PRESERVE_HOURS);
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function toNullableNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function toSafeInt(value: unknown, fallback = 0): number {
  const n = toFiniteNumber(value, fallback);
  return Math.trunc(n);
}

function toNullableInt(value: unknown): number | null {
  const n = toNullableNumber(value);
  return n === null ? null : Math.trunc(n);
}

function parseTimeMs(input: string | undefined, fallback: number): number {
  if (!input) return fallback;
  const ms = Date.parse(input);
  return Number.isFinite(ms) ? ms : fallback;
}

export async function ensureRawD1Schema(d1: D1DatabaseLike, force = false): Promise<void> {
  const key = d1 as unknown as object;
  if (force) rawSchemaInitPromises.delete(key);
  let pending = rawSchemaInitPromises.get(key);
  if (!pending) {
    pending = (async () => {
      await runBatch(d1, RAW_SCHEMA_STATEMENTS.map(sql => d1.prepare(sql)));
    })().catch((error) => {
      rawSchemaInitPromises.delete(key);
      throw error;
    });
    rawSchemaInitPromises.set(key, pending);
  }
  await pending;
}

async function withRawD1SchemaFallback<T>(
  d1: D1DatabaseLike,
  read: () => Promise<T>,
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    if (!isD1NoSuchTableError(error)) throw error;
    await ensureRawD1Schema(d1, true);
    return await read();
  }
}

async function loadRawTableMeta(d1: D1DatabaseLike, force = false): Promise<RawTableMeta> {
  const key = d1 as unknown as object;
  const cached = rawMetaCache.get(key);
  const now = Date.now();
  if (!force && cached && now - cached.checkedAt < META_TTL_MS) {
    return cached;
  }
  const reader = getD1ReadSession(d1);
  const res = await reader
    .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('records_old', 'ping_snapshots_old')`)
    .all<{ name: string }>();
  const names = new Set((res.results || []).map(row => row.name));
  const meta: RawTableMeta = {
    hasRecordsOld: names.has('records_old'),
    hasPingOld: names.has('ping_snapshots_old'),
    checkedAt: now,
  };
  rawMetaCache.set(key, meta);
  return meta;
}

function invalidateRawTableMeta(d1: D1DatabaseLike): void {
  rawMetaCache.delete(d1 as unknown as object);
}

async function getRawMetaValue(d1: D1DatabaseLike, key: string): Promise<string | null> {
  const reader = getD1ReadSession(d1);
  const row = await withRawD1SchemaFallback(d1, () =>
    reader
      .prepare(`SELECT value FROM raw_meta WHERE key = ?`)
      .bind(key)
      .first<{ value: string }>(),
  );
  return row?.value ?? null;
}

async function setRawMetaValue(d1: D1DatabaseLike, key: string, value: string): Promise<void> {
  await ensureRawD1Schema(d1);
  await d1
    .prepare(`INSERT INTO raw_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
    .bind(key, value)
    .run();
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

interface RawRecordRow {
  client: string;
  time_ms: number;
  cpu: number;
  gpu: number | null;
  ram: number;
  ram_total: number;
  swap: number;
  swap_total: number;
  load: number | null;
  load5: number | null;
  load15: number | null;
  temp: number | null;
  disk: number | null;
  disk_total: number | null;
  net_in: number;
  net_out: number;
  net_total_up: number;
  net_total_down: number;
  process_count: number;
  connections: number;
  connections_udp: number;
  uptime: number | null;
}

function markRawOldTableMissing(d1: D1DatabaseLike, field: 'hasRecordsOld' | 'hasPingOld'): void {
  const key = d1 as unknown as object;
  const cached = rawMetaCache.get(key);
  const now = Date.now();
  rawMetaCache.set(key, {
    hasRecordsOld: field === 'hasRecordsOld' ? false : (cached?.hasRecordsOld ?? true),
    hasPingOld: field === 'hasPingOld' ? false : (cached?.hasPingOld ?? true),
    checkedAt: now,
  });
}

function shouldSkipOldTable(d1: D1DatabaseLike, field: 'hasRecordsOld' | 'hasPingOld'): boolean {
  const cached = rawMetaCache.get(d1 as unknown as object);
  return Boolean(cached && Date.now() - cached.checkedAt < META_TTL_MS && !cached[field]);
}

async function queryRecordsForClient(
  d1: D1DatabaseLike,
  client: string,
  startMs: number,
  endMs: number,
): Promise<RawRecordRow[]> {
  const reader = getD1ReadSession(d1);
  const currentSql = `SELECT ${RECORD_COLUMNS} FROM records WHERE client = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms ASC`;
  const curPromise = withRawD1SchemaFallback(d1, () =>
    reader.prepare(currentSql).bind(client, startMs, endMs).all<RawRecordRow>(),
  );
  if (shouldSkipOldTable(d1, 'hasRecordsOld')) {
    const res = await curPromise;
    return res.results || [];
  }
  const oldPromise = reader
    .prepare(`SELECT ${RECORD_COLUMNS} FROM records_old WHERE client = ? AND time_ms >= ? AND time_ms <= ? ORDER BY time_ms ASC`)
    .bind(client, startMs, endMs)
    .all<RawRecordRow>()
    .catch((error) => {
      if (isD1NoSuchTableError(error)) {
        markRawOldTableMissing(d1, 'hasRecordsOld');
        return null;
      }
      throw error;
    });
  const [oldRes, curRes] = await Promise.all([oldPromise, curPromise]);
  if (!oldRes || !oldRes.results || oldRes.results.length === 0) {
    return curRes.results || [];
  }
  const merged = new Map<number, RawRecordRow>();
  for (const row of oldRes.results) merged.set(Number(row.time_ms), row);
  for (const row of curRes.results || []) merged.set(Number(row.time_ms), row);
  return [...merged.values()].sort((a, b) => Number(a.time_ms) - Number(b.time_ms));
}

async function queryPingSnapshotsForClient(
  d1: D1DatabaseLike,
  client: string,
  startMs: number | null,
  endMs: number | null,
): Promise<Array<{ time_ms: number; values_json: string }>> {
  const where: string[] = ['client = ?'];
  const params: unknown[] = [client];
  if (startMs !== null) {
    where.push('time_ms >= ?');
    params.push(startMs);
  }
  if (endMs !== null) {
    where.push('time_ms <= ?');
    params.push(endMs);
  }
  const clause = where.join(' AND ');
  const reader = getD1ReadSession(d1);
  const curPromise = withRawD1SchemaFallback(d1, () =>
    reader
      .prepare(`SELECT time_ms, values_json FROM ping_snapshots WHERE ${clause} ORDER BY time_ms ASC`)
      .bind(...params)
      .all<{ time_ms: number; values_json: string }>(),
  );
  if (shouldSkipOldTable(d1, 'hasPingOld')) {
    const curRes = await curPromise;
    return curRes.results || [];
  }
  const oldPromise = reader
    .prepare(`SELECT time_ms, values_json FROM ping_snapshots_old WHERE ${clause} ORDER BY time_ms ASC`)
    .bind(...params)
    .all<{ time_ms: number; values_json: string }>()
    .catch((error) => {
      if (isD1NoSuchTableError(error)) {
        markRawOldTableMissing(d1, 'hasPingOld');
        return null;
      }
      throw error;
    });
  const [oldRes, curRes] = await Promise.all([oldPromise, curPromise]);
  if (!oldRes || !oldRes.results || oldRes.results.length === 0) {
    return curRes.results || [];
  }

  const merged = new Map<number, string>();
  for (const row of oldRes.results) merged.set(Number(row.time_ms), row.values_json);
  for (const row of curRes.results || []) {
    const existing = merged.get(Number(row.time_ms));
    if (!existing) {
      merged.set(Number(row.time_ms), row.values_json);
    } else {
      merged.set(
        Number(row.time_ms),
        JSON.stringify({ ...parseJsonObject(existing), ...parseJsonObject(row.values_json) }),
      );
    }
  }
  return [...merged.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time_ms, values_json]) => ({ time_ms, values_json }));
}

export async function persistD1ClientReportsBatch(
  d1: D1DatabaseLike,
  inputs: PersistClientReportInput[],
  retention: { recordHours?: number; pingHours?: number } = {},
): Promise<PersistClientReportsBatchItemResult[]> {
  if (inputs.length === 0) return [];
  await ensureRawD1Schema(d1);

  const nowMs = Date.now();
  const minRecordMs = nowMs - clampHours(retention.recordHours) * 3_600_000;
  const minPingMs = nowMs - clampHours(retention.pingHours) * 3_600_000;
  const maxAllowedMs = nowMs + MAX_FUTURE_MS;

  const statements: D1PreparedStatementLike[] = [];
  const results: PersistClientReportsBatchItemResult[] = [];

  for (const input of inputs) {
    const client = typeof input.client === 'string' ? input.client.trim() : '';
    if (!client) continue;

    const dedupedRecords = new Map<number, MonitorRecord>();
    const allRecords: MonitorRecord[] = [];
    if (Array.isArray(input.records)) allRecords.push(...input.records);
    if (input.record) allRecords.push(input.record);

    for (const rec of allRecords) {
      if (!rec || typeof rec !== 'object') continue;
      const timeMs = parseTimeMs(rec.time, nowMs);
      if (timeMs < minRecordMs || timeMs > maxAllowedMs) continue;
      dedupedRecords.set(timeMs, rec);
    }

    for (const [timeMs, rec] of dedupedRecords) {
      statements.push(
        d1.prepare(
          `INSERT INTO records (${RECORD_COLUMNS})
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(client, time_ms) DO UPDATE SET
             cpu = excluded.cpu,
             gpu = excluded.gpu,
             ram = excluded.ram,
             ram_total = excluded.ram_total,
             swap = excluded.swap,
             swap_total = excluded.swap_total,
             load = excluded.load,
             load5 = excluded.load5,
             load15 = excluded.load15,
             temp = excluded.temp,
             disk = excluded.disk,
             disk_total = excluded.disk_total,
             net_in = excluded.net_in,
             net_out = excluded.net_out,
             net_total_up = excluded.net_total_up,
             net_total_down = excluded.net_total_down,
             process_count = excluded.process_count,
             connections = excluded.connections,
             connections_udp = excluded.connections_udp,
             uptime = excluded.uptime`,
        ).bind(
          client,
          timeMs,
          toFiniteNumber(rec.cpu, 0),
          toNullableNumber(rec.gpu),
          toSafeInt(rec.ram, 0),
          toSafeInt(rec.ram_total, 0),
          toSafeInt(rec.swap, 0),
          toSafeInt(rec.swap_total, 0),
          toNullableNumber(rec.load),
          toNullableNumber(rec.load5),
          toNullableNumber(rec.load15),
          toNullableNumber(rec.temp),
          toNullableInt(rec.disk),
          toNullableInt(rec.disk_total),
          toSafeInt(rec.net_in, 0),
          toSafeInt(rec.net_out, 0),
          toSafeInt(rec.net_total_up, 0),
          toSafeInt(rec.net_total_down, 0),
          toSafeInt(rec.process_count, 0),
          toSafeInt(rec.connections, 0),
          toSafeInt(rec.connections_udp, 0),
          toNullableInt(rec.uptime),
        ),
      );
    }

    const pingByTime = new Map<number, Record<string, number>>();
    let pingRoundsCount = 0;
    if (Array.isArray(input.pingRounds)) {
      for (const round of input.pingRounds) {
        if (!round || typeof round.time !== 'string' || !Array.isArray(round.results)) continue;
        pingRoundsCount += 1;
        const observedMs = Math.min(parseTimeMs(round.time, nowMs), nowMs);
        if (observedMs < minPingMs || observedMs > maxAllowedMs) continue;
        let map = pingByTime.get(observedMs);
        for (const item of round.results) {
          if (!item || !Number.isInteger(item.taskId) || item.taskId <= 0) continue;
          const val = toNullableNumber(item.value);
          if (val === null) continue;
          const rounded = Math.round(val);
          if (rounded < -2_147_483_648 || rounded > 2_147_483_647) continue;
          if (!map) {
            map = {};
            pingByTime.set(observedMs, map);
          }
          map[String(item.taskId)] = rounded;
        }
      }
    }

    for (const [timeMs, values] of pingByTime) {
      if (Object.keys(values).length === 0) continue;
      statements.push(
        d1.prepare(
          `INSERT INTO ping_snapshots (client, time_ms, values_json)
           VALUES (?, ?, ?)
           ON CONFLICT(client, time_ms) DO UPDATE SET
             values_json = json_patch(ping_snapshots.values_json, excluded.values_json)`,
        ).bind(client, timeMs, JSON.stringify(values)),
      );
    }

    results.push({
      client,
      ok: true,
      record_persisted: allRecords.length > 0,
      ping_rounds: pingRoundsCount,
      traffic: null,
    });
  }

  if (statements.length > 0) {
    await runBatch(d1, statements);
  }

  return results;
}

function rawRowToMonitorRecord(row: RawRecordRow): MonitorRecord {
  return {
    client: row.client,
    cpu: Number(row.cpu) || 0,
    gpu: row.gpu == null ? null : Number(row.gpu),
    ram: Number(row.ram) || 0,
    ram_total: Number(row.ram_total) || 0,
    swap: Number(row.swap) || 0,
    swap_total: Number(row.swap_total) || 0,
    load: row.load == null ? null : Number(row.load),
    load5: row.load5 == null ? null : Number(row.load5),
    load15: row.load15 == null ? null : Number(row.load15),
    temp: row.temp == null ? null : Number(row.temp),
    disk: row.disk == null ? null : Number(row.disk),
    disk_total: row.disk_total == null ? null : Number(row.disk_total),
    net_in: Number(row.net_in) || 0,
    net_out: Number(row.net_out) || 0,
    net_total_up: Number(row.net_total_up) || 0,
    net_total_down: Number(row.net_total_down) || 0,
    process_count: Number(row.process_count) || 0,
    connections: Number(row.connections) || 0,
    connections_udp: Number(row.connections_udp) || 0,
    uptime: row.uptime == null ? null : Number(row.uptime),
    time: new Date(Number(row.time_ms)).toISOString(),
  };
}

async function queryLatestRowsFromTable(
  d1: D1DatabaseLike | D1DatabaseSessionLike,
  tableName: 'records' | 'records_old',
  clients: string[],
  timings?: LatestRecordsTimings,
): Promise<Map<string, RawRecordRow>> {
  const result = new Map<string, RawRecordRow>();
  if (clients.length === 0) return result;
  const sql = `SELECT ${RECORD_COLUMNS} FROM ${tableName} WHERE client = ? ORDER BY time_ms DESC LIMIT 1`;
  if (typeof d1.batch === 'function') {
    const batchResults = await d1.batch<RawRecordRow>(
      clients.map(client => d1.prepare(sql).bind(client)),
    );
    if (timings && !timings.meta) {
      let sqlMs = 0;
      let hasSqlMs = false;
      let servedByPrimary: boolean | undefined;
      let servedByRegion: string | undefined;
      let servedByColo: string | undefined;
      for (const item of batchResults) {
        const info = extractD1QueryMeta(item?.meta);
        if (!info) continue;
        if (info.sqlMs !== undefined) {
          sqlMs += info.sqlMs;
          hasSqlMs = true;
        }
        if (servedByPrimary === undefined && info.servedByPrimary !== undefined) {
          servedByPrimary = info.servedByPrimary;
        }
        if (!servedByRegion && info.servedByRegion) {
          servedByRegion = info.servedByRegion;
        }
        if (!servedByColo && info.servedByColo) {
          servedByColo = info.servedByColo;
        }
      }
      if (hasSqlMs || servedByPrimary !== undefined || servedByRegion || servedByColo) {
        timings.meta = {
          ...(hasSqlMs ? { sqlMs } : {}),
          ...(servedByPrimary !== undefined ? { servedByPrimary } : {}),
          ...(servedByRegion ? { servedByRegion } : {}),
          ...(servedByColo ? { servedByColo } : {}),
        };
      }
    }
    for (let i = 0; i < clients.length; i += 1) {
      const row = batchResults[i]?.results?.[0];
      if (row && Number.isFinite(Number(row.time_ms))) {
        result.set(clients[i], row);
      }
    }
    return result;
  }
  for (const client of clients) {
    const row = await d1.prepare(sql).bind(client).first<RawRecordRow>();
    if (row && Number.isFinite(Number(row.time_ms))) {
      result.set(client, row);
    }
  }
  return result;
}

/**
 * 批量读取 RAW_DB 中各节点最新一条原始记录（基于 (client, time_ms) 主键逆序 LIMIT 1），
 * 供冷启动 /api/nodes 在不唤醒 LiveDataDO 的前提下组装首屏快照。
 * 表轮换时已将各节点最新一条回写至 `records`，这里不再探测 `sqlite_master` / `records_old`。
 */
export interface LatestRecordsTimings {
  recordsMs?: number;
  missingCount?: number;
  meta?: D1QueryMetaInfo;
}

export async function getD1LatestRecordsForClients(
  d1: D1DatabaseLike,
  clients: string[],
  timings?: LatestRecordsTimings,
): Promise<Record<string, MonitorRecord>> {
  const unique = [...new Set(clients.map(c => c.trim()).filter(Boolean))];
  if (unique.length === 0) return {};
  const reader = getD1ReadSession(d1);
  const recordsStarted = performance.now();
  const currentRows = await withRawD1SchemaFallback(d1, () =>
    queryLatestRowsFromTable(reader, 'records', unique, timings),
  );
  if (timings) {
    timings.recordsMs = performance.now() - recordsStarted;
    timings.missingCount = unique.length - currentRows.size;
  }
  const out: Record<string, MonitorRecord> = {};
  for (const [client, row] of currentRows) {
    out[client] = rawRowToMonitorRecord(row);
  }
  return out;
}

const RAW_BATCH_CLIENT_CHUNK_SIZE = 90;

function aggregateRawRecordRows(
  rows: RawRecordRow[],
  safeBucket: number,
  safeLimit: number,
  safeSample: number,
): MonitorMetricsBucket[] {
  if (rows.length === 0) return [];
  interface Acc {
    samples: number;
    cpuSum: number;
    cpuMax: number;
    memSum: number;
    diskSum: number;
    diskCount: number;
    swapSum: number;
    rxSum: number;
    txSum: number;
    rxMax: number;
    txMax: number;
    tcpSum: number;
    udpSum: number;
    procsSum: number;
  }
  const buckets = new Map<number, Acc>();
  for (const row of rows) {
    const bucketTs = Math.floor(Math.floor(Number(row.time_ms) / 1000) / safeBucket) * safeBucket;
    let acc = buckets.get(bucketTs);
    if (!acc) {
      acc = {
        samples: 0, cpuSum: 0, cpuMax: -Infinity, memSum: 0,
        diskSum: 0, diskCount: 0, swapSum: 0,
        rxSum: 0, txSum: 0, rxMax: -Infinity, txMax: -Infinity,
        tcpSum: 0, udpSum: 0, procsSum: 0,
      };
      buckets.set(bucketTs, acc);
    }
    const cpu = toFiniteNumber(row.cpu, 0);
    const rx = toFiniteNumber(row.net_in, 0);
    const tx = toFiniteNumber(row.net_out, 0);
    acc.samples += 1;
    acc.cpuSum += cpu;
    if (cpu > acc.cpuMax) acc.cpuMax = cpu;
    acc.memSum += toFiniteNumber(row.ram, 0);
    if (row.disk !== null && row.disk !== undefined) {
      acc.diskSum += toFiniteNumber(row.disk, 0);
      acc.diskCount += 1;
    }
    acc.swapSum += toFiniteNumber(row.swap, 0);
    acc.rxSum += rx;
    acc.txSum += tx;
    if (rx > acc.rxMax) acc.rxMax = rx;
    if (tx > acc.txMax) acc.txMax = tx;
    acc.tcpSum += toFiniteNumber(row.connections, 0);
    acc.udpSum += toFiniteNumber(row.connections_udp, 0);
    acc.procsSum += toFiniteNumber(row.process_count, 0);
  }
  const sorted = [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, safeLimit)
    .reverse();
  return sorted.map(([ts, acc]) => ({
    ts,
    samples: acc.samples,
    minutes: Math.min(Math.floor(safeBucket / 60), Math.max(1, Math.round((acc.samples * safeSample) / 60))),
    cpu: acc.cpuSum / acc.samples,
    cpu_max: acc.cpuMax === -Infinity ? 0 : acc.cpuMax,
    mem_used: Math.trunc(acc.memSum / acc.samples),
    disk_used: acc.diskCount > 0 ? Math.trunc(acc.diskSum / acc.diskCount) : null,
    net_rx: Math.trunc(acc.rxSum / acc.samples),
    net_tx: Math.trunc(acc.txSum / acc.samples),
    net_rx_max: acc.rxMax === -Infinity ? 0 : Math.trunc(acc.rxMax),
    net_tx_max: acc.txMax === -Infinity ? 0 : Math.trunc(acc.txMax),
    swap_used: Math.trunc(acc.swapSum / acc.samples),
    tcp: Math.round(acc.tcpSum / acc.samples),
    udp: Math.round(acc.udpSum / acc.samples),
    procs: Math.round(acc.procsSum / acc.samples),
  }));
}

async function queryRecordsForClients(
  d1: D1DatabaseLike,
  clients: string[],
  startMs: number,
  endMs: number,
): Promise<Map<string, RawRecordRow[]>> {
  const byClient = new Map<string, RawRecordRow[]>();
  const unique = [...new Set(clients.map(c => c.trim()).filter(Boolean))];
  if (unique.length === 0) return byClient;

  const reader = getD1ReadSession(d1);
  for (let i = 0; i < unique.length; i += RAW_BATCH_CLIENT_CHUNK_SIZE) {
    const chunk = unique.slice(i, i + RAW_BATCH_CLIENT_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const curSql = `SELECT ${RECORD_COLUMNS} FROM records WHERE client IN (${placeholders}) AND time_ms BETWEEN ? AND ? ORDER BY client ASC, time_ms ASC`;
    const curPromise = withRawD1SchemaFallback(d1, () =>
      reader.prepare(curSql).bind(...chunk, startMs, endMs).all<RawRecordRow>(),
    );
    let oldRes: { results?: RawRecordRow[] } | null = null;
    if (!shouldSkipOldTable(d1, 'hasRecordsOld')) {
      oldRes = await reader
        .prepare(`SELECT ${RECORD_COLUMNS} FROM records_old WHERE client IN (${placeholders}) AND time_ms BETWEEN ? AND ? ORDER BY client ASC, time_ms ASC`)
        .bind(...chunk, startMs, endMs)
        .all<RawRecordRow>()
        .catch((error) => {
          if (isD1NoSuchTableError(error)) {
            markRawOldTableMissing(d1, 'hasRecordsOld');
            return null;
          }
          throw error;
        });
    }
    const curRes = await curPromise;
    const mergedByClient = new Map<string, Map<number, RawRecordRow>>();
    for (const row of oldRes?.results || []) {
      let m = mergedByClient.get(row.client);
      if (!m) { m = new Map(); mergedByClient.set(row.client, m); }
      m.set(Number(row.time_ms), row);
    }
    for (const row of curRes.results || []) {
      let m = mergedByClient.get(row.client);
      if (!m) { m = new Map(); mergedByClient.set(row.client, m); }
      m.set(Number(row.time_ms), row);
    }
    for (const [client, rowsMap] of mergedByClient) {
      byClient.set(client, [...rowsMap.values()].sort((a, b) => Number(a.time_ms) - Number(b.time_ms)));
    }
  }
  return byClient;
}

export async function getD1RecordsBatchAggregatedRaw(
  d1: D1DatabaseLike,
  clients: string[],
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
  sampleSec = 120,
): Promise<Map<string, MonitorMetricsBucket[]>> {
  const safeBucket = Math.min(Math.max(Math.trunc(bucketSec || 60), 60), 86_400);
  const safeLimit = Math.min(Math.max(Math.trunc(limit || 2000), 1), 4000);
  const safeSample = Math.min(Math.max(Math.trunc(sampleSec || 60), 3), 3600);
  const startMs = parseTimeMs(start, 0);
  const endMs = parseTimeMs(end, Date.now());
  const rowsByClient = await queryRecordsForClients(d1, clients, startMs, endMs);
  const out = new Map<string, MonitorMetricsBucket[]>();
  for (const [client, rows] of rowsByClient) {
    const buckets = aggregateRawRecordRows(rows, safeBucket, safeLimit, safeSample);
    if (buckets.length > 0) out.set(client, buckets);
  }
  return out;
}

export async function getD1PingRecordsBatchBucketed(
  d1: D1DatabaseLike,
  clients: string[],
  taskIds: number[],
  start: string,
  end: string,
  bucketSec = 900,
  limit = 1000,
): Promise<Map<string, Record<string, PingHistoryRecord[]>>> {
  const out = new Map<string, Record<string, PingHistoryRecord[]>>();
  const uniqueClients = [...new Set(clients.map(c => c.trim()).filter(Boolean))];
  const ids = normalizeTaskIds(taskIds);
  if (uniqueClients.length === 0 || ids.length === 0) return out;

  const safeBucket = Math.min(Math.max(Math.trunc(bucketSec || 900), 60), 86_400);
  const safeLimit = Math.min(Math.max(Math.trunc(limit || 1000), 1), 2000);
  const startMs = parseTimeMs(start, 0);
  const endMs = parseTimeMs(end, Date.now());
  const reader = getD1ReadSession(d1);

  for (let i = 0; i < uniqueClients.length; i += RAW_BATCH_CLIENT_CHUNK_SIZE) {
    const chunk = uniqueClients.slice(i, i + RAW_BATCH_CLIENT_CHUNK_SIZE);
    const placeholders = chunk.map(() => '?').join(', ');
    const curPromise = withRawD1SchemaFallback(d1, () =>
      reader
        .prepare(`SELECT client, time_ms, values_json FROM ping_snapshots WHERE client IN (${placeholders}) AND time_ms BETWEEN ? AND ? ORDER BY client ASC, time_ms ASC`)
        .bind(...chunk, startMs, endMs)
        .all<{ client: string; time_ms: number; values_json: string }>(),
    );
    let oldRes: { results?: Array<{ client: string; time_ms: number; values_json: string }> } | null = null;
    if (!shouldSkipOldTable(d1, 'hasPingOld')) {
      oldRes = await reader
        .prepare(`SELECT client, time_ms, values_json FROM ping_snapshots_old WHERE client IN (${placeholders}) AND time_ms BETWEEN ? AND ? ORDER BY client ASC, time_ms ASC`)
        .bind(...chunk, startMs, endMs)
        .all<{ client: string; time_ms: number; values_json: string }>()
        .catch((error) => {
          if (isD1NoSuchTableError(error)) {
            markRawOldTableMissing(d1, 'hasPingOld');
            return null;
          }
          throw error;
        });
    }
    const curRes = await curPromise;
    const byClient = new Map<string, Map<number, string>>();
    for (const row of oldRes?.results || []) {
      let m = byClient.get(row.client);
      if (!m) { m = new Map(); byClient.set(row.client, m); }
      m.set(Number(row.time_ms), row.values_json);
    }
    for (const row of curRes.results || []) {
      let m = byClient.get(row.client);
      if (!m) { m = new Map(); byClient.set(row.client, m); }
      const existing = m.get(Number(row.time_ms));
      if (!existing) m.set(Number(row.time_ms), row.values_json);
      else m.set(Number(row.time_ms), JSON.stringify({ ...parseJsonObject(existing), ...parseJsonObject(row.values_json) }));
    }

    for (const [client, snaps] of byClient) {
      interface BucketAcc {
        sampleCount: number;
        successCount: number;
        lossCount: number;
        latencySum: number;
        minLatency: number | null;
        maxLatency: number | null;
      }
      const byTask = new Map<number, Map<number, BucketAcc>>();
      for (const id of ids) byTask.set(id, new Map());
      for (const [timeMs, valuesJson] of [...snaps.entries()].sort((a, b) => a[0] - b[0])) {
        const obj = parseJsonObject(valuesJson);
        const bucketTs = Math.floor(Math.floor(timeMs / 1000) / safeBucket) * safeBucket;
        for (const id of ids) {
          const key = String(id);
          if (!(key in obj)) continue;
          const rawVal = toNullableNumber(obj[key]);
          if (rawVal === null) continue;
          const taskMap = byTask.get(id)!;
          let acc = taskMap.get(bucketTs);
          if (!acc) {
            acc = { sampleCount: 0, successCount: 0, lossCount: 0, latencySum: 0, minLatency: null, maxLatency: null };
            taskMap.set(bucketTs, acc);
          }
          acc.sampleCount += 1;
          if (rawVal >= 0) {
            acc.successCount += 1;
            acc.latencySum += rawVal;
            if (acc.minLatency === null || rawVal < acc.minLatency) acc.minLatency = rawVal;
            if (acc.maxLatency === null || rawVal > acc.maxLatency) acc.maxLatency = rawVal;
          } else {
            acc.lossCount += 1;
          }
        }
      }
      const series: Record<string, PingHistoryRecord[]> = {};
      let hasAny = false;
      for (const id of ids) {
        const entries = [...byTask.get(id)!.entries()].sort((a, b) => a[0] - b[0]).slice(-safeLimit);
        if (entries.length === 0) continue;
        hasAny = true;
        series[String(id)] = entries.map(([ts, acc]) => ({
          client,
          task_id: id,
          time: new Date(ts * 1000).toISOString(),
          value: acc.successCount > 0 ? acc.latencySum / acc.successCount : -1,
          sample_count: acc.sampleCount,
          success_count: acc.successCount,
          loss_count: acc.lossCount,
          min_latency: acc.minLatency,
          max_latency: acc.maxLatency,
        }));
      }
      if (hasAny) out.set(client, series);
    }
  }
  return out;
}

export async function getD1RecordsByTimeRangeAggregatedRaw(
  d1: D1DatabaseLike,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
  sampleSec = 120,
): Promise<MonitorMetricsBucket[]> {
  const safeBucket = Math.min(Math.max(Math.trunc(bucketSec || 60), 60), 86_400);
  const safeLimit = Math.min(Math.max(Math.trunc(limit || 2000), 1), 4000);
  const safeSample = Math.min(Math.max(Math.trunc(sampleSec || 60), 3), 3600);
  const startMs = parseTimeMs(start, 0);
  const endMs = parseTimeMs(end, Date.now());
  const rows = await queryRecordsForClient(d1, client, startMs, endMs);
  if (rows.length === 0) return [];

  interface Acc {
    samples: number;
    cpuSum: number;
    cpuMax: number;
    memSum: number;
    diskSum: number;
    diskCount: number;
    swapSum: number;
    rxSum: number;
    txSum: number;
    rxMax: number;
    txMax: number;
    tcpSum: number;
    udpSum: number;
    procsSum: number;
  }

  const buckets = new Map<number, Acc>();
  for (const row of rows) {
    const bucketTs = Math.floor(Math.floor(Number(row.time_ms) / 1000) / safeBucket) * safeBucket;
    let acc = buckets.get(bucketTs);
    if (!acc) {
      acc = {
        samples: 0, cpuSum: 0, cpuMax: -Infinity, memSum: 0,
        diskSum: 0, diskCount: 0, swapSum: 0,
        rxSum: 0, txSum: 0, rxMax: -Infinity, txMax: -Infinity,
        tcpSum: 0, udpSum: 0, procsSum: 0,
      };
      buckets.set(bucketTs, acc);
    }
    const cpu = toFiniteNumber(row.cpu, 0);
    const rx = toFiniteNumber(row.net_in, 0);
    const tx = toFiniteNumber(row.net_out, 0);
    acc.samples += 1;
    acc.cpuSum += cpu;
    if (cpu > acc.cpuMax) acc.cpuMax = cpu;
    acc.memSum += toFiniteNumber(row.ram, 0);
    if (row.disk !== null && row.disk !== undefined) {
      acc.diskSum += toFiniteNumber(row.disk, 0);
      acc.diskCount += 1;
    }
    acc.swapSum += toFiniteNumber(row.swap, 0);
    acc.rxSum += rx;
    acc.txSum += tx;
    if (rx > acc.rxMax) acc.rxMax = rx;
    if (tx > acc.txMax) acc.txMax = tx;
    acc.tcpSum += toFiniteNumber(row.connections, 0);
    acc.udpSum += toFiniteNumber(row.connections_udp, 0);
    acc.procsSum += toFiniteNumber(row.process_count, 0);
  }

  const sorted = [...buckets.entries()]
    .sort((a, b) => b[0] - a[0])
    .slice(0, safeLimit)
    .reverse();

  return sorted.map(([ts, acc]) => ({
    ts,
    samples: acc.samples,
    minutes: Math.min(Math.floor(safeBucket / 60), Math.max(1, Math.round((acc.samples * safeSample) / 60))),
    cpu: acc.cpuSum / acc.samples,
    cpu_max: acc.cpuMax === -Infinity ? 0 : acc.cpuMax,
    mem_used: Math.trunc(acc.memSum / acc.samples),
    disk_used: acc.diskCount > 0 ? Math.trunc(acc.diskSum / acc.diskCount) : null,
    net_rx: Math.trunc(acc.rxSum / acc.samples),
    net_tx: Math.trunc(acc.txSum / acc.samples),
    net_rx_max: acc.rxMax === -Infinity ? 0 : Math.trunc(acc.rxMax),
    net_tx_max: acc.txMax === -Infinity ? 0 : Math.trunc(acc.txMax),
    swap_used: Math.trunc(acc.swapSum / acc.samples),
    tcp: Math.round(acc.tcpSum / acc.samples),
    udp: Math.round(acc.udpSum / acc.samples),
    procs: Math.round(acc.procsSum / acc.samples),
  }));
}

function normalizeTaskIds(taskIds: number[]): number[] {
  return [...new Set(taskIds.filter(id => Number.isInteger(id) && id > 0))];
}

export async function getD1PingRecordsForTasksRange(
  d1: D1DatabaseLike,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  limit = 1000,
): Promise<Record<string, PingHistoryRecord[]>> {
  const ids = normalizeTaskIds(taskIds);
  const out: Record<string, PingHistoryRecord[]> = {};
  for (const id of ids) out[String(id)] = [];
  if (ids.length === 0) return out;

  const safeLimit = Math.min(Math.max(Math.trunc(limit || 1000), 1), 2000);
  const startMs = start ? parseTimeMs(start, 0) : null;
  const endMs = end ? parseTimeMs(end, Date.now()) : null;
  const snapshots = await queryPingSnapshotsForClient(d1, client, startMs, endMs);

  for (const snap of snapshots) {
    const obj = parseJsonObject(snap.values_json);
    const timeIso = new Date(Number(snap.time_ms)).toISOString();
    for (const id of ids) {
      const key = String(id);
      if (!(key in obj)) continue;
      const val = toNullableNumber(obj[key]);
      if (val === null) continue;
      out[key].push({ client, task_id: id, time: timeIso, value: val });
    }
  }

  for (const id of ids) {
    const key = String(id);
    if (out[key].length > safeLimit) {
      out[key] = out[key].slice(-safeLimit);
    }
  }
  return out;
}

export async function getD1PingRecordsForTasksRangeBucketed(
  d1: D1DatabaseLike,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  bucketSec = 900,
  limit = 1000,
): Promise<Record<string, PingHistoryRecord[]>> {
  const ids = normalizeTaskIds(taskIds);
  const out: Record<string, PingHistoryRecord[]> = {};
  for (const id of ids) out[String(id)] = [];
  if (ids.length === 0) return out;

  const safeBucket = Math.min(Math.max(Math.trunc(bucketSec || 900), 60), 86_400);
  const safeLimit = Math.min(Math.max(Math.trunc(limit || 1000), 1), 2000);
  const startMs = start ? parseTimeMs(start, 0) : null;
  const endMs = end ? parseTimeMs(end, Date.now()) : null;
  const snapshots = await queryPingSnapshotsForClient(d1, client, startMs, endMs);

  interface BucketAcc {
    sampleCount: number;
    successCount: number;
    lossCount: number;
    latencySum: number;
    minLatency: number | null;
    maxLatency: number | null;
  }

  const byTask = new Map<number, Map<number, BucketAcc>>();
  for (const id of ids) byTask.set(id, new Map());

  for (const snap of snapshots) {
    const obj = parseJsonObject(snap.values_json);
    const bucketTs = Math.floor(Math.floor(Number(snap.time_ms) / 1000) / safeBucket) * safeBucket;
    for (const id of ids) {
      const key = String(id);
      if (!(key in obj)) continue;
      const rawVal = toNullableNumber(obj[key]);
      if (rawVal === null) continue;
      const taskMap = byTask.get(id)!;
      let acc = taskMap.get(bucketTs);
      if (!acc) {
        acc = { sampleCount: 0, successCount: 0, lossCount: 0, latencySum: 0, minLatency: null, maxLatency: null };
        taskMap.set(bucketTs, acc);
      }
      acc.sampleCount += 1;
      if (rawVal >= 0) {
        acc.successCount += 1;
        acc.latencySum += rawVal;
        if (acc.minLatency === null || rawVal < acc.minLatency) acc.minLatency = rawVal;
        if (acc.maxLatency === null || rawVal > acc.maxLatency) acc.maxLatency = rawVal;
      } else {
        acc.lossCount += 1;
      }
    }
  }

  for (const id of ids) {
    const key = String(id);
    const entries = [...byTask.get(id)!.entries()]
      .sort((a, b) => b[0] - a[0])
      .slice(0, safeLimit)
      .reverse();
    out[key] = entries.map(([bucketTs, acc]) => ({
      client,
      task_id: id,
      time: new Date(bucketTs * 1000).toISOString(),
      value: acc.successCount > 0 ? acc.latencySum / acc.successCount : -1,
      sample_count: acc.sampleCount,
      success_count: acc.successCount,
      loss_count: acc.lossCount,
      min_latency: acc.minLatency,
      max_latency: acc.maxLatency,
    }));
  }
  return out;
}

export async function getD1PingStatsForTasksRange(
  d1: D1DatabaseLike,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
): Promise<Record<string, PingTaskStats>> {
  const ids = normalizeTaskIds(taskIds).slice(0, 50);
  const out: Record<string, PingTaskStats> = {};
  if (ids.length === 0) return out;

  const startMs = start ? parseTimeMs(start, 0) : null;
  const endMs = end ? parseTimeMs(end, Date.now()) : null;
  const snapshots = await queryPingSnapshotsForClient(d1, client, startMs, endMs);

  const stats = new Map<number, PingTaskStats>();
  for (const snap of snapshots) {
    const obj = parseJsonObject(snap.values_json);
    for (const id of ids) {
      const key = String(id);
      if (!(key in obj)) continue;
      const rawVal = toNullableNumber(obj[key]);
      if (rawVal === null) continue;
      let cur = stats.get(id);
      if (!cur) {
        cur = { samples: 0, success_count: 0, loss_count: 0 };
        stats.set(id, cur);
      }
      cur.samples += 1;
      if (rawVal >= 0) cur.success_count += 1;
      else cur.loss_count += 1;
    }
  }

  for (const [id, cur] of stats) {
    out[String(id)] = cur;
  }
  return out;
}

export async function deleteD1RawForClients(
  d1: D1DatabaseLike,
  uuids: string[],
): Promise<{ removed: number }> {
  const unique = [...new Set(uuids.map(id => id.trim()).filter(Boolean))];
  if (unique.length === 0) return { removed: 0 };
  const meta = await loadRawTableMeta(d1);

  const statements: D1PreparedStatementLike[] = [];
  for (const id of unique) {
    statements.push(
      d1.prepare(`DELETE FROM records WHERE client = ?`).bind(id),
      d1.prepare(`DELETE FROM ping_snapshots WHERE client = ?`).bind(id),
    );
    if (meta.hasRecordsOld) {
      statements.push(d1.prepare(`DELETE FROM records_old WHERE client = ?`).bind(id));
    }
    if (meta.hasPingOld) {
      statements.push(d1.prepare(`DELETE FROM ping_snapshots_old WHERE client = ?`).bind(id));
    }
  }
  await runBatch(d1, statements);
  return { removed: unique.length };
}

/**
 * 双表轮换清理：周期 = max(recordHours, pingHours) / 2，保证物理保留窗口落在 [0.5x, 1.0x]，
 * 每次轮换通过 DROP TABLE 清空旧表，完全不消耗行级 DELETE 的 D1 写入配额。
 */
export async function maintainD1RawHistory(
  d1: D1DatabaseLike,
  now: string,
  retention: { recordHours?: number; pingHours?: number } = {},
): Promise<HistoryMaintenanceResult> {
  await ensureRawD1Schema(d1);
  const nowMs = parseTimeMs(now, Date.now());
  const maxHours = Math.max(clampHours(retention.recordHours), clampHours(retention.pingHours));
  const rotationMs = Math.max(3_600_000, Math.floor((maxHours * 3_600_000) / 2));

  const rotatedAtRaw = await getRawMetaValue(d1, 'rotated_at');
  const rotatedAtMs = rotatedAtRaw ? Date.parse(rotatedAtRaw) : NaN;
  let rotated = 0;

  if (!Number.isFinite(rotatedAtMs)) {
    await setRawMetaValue(d1, 'rotated_at', new Date(nowMs).toISOString());
  } else if (nowMs - rotatedAtMs >= rotationMs) {
    await runBatch(d1, [
      d1.prepare(`DROP TABLE IF EXISTS records_old`),
      d1.prepare(`ALTER TABLE records RENAME TO records_old`),
      d1.prepare(createRecordsTableSql('records')),
      // 轮换后把旧表中每个节点最新一条按原 time_ms 回写到新表 records，
      // 避免离线节点跨轮换丢失 last_seen，同时让 /api/nodes 读取侧无需探测 records_old。
      d1.prepare(
        `INSERT OR IGNORE INTO records (${RECORD_COLUMNS})
         SELECT r.${RECORD_COLUMNS.split(', ').join(', r.')}
         FROM records_old r
         INNER JOIN (
           SELECT client, MAX(time_ms) AS max_time_ms
           FROM records_old
           GROUP BY client
         ) latest ON r.client = latest.client AND r.time_ms = latest.max_time_ms`,
      ),
      d1.prepare(`DROP TABLE IF EXISTS ping_snapshots_old`),
      d1.prepare(`ALTER TABLE ping_snapshots RENAME TO ping_snapshots_old`),
      d1.prepare(createPingSnapshotsTableSql('ping_snapshots')),
      d1.prepare(`INSERT INTO raw_meta (key, value) VALUES ('rotated_at', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value`)
        .bind(new Date(nowMs).toISOString()),
    ]);
    invalidateRawTableMeta(d1);
    rotated = 2;
  }

  const result: HistoryMaintenanceResult = {
    deleted_rows: 0,
    deleted: {
      records: 0,
      ping_snapshots: 0,
      ...(rotated > 0 ? { rotated_tables: rotated } : {}),
    },
  };

  if (rotated > 0) {
    await setRawMetaValue(d1, 'last_prune', JSON.stringify({ ...result, checked_at: new Date(nowMs).toISOString() }));
  }

  return result;
}

export async function getD1RawHistoryMaintenanceStatus(
  d1: D1DatabaseLike,
  retention: { recordHours?: number; pingHours?: number; rollupHours?: number } = {},
): Promise<Omit<HistoryMaintenanceStatus, 'rollups'>> {
  const nowMs = Date.now();
  const lastPruneRaw = await getRawMetaValue(d1, 'last_prune');
  let lastPrune: (HistoryMaintenanceResult & { checked_at: string }) | null = null;
  if (lastPruneRaw) {
    try {
      lastPrune = JSON.parse(lastPruneRaw) as HistoryMaintenanceResult & { checked_at: string };
    } catch {
      lastPrune = null;
    }
  }
  return {
    checked_at: new Date(nowMs).toISOString(),
    retention: {
      records: new Date(nowMs - clampHours(retention.recordHours) * 3_600_000).toISOString(),
      ping_snapshots: new Date(nowMs - clampHours(retention.pingHours) * 3_600_000).toISOString(),
      rollups: new Date(nowMs - Math.max(168, Math.min(750, Math.floor(retention.rollupHours || 750))) * 3_600_000).toISOString(),
    },
    last_prune: lastPrune,
  };
}
