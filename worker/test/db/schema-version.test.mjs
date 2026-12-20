import assert from 'node:assert/strict';
import test from 'node:test';
import { createD1Database } from '../../../scripts/test-support/d1.mjs';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';

// 每次 load 得到一份独立的模块实例（独立的 isolate 内存缓存），用来模拟 Worker 冷启动。
const coldStart = () => createWorkerLoader({ db: null }).load('worker/src/db/d1/client.ts');

function counting(db) {
  const sql = [];
  return {
    sql,
    d1: { ...db, prepare: text => { sql.push(text); return db.prepare(text); } },
  };
}

const tables = db => db.query("select name from sqlite_master where type = 'table'").map(r => r.name);

test('first cold start creates the schema and records its version', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  await coldStart().ensureD1Schema(db);
  for (const name of ['clients', 'settings', 'alert_rules', 'alert_state', 'meta_cache', 'schema_meta']) {
    assert.ok(tables(db).includes(name), `${name} exists`);
  }
  const rows = db.query('select key, value from schema_meta');
  assert.equal(rows.length, 1);
  assert.match(rows[0].value, /^v1:[0-9a-f]{8}$/);
});

test('later cold starts only run one version probe instead of every CREATE statement', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  await coldStart().ensureD1Schema(db);

  const { sql, d1 } = counting(db);
  await coldStart().ensureD1Schema(d1);
  assert.equal(sql.length, 1);
  assert.match(sql[0], /select value from schema_meta/i);

  // 同一实例内只检查一次。
  const warm = coldStart();
  const second = counting(db);
  await warm.ensureD1Schema(second.d1);
  await warm.ensureD1Schema(second.d1);
  assert.equal(second.sql.length, 1);
});

test('a database created before schema_meta existed is upgraded in place', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  await coldStart().ensureD1Schema(db);
  db.exec("update settings set value = 'keep me' where key = 'site_title'");
  db.exec('drop table schema_meta');

  await coldStart().ensureD1Schema(db);
  assert.equal(db.query('select count(*) as n from schema_meta')[0].n, 1);
  assert.equal(db.query("select value from settings where key = 'site_title'")[0].value, 'keep me');
});

test('a changed schema version re-runs the idempotent statements', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  const first = counting(db);
  await coldStart().ensureD1Schema(first.d1);
  const fullRunSize = first.sql.length;
  assert.ok(fullRunSize > 10, 'a full init runs every CREATE statement');

  db.exec("update schema_meta set value = 'v1:00000000'");
  db.exec('drop table meta_cache');
  const { sql, d1 } = counting(db);
  await coldStart().ensureD1Schema(d1);
  assert.equal(sql.length, fullRunSize);
  assert.ok(tables(db).includes('meta_cache'));
  assert.notEqual(db.query('select value from schema_meta')[0].value, 'v1:00000000');
});

test('no-such-table fallback forces a re-init even after the isolate marked the schema ready', async t => {
  const db = createD1Database();
  t.after(() => db.close());
  const d1 = coldStart();
  await d1.ensureD1Schema(db);
  db.exec('drop table settings');
  // 不抛 no such table：兜底会强制重新建表（并重新播种默认值）后重读。
  const result = await d1.getD1SettingsByKeys(db, ['site_title']);
  assert.equal(typeof result, 'object');
  assert.ok(tables(db).includes('settings'));
});
