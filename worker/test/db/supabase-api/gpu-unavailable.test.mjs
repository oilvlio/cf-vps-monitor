import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createTestDatabase, ensureHistoryFixturePartitions, rpc } from '../../../../scripts/test-support/postgres.mjs';

// 顶层 gpu 的线路契约：探针显式上报 null（检测到 GPU 但读不到利用率）要落成 null；
// 没有 GPU 的节点和旧探针缺字段时仍然是 0，行为不变。
test('records.gpu keeps an explicit null, and a missing gpu is still 0', async () => {
  const sql = await createTestDatabase();
  try {
    await sql.exec("insert into clients(uuid,name) values ('gpu-null','Synthetic');");
    await ensureHistoryFixturePartitions(sql, ['2026-10-01T00:00:00Z']);
    const column = (await sql.query(
      "select is_nullable, column_default from information_schema.columns where table_name = 'records' and column_name = 'gpu'",
    )).rows[0];
    assert.equal(column.is_nullable, 'YES');
    assert.equal(column.column_default, null);

    for (const [minute, gpu] of [[0, 37.5], [1, null], [2, 0]]) {
      await rpc(sql, 'cfm_insert_monitor_record', { input_record: { client: 'gpu-null', time: `2026-10-01T00:0${minute}:00Z`, gpu } });
    }
    await rpc(sql, 'cfm_insert_monitor_record', { input_record: { client: 'gpu-null', time: '2026-10-01T00:03:00Z' } });

    const rows = (await sql.query("select gpu from records where client = 'gpu-null' order by time")).rows;
    assert.deepEqual(rows.map(row => row.gpu), [37.5, null, 0, 0], '显式 null 保留；真实的 0 和缺字段都是 0');

    const recent = await rpc(sql, 'cfm_recent_records', { input_client: 'gpu-null', input_limit: 10 });
    const values = (Array.isArray(recent) ? recent : recent.rows ?? []).map(row => row.gpu);
    assert.ok(values.includes(null), '读侧 RPC 要把 null 原样带出来');
  } finally {
    await sql.close();
  }
});

test('replaying the schema relaxes an existing NOT NULL gpu column', async () => {
  const sql = await createTestDatabase();
  try {
    // 模拟存量库：旧版本里 gpu 是 not null default 0
    await sql.exec('alter table public.records alter column gpu set default 0; update public.records set gpu = 0 where gpu is null; alter table public.records alter column gpu set not null;');
    const before = (await sql.query("select is_nullable from information_schema.columns where table_name = 'records' and column_name = 'gpu'")).rows[0];
    assert.equal(before.is_nullable, 'NO');
    const schema = await readFile(new URL('../../../../supabase/migrations/1_schema.sql', import.meta.url), 'utf8');
    await sql.exec(schema);
    const after = (await sql.query("select is_nullable, column_default from information_schema.columns where table_name = 'records' and column_name = 'gpu'")).rows[0];
    assert.equal(after.is_nullable, 'YES');
    assert.equal(after.column_default, null);
  } finally {
    await sql.close();
  }
});
