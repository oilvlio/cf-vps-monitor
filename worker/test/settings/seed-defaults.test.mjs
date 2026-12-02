import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { createTestDatabase } from '../../../scripts/test-support/postgres.mjs';
import { buildAdminSettings, SETTING_SCHEMA, REMOVED_SETTING_KEYS, sanitizeSettingsForStorage } from '../../src/settings/schema.ts';

test('fresh database seeds match runtime defaults and omit the retired capacity estimator', async () => {
  const database = await createTestDatabase();
  try {
    const { rows } = await database.query('select key, value from settings');
    const settings = Object.fromEntries(rows.map(row => [row.key, row.value]));
    assert.equal(settings.site_title, 'CF VPS Monitor');
    for (const [key, value] of Object.entries(settings)) {
      if (SETTING_SCHEMA[key]) assert.equal(value, SETTING_SCHEMA[key].defaultValue, `${key} seed differs from runtime`);
    }
    assert.equal(settings.capacity_daily_view_minutes, undefined);
    assert.equal(REMOVED_SETTING_KEYS.has('capacity_daily_view_minutes'), true);
    assert.equal(buildAdminSettings({ capacity_daily_view_minutes: '60' }).capacity_daily_view_minutes, undefined);
    assert.deepEqual(sanitizeSettingsForStorage({ capacity_daily_view_minutes: '60' }), {
      ok: true, settings: {}, errors: [], ignoredKeys: ['capacity_daily_view_minutes'],
    });
    assert.equal(sanitizeSettingsForStorage({ capacity_daily_view_minutes: '60' }, { ignoreRemoved: false }).ok, false);
    await database.exec("insert into settings(key,value) values ('capacity_daily_view_minutes','60'); update settings set value='Custom title' where key='site_title';");
    const sql = await readFile(new URL('../../../supabase/migrations/1_schema.sql', import.meta.url), 'utf8');
    await database.exec(sql);
    const replay = await database.query("select key,value from settings where key in ('site_title','capacity_daily_view_minutes')");
    assert.deepEqual(replay.rows, [{ key: 'site_title', value: 'Custom title' }]);
  } finally {
    await database.close();
  }
});

test('replaying the schema removes retired SMTP settings and switches an email install to none', async () => {
  const database = await createTestDatabase();
  try {
    await database.exec(`
      update settings set value = 'email' where key = 'notification_method';
      insert into settings(key, value) values
        ('email_smtp_host', 'smtp.example.com'),
        ('email_smtp_password', 'synthetic-secret'),
        ('email_smtp_recipients', 'ops@example.com'),
        ('health:email', '{}'),
        ('health:audit:last:email:email_error', '1');
    `);
    const sql = await readFile(new URL('../../../supabase/migrations/1_schema.sql', import.meta.url), 'utf8');
    await database.exec(sql);
    const { rows } = await database.query(
      "select key, value from settings where key like 'email%' or key like 'health:%email%' or key = 'notification_method' order by key",
    );
    assert.deepEqual(rows, [{ key: 'notification_method', value: 'none' }]);
    for (const key of ['email_smtp_host', 'email_smtp_password', 'email_smtp_recipients']) {
      assert.equal(REMOVED_SETTING_KEYS.has(key), true, key);
      assert.deepEqual(sanitizeSettingsForStorage({ [key]: 'x' }), { ok: true, settings: {}, errors: [], ignoredKeys: [key] });
    }
    assert.equal(buildAdminSettings({ notification_method: 'email' }).notification_method, 'telegram');
  } finally {
    await database.close();
  }
});
