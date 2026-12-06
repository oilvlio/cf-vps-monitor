import assert from 'node:assert/strict';
import test from 'node:test';
import { applyMigration, createTestDatabase, rpc } from '../../../../scripts/test-support/postgres.mjs';

// 迁移按「全新安装终态 + 逐版本 checksum」执行。这里验证两件事：
// 1) 终态语义下温度（以及任何没带的字段）的「不可用 = null」可以正常写入库；
// 2) v2 布局迁移重放（/db-init 在 checksum 变化时重跑该版本）不会丢历史。
test('R-A11 record storage replays migrations and keeps null temp semantics', async () => {
  const sql = await createTestDatabase();
  try {
    // Keep these samples inside retention
    // so the test checks replay preservation rather than expired-data pruning.
    const base = Date.now() - 10 * 60 * 1000;
    const times = [1, 2, 3].map(minute => new Date(base + minute * 60 * 1000).toISOString());
    await sql.exec("insert into clients(uuid, name) values ('temperature-migration', 'Synthetic');");

    for (const [time, temp] of [[times[0], null], [times[1], 0]]) {
      await rpc(sql, 'cfm_insert_monitor_record', { input_record: { client: 'temperature-migration', time, cpu: 10, temp } });
    }
    assert.deepEqual((await sql.query("select temp from records where client='temperature-migration' order by time")).rows.map(row => row.temp), [null, 0]);
    await applyMigration(sql, '1_schema');
    await applyMigration(sql, '2_functions');
    await sql.query("insert into records(client,time) values ('temperature-migration',$1)", [times[2]]);
    assert.deepEqual((await sql.query("select temp from records where client='temperature-migration' order by time")).rows.map(row => row.temp), [null, 0, null]);
  } finally { await sql.close(); }
});
