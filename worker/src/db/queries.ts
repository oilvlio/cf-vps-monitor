export * from './types';

import type { AppDatabase } from './provider';
import * as sba from './supabase-api/client';
import type * as t from './types';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export type QueryDatabase = AppDatabase;

export function createEnrollment(database: QueryDatabase, uuid: string, code: string): Promise<boolean> {
  return sba.createSupabaseEnrollment(database.env, uuid, code);
}

export function enrollClient(database: QueryDatabase, code: string, tokenHash: string): Promise<boolean> {
  return sba.enrollSupabaseClient(database.env, code, tokenHash);
}

export function promotePendingClientToken(database: QueryDatabase, uuid: string, token: string): Promise<boolean> {
  return sba.promoteSupabasePendingToken(database.env, uuid, token);
}

function filterSettings(settings: Record<string, string>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.flatMap(key => key in settings ? [[key, settings[key]]] : []));
}

export async function getClient(database: QueryDatabase, uuid: string): Promise<t.Client | null> {
  return sba.getSupabaseClient(database.env, uuid);
}


export async function getClientTokenMeta(database: QueryDatabase, uuid: string): Promise<t.ClientTokenMeta | null> {
  return sba.getSupabaseClientTokenMeta(database.env, uuid);
}

export async function getClientsByIds(database: QueryDatabase, uuids: string[]): Promise<t.Client[]> {
  return sba.getSupabaseClientsByIds(database.env, uuids);
}

export async function getClientByToken(database: QueryDatabase, token: string, _fresh = false): Promise<t.Client | null> {
  return sba.getSupabaseClientByToken(database.env, token);
}

export async function getClientIdentityByToken(database: QueryDatabase, token: string, _fresh = false): Promise<t.ClientIdentity | null> {
  return sba.getSupabaseClientIdentityByToken(database.env, token);
}

export async function clientTokenExists(database: QueryDatabase, token: string): Promise<boolean> {
  return sba.supabaseClientTokenExists(database.env, token);
}

export async function getClientCreateConflict(database: QueryDatabase, uuid: string, token: string): Promise<'uuid' | 'token' | null> {
  return sba.getSupabaseClientCreateConflict(database.env, uuid, token);
}

export async function listClients(database: QueryDatabase, _fresh = false): Promise<t.Client[]> {
  return sba.getSupabaseAdminClients(database.env);
}

export async function countClientCapacityTargets(database: QueryDatabase): Promise<t.ClientCapacityCounts> {
  return sba.getSupabaseClientCapacityCounts(database.env);
}

export async function listPublicClientRows(database: QueryDatabase, _fresh = false): Promise<t.PublicClientRow[]> {
  return sba.getSupabasePublicClients(database.env);
}


export async function listScheduledClientRows(database: QueryDatabase): Promise<t.ScheduledClientRow[]> {
  return sba.listSupabaseScheduledClientRows(database.env);
}

export async function getScheduledClientRowsByIds(database: QueryDatabase, uuids: string[]): Promise<t.ScheduledClientRow[]> {
  return sba.getSupabaseScheduledClientRowsByIds(database.env, uuids);
}

export async function listClientIds(database: QueryDatabase): Promise<string[]> {
  return sba.getSupabaseClientIds(database.env);
}

export async function createClient(database: QueryDatabase, client: Partial<t.Client>): Promise<t.Client> {
  return sba.createSupabaseClient(database.env, client);
}

export async function updateClient(database: QueryDatabase, uuid: string, data: Partial<t.Client> | Record<string, unknown>): Promise<boolean> {
  return sba.updateSupabaseClient(database.env, uuid, data);
}

export async function updateClientAndReturn(database: QueryDatabase, uuid: string, data: Partial<t.Client> | Record<string, unknown>): Promise<t.Client | null> {
  return sba.updateSupabaseClientAndReturn(database.env, uuid, data);
}

export async function rotateClientToken(database: QueryDatabase, uuid: string, token: string): Promise<t.Client | null> {
  return sba.rotateSupabaseClientToken(database.env, uuid, token);
}

export async function markClientTokenUsed(database: QueryDatabase, uuid: string, ip = ''): Promise<sba.MarkClientTokenUsedResult> {
  return sba.markSupabaseClientTokenUsed(database.env, uuid, ip);
}

export async function deleteClient(database: QueryDatabase, uuid: string): Promise<t.DeleteClientsResult> {
  return sba.deleteSupabaseClients(database.env, [uuid]);
}

export async function deleteClients(database: QueryDatabase, uuids: string[]): Promise<t.DeleteClientsResult> {
  return sba.deleteSupabaseClients(database.env, uuids);
}

export async function updateClientsHidden(database: QueryDatabase, uuids: string[], hidden: boolean): Promise<number> {
  return sba.updateSupabaseClientsHidden(database.env, uuids, hidden);
}

export async function reorderClients(database: QueryDatabase, orderedUuids: string[]): Promise<number> {
  return sba.reorderSupabaseClients(database.env, orderedUuids);
}

export async function countUsers(database: QueryDatabase): Promise<number> {
  return sba.countSupabaseUsers(database.env);
}



export async function createInitialAdmin(
  database: QueryDatabase,
  uuid: string,
  username: string,
  passwordHash: string,
): Promise<boolean> {
  return sba.createSupabaseInitialAdmin(database.env, uuid, username, passwordHash);
}

export async function recoverSingleAdmin(
  database: QueryDatabase,
  user: { uuid: string; username: string; hashedPassword: string },
): Promise<t.User> {
  return sba.recoverSupabaseSingleAdmin(database.env, user);
}

export async function getUserByUsername(database: QueryDatabase, username: string): Promise<t.User | null> {
  return sba.getSupabaseLoginUser(database.env, username);
}

export async function getUserByUuid(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  return sba.getSupabaseUserByUuid(database.env, uuid);
}

export async function enableUserTotp(
  database: QueryDatabase,
  uuid: string,
  secretEnc: string,
  recoveryCodeHashes: string[],
  usedStep: number,
): Promise<t.User | null> {
  return sba.enableSupabaseUserTotp(database.env, uuid, secretEnc, recoveryCodeHashes, usedStep);
}

export async function disableUserTotp(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  return sba.disableSupabaseUserTotp(database.env, uuid);
}

export async function replaceUserRecoveryCodes(
  database: QueryDatabase,
  uuid: string,
  recoveryCodeHashes: string[],
): Promise<t.User | null> {
  return sba.replaceSupabaseUserRecoveryCodes(database.env, uuid, recoveryCodeHashes);
}

export async function consumeTotpStep(database: QueryDatabase, uuid: string, step: number): Promise<boolean> {
  return sba.consumeSupabaseTotpStep(database.env, uuid, step);
}

export async function consumeRecoveryCode(database: QueryDatabase, uuid: string, codeHash: string): Promise<boolean> {
  return sba.consumeSupabaseRecoveryCode(database.env, uuid, codeHash);
}


export async function updateUserUsernameAndRotateSession(database: QueryDatabase, uuid: string, username: string): Promise<t.User | null> {
  return sba.updateSupabaseUserUsernameAndRotateSession(database.env, uuid, username);
}

export async function updateUserPassword(database: QueryDatabase, uuid: string, hashedPassword: string): Promise<void> {
  return sba.updateSupabaseUserPassword(database.env, uuid, hashedPassword);
}

export async function updateUserPasswordAndRotateSession(
  database: QueryDatabase,
  uuid: string,
  hashedPassword: string,
): Promise<t.User | null> {
  return sba.updateSupabaseUserPasswordAndRotateSession(database.env, uuid, hashedPassword);
}

export async function rotateUserSession(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  return sba.rotateSupabaseUserSession(database.env, uuid);
}


export async function getLoginRateLimitsByBuckets(database: QueryDatabase, buckets: string[]): Promise<Map<string, t.LoginRateLimit>> {
  const rows = await sba.getSupabaseLoginRateLimitsByBuckets(database.env, buckets);
  return new Map(rows.map(row => [row.bucket, row]));
}

export async function recordLoginRateLimitFailures(database: QueryDatabase, buckets: string[], failedAt: string): Promise<void> {
  return sba.recordSupabaseLoginFailures(database.env, buckets, failedAt);
}

export async function clearObservedLoginRateLimits(database: QueryDatabase, states: t.LoginRateLimit[]): Promise<void> {
  if (states.length === 0) return;
  return sba.clearSupabaseObservedLoginFailures(database.env, states);
}





export async function deleteLoginRateLimitsBefore(database: QueryDatabase, beforeTime: string): Promise<void> {
  return sba.deleteSupabaseLoginRateLimitsBefore(database.env, beforeTime);
}

type SettingsCacheEntry = { value: string | undefined; expiresAt: number };
type SettingsCacheStore = Map<string, Map<string, SettingsCacheEntry>>;

function getSettingsCacheTtlMs(): number {
  return 60_000;
}

function getSettingsCacheStore(): SettingsCacheStore {
  const holder = getSettingsCacheStore as typeof getSettingsCacheStore & { store?: SettingsCacheStore };
  if (!holder.store) {
    holder.store = new Map();
  }
  return holder.store;
}

function settingsCacheScope(database: QueryDatabase): string {
  const url = typeof (database.env as { SUPABASE_URL?: unknown })?.SUPABASE_URL === 'string'
    ? (database.env as { SUPABASE_URL: string }).SUPABASE_URL.trim()
    : '';
  return url || 'default';
}

export function invalidateSettingsCache(database?: QueryDatabase, keys?: string[]): void {
  const store = getSettingsCacheStore();
  if (!database) {
    store.clear();
    return;
  }
  const cache = store.get(settingsCacheScope(database));
  if (!cache) return;
  if (!keys) {
    cache.clear();
    return;
  }
  for (const key of keys) cache.delete(key);
}

export async function getSetting(database: QueryDatabase, key: string): Promise<string | null> {
  return (await getSettingsByKeys(database, [key]))[key] ?? null;
}

export async function getSettingsByKeys(database: QueryDatabase, keys: string[], fresh = false): Promise<Record<string, string>> {
  const uniqueKeys = [...new Set(keys)].filter(Boolean);
  if (uniqueKeys.length === 0) return {};

  const store = getSettingsCacheStore();
  const scope = settingsCacheScope(database);
  let cache = store.get(scope);
  if (!cache) {
    cache = new Map();
    store.set(scope, cache);
  }

  const now = Date.now();
  if (!fresh) {
    const missing: string[] = [];
    const hit: Record<string, string> = {};
    for (const key of uniqueKeys) {
      const entry = cache.get(key);
      if (!entry || entry.expiresAt <= now) {
        missing.push(key);
      } else if (entry.value !== undefined) {
        hit[key] = entry.value;
      }
    }
    if (missing.length === 0) return hit;
    const fetched = await sba.getSupabaseSettingsByKeys(database.env, missing);
    const expiresAt = Date.now() + getSettingsCacheTtlMs();
    for (const key of missing) {
      const value = key in fetched ? fetched[key] : undefined;
      cache.set(key, { value, expiresAt });
      if (value !== undefined) hit[key] = value;
    }
    return filterSettings(hit, uniqueKeys);
  }

  const fetched = await sba.getSupabaseSettingsByKeys(database.env, uniqueKeys);
  const expiresAt = Date.now() + getSettingsCacheTtlMs();
  for (const key of uniqueKeys) {
    cache.set(key, { value: key in fetched ? fetched[key] : undefined, expiresAt });
  }
  return filterSettings(fetched, uniqueKeys);
}


export async function setSetting(database: QueryDatabase, key: string, value: string): Promise<void> {
  await sba.setSupabaseSettings(database.env, { [key]: value });
  invalidateSettingsCache(database, [key]);
}

export async function setSettings(database: QueryDatabase, settings: Record<string, string>): Promise<void> {
  await sba.setSupabaseSettings(database.env, settings);
  invalidateSettingsCache(database, Object.keys(settings));
}

export async function getAllSettings(database: QueryDatabase, _fresh = false): Promise<Record<string, string>> {
  return sba.getSupabaseAllSettings(database.env);
}

export async function listThemes(database: QueryDatabase): Promise<t.Theme[]> {
  return sba.listSupabaseThemes(database.env);
}

export async function getTheme(database: QueryDatabase, short: string): Promise<t.Theme | null> {
  return sba.getSupabaseTheme(database.env, short);
}

export async function upsertTheme(
  database: QueryDatabase,
  theme: t.ThemeUpsertInput,
  assets: t.ThemeAssetUpsertInput[],
): Promise<void> {
  return sba.upsertSupabaseTheme(database.env, theme, assets);
}

export async function updateThemeSettings(
  database: QueryDatabase,
  short: string,
  configJson: string,
  customCss: string,
): Promise<boolean> {
  return sba.updateSupabaseThemeSettings(database.env, short, configJson, customCss);
}

export async function deleteTheme(database: QueryDatabase, short: string): Promise<boolean> {
  return sba.deleteSupabaseTheme(database.env, short);
}

export async function getThemeAsset(database: QueryDatabase, short: string, path: string): Promise<t.ThemeAsset | null> {
  return sba.getSupabaseThemeAsset(database.env, short, path);
}


export async function listPingTasks(database: QueryDatabase, _fresh = false): Promise<t.PingTask[]> {
  return sba.getSupabasePublicPingTasks(database.env);
}

export async function listPingTaskEstimateRows(database: QueryDatabase): Promise<t.PingTaskEstimateRow[]> {
  return sba.getSupabasePingTaskEstimateRows(database.env);
}

export async function listPingTaskClientTimeouts(database: QueryDatabase): Promise<t.PingTaskClientTimeout[]> {
  return sba.getSupabasePingTaskClientTimeouts(database.env);
}

export function setClientPingAssignment(
  database: QueryDatabase, client: string, desired: number[], base: number[],
  timeouts: Array<{ taskId: number; timeoutMs: number | null }>,
): Promise<t.ClientPingAssignmentResult> {
  return sba.setSupabaseClientPingAssignment(database.env, client, desired, base, timeouts);
}

export async function setPingTaskClientTimeout(
  database: QueryDatabase,
  taskId: number,
  client: string,
  timeoutMs: number | null,
): Promise<t.PingTaskClientTimeout | null> {
  return sba.setSupabasePingTaskClientTimeout(database.env, taskId, client, timeoutMs);
}

export async function createPingTask(database: QueryDatabase, task: t.PingTask): Promise<t.PingTask> {
  return sba.createSupabasePingTask(database.env, task);
}

export async function updatePingTaskAndReturn(database: QueryDatabase, id: number, task: Partial<t.PingTask>): Promise<t.PingTask | null> {
  return sba.updateSupabasePingTaskAndReturn(database.env, id, task);
}

export async function reorderPingTasks(database: QueryDatabase, orderedIds: number[]): Promise<number> {
  return sba.reorderSupabasePingTasks(database.env, orderedIds);
}

export async function deletePingTask(database: QueryDatabase, id: number): Promise<t.PingTask | null> {
  return sba.deleteSupabasePingTask(database.env, id);
}

export async function insertRecord(database: QueryDatabase, record: t.MonitorRecord): Promise<void> {
  return sba.insertSupabaseMonitorRecord(database.env, record);
}

export type PersistClientReportPingRound = sba.PersistClientReportPingRound;
export type PersistClientReportInput = sba.PersistClientReportInput;
export type PersistClientReportResult = sba.PersistClientReportResult;
export type PersistClientReportsBatchItemResult = sba.PersistClientReportsBatchItemResult;

export async function persistClientReport(
  database: QueryDatabase,
  input: PersistClientReportInput,
): Promise<PersistClientReportResult> {
  return sba.persistSupabaseClientReport(database.env, input);
}

export async function persistClientReportsBatch(
  database: QueryDatabase,
  inputs: PersistClientReportInput[],
): Promise<PersistClientReportsBatchItemResult[]> {
  return sba.persistSupabaseClientReportsBatch(database.env, inputs);
}

export async function getRecentRecords(database: QueryDatabase, client: string, limit: number = 30): Promise<t.MonitorRecord[]> {
  return sba.getSupabaseRecentRecords(database.env, client, limit);
}


export async function getRecordsByTimeRangeLimited(
  database: QueryDatabase,
  client: string,
  start: string,
  end: string,
  limit: number,
): Promise<t.MonitorRecord[]> {
  return sba.getSupabaseRecordsByTimeRangeLimited(database.env, client, start, end, limit);
}

export async function getRecordsByTimeRangeBucketed(
  database: QueryDatabase,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 1000,
): Promise<t.MonitorRecord[]> {
  return sba.getSupabaseRecordsByTimeRangeBucketed(database.env, client, start, end, bucketSec, limit);
}

export async function getRecordsByTimeRangeAggregated(
  database: QueryDatabase,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
  sampleSec = 120,
): Promise<t.MonitorMetricsBucket[]> {
  return sba.getSupabaseRecordsByTimeRangeAggregated(
    database.env, client, start, end, bucketSec, limit, sampleSec,
  );
}

/**
 * monitor 主题契约：批量取节点的 day_* / total_* 流量。
 *
 * 首页每 30 秒、每个访客都会要这份数据，而它是只读聚合，短时间内的重复查询
 * 没有收益。这里按 isolate 缓存 10 秒，并合并同一时刻的并发请求：多个访客同时
 * 打开页面时只打一次 Supabase。失败不缓存，避免把一次网络抖动放大成 10 秒空值。
 */
const TRAFFIC_TOTALS_TTL_MS = 10_000;
// 游客、管理员（含隐藏节点）、/api/ws 会带不同的节点集合；单槽缓存会互相顶掉，
// 留几条就能覆盖这些常见视角。
const TRAFFIC_TOTALS_CACHE_MAX_ENTRIES = 4;
type TrafficTotals = Record<string, t.MonitorTrafficTotals>;
type TrafficTotalsCacheEntry = { at: number; value: TrafficTotals };
const trafficTotalsCache = new WeakMap<object, Map<string, TrafficTotalsCacheEntry>>();

type TrafficMonth = Record<string, t.MonitorTrafficMonth>;
type TrafficMonthCacheEntry = { at: number; value: TrafficMonth };
const trafficMonthCache = new WeakMap<object, Map<string, TrafficMonthCacheEntry>>();

function cacheFor<T>(bucket: WeakMap<object, Map<string, T>>, env: object): Map<string, T> {
  let map = bucket.get(env);
  if (!map) {
    map = new Map();
    bucket.set(env, map);
  }
  return map;
}

export type TrafficTotalsLookup = { cached?: boolean };

export async function getTrafficTotals(
  database: QueryDatabase,
  clients: readonly string[],
  lookup?: TrafficTotalsLookup,
): Promise<TrafficTotals> {
  const env = database.env as unknown as object;
  // 节点集合相同即同一份数据；排序让调用方传参顺序不影响命中。
  const key = [...clients].sort().join('\n');

  const cache = cacheFor(trafficTotalsCache, env);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < TRAFFIC_TOTALS_TTL_MS) {
    if (lookup) lookup.cached = true;
    // Map 的插入顺序当 LRU：命中后移到末尾，避免热视角被冷视角挤掉。
    cache.delete(key);
    cache.set(key, cached);
    return cached.value;
  }

  // 不跨请求共享在途 fetch Promise（Workers 运行时禁止跨请求 await I/O）；仅缓存纯 JSON 结果。
  const value = await sba.getSupabaseTrafficTotals(database.env, clients);
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > TRAFFIC_TOTALS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return value;
}

export async function getTrafficMonth(
  database: QueryDatabase,
  clients: readonly string[],
  from: string,
  to: string,
  lookup?: TrafficTotalsLookup,
): Promise<TrafficMonth> {
  const env = database.env as unknown as object;
  // 缓存 key 带上 from / to，跨月时自动失效。
  const key = `${from}:${to}\n${[...clients].sort().join('\n')}`;

  const cache = cacheFor(trafficMonthCache, env);
  const cached = cache.get(key);
  if (cached && Date.now() - cached.at < TRAFFIC_TOTALS_TTL_MS) {
    if (lookup) lookup.cached = true;
    cache.delete(key);
    cache.set(key, cached);
    return cached.value;
  }

  // 不跨请求共享在途 fetch Promise（Workers 运行时禁止跨请求 await I/O）；仅缓存纯 JSON 结果。
  const value = await sba.getSupabaseTrafficMonth(database.env, clients, from, to);
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > TRAFFIC_TOTALS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return value;
}

export async function getRecordsByTimeRangePaged(
  database: QueryDatabase,
  client: string,
  start: string,
  end: string,
  page: number = 1,
  limit: number = 100,
): Promise<t.PagedResult<t.MonitorRecord>> {
  return sba.getSupabaseRecordsByTimeRangePaged(database.env, client, start, end, page, limit);
}

export async function getRecordsByTimeRangeCursor(
  database: QueryDatabase,
  client: string,
  start: string,
  end: string,
  cursor: string | undefined,
  limit: number = 100,
): Promise<t.PagedResult<t.MonitorRecord>> {
  return sba.getSupabaseRecordsByTimeRangeCursor(database.env, client, start, end, cursor, limit);
}


export async function getLatestRecordTimesForClients(
  database: QueryDatabase,
  clients: string[],
): Promise<Array<{ client: string; last_time: string }>> {
  return sba.getSupabaseLatestRecordTimesForClients(database.env, clients);
}


export async function maintainHistory(database: QueryDatabase, now: string): Promise<t.HistoryMaintenanceResult> {
  return sba.maintainSupabaseHistory(database.env, now);
}

export type RollupFamily = 'host' | 'ping';

export async function buildRollup(
  database: QueryDatabase,
  family: RollupFamily,
  now: string,
  maxBuckets = 48,
): Promise<Record<string, unknown>> {
  return sba.buildSupabaseRollup(database.env, family, now, maxBuckets);
}

export async function insertPingSnapshot(database: QueryDatabase, client: string, time: string, results: t.PingSnapshotInput[]): Promise<void> {
  return sba.insertSupabasePingSnapshot(database.env, client, time, results);
}

export async function getPingRecords(database: QueryDatabase, client: string, taskId: number, limit: number = 120): Promise<t.PingHistoryRecord[]> {
  return sba.getSupabasePingRecords(database.env, client, taskId, limit);
}

export async function getPingRecordsForTasks(
  database: QueryDatabase,
  client: string,
  taskIds: number[] | t.PingTaskHistoryRequest[],
  limit: number = 120,
  _baseIntervalSec?: number,
  cursor?: string,
): Promise<Record<string, t.PingHistoryRecord[]>> {
  return sba.getSupabasePingRecordsForTasks(database.env, client, taskIds, limit, cursor);
}

export async function getPingRecordsForTasksRange(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  limit: number = 1000,
): Promise<Record<string, t.PingHistoryRecord[]>> {
  return sba.getSupabasePingRecordsForTasksRange(database.env, client, taskIds, start, end, limit);
}

export async function getPingRecordsForTasksRangeBucketed(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  bucketSec: number,
  limit = 1000,
): Promise<Record<string, t.PingHistoryRecord[]>> {
  return sba.getSupabasePingRecordsForTasksRangeBucketed(
    database.env,
    client,
    taskIds,
    start,
    end,
    bucketSec,
    limit,
  );
}

export async function getPingRollupRange(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  stepSec: number,
  limit = 1500,
): Promise<Record<string, t.PingHistoryRecord[]>> {
  return sba.getSupabasePingRollupRange(database.env, client, taskIds, start, end, stepSec, limit);
}

export async function getPingStatsForTasksRange(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
): Promise<Record<string, t.PingTaskStats>> {
  return sba.getSupabasePingStatsForTasksRange(database.env, client, taskIds, start, end);
}

export async function getPingStatsFromRollupRange(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string,
  end: string,
): Promise<Record<string, t.PingTaskStats>> {
  return sba.getSupabasePingStatsFromRollupRange(database.env, client, taskIds, start, end);
}

export async function getHomePingAssignments(database: QueryDatabase): Promise<Record<string, number>> {
  return sba.getSupabaseHomePingAssignments(database.env);
}

export async function setHomePingTask(
  database: QueryDatabase,
  client: string,
  taskId: number | null,
): Promise<{ client: string; task_id: number | null }> {
  return sba.setSupabaseHomePingTask(database.env, client, taskId);
}

export type TrafficSamplePayload = sba.TrafficSamplePayload;

export async function applyTrafficSamples(
  database: QueryDatabase,
  client: string,
  samples: TrafficSamplePayload[],
  from: string,
  to: string,
): Promise<{ up: number; down: number; applied: number }> {
  return sba.applySupabaseTrafficSamples(database.env, client, samples, from, to);
}

export async function getHomePingRows(
  database: QueryDatabase,
  start: string,
  end: string,
  rowLimit = 400,
): Promise<Record<string, { task_id: number; name: string; rows: { time: string; value: number }[] }>> {
  return sba.getSupabaseHomePingRows(database.env, start, end, rowLimit);
}


export async function getPingRecordsPaged(
  database: QueryDatabase,
  client: string,
  taskId: number,
  page: number = 1,
  limit: number = 120,
  start?: string,
  end?: string,
): Promise<t.PagedResult<t.PingHistoryRecord>> {
  return sba.getSupabasePingRecordsPaged(database.env, client, taskId, page, limit, start, end);
}

export async function getPingRecordsCursor(
  database: QueryDatabase,
  client: string,
  taskId: number,
  cursor: string | undefined,
  limit: number = 120,
  start?: string,
  end?: string,
): Promise<t.PagedResult<t.PingHistoryRecord>> {
  return sba.getSupabasePingRecordsCursor(database.env, client, taskId, cursor, limit, start, end);
}


export async function getLoadMetricWindowStatsForClients(
  database: QueryDatabase,
  clients: string[],
  start: string,
  end: string,
  metric: t.LoadNotificationMetric,
  threshold: number,
): Promise<Map<string, t.LoadMetricWindowStats>> {
  return sba.getSupabaseLoadMetricWindowStatsForClients(database.env, clients, start, end, metric, threshold);
}

export async function deleteOldAuditLogs(
  database: QueryDatabase,
  beforeTime: string,
  options: t.DeleteOldRowsOptions = {},
): Promise<{ audit_logs: number; has_more: boolean }> {
  return sba.deleteSupabaseOldAuditLogs(database.env, beforeTime, options);
}


export async function getHistoryMaintenanceStatus(database: QueryDatabase): Promise<t.HistoryMaintenanceStatus> {
  return sba.getSupabaseHistoryMaintenanceStatus(database.env);
}


export async function listOfflineNotifications(database: QueryDatabase, _fresh = false): Promise<t.OfflineNotification[]> {
  return sba.listSupabaseOfflineNotifications(database.env);
}


export async function setOfflineNotifications(database: QueryDatabase, items: t.OfflineNotificationUpdate[]): Promise<number> {
  return sba.setSupabaseOfflineNotifications(database.env, items);
}

export async function recordOfflineTransition(database: QueryDatabase, client: string, transition: t.OfflineTransition): Promise<boolean> {
  return sba.recordSupabaseOfflineTransition(database.env, client, transition);
}

export async function listIpChangeNotifications(database: QueryDatabase, _fresh = false): Promise<t.IpChangeNotification[]> {
  return sba.listSupabaseIpChangeNotifications(database.env);
}

export async function isIpChangeNotificationEnabled(database: QueryDatabase, client: string): Promise<boolean> {
  return sba.ipChangeNotificationEnabled(database.env, client);
}

export async function setIpChangeNotifications(database: QueryDatabase, items: t.IpChangeNotification[]): Promise<number> {
  return sba.setSupabaseIpChangeNotifications(database.env, items);
}


export async function listExpiryNotifications(database: QueryDatabase, _fresh = false): Promise<t.ExpiryNotification[]> {
  return sba.listSupabaseExpiryNotifications(database.env);
}


export async function setExpiryNotifications(database: QueryDatabase, items: t.ExpiryNotificationUpdate[]): Promise<number> {
  return sba.setSupabaseExpiryNotifications(database.env, items);
}

export async function markExpiryNotificationSent(database: QueryDatabase, client: string, time: string): Promise<boolean> {
  return sba.markSupabaseExpiryNotificationSent(database.env, client, time);
}

export async function markLoadNotificationSent(
  database: QueryDatabase, id: number, client: string, time: string,
): Promise<boolean> {
  return sba.markSupabaseLoadNotificationSent(database.env, id, client, time);
}

export async function listLoadNotifications(database: QueryDatabase, _fresh = false): Promise<t.LoadNotification[]> {
  return sba.listSupabaseLoadNotifications(database.env);
}

export async function getLoadNotification(database: QueryDatabase, id: number, _fresh = false): Promise<t.LoadNotification | null> {
  return sba.getSupabaseLoadNotification(database.env, id);
}

export async function createLoadNotification(database: QueryDatabase, data: t.LoadNotificationInput): Promise<void> {
  return sba.createSupabaseLoadNotification(database.env, data);
}

export async function updateLoadNotification(database: QueryDatabase, id: number, data: t.LoadNotificationInput): Promise<boolean> {
  return sba.updateSupabaseLoadNotification(database.env, id, data);
}

export async function deleteLoadNotification(database: QueryDatabase, id: number): Promise<void> {
  return sba.deleteSupabaseLoadNotification(database.env, id);
}

export async function pruneClientReferences(database: QueryDatabase, uuid: string): Promise<t.ClientReferenceCleanupResult> {
  return sba.pruneSupabaseClientReferences(database.env, uuid);
}

export async function pruneClientReferencesForClients(database: QueryDatabase, uuids: string[]): Promise<t.ClientReferenceCleanupResult> {
  return sba.pruneSupabaseClientReferencesForClients(database.env, uuids);
}

export async function cleanupOrphanClientData(database: QueryDatabase): Promise<t.OrphanClientDataCleanupResult> {
  return sba.cleanupSupabaseOrphanClientData(database.env);
}

export async function listAuditLogsPaged(
  database: QueryDatabase,
  page: number = 1,
  limit: number = 50,
  filter: t.AuditLogsFilter = {},
): Promise<t.AuditLogsPage> {
  return sba.listSupabaseAuditLogsPaged(database.env, page, limit, filter);
}

export async function insertAuditLog(
  database: QueryDatabase,
  user: string,
  action: string,
  detail: string,
  level = 'info',
): Promise<void> {
  return sba.insertSupabaseAuditLog(database.env, user, action, redactDatabaseSecrets(detail), level);
}

export async function tryClaimAuditThrottle(
  database: QueryDatabase,
  key: string,
  now: string,
  throttleMs: number,
): Promise<boolean> {
  return sba.trySupabaseClaimAuditThrottle(database.env, key, now, throttleMs);
}
