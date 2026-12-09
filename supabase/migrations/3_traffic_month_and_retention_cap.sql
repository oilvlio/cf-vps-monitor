-- 自然月流量汇总 RPC（按站点口径日期窗口）与历史/审计保留时长上限收紧至 750 小时。
-- 不修改 2_functions.sql 的 checksum，通过增量迁移安全部署到已有数据库。
set local search_path = public;

CREATE OR REPLACE FUNCTION public.cfm_traffic_month(
  input_clients jsonb,
  input_from date,
  input_to date
)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with wanted as (
    select distinct value as client
    from jsonb_array_elements_text(coalesce(input_clients, '[]'::jsonb))
    where trim(value) <> ''
  ),
  monthly as (
    select t.client,
      coalesce(sum(t.down), 0)::bigint as rx,
      coalesce(sum(t.up), 0)::bigint as tx
    from traffic_daily t
    join wanted w on w.client = t.client
    where input_from is not null
      and input_to is not null
      and input_from <= input_to
      and t.day between input_from and input_to
    group by t.client
  )
  select coalesce(jsonb_object_agg(m.client, jsonb_build_object(
    'rx', m.rx,
    'tx', m.tx
  )), '{}'::jsonb)
  from monthly m;
$function$;

revoke all on function public.cfm_traffic_month(jsonb, date, date) from public, anon, authenticated;
grant execute on function public.cfm_traffic_month(jsonb, date, date) to service_role;

CREATE OR REPLACE FUNCTION cfm_internal.retention_hours(input_key text)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select case
    when input_key = 'rollup_preserve_time'
      then cfm_internal.setting_hours('rollup_preserve_time', 750, 168, 750)
    when input_key = 'ping_record_preserve_time'
      then cfm_internal.setting_hours(input_key, 168, 48, 720)
    else cfm_internal.setting_hours(coalesce(input_key, 'record_preserve_time'), 720, 48, 720)
  end;
$function$;

update public.settings
set value = '750'
where key in ('rollup_preserve_time', 'audit_log_preserve_time')
  and value ~ '^[0-9]{1,7}$'
  and value::integer > 750;

notify pgrst, 'reload schema';
