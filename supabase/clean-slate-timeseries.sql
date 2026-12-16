-- CF VPS Monitor - 新装环境专用 Supabase 纯时序精简脚本（配合 D1 DB + ROLLUP_DB + KV 使用）
-- 仅在 Supabase 保留 4 张高频时序/流量计数器表（无 clients 外键、无 users/settings/alert_*/rollup_*）：
--   records、ping_snapshots、traffic_daily、traffic_counter_state
-- 原始记录默认保留 168 小时（7 天），7~30 天长窗口由 Worker 聚合至 Cloudflare D1 (ROLLUP_DB)。

set local search_path = public;
create schema if not exists cfm_internal;

create table if not exists settings (
  key text primary key,
  value text not null default ''
);

insert into settings (key, value) values
  ('record_preserve_time', '168'),
  ('ping_record_preserve_time', '168'),
  ('rollup_preserve_time', '750')
on conflict (key) do nothing;

create table if not exists records (
  client text not null,
  time timestamptz not null,
  cpu double precision not null default 0,
  gpu double precision,
  ram bigint not null default 0,
  ram_total bigint not null default 0,
  swap bigint not null default 0,
  swap_total bigint not null default 0,
  load double precision,
  load5 double precision,
  load15 double precision,
  temp double precision,
  disk bigint,
  disk_total bigint,
  net_in bigint not null default 0,
  net_out bigint not null default 0,
  net_total_up bigint not null default 0,
  net_total_down bigint not null default 0,
  process_count integer not null default 0,
  connections integer not null default 0,
  connections_udp integer not null default 0,
  uptime bigint,
  primary key (client, time)
);

create index if not exists idx_records_time on public.records (time);

create table if not exists ping_snapshots (
  client text not null,
  time timestamptz not null,
  values_json jsonb not null default '{}'::jsonb,
  primary key (client, time)
);

create index if not exists idx_ping_snapshots_time on public.ping_snapshots (time);

create table if not exists traffic_daily (
  client text not null,
  day date not null,
  up bigint not null default 0,
  down bigint not null default 0,
  updated_at timestamptz not null default now(),
  primary key (client, day)
);

create table if not exists traffic_counter_state (
  client text primary key,
  scope text not null default '',
  boot bigint not null default 0,
  interfaces jsonb not null default '{}'::jsonb,
  last_ts bigint not null default 0,
  updated_at timestamptz not null default now()
);

alter table public.settings enable row level security;
alter table public.records enable row level security;
alter table public.ping_snapshots enable row level security;
alter table public.traffic_daily enable row level security;
alter table public.traffic_counter_state enable row level security;

revoke all on table public.settings, public.records, public.ping_snapshots, public.traffic_daily, public.traffic_counter_state from public, anon, authenticated;

-- 保留小时数读取（默认 raw=168h / 7 天）
create or replace function cfm_internal.setting_hours(input_key text, input_default integer, input_min integer, input_max integer)
returns integer language sql stable set search_path = public, pg_temp as $$
  select least(greatest(
    coalesce((select case when value ~ '^[0-9]{1,7}$' then value::integer end from public.settings where key = input_key), input_default),
    input_min
  ), input_max);
$$;

create or replace function cfm_internal.retention_hours(input_key text)
returns integer language sql stable set search_path = public, pg_temp as $$
  select case
    when input_key = 'rollup_preserve_time' then cfm_internal.setting_hours('rollup_preserve_time', 750, 168, 750)
    when input_key = 'ping_record_preserve_time' then cfm_internal.setting_hours('ping_record_preserve_time', 168, 48, 720)
    else cfm_internal.setting_hours(coalesce(input_key, 'record_preserve_time'), 168, 48, 720)
  end;
$$;

create or replace function cfm_internal.raw_write_allowed(p_parent regclass, p_time timestamp with time zone)
returns boolean language sql stable set search_path = pg_catalog, public, pg_temp as $$
  select p_time >= now() - make_interval(hours => cfm_internal.retention_hours(
    case when p_parent = 'public.ping_snapshots'::regclass then 'ping_record_preserve_time' else 'record_preserve_time' end
  )) and p_time <= now() + interval '1 day';
$$;

create or replace function public.cfm_set_settings(input_settings jsonb)
returns void language plpgsql set search_path = public as $$
begin
  if input_settings is null or jsonb_typeof(input_settings) <> 'object' then
    raise exception 'input_settings must be a JSON object';
  end if;
  insert into settings (key, value)
  select key, value from jsonb_each_text(input_settings)
  where key in ('record_preserve_time', 'ping_record_preserve_time', 'rollup_preserve_time')
  on conflict (key) do update set value = excluded.value;
end;
$$;

-- 按时间索引直接清理过期原始数据（不依赖 clients 表）
create or replace function public.cfm_history_prune(input_now timestamp with time zone default now(), input_batch integer default 10000)
returns jsonb language plpgsql security definer set search_path = pg_catalog, public, pg_temp as $$
declare
  rec_cutoff timestamptz := input_now - make_interval(hours => cfm_internal.retention_hours('record_preserve_time'));
  ping_cutoff timestamptz := input_now - make_interval(hours => cfm_internal.retention_hours('ping_record_preserve_time'));
  safe_batch integer := least(greatest(coalesce(input_batch, 10000), 1), 50000);
  rec_deleted integer := 0;
  ping_deleted integer := 0;
  result jsonb;
begin
  if not pg_try_advisory_xact_lock(hashtext('cfm_history_prune')) then
    return jsonb_build_object('deleted_rows', 0, 'deleted', '{}'::jsonb);
  end if;

  delete from public.records where ctid in (
    select ctid from public.records where time < rec_cutoff order by time asc limit safe_batch
  );
  get diagnostics rec_deleted = row_count;

  delete from public.ping_snapshots where ctid in (
    select ctid from public.ping_snapshots where time < ping_cutoff order by time asc limit safe_batch
  );
  get diagnostics ping_deleted = row_count;

  result := jsonb_build_object(
    'deleted_rows', rec_deleted + ping_deleted,
    'deleted', jsonb_build_object('records', rec_deleted, 'ping_snapshots', ping_deleted)
  );
  if rec_deleted + ping_deleted > 0 then
    insert into public.settings(key, value) values ('history_last_prune', (result || jsonb_build_object('checked_at', input_now))::text)
    on conflict (key) do update set value = excluded.value;
  end if;
  return result;
end;
$$;

create or replace function public.cfm_history_maintenance_status()
returns jsonb language sql stable security definer set search_path = pg_catalog, public, pg_temp as $$
  select jsonb_build_object(
    'checked_at', statement_timestamp(),
    'retention', jsonb_build_object(
      'records', now() - make_interval(hours => cfm_internal.retention_hours('record_preserve_time')),
      'ping_snapshots', now() - make_interval(hours => cfm_internal.retention_hours('ping_record_preserve_time')),
      'rollups', now() - make_interval(hours => cfm_internal.retention_hours('rollup_preserve_time'))
    ),
    'rollups', '{}'::jsonb,
    'last_prune', (select value::jsonb from public.settings where key = 'history_last_prune')
  );
$$;

create or replace function public.cfm_delete_clients(input_uuids jsonb)
returns jsonb language plpgsql set search_path = public as $$
declare
  ids text[];
begin
  select coalesce(array_agg(distinct trim(item)), array[]::text[])
  into ids
  from jsonb_array_elements_text(coalesce(input_uuids, '[]'::jsonb)) item
  where trim(item) <> '';

  if coalesce(array_length(ids, 1), 0) > 0 then
    delete from public.traffic_daily where client = any(ids);
    delete from public.traffic_counter_state where client = any(ids);
    delete from public.records where client = any(ids);
    delete from public.ping_snapshots where client = any(ids);
  end if;

  return jsonb_build_object(
    'removed', coalesce(array_length(ids, 1), 0),
    'deleted_records', jsonb_build_object('host_rollup', 0, 'ping_rollup', 0)
  );
end;
$$;

-- 注意：时序读写核心 RPC（cfm_persist_client_reports_batch、cfm_traffic_apply_samples、
-- cfm_traffic_totals、cfm_traffic_month、cfm_records_range_aggregated_raw、
-- cfm_ping_records_for_tasks_range、cfm_ping_records_for_tasks_range_bucketed、
-- cfm_ping_stats_for_tasks_range、cfm_latest_record_times_for_clients、cfm_load_metric_window_stats）
-- 请继续使用 supabase/migrations/2_functions.sql 中的对应函数定义。

do $$
declare
  fn record;
begin
  for fn in
    select format('%I.%I(%s)', n.nspname, p.proname, pg_get_function_identity_arguments(p.oid)) as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f' and p.proname like 'cfm\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn.signature);
    execute format('grant execute on function %s to service_role', fn.signature);
  end loop;
end $$;

grant execute on function cfm_internal.setting_hours(text, integer, integer, integer) to service_role;
grant execute on function cfm_internal.retention_hours(text) to service_role;
grant execute on function cfm_internal.raw_write_allowed(regclass, timestamp with time zone) to service_role;

notify pgrst, 'reload schema';
