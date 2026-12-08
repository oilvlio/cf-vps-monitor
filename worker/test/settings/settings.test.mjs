import assert from 'node:assert/strict';
import { createWorkerLoader } from '../../test-support/worker-module.mjs';
import { readFileSync } from 'node:fs';

// --- retention-defaults ---
{
  const {
    SETTING_SCHEMA,
    RECORD_RETENTION_DEFAULT_HOURS,
    RECORD_RETENTION_MAX_HOURS,
    RAW_RETENTION_MIN_HOURS,
    PING_RAW_RETENTION_DEFAULT_HOURS,
    PING_RAW_RETENTION_MAX_HOURS,
    ROLLUP_RETENTION_DEFAULT_HOURS,
    ROLLUP_RETENTION_MIN_HOURS,
    ROLLUP_RETENTION_MAX_HOURS,
    ROLLUP_RETENTION_SAFETY_MARGIN_HOURS,
    normalizeSettingValue,
    sanitizeSettingsForStorage,
    validateHistoryRetentionInvariant,
  } = await import('../../src/settings/schema.ts');
  const { MONITOR_HISTORY_DAYS, MONITOR_MAX_HOURS } = createWorkerLoader().load('worker/src/monitor/contract.ts');

  // Host raw defaults to 30 days; Ping raw to seven days; rollups to 90 days.
  assert.equal(RECORD_RETENTION_DEFAULT_HOURS, 720);
  assert.equal(RECORD_RETENTION_MAX_HOURS, 720);

  assert.equal(SETTING_SCHEMA.record_preserve_time.defaultValue, '720');
  assert.equal(SETTING_SCHEMA.record_preserve_time.max, RECORD_RETENTION_MAX_HOURS);
  assert.equal(RAW_RETENTION_MIN_HOURS, 48);
  assert.equal(SETTING_SCHEMA.record_preserve_time.min, RAW_RETENTION_MIN_HOURS);
  assert.equal(normalizeSettingValue('record_preserve_time', '47').ok, false, 'raw history below 48h violates I1');
  assert.deepEqual(normalizeSettingValue('record_preserve_time', '48'), { ok: true, value: '48' });
  assert.equal(PING_RAW_RETENTION_DEFAULT_HOURS, 168);
  assert.equal(PING_RAW_RETENTION_MAX_HOURS, 720);
  assert.equal(SETTING_SCHEMA.ping_record_preserve_time.defaultValue, '168');
  assert.equal(SETTING_SCHEMA.ping_record_preserve_time.min, RAW_RETENTION_MIN_HOURS);
  assert.equal(SETTING_SCHEMA.ping_record_preserve_time.max, PING_RAW_RETENTION_MAX_HOURS);
  assert.deepEqual(normalizeSettingValue('ping_record_preserve_time', '168'), { ok: true, value: '168' });
  assert.equal(normalizeSettingValue('ping_record_preserve_time', '721').ok, false);
  // The shared v2 rollup retention: 90 days by default, 7 days to 365 days.
  assert.equal(ROLLUP_RETENTION_DEFAULT_HOURS, 2160);
  assert.equal(ROLLUP_RETENTION_MIN_HOURS, 168);
  assert.equal(ROLLUP_RETENTION_MAX_HOURS, 8760);
  assert.equal(SETTING_SCHEMA.rollup_preserve_time.defaultValue, '2160');
  assert.equal(SETTING_SCHEMA.rollup_preserve_time.min, 168);
  assert.equal(SETTING_SCHEMA.rollup_preserve_time.max, 8760);
  assert.deepEqual(normalizeSettingValue('rollup_preserve_time', '2160'), { ok: true, value: '2160' });
  assert.equal(normalizeSettingValue('rollup_preserve_time', '167').ok, false);
  assert.equal(normalizeSettingValue('rollup_preserve_time', '8761').ok, false);
  assert.equal(ROLLUP_RETENTION_SAFETY_MARGIN_HOURS, 2);
  assert.equal(validateHistoryRetentionInvariant({ record_preserve_time: '720', ping_record_preserve_time: '168', rollup_preserve_time: '723' }), null);
  assert.match(validateHistoryRetentionInvariant({ record_preserve_time: '720', ping_record_preserve_time: '168', rollup_preserve_time: '722' }), /大于.*2 小时/);
  assert.match(validateHistoryRetentionInvariant({ record_preserve_time: '48', ping_record_preserve_time: '720', rollup_preserve_time: '721' }), /当前至少 723 小时/);
  assert.equal(sanitizeSettingsForStorage({ ping_rollup_preserve_time: '2160' }).ok, false,
    'the retired per-Ping key is not a valid runtime setting');

  // monitor 兼容层的 history_days / hours 上限必须跟随保留上限，否则会提供查不到数据的档位。
  assert.equal(MONITOR_MAX_HOURS, RECORD_RETENTION_MAX_HOURS);
  assert.equal(MONITOR_HISTORY_DAYS * 24, RECORD_RETENTION_MAX_HOURS);

  // seed 必须与 schema 默认值一致：seed 写的是真实行，buildAdminSettings 取 stored ?? default，
  // 两者不一致时改 schema 毫无效果（见 schema.ts 里 record_persist_interval_sec 的注释）。
  const schemaSql = readFileSync(new URL('../../../supabase/migrations/1_schema.sql', import.meta.url), 'utf8');
  for (const key of ['record_preserve_time', 'rollup_preserve_time']) {
    const match = schemaSql.match(new RegExp(`\\('${key}', '([^']*)'\\)`));
    assert.ok(match, `1_schema.sql 必须 seed ${key}`);
    assert.equal(match[1], SETTING_SCHEMA[key].defaultValue, `${key} 的 seed 与 schema 默认值必须一致`);
}
assert.match(schemaSql, /\('ping_record_preserve_time', '168'\)/, '新装 Ping seed 直接是新默认值');
assert.doesNotMatch(schemaSql, /update settings set value = '168' where key = 'record_preserve_time' and value = '720'/, 'host 720h must survive migration replay');
assert.match(schemaSql, /update settings set value = '168' where key = 'ping_record_preserve_time' and value = '720'/, 'legacy 3 的 Ping 720 修正必须折叠进终态');
assert.match(schemaSql, /value::integer < 48/, 'v2 把低于 48 小时的原始保留值抬到下限');
assert.match(schemaSql, /history_storage_v2_migrated/, 'v2 设置迁移只能执行一次');
assert.match(schemaSql, /select 'rollup_preserve_time', value\s+from settings\s+where key = 'ping_rollup_preserve_time'/, '旧 rollup key 在迁移时复制到新 key');
assert.match(schemaSql, /\('rollup_preserve_time', '2160'\)/, '新装 rollup 保留期 seed 是 90 天');
for (const file of ['../../src/routes/admin.ts', '../../src/index.ts']) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.doesNotMatch(source, /ping_rollup_preserve_time/, `${file} should use the shared rollup retention key`);
}

for (const key of ['record_high_watermark_bytes', 'record_high_watermark_rows']) {
  assert.equal(SETTING_SCHEMA[key], undefined, `${key} 已移除`);
}
const live = readFileSync(new URL('../../src/do/live-data.ts', import.meta.url), 'utf8');
assert.match(live, /'ping_record_preserve_time'/, 'DO must load the configured raw Ping retention');
assert.match(live, /this\.pingObservedMaxAgeMs = \(boundedPingRetentionHours - 24\) \* 60 \* 60 \* 1000;/, 'Ping backlog age follows configured retention');

// 清理任务与手动清理都必须走统一的整分区维护入口，而不是各自按行删除。
for (const file of ['../../src/index.ts', '../../src/routes/admin.ts']) {
  const source = readFileSync(new URL(file, import.meta.url), 'utf8');
  assert.doesNotMatch(source, /Math\.min\(168,/, `${file} 不应再硬编码 168 小时上限`);
  assert.match(source, /maintainHistory/, `${file} 应调用统一的 cfm_history_prune 入口`);
}
}

// --- schema ---
{
const {
  buildAdminSettings,
  buildPublicSettings,
  normalizeSettingValue,
  sanitizeSettingsForStorage,
} = await import('../../src/settings/schema.ts');

assert.deepEqual(normalizeSettingValue('live_poll_active_interval_sec', '2'), { ok: true, value: '2' });
assert.equal(normalizeSettingValue('live_poll_active_interval_sec', '1').ok, false);
assert.equal(buildPublicSettings({ live_poll_active_interval_sec: '2' }).live_poll_active_interval_sec, '2');
assert.equal(buildAdminSettings({}).live_poll_active_interval_sec, '3');

assert.equal(normalizeSettingValue('site_logo_url', '/api/site-logo?v=1').ok, true);
assert.equal(normalizeSettingValue('site_logo_url', 'https://example.com/logo.png').ok, false);
assert.equal(normalizeSettingValue('site_logo_type', 'image/png').ok, true);
assert.equal(normalizeSettingValue('site_logo_data', 'a'.repeat(1500001)).ok, false);
assert.deepEqual(normalizeSettingValue('notification_method', 'webhook'), { ok: true, value: 'webhook' });
assert.deepEqual(normalizeSettingValue('webhook_format', 'discord'), { ok: true, value: 'discord' });
assert.deepEqual(normalizeSettingValue('webhook_format', 'custom'), { ok: true, value: 'custom' });
assert.deepEqual(normalizeSettingValue('webhook_format', 'dingtalk'), { ok: true, value: 'dingtalk' });
assert.deepEqual(normalizeSettingValue('webhook_format', 'wecom'), { ok: true, value: 'wecom' });
assert.equal(normalizeSettingValue('webhook_url', 'https://hooks.example.com/path?token=secret').ok, true);
assert.equal(normalizeSettingValue('webhook_url', 'http://hooks.example.com/path').ok, false);
assert.equal(normalizeSettingValue('webhook_url', 'https://127.0.0.1/path').ok, false);
assert.deepEqual(normalizeSettingValue('webhook_method', 'GET'), { ok: true, value: 'GET' });
assert.deepEqual(normalizeSettingValue('webhook_method', 'POST'), { ok: true, value: 'POST' });
assert.equal(normalizeSettingValue('webhook_method', 'PUT').ok, false);
assert.deepEqual(normalizeSettingValue('webhook_retry_count', '3'), { ok: true, value: '3' });
assert.equal(normalizeSettingValue('webhook_retry_count', '0').ok, false);
assert.equal(normalizeSettingValue('webhook_retry_count', '4').ok, false);
assert.deepEqual(normalizeSettingValue('webhook_headers_json', '{"X-Test":"ok"}'), { ok: true, value: '{"X-Test":"ok"}' });
assert.equal(normalizeSettingValue('webhook_headers_json', '[]').ok, false);
assert.equal(normalizeSettingValue('webhook_headers_json', '{"X-Test":1}').ok, false);
assert.equal(normalizeSettingValue('webhook_content_type', 'application/json; charset=utf-8').ok, true);
assert.equal(normalizeSettingValue('webhook_content_type', 'application/json\r\nX-Bad: 1').ok, false);
assert.deepEqual(normalizeSettingValue('update_mode', 'fork'), { ok: false, error: '未知设置: update_mode' });

const publicSettings = buildPublicSettings({
  site_logo_url: '/api/site-logo?v=1',
  site_logo_data: 'private-image-data',
  site_logo_type: 'image/png',
});

assert.equal(publicSettings.site_logo_url, '/api/site-logo?v=1');
assert.equal('site_logo_data' in publicSettings, false);
assert.equal('site_logo_type' in publicSettings, false);

// webhook 自指：写入路径拦，读取路径不拦。
const SELF = 'monitor.example.com';
const SELF_URL = `https://${SELF}/api/hook`;

// 不传 selfHost 时行为与改动前一致——已有调用方（读取路径）不知道自己的域名。
assert.equal(normalizeSettingValue('webhook_url', SELF_URL).ok, true);
// 传了就拦，且提示要说人话，不能只回通用的「类型或取值无效」。
const selfResult = normalizeSettingValue('webhook_url', SELF_URL, SELF);
assert.equal(selfResult.ok, false);
assert.match(selfResult.error, /不能填本站地址/);
// 外部地址照常通过，并被归一化
assert.deepEqual(
  normalizeSettingValue('webhook_url', 'https://hooks.example.com/hook', SELF),
  { ok: true, value: 'https://hooks.example.com/hook' },
);
// 清空仍然允许：用户得有办法把坏值删掉
assert.deepEqual(normalizeSettingValue('webhook_url', '', SELF), { ok: true, value: '' });
// 非法地址仍走通用提示，不该被 self_host 的话术盖掉
assert.match(normalizeSettingValue('webhook_url', 'http://example.com/h', SELF).error, /类型或取值无效/);

// 透传到写入入口
const rejected = sanitizeSettingsForStorage({ webhook_url: SELF_URL }, { selfHost: SELF });
assert.equal(rejected.ok, false);
assert.match(rejected.errors.join(' | '), /不能填本站地址/);
assert.deepEqual(
  sanitizeSettingsForStorage({ webhook_url: SELF_URL }).errors,
  [],
  '不传 selfHost 时不该拦',
);
assert.match(
  sanitizeSettingsForStorage({ ping_rollup_preserve_time: '2160' }).errors.join(' '),
  /未知设置/,
  'retired Ping-only rollup key is not a runtime setting',
);

// 读取路径绝不能拦：否则存量坏值每次读取都判无效、回落成默认值，等于静默清空用户配置。
assert.equal(buildAdminSettings({ webhook_url: SELF_URL }).webhook_url, SELF_URL);
}
