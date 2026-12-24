-- CF VPS Monitor - Supabase 最终态函数（RPC），仅保留时序与保留期维护函数。
set local search_path = public;


CREATE OR REPLACE FUNCTION cfm_internal.setting_hours(input_key text, input_default integer, input_min integer, input_max integer)
 RETURNS integer
 LANGUAGE sql
 STABLE
 SET search_path TO 'public', 'pg_temp'
AS $function$
  select least(greatest(
    coalesce((
      select case when value ~ '^[0-9]{1,7}$' then value::integer end
      from public.settings
      where key = input_key
    ), input_default),
    input_min
  ), input_max);
$function$;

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
    else cfm_internal.setting_hours(coalesce(input_key, 'record_preserve_time'), 168, 48, 720)
  end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_set_settings(input_settings jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
begin
  if input_settings is null or jsonb_typeof(input_settings) <> 'object' then
    raise exception 'input_settings must be a JSON object';
  end if;

  insert into settings (key, value)
  select key, value
  from jsonb_each_text(input_settings)
  on conflict (key) do update set value = excluded.value;
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_delete_clients(input_uuids jsonb)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  ids text[];
begin
  select coalesce(array_agg(distinct trim(item)), array[]::text[])
  into ids
  from jsonb_array_elements_text(coalesce(input_uuids, '[]'::jsonb)) item
  where trim(item) <> '';

  if coalesce(array_length(ids, 1), 0) > 0 then
    delete from public.records where client = any(ids);
    delete from public.ping_snapshots where client = any(ids);
  end if;

  return jsonb_build_object('removed', coalesce(array_length(ids, 1), 0));
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_history_prune(input_now timestamp with time zone DEFAULT now(), input_batch integer DEFAULT 10000)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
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

  -- 没有过期行时不发 DELETE：空闲的定时清理不应产生任何写语句。
  if exists (select 1 from public.records where time < rec_cutoff) then
    delete from public.records where ctid in (
      select ctid from public.records where time < rec_cutoff order by time asc limit safe_batch
    );
    get diagnostics rec_deleted = row_count;
  end if;

  if exists (select 1 from public.ping_snapshots where time < ping_cutoff) then
    delete from public.ping_snapshots where ctid in (
      select ctid from public.ping_snapshots where time < ping_cutoff order by time asc limit safe_batch
    );
    get diagnostics ping_deleted = row_count;
  end if;

  result := jsonb_build_object(
    'deleted_rows', rec_deleted + ping_deleted,
    'deleted', jsonb_build_object('records', rec_deleted, 'ping_snapshots', ping_deleted)
  );
  if (rec_deleted >= safe_batch and exists (select 1 from public.records where time < rec_cutoff))
     or (ping_deleted >= safe_batch and exists (select 1 from public.ping_snapshots where time < ping_cutoff)) then
    result := result || jsonb_build_object('has_more', true);
  end if;
  if rec_deleted + ping_deleted > 0 then
    insert into public.settings(key, value) values ('history_last_prune',
      (result || jsonb_build_object('checked_at', input_now))::text)
    on conflict(key) do update set value = excluded.value;
  end if;
  return result;
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_history_maintenance_status()
 RETURNS jsonb
 LANGUAGE sql
 STABLE SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
  select jsonb_build_object(
    'checked_at', statement_timestamp(),
    'retention', jsonb_build_object(
      'records', now() - make_interval(hours => cfm_internal.retention_hours('record_preserve_time')),
      'ping_snapshots', now() - make_interval(hours => cfm_internal.retention_hours('ping_record_preserve_time')),
      'rollups', now() - make_interval(hours => cfm_internal.retention_hours('rollup_preserve_time'))
    ),
    'last_prune', (select value::jsonb from public.settings where key = 'history_last_prune')
  );
$function$;

CREATE OR REPLACE FUNCTION public.cfm_ping_records_for_tasks_range(input_client text, input_task_ids jsonb, input_start text DEFAULT NULL::text, input_end text DEFAULT NULL::text, input_limit integer DEFAULT 1000)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with args as (
    select
      input_client as client,
      case when input_start is not null then input_start::timestamptz else null end as start_at,
      case when input_end is not null then input_end::timestamptz else null end as end_at,
      least(greatest(coalesce(input_limit, 1000), 1), 2000) as safe_limit
  ),
  ids as (
    select distinct value::integer as tid
    from jsonb_array_elements_text(
      case when jsonb_typeof(input_task_ids) = 'array' then input_task_ids else '[]'::jsonb end
    ) as item(value)
    where value ~ '^[0-9]{1,9}$' and value::integer > 0
  ),
  expanded as (
    select
      s.client,
      i.tid as task_id,
      s.time,
      (s.values_json ->> i.tid::text)::double precision as value,
      row_number() over (partition by i.tid order by s.time desc) as rn
    from ping_snapshots s
    cross join args a
    join ids i on s.values_json ? i.tid::text
    where s.client = a.client
      and (a.start_at is null or s.time >= a.start_at)
      and (a.end_at is null or s.time <= a.end_at)
  ),
  series_by_task as (
    select
      e.task_id,
      jsonb_agg(
        jsonb_build_object(
          'client', e.client,
          'task_id', e.task_id,
          'time', e.time,
          'value', e.value
        )
        order by e.time asc
      ) as rows
    from expanded e
    cross join args a
    where e.rn <= a.safe_limit
    group by e.task_id
  )
  select coalesce(
    jsonb_object_agg(i.tid::text, coalesce(s.rows, '[]'::jsonb)),
    '{}'::jsonb
  )
  from ids i
  left join series_by_task s on s.task_id = i.tid;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_ping_records_for_tasks_range_bucketed(input_client text, input_task_ids jsonb, input_start text DEFAULT NULL::text, input_end text DEFAULT NULL::text, input_bucket_sec integer DEFAULT 900, input_limit integer DEFAULT 1000)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with args as (
    select
      input_client as client,
      case when input_start is not null then input_start::timestamptz else null end as start_at,
      case when input_end is not null then input_end::timestamptz else null end as end_at,
      least(greatest(coalesce(input_bucket_sec, 900), 60), 86400) as safe_bucket,
      least(greatest(coalesce(input_limit, 1000), 1), 2000) as safe_limit
  ),
  ids as (
    select distinct value::integer as tid
    from jsonb_array_elements_text(
      case when jsonb_typeof(input_task_ids) = 'array' then input_task_ids else '[]'::jsonb end
    ) as item(value)
    where value ~ '^[0-9]{1,9}$' and value::integer > 0
  ),
  raw as (
    select
      i.tid as task_id,
      floor(extract(epoch from s.time) / a.safe_bucket)::bigint * a.safe_bucket as bucket_start,
      (s.values_json ->> i.tid::text)::integer as raw_value
    from ping_snapshots s
    cross join args a
    join ids i on s.values_json ? i.tid::text
    where s.client = a.client
      and (a.start_at is null or s.time >= a.start_at)
      and (a.end_at is null or s.time <= a.end_at)
  ),
  grouped as (
    select
      task_id,
      to_timestamp(bucket_start) as time,
      coalesce(avg(raw_value) filter (where raw_value >= 0), -1) as value,
      count(*)::integer as sample_count,
      count(*) filter (where raw_value >= 0)::integer as success_count,
      count(*) filter (where raw_value < 0)::integer as loss_count,
      min(nullif(raw_value, -1)) filter (where raw_value >= 0) as min_latency,
      max(nullif(raw_value, -1)) filter (where raw_value >= 0) as max_latency
    from raw
    group by task_id, bucket_start
  ),
  ranked as (
    select *, row_number() over (partition by task_id order by time desc) as rn
    from grouped
  ),
  series_by_task as (
    select
      r.task_id,
      jsonb_agg(
        jsonb_build_object(
          'time', r.time,
          'task_id', r.task_id,
          'value', r.value,
          'sample_count', r.sample_count,
          'success_count', r.success_count,
          'loss_count', r.loss_count,
          'min_latency', r.min_latency,
          'max_latency', r.max_latency
        )
        order by r.time asc
      ) as rows
    from ranked r
    cross join args a
    where r.rn <= a.safe_limit
    group by r.task_id
  )
  select coalesce(
    jsonb_object_agg(i.tid::text, coalesce(s.rows, '[]'::jsonb)),
    '{}'::jsonb
  )
  from ids i
  left join series_by_task s on s.task_id = i.tid;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_ping_stats_for_tasks_range(input_client text, input_task_ids jsonb, input_start text DEFAULT NULL::text, input_end text DEFAULT NULL::text)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with ids as (
    select distinct value::integer as tid
    from jsonb_array_elements_text(
      case when jsonb_typeof(input_task_ids) = 'array' then input_task_ids else '[]'::jsonb end
    ) as item(value)
    where value ~ '^[0-9]{1,9}$' and value::integer > 0
    limit 50
  ),
  agg as (
    select
      i.tid,
      count(*)::integer as samples,
      count(*) filter (where (s.values_json ->> i.tid::text)::integer >= 0)::integer as success_count,
      count(*) filter (where (s.values_json ->> i.tid::text)::integer < 0)::integer as loss_count
    from ids i
    join ping_snapshots s
      on s.client = input_client
     and s.values_json ? i.tid::text
     and (input_start is null or s.time >= input_start::timestamptz)
     and (input_end is null or s.time <= input_end::timestamptz)
    group by i.tid
  )
  select coalesce(
    jsonb_object_agg(
      tid::text,
      jsonb_build_object(
        'samples', samples,
        'success_count', success_count,
        'loss_count', loss_count
      )
    ),
    '{}'::jsonb
  )
  from agg;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_records_range_aggregated_raw(input_client text, input_start text, input_end text, input_bucket_sec integer DEFAULT 60, input_limit integer DEFAULT 2000, input_sample_sec integer DEFAULT 60)
 RETURNS jsonb
 LANGUAGE plpgsql
 STABLE
 SET search_path TO 'public'
AS $function$
declare
  safe_bucket integer := least(greatest(coalesce(input_bucket_sec, 60), 60), 86400);
  safe_limit integer := least(greatest(coalesce(input_limit, 2000), 1), 4000);
  safe_sample integer := least(greatest(coalesce(input_sample_sec, 60), 3), 3600);
begin
  return coalesce((
    with raw_buckets as (
      select
        (floor(extract(epoch from r.time) / safe_bucket)::bigint * safe_bucket) as bucket_ts,
        count(*)::integer as samples,
        avg(r.cpu) as cpu,
        max(r.cpu) as cpu_max,
        cast(avg(r.ram) as bigint) as mem_used,
        cast(avg(r.disk) as bigint) as disk_used,
        cast(avg(r.swap) as bigint) as swap_used,
        cast(avg(r.net_in) as bigint) as net_rx,
        cast(avg(r.net_out) as bigint) as net_tx,
        max(r.net_in) as net_rx_max,
        max(r.net_out) as net_tx_max,
        cast(round(avg(r.connections)) as bigint) as tcp,
        cast(round(avg(r.connections_udp)) as bigint) as udp,
        cast(round(avg(r.process_count)) as bigint) as procs
      from public.records r
      where r.client = input_client
        and r.time >= input_start::timestamptz
        and r.time <= input_end::timestamptz
      group by bucket_ts
    ), limited as (
      select * from raw_buckets order by bucket_ts desc limit safe_limit
    )
    select jsonb_agg(jsonb_build_object(
      'ts', bucket_ts,
      'samples', samples,
      'minutes', least(safe_bucket / 60, greatest(1, round(samples * safe_sample / 60.0)::integer)),
      'cpu', cpu,
      'cpu_max', cpu_max,
      'mem_used', mem_used,
      'disk_used', disk_used,
      'net_rx', net_rx,
      'net_tx', net_tx,
      'net_rx_max', net_rx_max,
      'net_tx_max', net_tx_max,
      'swap_used', swap_used,
      'tcp', tcp,
      'udp', udp,
      'procs', procs
    ) order by bucket_ts asc)
    from limited
  ), '[]'::jsonb);
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_persist_client_reports_batch(
  input_reports jsonb DEFAULT '[]'::jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  now_ts timestamptz := now();
  min_record_at timestamptz;
  min_ping_at timestamptz;
  max_allowed_at timestamptz := now_ts + interval '1 day';
  item jsonb;
  item_client text;
  item_record jsonb;
  item_records jsonb;
  item_pings jsonb;
  record_persisted boolean;
  ping_count integer;
  traffic_result jsonb;
  results jsonb := '[]'::jsonb;
begin
  if input_reports is null or jsonb_typeof(input_reports) <> 'array' then
    return '[]'::jsonb;
  end if;

  min_record_at := now_ts - make_interval(hours => cfm_internal.retention_hours('record_preserve_time'));
  min_ping_at := now_ts - make_interval(hours => cfm_internal.retention_hours('ping_record_preserve_time'));

  -- 1. 集合批量写入 records（单次查询 retention 边界）
  with report_items as (
    select value as item, ord as report_ord
    from jsonb_array_elements(input_reports) with ordinality as r(value, ord)
    where jsonb_typeof(value) = 'object'
      and nullif(trim(coalesce(value ->> 'client', '')), '') is not null
  ),
  raw_records as (
    select
      rec as payload,
      ri.report_ord * 1000000 + rec_ord as ord
    from report_items ri
    cross join lateral jsonb_array_elements(
      case when jsonb_typeof(ri.item -> 'records') = 'array' then ri.item -> 'records' else '[]'::jsonb end
    ) with ordinality as arr(rec, rec_ord)
    where jsonb_typeof(rec) = 'object'
    union all
    select
      ri.item -> 'record' as payload,
      ri.report_ord * 1000000 + 999999 as ord
    from report_items ri
    where jsonb_typeof(ri.item -> 'record') = 'object'
  ),
  typed_records as (
    select
      nullif(payload ->> 'client', '') as client,
      coalesce((payload ->> 'time')::timestamptz, now_ts) as observed_at,
      payload,
      ord
    from raw_records
    where nullif(payload ->> 'client', '') is not null
  ),
  deduped_records as (
    select distinct on (client, observed_at)
      client,
      observed_at,
      coalesce((payload ->> 'cpu')::double precision, 0) as cpu,
      case when jsonb_typeof(payload -> 'gpu') = 'null' then null
        else coalesce((payload ->> 'gpu')::double precision, 0) end as gpu,
      coalesce((payload ->> 'ram')::double precision, 0)::bigint as ram,
      coalesce((payload ->> 'ram_total')::double precision, 0)::bigint as ram_total,
      coalesce((payload ->> 'swap')::double precision, 0)::bigint as swap,
      coalesce((payload ->> 'swap_total')::double precision, 0)::bigint as swap_total,
      case when jsonb_typeof(payload -> 'load') = 'null' then null
        else coalesce((payload ->> 'load')::double precision, 0) end as load,
      (payload ->> 'load5')::double precision as load5,
      (payload ->> 'load15')::double precision as load15,
      (payload ->> 'temp')::double precision as temp,
      (payload ->> 'disk')::double precision::bigint as disk,
      (payload ->> 'disk_total')::double precision::bigint as disk_total,
      coalesce((payload ->> 'net_in')::double precision, 0)::bigint as net_in,
      coalesce((payload ->> 'net_out')::double precision, 0)::bigint as net_out,
      coalesce((payload ->> 'net_total_up')::double precision, 0)::bigint as net_total_up,
      coalesce((payload ->> 'net_total_down')::double precision, 0)::bigint as net_total_down,
      coalesce((payload ->> 'process_count')::integer, 0) as process_count,
      coalesce((payload ->> 'connections')::integer, 0) as connections,
      coalesce((payload ->> 'connections_udp')::integer, 0) as connections_udp,
      (payload ->> 'uptime')::double precision::bigint as uptime
    from typed_records
    where observed_at >= min_record_at and observed_at <= max_allowed_at
    order by client, observed_at, ord desc
  )
  insert into public.records (
    client, time, cpu, gpu, ram, ram_total, swap, swap_total, load, load5, load15, temp,
    disk, disk_total, net_in, net_out, net_total_up, net_total_down,
    process_count, connections, connections_udp, uptime
  )
  select
    client, observed_at, cpu, gpu, ram, ram_total, swap, swap_total, load, load5, load15, temp,
    disk, disk_total, net_in, net_out, net_total_up, net_total_down,
    process_count, connections, connections_udp, uptime
  from deduped_records
  on conflict (client, time) do update set
    cpu = excluded.cpu,
    gpu = excluded.gpu,
    ram = excluded.ram,
    ram_total = excluded.ram_total,
    swap = excluded.swap,
    swap_total = excluded.swap_total,
    load = excluded.load,
    load5 = excluded.load5,
    load15 = excluded.load15,
    temp = excluded.temp,
    disk = excluded.disk,
    disk_total = excluded.disk_total,
    net_in = excluded.net_in,
    net_out = excluded.net_out,
    net_total_up = excluded.net_total_up,
    net_total_down = excluded.net_total_down,
    process_count = excluded.process_count,
    connections = excluded.connections,
    connections_udp = excluded.connections_udp,
    uptime = excluded.uptime;

  -- 2. 集合批量写入 ping_snapshots
  with report_items as (
    select
      nullif(trim(coalesce(value ->> 'client', '')), '') as client,
      value -> 'ping_rounds' as ping_rounds,
      ord as report_ord
    from jsonb_array_elements(input_reports) with ordinality as r(value, ord)
    where jsonb_typeof(value) = 'object'
      and nullif(trim(coalesce(value ->> 'client', '')), '') is not null
      and jsonb_typeof(value -> 'ping_rounds') = 'array'
      and jsonb_array_length(value -> 'ping_rounds') > 0
  ),
  raw_rounds as (
    select
      ri.client,
      least(coalesce((rnd ->> 'time')::timestamptz, now_ts), now_ts) as observed_at,
      rnd -> 'results' as results_arr,
      ri.report_ord * 1000000 + rnd_ord as ord
    from report_items ri
    cross join lateral jsonb_array_elements(ri.ping_rounds) with ordinality as r(rnd, rnd_ord)
    where jsonb_typeof(rnd) = 'object'
      and jsonb_typeof(rnd -> 'time') = 'string'
      and jsonb_typeof(rnd -> 'results') = 'array'
  ),
  kv_items as (
    select
      rr.client,
      rr.observed_at,
      elem.val ->> 'taskId' as task_key,
      round((elem.val ->> 'value')::numeric)::integer as task_val,
      rr.ord
    from raw_rounds rr
    cross join lateral jsonb_array_elements(rr.results_arr) as elem(val)
    where rr.observed_at >= min_ping_at and rr.observed_at <= max_allowed_at
      and (elem.val ->> 'taskId') ~ '^[0-9]{1,9}$'
      and (elem.val ->> 'value') is not null
      and (elem.val ->> 'value') ~ '^-?[0-9]+(\.[0-9]+)?$'
      and (elem.val ->> 'value')::numeric between -2147483648 and 2147483647
  ),
  merged_snapshots as (
    select
      client,
      observed_at,
      jsonb_object_agg(task_key, task_val order by ord asc) as values_json
    from kv_items
    group by client, observed_at
  )
  insert into public.ping_snapshots (client, time, values_json)
  select client, observed_at, values_json
  from merged_snapshots
  where values_json <> '{}'::jsonb
  on conflict (client, time) do update
    set values_json = ping_snapshots.values_json || excluded.values_json
    where not (ping_snapshots.values_json @> excluded.values_json);

  -- 3. 逐节点汇总返回结果
  for item in select value from jsonb_array_elements(input_reports) loop
    if jsonb_typeof(item) <> 'object' then
      continue;
    end if;

    item_client := nullif(trim(coalesce(item ->> 'client', '')), '');
    if item_client is null then
      continue;
    end if;

    item_record := case when jsonb_typeof(item -> 'record') = 'object' then item -> 'record' else null end;
    item_records := item -> 'records';
    record_persisted := item_record is not null
      or (jsonb_typeof(item_records) = 'array' and jsonb_array_length(item_records) > 0);

    item_pings := coalesce(item -> 'ping_rounds', '[]'::jsonb);
    if jsonb_typeof(item_pings) = 'array' then
      select count(*)::integer into ping_count
      from jsonb_array_elements(item_pings) rnd
      where jsonb_typeof(rnd) = 'object'
        and jsonb_typeof(rnd -> 'time') = 'string'
        and jsonb_typeof(rnd -> 'results') = 'array';
    else
      ping_count := 0;
    end if;

    traffic_result := null;

    results := results || jsonb_build_array(
      jsonb_build_object(
        'client', item_client,
        'ok', true,
        'record_persisted', record_persisted,
        'ping_rounds', ping_count,
        'traffic', traffic_result
      )
    );
  end loop;

  return results;
end;
$function$;

do $$
declare
  fn record;
begin
  for fn in
    select format('%I.%I(%s)', n.nspname, p.proname,
      pg_get_function_identity_arguments(p.oid)) as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.prokind = 'f'
      and p.proname like 'cfm\_%'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn.signature);
    execute format('grant execute on function %s to service_role', fn.signature);
  end loop;

  for fn in
    select format('%I.%I(%s)', n.nspname, p.proname,
      pg_get_function_identity_arguments(p.oid)) as signature
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'cfm_internal' and p.prokind = 'f'
  loop
    execute format('revoke all on function %s from public, anon, authenticated', fn.signature);
  end loop;
end $$;

grant execute on function cfm_internal.setting_hours(text, integer, integer, integer) to service_role;
grant execute on function cfm_internal.retention_hours(text) to service_role;

notify pgrst, 'reload schema';
