export * from './types';

import type { AppDatabase } from './provider';
import * as sba from './supabase-api/client';
import * as d1 from './d1/client';
import * as rollupD1 from './d1/rollup-client';
import type * as t from './types';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';

export type QueryDatabase = AppDatabase;

export function createEnrollment(database: QueryDatabase, uuid: string, code: string): Promise<boolean> {
  if (database.d1) return d1.createD1Enrollment(database.d1, uuid, code);
  return sba.createSupabaseEnrollment(database.env, uuid, code);
}

export function enrollClient(database: QueryDatabase, code: string, tokenHash: string): Promise<boolean> {
  if (database.d1) return d1.enrollD1Client(database.d1, code, tokenHash);
  return sba.enrollSupabaseClient(database.env, code, tokenHash);
}

export function getEnrollmentClientUuid(database: QueryDatabase, code: string): Promise<string | null> {
  if (database.d1) return d1.getD1EnrollmentClientUuid(database.d1, code);
  return sba.getSupabaseEnrollmentClientUuid(database.env, code);
}

export function rotateClientToken(database: QueryDatabase, uuid: string, tokenHash: string | null = null): Promise<t.Client | null> {
  if (database.d1) return d1.rotateD1ClientToken(database.d1, uuid, tokenHash);
  return sba.rotateSupabaseClientToken(database.env, uuid, tokenHash);
}


function filterSettings(settings: Record<string, string>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.flatMap(key => key in settings ? [[key, settings[key]]] : []));
}

export async function getClient(database: QueryDatabase, uuid: string): Promise<t.Client | null> {
  if (database.d1) return d1.getD1Client(database.d1, uuid);
  return sba.getSupabaseClient(database.env, uuid);
}

export async function getClientsByIds(database: QueryDatabase, uuids: string[]): Promise<t.Client[]> {
  if (database.d1) return d1.getD1ClientsByIds(database.d1, uuids);
  return sba.getSupabaseClientsByIds(database.env, uuids);
}

export async function getClientIdentityByToken(database: QueryDatabase, token: string): Promise<t.ClientIdentity | null> {
  if (database.d1) return d1.getD1ClientIdentityByToken(database.d1, token);
  return sba.getSupabaseClientIdentityByToken(database.env, token);
}

export async function getClientCreateConflict(database: QueryDatabase, uuid: string, token: string): Promise<'uuid' | 'token' | null> {
  if (database.d1) return d1.getD1ClientCreateConflict(database.d1, uuid, token);
  return sba.getSupabaseClientCreateConflict(database.env, uuid, token);
}

export async function listClients(database: QueryDatabase): Promise<t.Client[]> {
  if (database.d1) return d1.listD1Clients(database.d1);
  return sba.getSupabaseAdminClients(database.env);
}

export async function listPublicClientRows(database: QueryDatabase): Promise<t.PublicClientRow[]> {
  if (database.d1) return d1.listD1PublicClientRows(database.d1);
  return sba.getSupabasePublicClients(database.env);
}

export async function listScheduledClientRows(database: QueryDatabase): Promise<t.ScheduledClientRow[]> {
  if (database.d1) return d1.listD1ScheduledClientRows(database.d1);
  return sba.listSupabaseScheduledClientRows(database.env);
}

export async function getScheduledClientRowsByIds(database: QueryDatabase, uuids: string[]): Promise<t.ScheduledClientRow[]> {
  if (database.d1) return d1.getD1ScheduledClientRowsByIds(database.d1, uuids);
  return sba.getSupabaseScheduledClientRowsByIds(database.env, uuids);
}

export async function listClientIds(database: QueryDatabase): Promise<string[]> {
  if (database.d1) return d1.listD1ClientIds(database.d1);
  return sba.getSupabaseClientIds(database.env);
}

export async function createClient(database: QueryDatabase, client: Partial<t.Client>): Promise<t.Client> {
  if (database.d1) return d1.createD1Client(database.d1, client);
  return sba.createSupabaseClient(database.env, client);
}

export async function updateClient(database: QueryDatabase, uuid: string, data: Partial<t.Client> | Record<string, unknown>): Promise<boolean> {
  if (database.d1) return d1.updateD1Client(database.d1, uuid, data);
  return sba.updateSupabaseClient(database.env, uuid, data);
}

export async function updateClientAndReturn(database: QueryDatabase, uuid: string, data: Partial<t.Client> | Record<string, unknown>): Promise<t.Client | null> {
  if (database.d1) return d1.updateD1ClientAndReturn(database.d1, uuid, data);
  return sba.updateSupabaseClientAndReturn(database.env, uuid, data);
}

export async function markClientTokenUsed(database: QueryDatabase, uuid: string, ip = ''): Promise<sba.MarkClientTokenUsedResult> {
  if (database.d1) return d1.markD1ClientTokenUsed(database.d1, uuid, ip);
  return sba.markSupabaseClientTokenUsed(database.env, uuid, ip);
}

export async function deleteClient(database: QueryDatabase, uuid: string): Promise<t.DeleteClientsResult> {
  return deleteClients(database, [uuid]);
}

export async function deleteClients(database: QueryDatabase, uuids: string[]): Promise<t.DeleteClientsResult> {
  const sbResult = await sba.deleteSupabaseClients(database.env, uuids).catch(() => ({
    removed: 0,
    deleted_records: { host_rollup: 0, ping_rollup: 0 },
  }));
  let removed = sbResult.removed;
  let hostRollup = sbResult.deleted_records.host_rollup;
  let pingRollup = sbResult.deleted_records.ping_rollup;

  if (database.d1) {
    removed = await d1.deleteD1Clients(database.d1, uuids);
  }
  if (database.rollupD1) {
    const rollupDeleted = await rollupD1.deleteRollupForClients(database.rollupD1, uuids);
    hostRollup += rollupDeleted.host_rollup;
    pingRollup += rollupDeleted.ping_rollup;
  }
  return {
    removed,
    deleted_records: { host_rollup: hostRollup, ping_rollup: pingRollup },
  };
}

export async function reorderClients(database: QueryDatabase, orderedUuids: string[]): Promise<number> {
  if (database.d1) return d1.reorderD1Clients(database.d1, orderedUuids);
  return sba.reorderSupabaseClients(database.env, orderedUuids);
}

export async function countUsers(database: QueryDatabase): Promise<number> {
  if (database.d1) return d1.countD1Users(database.d1);
  return sba.countSupabaseUsers(database.env);
}

export async function createInitialAdmin(
  database: QueryDatabase,
  uuid: string,
  username: string,
  passwordHash: string,
): Promise<boolean> {
  if (database.d1) return d1.createD1InitialAdmin(database.d1, uuid, username, passwordHash);
  return sba.createSupabaseInitialAdmin(database.env, uuid, username, passwordHash);
}

export async function recoverSingleAdmin(
  database: QueryDatabase,
  user: { uuid: string; username: string; hashedPassword: string },
): Promise<t.User> {
  if (database.d1) return d1.recoverD1SingleAdmin(database.d1, user);
  return sba.recoverSupabaseSingleAdmin(database.env, user);
}

export async function getUserByUsername(database: QueryDatabase, username: string): Promise<t.User | null> {
  if (database.d1) return d1.getD1UserByUsername(database.d1, username);
  return sba.getSupabaseLoginUser(database.env, username);
}

export async function getUserByUuid(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  if (database.d1) return d1.getD1UserByUuid(database.d1, uuid);
  return sba.getSupabaseUserByUuid(database.env, uuid);
}

export async function validateAdminSessionRecord(
  database: QueryDatabase,
  uuid: string,
  sessionVersion: number,
): Promise<Pick<t.User, 'uuid' | 'username' | 'session_version'> | null> {
  if (database.d1) return d1.validateD1AdminSession(database.d1, uuid, sessionVersion);
  return sba.validateSupabaseAdminSession(database.env, uuid, sessionVersion);
}

export async function enableUserTotp(
  database: QueryDatabase,
  uuid: string,
  secretEnc: string,
  recoveryCodeHashes: string[],
  usedStep: number,
): Promise<t.User | null> {
  if (database.d1) return d1.enableD1UserTotp(database.d1, uuid, secretEnc, recoveryCodeHashes, usedStep);
  return sba.enableSupabaseUserTotp(database.env, uuid, secretEnc, recoveryCodeHashes, usedStep);
}

export async function disableUserTotp(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  if (database.d1) return d1.disableD1UserTotp(database.d1, uuid);
  return sba.disableSupabaseUserTotp(database.env, uuid);
}

export async function replaceUserRecoveryCodes(
  database: QueryDatabase,
  uuid: string,
  recoveryCodeHashes: string[],
): Promise<t.User | null> {
  if (database.d1) return d1.replaceD1UserRecoveryCodes(database.d1, uuid, recoveryCodeHashes);
  return sba.replaceSupabaseUserRecoveryCodes(database.env, uuid, recoveryCodeHashes);
}

export async function consumeTotpStep(database: QueryDatabase, uuid: string, step: number): Promise<boolean> {
  if (database.d1) return d1.consumeD1TotpStep(database.d1, uuid, step);
  return sba.consumeSupabaseTotpStep(database.env, uuid, step);
}

export async function consumeRecoveryCode(database: QueryDatabase, uuid: string, codeHash: string): Promise<boolean> {
  if (database.d1) return d1.consumeD1RecoveryCode(database.d1, uuid, codeHash);
  return sba.consumeSupabaseRecoveryCode(database.env, uuid, codeHash);
}

export async function updateUserUsernameAndRotateSession(database: QueryDatabase, uuid: string, username: string): Promise<t.User | null> {
  if (database.d1) return d1.updateD1UserUsernameAndRotateSession(database.d1, uuid, username);
  return sba.updateSupabaseUserUsernameAndRotateSession(database.env, uuid, username);
}


export async function updateUserPasswordAndRotateSession(
  database: QueryDatabase,
  uuid: string,
  hashedPassword: string,
): Promise<t.User | null> {
  if (database.d1) return d1.updateD1UserPasswordAndRotateSession(database.d1, uuid, hashedPassword);
  return sba.updateSupabaseUserPasswordAndRotateSession(database.env, uuid, hashedPassword);
}

type SettingsCacheEntry = { value: string | undefined; expiresAt: number };
type SettingsCacheStore = Map<string, Map<string, SettingsCacheEntry>>;

function getSettingsCacheTtlMs(): number {
  return 60_000;
}

function getSettingsCacheMaxEntries(): number {
  return 512;
}

function setBoundedSettingsCacheEntry(
  cache: Map<string, SettingsCacheEntry>,
  key: string,
  entry: SettingsCacheEntry,
  now: number,
): void {
  const maxEntries = getSettingsCacheMaxEntries();
  if (!cache.has(key) && cache.size >= maxEntries) {
    for (const [existingKey, existingEntry] of cache) {
      if (existingEntry.expiresAt <= now) cache.delete(existingKey);
    }
    while (cache.size >= maxEntries) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  }
  cache.set(key, entry);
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

function invalidateSettingsCache(database?: QueryDatabase, keys?: string[]): void {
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
        if (entry) cache.delete(key);
        missing.push(key);
      } else if (entry.value !== undefined) {
        hit[key] = entry.value;
      }
    }
    if (missing.length === 0) return hit;
    const fetched = database.d1
      ? await d1.getD1SettingsByKeys(database.d1, missing)
      : await sba.getSupabaseSettingsByKeys(database.env, missing);
    const writeNow = Date.now();
    const expiresAt = writeNow + getSettingsCacheTtlMs();
    for (const key of missing) {
      const value = key in fetched ? fetched[key] : undefined;
      setBoundedSettingsCacheEntry(cache, key, { value, expiresAt }, writeNow);
      if (value !== undefined) hit[key] = value;
    }
    return filterSettings(hit, uniqueKeys);
  }

  const fetched = database.d1
    ? await d1.getD1SettingsByKeys(database.d1, uniqueKeys)
    : await sba.getSupabaseSettingsByKeys(database.env, uniqueKeys);
  const writeNow = Date.now();
  const expiresAt = writeNow + getSettingsCacheTtlMs();
  for (const key of uniqueKeys) {
    setBoundedSettingsCacheEntry(cache, key, { value: key in fetched ? fetched[key] : undefined, expiresAt }, writeNow);
  }
  return filterSettings(fetched, uniqueKeys);
}

export async function setSetting(database: QueryDatabase, key: string, value: string): Promise<void> {
  return setSettings(database, { [key]: value });
}

export async function setSettings(database: QueryDatabase, settings: Record<string, string>): Promise<void> {
  if (database.d1) {
    await d1.setD1Settings(database.d1, settings);
    const retentionUpdates = d1.pickRetentionSettings(settings);
    if (Object.keys(retentionUpdates).length > 0 && sba.isSupabaseApiConfigured(database.env)) {
      await sba.setSupabaseSettings(database.env, retentionUpdates);
    }
  } else {
    await sba.setSupabaseSettings(database.env, settings);
  }
  invalidateSettingsCache(database, Object.keys(settings));
}

export async function getAllSettings(database: QueryDatabase): Promise<Record<string, string>> {
  if (database.d1) return d1.getD1AllSettings(database.d1);
  return sba.getSupabaseAllSettings(database.env);
}

export async function listPingTasks(database: QueryDatabase): Promise<t.PingTask[]> {
  if (database.d1) return d1.listD1PingTasks(database.d1);
  return sba.getSupabasePublicPingTasks(database.env);
}

export function setClientPingAssignment(
  database: QueryDatabase, client: string, desired: number[], base: number[],
): Promise<t.ClientPingAssignmentResult> {
  if (database.d1) return d1.setD1ClientPingAssignment(database.d1, client, desired, base);
  return sba.setSupabaseClientPingAssignment(database.env, client, desired, base);
}

export async function createPingTask(database: QueryDatabase, task: t.PingTask): Promise<t.PingTask> {
  if (database.d1) return d1.createD1PingTask(database.d1, task);
  return sba.createSupabasePingTask(database.env, task);
}

export async function updatePingTaskAndReturn(database: QueryDatabase, id: number, task: Partial<t.PingTask>): Promise<t.PingTask | null> {
  if (database.d1) return d1.updateD1PingTaskAndReturn(database.d1, id, task);
  return sba.updateSupabasePingTaskAndReturn(database.env, id, task);
}

export async function reorderPingTasks(database: QueryDatabase, orderedIds: number[]): Promise<number> {
  if (database.d1) return d1.reorderD1PingTasks(database.d1, orderedIds);
  return sba.reorderSupabasePingTasks(database.env, orderedIds);
}

export async function deletePingTask(database: QueryDatabase, id: number): Promise<t.PingTask | null> {
  const deleted = database.d1
    ? await d1.deleteD1PingTask(database.d1, id)
    : await sba.deleteSupabasePingTask(database.env, id);
  if (deleted && database.rollupD1) {
    await rollupD1.deleteRollupForPingTask(database.rollupD1, id);
  }
  return deleted;
}

export type PersistClientReportPingRound = sba.PersistClientReportPingRound;
export type PersistClientReportInput = sba.PersistClientReportInput;
export type PersistClientReportResult = sba.PersistClientReportResult;
export type PersistClientReportsBatchItemResult = sba.PersistClientReportsBatchItemResult;

export async function persistClientReportsBatch(
  database: QueryDatabase,
  inputs: PersistClientReportInput[],
): Promise<PersistClientReportsBatchItemResult[]> {
  return sba.persistSupabaseClientReportsBatch(database.env, inputs);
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
  if (database.rollupD1 && bucketSec >= 1800) {
    return rollupD1.queryHostRollupAggregated(database.rollupD1, client, start, end, bucketSec, limit);
  }
  if (database.rollupD1) {
    return sba.getSupabaseRecordsByTimeRangeAggregatedRaw(
      database.env, client, start, end, bucketSec, limit, sampleSec, database.hyperdriveSession,
    );
  }
  return sba.getSupabaseRecordsByTimeRangeAggregated(
    database.env, client, start, end, bucketSec, limit, sampleSec, database.hyperdriveSession,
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
// 不同节点集合会产生不同的查询 key；单槽缓存会互相顶掉，留几条就能覆盖常见视角。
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

export async function getLatestRecordTimesForClients(
  database: QueryDatabase,
  clients: string[],
): Promise<Array<{ client: string; last_time: string }>> {
  return sba.getSupabaseLatestRecordTimesForClients(database.env, clients);
}

export async function maintainHistory(database: QueryDatabase, now: string): Promise<t.HistoryMaintenanceResult> {
  const sbResult = await sba.maintainSupabaseHistory(database.env, now);
  if (!database.rollupD1) return sbResult;
  const preserveRaw = await getSetting(database, 'rollup_preserve_time');
  const preserveHours = preserveRaw && /^\d+$/.test(preserveRaw) ? Number(preserveRaw) : 750;
  const d1Result = await rollupD1.pruneRollupD1(database.rollupD1, now, preserveHours);
  return {
    deleted_rows: sbResult.deleted_rows + d1Result.deleted_rows,
    deleted: { ...sbResult.deleted, ...d1Result.deleted },
  };
}

export type RollupFamily = 'host' | 'ping';

export async function buildRollup(
  database: QueryDatabase,
  family: RollupFamily,
  now: string,
  maxBuckets = 48,
): Promise<Record<string, unknown>> {
  if (!database.rollupD1) {
    return sba.buildSupabaseRollup(database.env, family, now, maxBuckets);
  }

  const stepSec = 1800;
  const stepMs = stepSec * 1000;
  const safeMaxBuckets = Math.min(Math.max(Math.floor(maxBuckets || 48), 1), 96);
  const nowMs = Date.parse(now) || Date.now();
  const floorNowMs = Math.floor(nowMs / stepMs) * stepMs;

  let watermark = await rollupD1.getRollupWatermark(database.rollupD1, family);
  if (!watermark) {
    watermark = new Date(floorNowMs - stepMs).toISOString();
    await rollupD1.setRollupWatermark(database.rollupD1, family, watermark, new Date(nowMs).toISOString());
  }

  const watermarkMs = Date.parse(watermark);
  const workToMs = Math.min(floorNowMs, watermarkMs + safeMaxBuckets * stepMs);
  let buckets = 0;

  if (workToMs > watermarkMs) {
    const workFromIso = new Date(watermarkMs).toISOString();
    const workToIso = new Date(workToMs - 1).toISOString();
    const clientIds = await listClientIds(database);

    if (family === 'host') {
      for (const clientId of clientIds) {
        const rows = await sba.getSupabaseRecordsByTimeRangeAggregatedRaw(
          database.env, clientId, workFromIso, workToIso, stepSec, 2000, 60, database.hyperdriveSession,
        );
        if (rows.length > 0) {
          await rollupD1.upsertHostRollupBuckets(database.rollupD1, clientId, rows);
        }
      }
    } else {
      const tasks = await listPingTasks(database);
      const taskIds = tasks.map(task => task.id).filter((id): id is number => typeof id === 'number' && id > 0);
      if (taskIds.length > 0) {
        for (const clientId of clientIds) {
          const series = await sba.getSupabasePingRecordsForTasksRangeBucketed(
            database.env, clientId, taskIds, workFromIso, workToIso, stepSec, 2000, database.hyperdriveSession,
          );
          await rollupD1.upsertPingRollupBuckets(database.rollupD1, clientId, series);
        }
      }
    }

    buckets = Math.floor((workToMs - watermarkMs) / stepMs);
    watermark = new Date(workToMs).toISOString();
    await rollupD1.setRollupWatermark(database.rollupD1, family, watermark, new Date(nowMs).toISOString());
  }

  return {
    family,
    watermark,
    buckets,
    failed_buckets: 0,
    has_more: workToMs < floorNowMs,
  };
}

export async function getPingRecordsForTasksRange(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  limit: number = 1000,
): Promise<Record<string, t.PingHistoryRecord[]>> {
  return sba.getSupabasePingRecordsForTasksRange(database.env, client, taskIds, start, end, limit, database.hyperdriveSession);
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
    database.hyperdriveSession,
  );
}

export async function getPingStatsForTasksRange(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
): Promise<Record<string, t.PingTaskStats>> {
  return sba.getSupabasePingStatsForTasksRange(database.env, client, taskIds, start, end, database.hyperdriveSession);
}

export async function getPingRollupRangeWithStats(
  database: QueryDatabase,
  client: string,
  taskIds: number[],
  start: string | undefined,
  end: string | undefined,
  stepSec: number,
  limit = 1500,
): Promise<{ series: Record<string, t.PingHistoryRecord[]>; stats: Record<string, t.PingTaskStats> }> {
  if (database.rollupD1) {
    return rollupD1.queryPingRollupRangeWithStats(database.rollupD1, client, taskIds, start, end, stepSec, limit);
  }
  return sba.getSupabasePingRollupRangeWithStats(database.env, client, taskIds, start, end, stepSec, limit, database.hyperdriveSession);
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
  if (database.d1) return d1.deleteD1OldAuditLogs(database.d1, beforeTime, options);
  return sba.deleteSupabaseOldAuditLogs(database.env, beforeTime, options);
}

export async function getHistoryMaintenanceStatus(database: QueryDatabase): Promise<t.HistoryMaintenanceStatus> {
  const sbStatus = await sba.getSupabaseHistoryMaintenanceStatus(database.env);
  if (!database.rollupD1) return sbStatus;
  const nowMs = Date.parse(sbStatus.checked_at) || Date.now();
  const d1Rollups = await rollupD1.getRollupD1Watermarks(database.rollupD1, nowMs);
  return {
    ...sbStatus,
    rollups: d1Rollups,
  };
}

export async function listAgentPolicies(database: QueryDatabase): Promise<t.AgentPolicyRow[]> {
  if (database.d1) return d1.listD1AgentPolicies(database.d1);
  return sba.listSupabaseAgentPolicies(database.env);
}

export async function setAgentPolicy(
  database: QueryDatabase,
  scope: t.PolicyScope,
  scopeId: string,
  patch: Record<string, unknown> | null,
): Promise<t.AgentPolicyRow & { deleted?: boolean }> {
  if (database.d1) return d1.setD1AgentPolicy(database.d1, scope, scopeId, patch);
  return sba.setSupabaseAgentPolicy(database.env, scope, scopeId, patch);
}

type AlertRulesCacheEntry = { rules: t.AlertRule[]; expiresAt: number };

function getAlertRulesCacheTtlMs(): number {
  return 60_000;
}

function getAlertRulesCacheStore(): Map<string, AlertRulesCacheEntry> {
  const holder = getAlertRulesCacheStore as typeof getAlertRulesCacheStore & {
    store?: Map<string, AlertRulesCacheEntry>;
  };
  if (!holder.store) {
    holder.store = new Map();
  }
  return holder.store;
}

function invalidateAlertRulesCache(database?: QueryDatabase): void {
  const store = getAlertRulesCacheStore();
  if (!database) {
    store.clear();
    return;
  }
  store.delete(settingsCacheScope(database));
}

export async function listAlertRules(database: QueryDatabase, fresh = false): Promise<t.AlertRule[]> {
  const store = getAlertRulesCacheStore();
  const scope = settingsCacheScope(database);
  const now = Date.now();
  if (!fresh) {
    const cached = store.get(scope);
    if (cached && cached.expiresAt > now) {
      return cached.rules;
    }
  }
  const rules = database.d1
    ? await d1.listD1AlertRules(database.d1)
    : await sba.listSupabaseAlertRules(database.env);
  store.set(scope, { rules, expiresAt: Date.now() + getAlertRulesCacheTtlMs() });
  return rules;
}

export async function createAlertRule(database: QueryDatabase, rule: t.AlertRuleInput): Promise<t.AlertRule> {
  const created = database.d1
    ? await d1.createD1AlertRule(database.d1, rule)
    : await sba.createSupabaseAlertRule(database.env, rule);
  invalidateAlertRulesCache(database);
  return created;
}

export async function updateAlertRule(
  database: QueryDatabase,
  id: number,
  patch: t.AlertRuleInput,
): Promise<t.AlertRule | null> {
  const updated = database.d1
    ? await d1.updateD1AlertRule(database.d1, id, patch)
    : await sba.updateSupabaseAlertRule(database.env, id, patch);
  invalidateAlertRulesCache(database);
  return updated;
}

export async function deleteAlertRule(database: QueryDatabase, id: number): Promise<boolean> {
  const deleted = database.d1
    ? await d1.deleteD1AlertRule(database.d1, id)
    : await sba.deleteSupabaseAlertRule(database.env, id);
  invalidateAlertRulesCache(database);
  return deleted;
}

export async function listAlertStates(database: QueryDatabase, ruleId?: number): Promise<t.AlertState[]> {
  if (database.d1) return d1.listD1AlertStates(database.d1, ruleId);
  return sba.listSupabaseAlertStates(database.env, ruleId);
}

export async function upsertAlertState(
  database: QueryDatabase,
  ruleId: number,
  client: string,
  lastNotified?: string | null,
  state?: Record<string, unknown> | null,
): Promise<void> {
  if (database.d1) return d1.upsertD1AlertState(database.d1, ruleId, client, lastNotified, state);
  return sba.upsertSupabaseAlertState(database.env, ruleId, client, lastNotified, state);
}

export async function pruneClientReferences(database: QueryDatabase, uuid: string): Promise<t.ClientReferenceCleanupResult> {
  return pruneClientReferencesForClients(database, [uuid]);
}

export async function pruneClientReferencesForClients(database: QueryDatabase, uuids: string[]): Promise<t.ClientReferenceCleanupResult> {
  if (database.d1) {
    return d1.pruneD1ClientReferencesForClients(database.d1, uuids);
  }
  return sba.pruneSupabaseClientReferencesForClients(database.env, uuids);
}

export async function listAuditLogsPaged(
  database: QueryDatabase,
  page: number = 1,
  limit: number = 50,
  filter: t.AuditLogsFilter = {},
): Promise<t.AuditLogsPage> {
  if (database.d1) return d1.listD1AuditLogsPaged(database.d1, page, limit, filter);
  return sba.listSupabaseAuditLogsPaged(database.env, page, limit, filter);
}

export async function insertAuditLog(
  database: QueryDatabase,
  user: string,
  action: string,
  detail: string,
  level = 'info',
): Promise<void> {
  const redactedDetail = redactDatabaseSecrets(detail);
  if (database.d1) return d1.insertD1AuditLog(database.d1, user, action, redactedDetail, level);
  return sba.insertSupabaseAuditLog(database.env, user, action, redactedDetail, level);
}

