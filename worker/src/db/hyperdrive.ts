import type postgres from 'postgres';

type PostgresFactory = typeof postgres;
let postgresFactoryPromise: Promise<PostgresFactory> | null = null;

function loadPostgres(): Promise<PostgresFactory> {
  if (!postgresFactoryPromise) {
    postgresFactoryPromise = import('postgres')
      .then((mod) => mod.default)
      .catch((error) => {
        postgresFactoryPromise = null;
        throw error;
      });
  }
  return postgresFactoryPromise;
}

function parseJsonResult<T>(value: unknown): T {
  if (typeof value === 'string') {
    return JSON.parse(value) as T;
  }
  return value as T;
}

export interface HyperdriveSession {
  query<T>(sqlText: string, params: unknown[]): Promise<T>;
  close(): Promise<void>;
}

/**
 * 为单次请求创建可复用的 Hyperdrive Postgres 会话（延迟建连，请求结束统一 `close()`）。
 *
 * Workers 不允许跨请求复用同一条 JS Socket，但单次请求内的多个 RPC（例如
 * `/nodes/:id/metrics` 并行查 host 与 ping）可以共用同一个 `postgres` 客户端，
 * 并在请求结束时统一 `end()` 释放。
 */
export function createHyperdriveSession(hyperdrive: Hyperdrive): HyperdriveSession {
  let sql: ReturnType<PostgresFactory> | null = null;
  let sqlPromise: Promise<ReturnType<PostgresFactory>> | null = null;
  let closed = false;
  const getSql = (): Promise<ReturnType<PostgresFactory>> => {
    if (sql) return Promise.resolve(sql);
    if (!sqlPromise) {
      sqlPromise = loadPostgres()
        .then((postgresFn) => {
          const client = postgresFn(hyperdrive.connectionString, {
            max: 5,
            fetch_types: false,
            prepare: false,
          });
          if (closed) {
            void client.end({ timeout: 0 }).catch(() => undefined);
            throw new Error('Hyperdrive session is closed');
          }
          sql = client;
          return client;
        })
        .catch((error) => {
          sqlPromise = null;
          throw error;
        });
    }
    return sqlPromise;
  };

  return {
    async query<T>(sqlText: string, params: unknown[]): Promise<T> {
      const client = await getSql();
      const rows = await client.unsafe<Array<{ result: unknown }>>(sqlText, params as never[]);
      if (!rows.length || rows[0]?.result === undefined || rows[0]?.result === null) {
        throw new Error('Hyperdrive query returned empty result');
      }
      return parseJsonResult<T>(rows[0].result);
    },
    async close(): Promise<void> {
      closed = true;
      const current = sql;
      sql = null;
      sqlPromise = null;
      if (current) {
        await current.end({ timeout: 0 }).catch(() => undefined);
      }
    },
  };
}

/**
 * 单次独立查询的便捷封装（内部新建会话并在完成后立即 `end()`）。
 */
export async function callHyperdriveQuery<T>(
  hyperdrive: Hyperdrive,
  sqlText: string,
  params: unknown[],
): Promise<T> {
  const session = createHyperdriveSession(hyperdrive);
  try {
    return await session.query<T>(sqlText, params);
  } finally {
    await session.close();
  }
}
