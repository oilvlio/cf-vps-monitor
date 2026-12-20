/**
 * 元数据 D1 缓存（使用主库绑定 `DB` 中的 `meta_cache` 表）。
 *
 * `snapshot`（`clients` 公开投影）与 `meta`（`ping_tasks`、`history-settings`）
 * 变更极低频但读极高频。将装配好的 JSON 快照持久化到 D1 `meta_cache` 后，
 * 跨 isolate 冷启动可直接单次主键查询命中，无需重复查表与投影计算。
 */

import { ensureD1Schema, getD1ReadSession, isD1NoSuchTableError, type D1DatabaseLike } from '../../db/d1/client';

export const META_CACHE_KEYS = {
  publicClients: 'meta:v1:public-clients',
  pingTasks: 'meta:v1:ping-tasks',
  historySettings: 'meta:v1:history-settings',
} as const;

type MetaCacheRow = {
  value: string;
  updated_at: number;
  expires_at: number;
};

async function withMetaCacheTable<T>(
  d1: D1DatabaseLike,
  operation: () => Promise<T>,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (!isD1NoSuchTableError(error)) throw error;
    await ensureD1Schema(d1, true);
    return await operation();
  }
}

export async function readMetaD1<T>(
  d1: D1DatabaseLike,
  key: string,
  maxAgeMs: number,
): Promise<T | null> {
  if (!d1) throw new Error('DB binding is required.');
  const row = await withMetaCacheTable(d1, () =>
    getD1ReadSession(d1)
      .prepare('SELECT value, updated_at, expires_at FROM meta_cache WHERE key = ?')
      .bind(key)
      .first<MetaCacheRow>(),
  );
  if (!row || typeof row.value !== 'string') {
    return null;
  }
  const updatedAt = Number(row.updated_at);
  if (!Number.isFinite(updatedAt)) {
    return null;
  }
  const now = Date.now();
  const expiresAt = Number(row.expires_at);
  if (Number.isFinite(expiresAt) && expiresAt > 0 && now > expiresAt) {
    return null;
  }
  if (now - updatedAt > maxAgeMs) {
    return null;
  }
  try {
    const parsed = JSON.parse(row.value) as T;
    return parsed === undefined ? null : parsed;
  } catch {
    return null;
  }
}

export function writeMetaD1<T>(
  d1: D1DatabaseLike,
  key: string,
  data: T,
  expirationTtlSeconds: number,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  if (!d1) return Promise.reject(new Error('DB binding is required.'));
  const now = Date.now();
  const expiresAt = now + Math.max(60, Math.floor(expirationTtlSeconds)) * 1000;
  const serialized = JSON.stringify(data);
  const task = withMetaCacheTable(d1, () =>
    d1
      .prepare(
        `INSERT INTO meta_cache (key, value, updated_at, expires_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at,
           expires_at = excluded.expires_at`,
      )
      .bind(key, serialized, now, expiresAt)
      .run(),
  )
    .then(() => undefined)
    .catch((error) => {
      console.warn(`[meta-d1] write ${key} failed:`, error instanceof Error ? error.message : String(error));
    });
  if (waitUntil) waitUntil(task);
  return task;
}

export function deleteMetaD1(
  d1: D1DatabaseLike,
  keys: readonly string[],
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  if (!d1) return Promise.reject(new Error('DB binding is required.'));
  if (keys.length === 0) return Promise.resolve();
  const placeholders = keys.map(() => '?').join(', ');
  const task = withMetaCacheTable(d1, () =>
    d1
      .prepare(`DELETE FROM meta_cache WHERE key IN (${placeholders})`)
      .bind(...keys)
      .run(),
  )
    .then(() => undefined)
    .catch((error) => {
      console.warn(`[meta-d1] delete ${keys.join(',')} failed:`, error instanceof Error ? error.message : String(error));
    });
  if (waitUntil) waitUntil(task);
  return task;
}
