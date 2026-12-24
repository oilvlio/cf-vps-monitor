export * from './types';

import type { AppDatabase } from './provider';
import * as sba from './supabase-api/client';
import * as d1 from './d1/client';
import * as rollupD1 from './d1/rollup-client';
import * as rawD1 from './d1/raw-client';
import type * as t from './types';
import { redactDatabaseSecrets } from '../utils/setup-diagnostics';
import { PING_ROLLUP_BUCKET_SEC } from '../utils/history-bucket';
import { parseRollupBucketSec } from '../settings/schema';
import { encryptSettingsForStorage, readSecretSettings, type SettingsSecretEnv } from '../settings/secrets';

export type QueryDatabase = AppDatabase;
export type RawStorageBackend = 'supabase' | 'd1';

/**
 * 从部署期环境变量 RAW_STORAGE_BACKEND 解析原始时序存储后端（d1 / supabase）。
 * 账期流量统计始终写入主库 DB（D1），不随原始层后端切换。
 */
export async function getActiveRawBackend(database: QueryDatabase): Promise<RawStorageBackend> {
  const configured = database.env.RAW_STORAGE_BACKEND?.trim().toLowerCase();
  if (configured === 'd1') return database.rawD1 ? 'd1' : 'supabase';
  if (configured === 'supabase') return 'supabase';
  if (database.rawD1) return 'd1';
  return 'supabase';
}

async function getRawRetentionHours(database: QueryDatabase): Promise<{
  recordHours: number;
  pingHours: number;
  rollupHours: number;
}> {
  const values = await getSettingsByKeys(database, [
    'record_preserve_time',
    'ping_record_preserve_time',
    'rollup_preserve_time',
  ]);
  const parse = (raw: string | undefined, fallback: number) =>
    raw && /^\d+$/.test(raw) ? Number(raw) : fallback;
  return {
    recordHours: parse(values.record_preserve_time, 168),
    pingHours: parse(values.ping_record_preserve_time, 168),
    rollupHours: parse(values.rollup_preserve_time, 750),
  };
}

export function createEnrollment(database: QueryDatabase, uuid: string, code: string): Promise<boolean> {
  return d1.createD1Enrollment(database.d1, uuid, code);
}

export function enrollClient(database: QueryDatabase, code: string, tokenHash: string): Promise<boolean> {
  return d1.enrollD1Client(database.d1, code, tokenHash);
}

export function getEnrollmentClientUuid(database: QueryDatabase, code: string): Promise<string | null> {
  return d1.getD1EnrollmentClientUuid(database.d1, code);
}

export function rotateClientToken(database: QueryDatabase, uuid: string, tokenHash: string | null = null): Promise<t.Client | null> {
  return d1.rotateD1ClientToken(database.d1, uuid, tokenHash);
}


function filterSettings(settings: Record<string, string>, keys: string[]): Record<string, string> {
  return Object.fromEntries(keys.flatMap(key => key in settings ? [[key, settings[key]]] : []));
}

export async function getClient(database: QueryDatabase, uuid: string): Promise<t.Client | null> {
  return d1.getD1Client(database.d1, uuid);
}

export async function getClientsByIds(database: QueryDatabase, uuids: string[]): Promise<t.Client[]> {
  return d1.getD1ClientsByIds(database.d1, uuids);
}

export async function getClientIdentityByToken(database: QueryDatabase, token: string): Promise<t.ClientIdentity | null> {
  return d1.getD1ClientIdentityByToken(database.d1, token);
}

export async function getClientCreateConflict(database: QueryDatabase, uuid: string, token: string): Promise<'uuid' | 'token' | null> {
  return d1.getD1ClientCreateConflict(database.d1, uuid, token);
}

export async function listClients(database: QueryDatabase): Promise<t.Client[]> {
  return d1.listD1Clients(database.d1);
}

export async function listPublicClientRows(database: QueryDatabase): Promise<t.PublicClientRow[]> {
  return d1.listD1PublicClientRows(database.d1);
}

export async function listScheduledClientRows(database: QueryDatabase): Promise<t.ScheduledClientRow[]> {
  return d1.listD1ScheduledClientRows(database.d1);
}

export async function getScheduledClientRowsByIds(database: QueryDatabase, uuids: string[]): Promise<t.ScheduledClientRow[]> {
  return d1.getD1ScheduledClientRowsByIds(database.d1, uuids);
}

export async function listClientIds(database: QueryDatabase): Promise<string[]> {
  return d1.listD1ClientIds(database.d1);
}

export async function createClient(database: QueryDatabase, client: Partial<t.Client>): Promise<t.Client> {
  return d1.createD1Client(database.d1, client);
}

export async function updateClient(database: QueryDatabase, uuid: string, data: Partial<t.Client> | Record<string, unknown>): Promise<boolean> {
  return d1.updateD1Client(database.d1, uuid, data);
}

export async function updateClientAndReturn(database: QueryDatabase, uuid: string, data: Partial<t.Client> | Record<string, unknown>): Promise<t.Client | null> {
  return d1.updateD1ClientAndReturn(database.d1, uuid, data);
}

export async function markClientTokenUsed(database: QueryDatabase, uuid: string, ip = ''): Promise<t.MarkClientTokenUsedResult> {
  return d1.markD1ClientTokenUsed(database.d1, uuid, ip);
}

export async function deleteClient(database: QueryDatabase, uuid: string): Promise<t.DeleteClientsResult> {
  return deleteClients(database, [uuid]);
}

export async function deleteClients(database: QueryDatabase, uuids: string[]): Promise<t.DeleteClientsResult> {
  const [removed, rollupDeleted] = await Promise.all([
    d1.deleteD1Clients(database.d1, uuids),
    rollupD1.deleteRollupForClients(database.rollupD1, uuids),
    typeof sba.deleteSupabaseClients === 'function'
      && (typeof sba.isSupabaseApiConfigured !== 'function' || sba.isSupabaseApiConfigured(database.env))
      ? sba.deleteSupabaseClients(database.env, uuids, database.hyperdriveSession).catch((error) => {
          console.warn('[db] failed to delete Postgres rows for clients:', error instanceof Error ? error.message : String(error));
          return null;
        })
      : Promise.resolve(null),
    database.rawD1
      ? rawD1.deleteD1RawForClients(database.rawD1, uuids).catch((error) => {
          console.warn('[db] failed to delete D1 RAW_DB rows for clients:', error instanceof Error ? error.message : String(error));
          return null;
        })
      : Promise.resolve(null),
  ]);
  return {
    removed,
    deleted_records: {
      host_rollup: rollupDeleted.host_rollup,
      ping_rollup: rollupDeleted.ping_rollup,
    },
  };
}

export async function reorderClients(database: QueryDatabase, orderedUuids: string[]): Promise<number> {
  return d1.reorderD1Clients(database.d1, orderedUuids);
}

export async function countUsers(database: QueryDatabase): Promise<number> {
  return d1.countD1Users(database.d1);
}

export async function createInitialAdmin(
  database: QueryDatabase,
  uuid: string,
  username: string,
  passwordHash: string,
): Promise<boolean> {
  return d1.createD1InitialAdmin(database.d1, uuid, username, passwordHash);
}

export async function recoverSingleAdmin(
  database: QueryDatabase,
  user: { uuid: string; username: string; hashedPassword: string },
): Promise<t.User> {
  return d1.recoverD1SingleAdmin(database.d1, user);
}

export async function getUserByUsername(database: QueryDatabase, username: string): Promise<t.User | null> {
  return d1.getD1UserByUsername(database.d1, username);
}

export async function getUserByUuid(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  return d1.getD1UserByUuid(database.d1, uuid);
}

export async function validateAdminSessionRecord(
  database: QueryDatabase,
  uuid: string,
  sessionVersion: number,
): Promise<Pick<t.User, 'uuid' | 'username' | 'session_version'> | null> {
  return d1.validateD1AdminSession(database.d1, uuid, sessionVersion);
}

export async function enableUserTotp(
  database: QueryDatabase,
  uuid: string,
  secretEnc: string,
  recoveryCodeHashes: string[],
  usedStep: number,
): Promise<t.User | null> {
  return d1.enableD1UserTotp(database.d1, uuid, secretEnc, recoveryCodeHashes, usedStep);
}

export async function disableUserTotp(database: QueryDatabase, uuid: string): Promise<t.User | null> {
  return d1.disableD1UserTotp(database.d1, uuid);
}

export async function replaceUserRecoveryCodes(
  database: QueryDatabase,
  uuid: string,
  recoveryCodeHashes: string[],
): Promise<t.User | null> {
  return d1.replaceD1UserRecoveryCodes(database.d1, uuid, recoveryCodeHashes);
}

export async function consumeTotpStep(database: QueryDatabase, uuid: string, step: number): Promise<boolean> {
  return d1.consumeD1TotpStep(database.d1, uuid, step);
}

export async function consumeRecoveryCode(database: QueryDatabase, uuid: string, codeHash: string): Promise<boolean> {
  return d1.consumeD1RecoveryCode(database.d1, uuid, codeHash);
}

export async function updateUserUsernameAndRotateSession(database: QueryDatabase, uuid: string, username: string): Promise<t.User | null> {
  return d1.updateD1UserUsernameAndRotateSession(database.d1, uuid, username);
}


export async function updateUserPasswordAndRotateSession(
  database: QueryDatabase,
  uuid: string,
  hashedPassword: string,
): Promise<t.User | null> {
  return d1.updateD1UserPasswordAndRotateSession(database.d1, uuid, hashedPassword);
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
  return database.env.RAW_STORAGE_BACKEND?.trim().toLowerCase() || 'default';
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

/** 通知/Turnstile 凭据以密文落库；对外一律返回明文，缓存里只放库里的原值（密文）。 */
export async function getSettingsByKeys(database: QueryDatabase, keys: string[], fresh = false): Promise<Record<string, string>> {
  return readSecretSettings(
    await readStoredSettingsByKeys(database, keys, fresh),
    database.env as SettingsSecretEnv,
  );
}

async function readStoredSettingsByKeys(database: QueryDatabase, keys: string[], fresh: boolean): Promise<Record<string, string>> {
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
    const fetched = await d1.getD1SettingsByKeys(database.d1, missing);
    const writeNow = Date.now();
    const expiresAt = writeNow + getSettingsCacheTtlMs();
    for (const key of missing) {
      const value = key in fetched ? fetched[key] : undefined;
      setBoundedSettingsCacheEntry(cache, key, { value, expiresAt }, writeNow);
      if (value !== undefined) hit[key] = value;
    }
    return filterSettings(hit, uniqueKeys);
  }

  const fetched = await d1.getD1SettingsByKeys(database.d1, uniqueKeys);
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
  await d1.setD1Settings(
    database.d1,
    await encryptSettingsForStorage(settings, database.env as SettingsSecretEnv),
  );
  invalidateSettingsCache(database, Object.keys(settings));
  const retentionUpdates = d1.pickRetentionSettings(settings);
  if (
    Object.keys(retentionUpdates).length > 0
    && (await getActiveRawBackend(database)) === 'supabase'
    && typeof sba.setSupabaseSettings === 'function'
    && (typeof sba.isSupabaseApiConfigured !== 'function' || sba.isSupabaseApiConfigured(database.env))
  ) {
    await sba.setSupabaseSettings(database.env, retentionUpdates, database.hyperdriveSession);
  }
}

export async function getAllSettings(database: QueryDatabase): Promise<Record<string, string>> {
  return readSecretSettings(
    await d1.getD1AllSettings(database.d1),
    database.env as SettingsSecretEnv,
  );
}

export async function listPingTasks(database: QueryDatabase): Promise<t.PingTask[]> {
  return d1.listD1PingTasks(database.d1);
}

export function setClientPingAssignment(
  database: QueryDatabase, client: string, desired: number[], base: number[],
): Promise<t.ClientPingAssignmentResult> {
  return d1.setD1ClientPingAssignment(database.d1, client, desired, base);
}

export async function createPingTask(database: QueryDatabase, task: t.PingTask): Promise<t.PingTask> {
  return d1.createD1PingTask(database.d1, task);
}

export async function updatePingTaskAndReturn(database: QueryDatabase, id: number, task: Partial<t.PingTask>): Promise<t.PingTask | null> {
  return d1.updateD1PingTaskAndReturn(database.d1, id, task);
}

export async function reorderPingTasks(database: QueryDatabase, orderedIds: number[]): Promise<number> {
  return d1.reorderD1PingTasks(database.d1, orderedIds);
}

export async function deletePingTask(database: QueryDatabase, id: number): Promise<t.PingTask | null> {
  const deleted = await d1.deleteD1PingTask(database.d1, id);
  if (deleted) {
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
  const rawInputs: PersistClientReportInput[] = inputs.map(input => ({
    client: input.client,
    record: input.record,
    records: input.records,
    pingRounds: input.pingRounds,
  }));

  const results = (await getActiveRawBackend(database)) === 'd1' && database.rawD1
    ? await rawD1.persistD1ClientReportsBatch(database.rawD1, rawInputs, await getRawRetentionHours(database))
    : await sba.persistSupabaseClientReportsBatch(database.env, rawInputs, database.hyperdriveSession);

  const trafficItems: d1.D1TrafficSamplesBatchItem[] = [];
  for (const input of inputs) {
    const from = input.trafficFrom?.trim();
    const to = input.trafficTo?.trim();
    if (!from || !to) continue;
    trafficItems.push({
      client: input.client.trim(),
      samples: input.trafficSamples ?? [],
      from,
      to,
    });
  }
  if (trafficItems.length > 0) {
    const trafficResults = await d1.applyD1TrafficSamplesBatch(database.d1, trafficItems);
    for (const item of trafficItems) {
      const match = results.find(r => r.client === item.client);
      if (match && trafficResults[item.client]) {
        match.traffic = trafficResults[item.client];
      }
    }
  }

  return results;
}

export async function getRecordsByTimeRangeAggregated(
  database: QueryDatabase,
  client: string,
  start: string,
  end: string,
  bucketSec: number,
  limit = 2000,
  sampleSec = 120,
  rollupBucketSec = PING_ROLLUP_BUCKET_SEC,
): Promise<t.MonitorMetricsBucket[]> {
  if (bucketSec >= rollupBucketSec) {
    return rollupD1.queryHostRollupAggregated(database.rollupD1, client, start, end, bucketSec, limit, rollupBucketSec);
  }
  if ((await getActiveRawBackend(database)) === 'd1' && database.rawD1) {
    return rawD1.getD1RecordsByTimeRangeAggregatedRaw(
      database.rawD1, client, start, end, bucketSec, limit, sampleSec,
    );
  }
  return sba.getSupabaseRecordsByTimeRangeAggregatedRaw(
    database.env, client, start, end, bucketSec, limit, sampleSec, database.hyperdriveSession,
  );
}

/**
 * monitor 主题契约：批量取节点的 day_* / total_* 流量。
 *
 * 首页每 30 秒、每个访客都会要这份数据，而它是只读聚合，短时间内的重复查询
 * 没有收益。这里按 isolate 缓存纯 JSON 结果 10 秒（不跨请求共享在途 fetch Promise）。
 * 失败不缓存，避免把一次网络抖动放大成 10 秒空值。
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

type TrafficTotalsLookup = { cached?: boolean; schemaMs?: number; queryMs?: number; meta?: d1.D1QueryMetaInfo };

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
  const value = await d1.getD1TrafficTotals(database.d1, clients, lookup);
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > TRAFFIC_TOTALS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return value;
}

export async function getTrafficSnapshot(
  database: QueryDatabase,
  clients: readonly string[],
  from: string,
  to: string,
  lookup?: TrafficTotalsLookup,
): Promise<{ totals: TrafficTotals; monthTotals: TrafficMonth }> {
  const env = database.env as unknown as object;
  const sortedKey = [...clients].sort().join('\n');
  const monthKey = `${from}:${to}\n${sortedKey}`;
  const totalsCache = cacheFor(trafficTotalsCache, env);
  const monthCache = cacheFor(trafficMonthCache, env);
  const now = Date.now();
  const cachedTotals = totalsCache.get(sortedKey);
  const cachedMonth = monthCache.get(monthKey);
  if (cachedTotals && cachedMonth && now - cachedTotals.at < TRAFFIC_TOTALS_TTL_MS && now - cachedMonth.at < TRAFFIC_TOTALS_TTL_MS) {
    if (lookup) lookup.cached = true;
    return { totals: cachedTotals.value, monthTotals: cachedMonth.value };
  }

  const snapshot = await d1.getD1TrafficSnapshot(database.d1, clients, from, to, lookup);
  const storedAt = Date.now();
  totalsCache.delete(sortedKey);
  totalsCache.set(sortedKey, { at: storedAt, value: snapshot.totals });
  if (totalsCache.size > TRAFFIC_TOTALS_CACHE_MAX_ENTRIES) {
    const oldest = totalsCache.keys().next().value;
    if (oldest !== undefined) totalsCache.delete(oldest);
  }
  monthCache.delete(monthKey);
  monthCache.set(monthKey, { at: storedAt, value: snapshot.monthTotals });
  if (monthCache.size > TRAFFIC_TOTALS_CACHE_MAX_ENTRIES) {
    const oldest = monthCache.keys().next().value;
    if (oldest !== undefined) monthCache.delete(oldest);
  }
  return snapshot;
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
  const value = await d1.getD1TrafficMonth(database.d1, clients, from, to, lookup);
  cache.delete(key);
  cache.set(key, { at: Date.now(), value });
  if (cache.size > TRAFFIC_TOTALS_CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  return value;
}

export type LatestRecordsTimings = rawD1.LatestRecordsTimings;

export async function getLatestRecordsForClients(
  database: QueryDatabase,
  clients: string[],
  timings?: LatestRecordsTimings,
): Promise<Record<string, t.MonitorRecord> | null> {
  if ((await getActiveRawBackend(database)) === 'd1' && database.rawD1) {
    return rawD1.getD1LatestRecordsForClients(database.rawD1, clients, timings);
  }
  return null;
}

export async function maintainHistory(database: QueryDatabase, now: string): Promise<t.HistoryMaintenanceResult> {
  const retention = await getRawRetentionHours(database);
  const backend = await getActiveRawBackend(database);
  const [rawResult, d1Result, trafficDeleted] = await Promise.all([
    backend === 'd1' && database.rawD1
      ? rawD1.maintainD1RawHistory(database.rawD1, now, retention)
      : sba.maintainSupabaseHistory(database.env, now, database.hyperdriveSession),
    rollupD1.pruneRollupD1(database.rollupD1, now, retention.rollupHours),
    d1.pruneD1TrafficDaily(database.d1, now),
  ]);
  return {
    deleted_rows: rawResult.deleted_rows + d1Result.deleted_rows + trafficDeleted,
    deleted: {
      ...rawResult.deleted,
      ...d1Result.deleted,
      ...(trafficDeleted > 0 ? { traffic_daily: trafficDeleted } : {}),
    },
    ...(rawResult.has_more ? { has_more: true } : {}),
  };
}

export type RollupFamily = 'host' | 'ping';

export async function buildRollup(
  database: QueryDatabase,
  family: RollupFamily,
  now: string,
  maxBuckets = 48,
): Promise<Record<string, unknown>> {

  const bucketRaw = await getSetting(database, 'rollup_bucket_minutes');
  const stepSec = parseRollupBucketSec(bucketRaw);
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
    const useD1Raw = (await getActiveRawBackend(database)) === 'd1' && Boolean(database.rawD1);

    if (family === 'host') {
      const policies = await listAgentPolicies(database);
      const globalPatch = policies.find((row) => row.scope === 'global' && row.scope_id === '')?.patch ?? {};
      const idleValue = Number(globalPatch['report.idleIntervalSec']);
      const sampleSec = Number.isFinite(idleValue)
        ? Math.min(3600, Math.max(60, Math.floor(idleValue)))
        : 120;
      if (useD1Raw && database.rawD1) {
        const batchRows = await rawD1.getD1RecordsBatchAggregatedRaw(
          database.rawD1, clientIds, workFromIso, workToIso, stepSec, 2000, sampleSec,
        );
        if (batchRows.size > 0) {
          await rollupD1.upsertHostRollupBucketsBatch(database.rollupD1, batchRows.entries());
        }
      } else {
        const batchEntries: Array<[string, t.MonitorMetricsBucket[]]> = [];
        for (const clientId of clientIds) {
          const rows = await sba.getSupabaseRecordsByTimeRangeAggregatedRaw(
            database.env, clientId, workFromIso, workToIso, stepSec, 2000, sampleSec, database.hyperdriveSession,
          );
          if (rows.length > 0) batchEntries.push([clientId, rows]);
        }
        if (batchEntries.length > 0) {
          await rollupD1.upsertHostRollupBucketsBatch(database.rollupD1, batchEntries);
        }
      }
    } else {
      const tasks = await listPingTasks(database);
      const taskIds = tasks.map(task => task.id).filter((id): id is number => typeof id === 'number' && id > 0);
      if (taskIds.length > 0) {
        if (useD1Raw && database.rawD1) {
          const batchSeries = await rawD1.getD1PingRecordsBatchBucketed(
            database.rawD1, clientIds, taskIds, workFromIso, workToIso, stepSec, 2000,
          );
          if (batchSeries.size > 0) {
            await rollupD1.upsertPingRollupBucketsBatch(database.rollupD1, batchSeries.entries());
          }
        } else {
          const batchEntries: Array<[string, Record<string, t.PingHistoryRecord[]>]> = [];
          for (const clientId of clientIds) {
            const series = await sba.getSupabasePingRecordsForTasksRangeBucketed(
              database.env, clientId, taskIds, workFromIso, workToIso, stepSec, 2000, database.hyperdriveSession,
            );
            if (Object.values(series).some(rows => rows.length > 0)) batchEntries.push([clientId, series]);
          }
          if (batchEntries.length > 0) {
            await rollupD1.upsertPingRollupBucketsBatch(database.rollupD1, batchEntries);
          }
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
  if ((await getActiveRawBackend(database)) === 'd1' && database.rawD1) {
    return rawD1.getD1PingRecordsForTasksRange(database.rawD1, client, taskIds, start, end, limit);
  }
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
  if ((await getActiveRawBackend(database)) === 'd1' && database.rawD1) {
    return rawD1.getD1PingRecordsForTasksRangeBucketed(database.rawD1, client, taskIds, start, end, bucketSec, limit);
  }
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
  if ((await getActiveRawBackend(database)) === 'd1' && database.rawD1) {
    return rawD1.getD1PingStatsForTasksRange(database.rawD1, client, taskIds, start, end);
  }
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
  rollupBucketSec = PING_ROLLUP_BUCKET_SEC,
): Promise<{ series: Record<string, t.PingHistoryRecord[]>; stats: Record<string, t.PingTaskStats> }> {
  return rollupD1.queryPingRollupRangeWithStats(database.rollupD1, client, taskIds, start, end, stepSec, limit, rollupBucketSec);
}


export type TrafficSamplePayload = sba.TrafficSamplePayload;

export function invalidateTrafficCaches(database: QueryDatabase): void {
  const env = database.env as unknown as object;
  trafficTotalsCache.delete(env);
  trafficMonthCache.delete(env);
}

export async function applyTrafficSamples(
  database: QueryDatabase,
  client: string,
  samples: TrafficSamplePayload[],
  from: string,
  to: string,
): Promise<{ up: number; down: number; applied: number }> {
  return d1.applyD1TrafficSamples(database.d1, client, samples, from, to);
}


export async function deleteOldAuditLogs(
  database: QueryDatabase,
  beforeTime: string,
  options: t.DeleteOldRowsOptions = {},
): Promise<{ audit_logs: number; has_more: boolean }> {
  return d1.deleteD1OldAuditLogs(database.d1, beforeTime, options);
}

export async function getHistoryMaintenanceStatus(database: QueryDatabase): Promise<t.HistoryMaintenanceStatus> {
  const rawStatus = (await getActiveRawBackend(database)) === 'd1' && database.rawD1
    ? await rawD1.getD1RawHistoryMaintenanceStatus(database.rawD1, await getRawRetentionHours(database))
    : await sba.getSupabaseHistoryMaintenanceStatus(database.env, database.hyperdriveSession);
  const nowMs = Date.parse(rawStatus.checked_at) || Date.now();
  const d1Rollups = await rollupD1.getRollupD1Watermarks(database.rollupD1, nowMs);
  return {
    ...rawStatus,
    rollups: d1Rollups,
  };
}

export async function listAgentPolicies(database: QueryDatabase): Promise<t.AgentPolicyRow[]> {
  return d1.listD1AgentPolicies(database.d1);
}

export async function setAgentPolicy(
  database: QueryDatabase,
  scope: t.PolicyScope,
  scopeId: string,
  patch: Record<string, unknown> | null,
): Promise<t.AgentPolicyRow & { deleted?: boolean }> {
  return d1.setD1AgentPolicy(database.d1, scope, scopeId, patch);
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
  const rules = await d1.listD1AlertRules(database.d1);
  store.set(scope, { rules, expiresAt: Date.now() + getAlertRulesCacheTtlMs() });
  return rules;
}

export async function createAlertRule(database: QueryDatabase, rule: t.AlertRuleInput): Promise<t.AlertRule> {
  const created = await d1.createD1AlertRule(database.d1, rule);
  invalidateAlertRulesCache(database);
  return created;
}

export async function updateAlertRule(
  database: QueryDatabase,
  id: number,
  patch: t.AlertRuleInput,
): Promise<t.AlertRule | null> {
  const updated = await d1.updateD1AlertRule(database.d1, id, patch);
  invalidateAlertRulesCache(database);
  return updated;
}

export async function deleteAlertRule(database: QueryDatabase, id: number): Promise<boolean> {
  const deleted = await d1.deleteD1AlertRule(database.d1, id);
  invalidateAlertRulesCache(database);
  return deleted;
}

export async function listAlertStates(database: QueryDatabase, ruleId?: number): Promise<t.AlertState[]> {
  return d1.listD1AlertStates(database.d1, ruleId);
}

export async function upsertAlertState(
  database: QueryDatabase,
  ruleId: number,
  client: string,
  lastNotified?: string | null,
  state?: Record<string, unknown> | null,
): Promise<void> {
  return d1.upsertD1AlertState(database.d1, ruleId, client, lastNotified, state);
}

export async function pruneClientReferences(database: QueryDatabase, uuid: string): Promise<t.ClientReferenceCleanupResult> {
  return pruneClientReferencesForClients(database, [uuid]);
}

export async function pruneClientReferencesForClients(database: QueryDatabase, uuids: string[]): Promise<t.ClientReferenceCleanupResult> {
  return d1.pruneD1ClientReferencesForClients(database.d1, uuids);
}

export async function listAuditLogsPaged(
  database: QueryDatabase,
  page: number = 1,
  limit: number = 50,
  filter: t.AuditLogsFilter = {},
): Promise<t.AuditLogsPage> {
  return d1.listD1AuditLogsPaged(database.d1, page, limit, filter);
}

export async function insertAuditLog(
  database: QueryDatabase,
  user: string,
  action: string,
  detail: string,
  level = 'info',
): Promise<void> {
  const redactedDetail = redactDatabaseSecrets(detail);
  return d1.insertD1AuditLog(database.d1, user, action, redactedDetail, level);
}

