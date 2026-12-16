-- CF VPS Monitor - Supabase 最终态表结构（仅保留高频时序、流量与保留期配置）
-- 业务元数据（clients、users、settings、ping_tasks、agent_policy、alert_*、audit_logs）在 D1 (DB)。
-- 30 分钟历史聚合（host_rollup、ping_rollup、rollup_state）在 D1 (ROLLUP_DB)。
-- 本文件全部语句幂等；函数（RPC）在 2_functions.sql。
set local search_path = public;

create schema if not exists cfm_internal;
grant usage on schema cfm_internal to service_role;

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

create table if not exists public.traffic_daily (
  client text not null,
  day date not null,
  up bigint not null default 0 check (up >= 0),
  down bigint not null default 0 check (down >= 0),
  updated_at timestamptz not null default now(),
  primary key (client, day)
);

create table if not exists public.traffic_counter_state (
  client text primary key,
  scope text not null default '',
  boot bigint not null default 0,
  interfaces jsonb not null default '{}'::jsonb,
  last_ts bigint not null default 0,
  updated_at timestamptz not null default now()
);

alter table if exists public.traffic_daily drop constraint if exists traffic_daily_client_fkey;
alter table if exists public.traffic_counter_state drop constraint if exists traffic_counter_state_client_fkey;

alter table public.settings enable row level security;
alter table public.settings force row level security;
alter table public.records enable row level security;
alter table public.records force row level security;
alter table public.ping_snapshots enable row level security;
alter table public.ping_snapshots force row level security;
alter table public.traffic_daily enable row level security;
alter table public.traffic_daily force row level security;
alter table public.traffic_counter_state enable row level security;
alter table public.traffic_counter_state force row level security;

do $$
declare
  table_name text;
begin
  foreach table_name in array array[
    'settings', 'records', 'ping_snapshots', 'traffic_daily', 'traffic_counter_state'
  ] loop
    execute format('revoke all on table public.%I from public, anon, authenticated', table_name);
    execute format('grant select, insert, update, delete on table public.%I to service_role', table_name);
  end loop;
end $$;

grant truncate on table public.records, public.ping_snapshots to service_role;

notify pgrst, 'reload schema';
