import postgres from 'postgres';

function parseJsonResult<T>(value: unknown): T {
  if (typeof value === 'string') {
    return JSON.parse(value) as T;
  }
  return value as T;
}

/**
 * 通过 Cloudflare Hyperdrive 直连 Postgres（跳过 Supabase HTTPS REST 网关）。
 *
 * Workers 不允许跨请求复用同一条 JS Socket，因此在单次调用内新建并释放 `sql` 实例；
 * 底层 Postgres TCP/TLS 长连接池由 Hyperdrive 托管复用。
 */
export async function callHyperdriveQuery<T>(
  hyperdrive: Hyperdrive,
  sqlText: string,
  params: unknown[],
): Promise<T> {
  const sql = postgres(hyperdrive.connectionString, {
    max: 5,
    fetch_types: false,
    prepare: false,
  });
  try {
    const rows = await sql.unsafe<Array<{ result: unknown }>>(sqlText, params as never[]);
    if (!rows.length || rows[0]?.result === undefined || rows[0]?.result === null) {
      throw new Error('Hyperdrive query returned empty result');
    }
    return parseJsonResult<T>(rows[0].result);
  } finally {
    await sql.end({ timeout: 0 }).catch(() => undefined);
  }
}
