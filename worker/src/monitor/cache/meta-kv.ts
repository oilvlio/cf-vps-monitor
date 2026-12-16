/**
 * 元数据 KV 跨区缓存（必需绑定 `META_KV`）。
 *
 * `snapshot`（`clients` 公开投影）与 `meta`（`ping_tasks`、`settings`、`agent_policy`）
 * 变更极低频但读极高频，且不适合只依赖单区 DO 或 isolate 内存缓存。
 * 同步一份到 Cloudflare KV 后，LHR/LAX 等远端机房冷启动时可直接在边缘 PoP 命中
 * （或仅回源到 KV 存储），避免跨洋回源。
 */

export const META_KV_KEYS = {
  publicClients: 'meta:v1:public-clients',
  pingTasks: 'meta:v1:ping-tasks',
  historySettings: 'meta:v1:history-settings',
} as const;

export const ALL_META_KV_KEYS = [
  META_KV_KEYS.publicClients,
  META_KV_KEYS.pingTasks,
  META_KV_KEYS.historySettings,
] as const;

type MetaKvEnvelope<T> = {
  updatedAt: number;
  data: T;
};

export async function readMetaKv<T>(
  kv: KVNamespace,
  key: string,
  maxAgeMs: number,
  cacheTtlSeconds: number,
): Promise<T | null> {
  if (!kv) throw new Error('META_KV binding is required.');
  const entry = await kv.get<MetaKvEnvelope<T>>(key, {
    type: 'json',
    cacheTtl: Math.max(60, Math.floor(cacheTtlSeconds)),
  });
  if (!entry || typeof entry.updatedAt !== 'number' || entry.data === undefined) {
    return null;
  }
  if (Date.now() - entry.updatedAt > maxAgeMs) {
    return null;
  }
  return entry.data;
}

export function writeMetaKv<T>(
  kv: KVNamespace,
  key: string,
  data: T,
  expirationTtlSeconds: number,
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  if (!kv) return Promise.reject(new Error('META_KV binding is required.'));
  const payload: MetaKvEnvelope<T> = {
    updatedAt: Date.now(),
    data,
  };
  const task = kv.put(key, JSON.stringify(payload), {
    expirationTtl: Math.max(60, Math.floor(expirationTtlSeconds)),
  }).catch((error) => {
    console.warn(`[meta-kv] write ${key} failed:`, error instanceof Error ? error.message : String(error));
  });
  if (waitUntil) waitUntil(task);
  return task;
}

export function deleteMetaKv(
  kv: KVNamespace,
  keys: readonly string[],
  waitUntil?: (task: Promise<unknown>) => void,
): Promise<void> {
  if (!kv) return Promise.reject(new Error('META_KV binding is required.'));
  if (keys.length === 0) return Promise.resolve();
  const task = Promise.all(
    keys.map(key => kv.delete(key).catch((error) => {
      console.warn(`[meta-kv] delete ${key} failed:`, error instanceof Error ? error.message : String(error));
    })),
  ).then(() => undefined);
  if (waitUntil) waitUntil(task);
  return task;
}
