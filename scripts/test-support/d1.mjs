import { DatabaseSync } from 'node:sqlite';

/**
 * 以内存 SQLite 模拟 Cloudflare D1 的 prepare/bind/first/all/run 接口，
 * 让测试能直接运行生产的 D1 访问层（worker/src/db/d1/*.ts）。
 * D1 本身就是 SQLite，所以 SQL 语义与线上一致。
 */
export function createD1Database() {
  const sqlite = new DatabaseSync(':memory:');
  sqlite.exec('PRAGMA foreign_keys = ON');

  const normalize = value => {
    if (value === undefined) return null;
    if (typeof value === 'boolean') return value ? 1 : 0;
    return value;
  };
  const plain = row => ({ ...row });

  const prepare = sql => {
    let values = [];
    const statement = {
      bind(...next) {
        values = next.map(normalize);
        return statement;
      },
      async first(column) {
        const row = sqlite.prepare(sql).get(...values);
        if (row === undefined) return null;
        return column ? row[column] ?? null : plain(row);
      },
      async all() {
        const results = sqlite.prepare(sql).all(...values).map(plain);
        return { results, success: true, meta: { changes: 0 } };
      },
      async run() {
        const stmt = sqlite.prepare(sql);
        if (stmt.columns().length > 0) {
          const results = stmt.all(...values).map(plain);
          return { results, success: true, meta: { changes: results.length } };
        }
        const info = stmt.run(...values);
        return {
          success: true,
          meta: { changes: Number(info.changes), last_row_id: Number(info.lastInsertRowid) },
        };
      },
    };
    return statement;
  };

  const withSession = () => ({
    prepare,
    getBookmark: () => null,
  });

  return {
    prepare,
    withSession,
    /** 测试辅助：直接执行 SQL（可含多条语句）。 */
    exec: sql => sqlite.exec(sql),
    query: (sql, ...values) => sqlite.prepare(sql).all(...values.map(normalize)).map(plain),
    close: () => sqlite.close(),
  };
}
