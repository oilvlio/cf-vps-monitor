-- CF VPS Monitor - Supabase 最终态函数（RPC），仅保留时序、流量与保留期维护函数。
-- 业务元数据（D1 DB）与 30 分钟聚合（D1 ROLLUP_DB）不再在 Supabase 建表或保留兼容函数。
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
    else cfm_internal.setting_hours(coalesce(input_key, 'record_preserve_time'), 720, 48, 720)
  end;
$function$;

CREATE OR REPLACE FUNCTION cfm_internal.raw_write_allowed(p_parent regclass, p_time timestamp with time zone)
 RETURNS boolean
 LANGUAGE sql
 STABLE
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
  select p_time >= now() - make_interval(hours => cfm_internal.retention_hours(
    case when p_parent = 'public.ping_snapshots'::regclass then 'ping_record_preserve_time'
    else 'record_preserve_time' end)) and p_time <= now() + interval '1 day';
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

  if exists (
    select 1 from jsonb_each_text(input_settings) incoming
    where incoming.key in ('telegram_bot_token','telegram_chat_id','webhook_url','webhook_secret',
      'webhook_password','webhook_headers_json','webhook_body_template','webhook_username','turnstile_secret_key')
      and incoming.value <> '' and incoming.value not like 'enc:settings:v1:%'
  ) then
    raise exception 'encrypted credential update must use Worker settings API';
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
    delete from public.traffic_daily where client = any(ids);
    delete from public.traffic_counter_state where client = any(ids);
    delete from public.records where client = any(ids);
    delete from public.ping_snapshots where client = any(ids);
  end if;

  return jsonb_build_object(
    'removed', coalesce(array_length(ids, 1), 0),
    'deleted_records', jsonb_build_object(
      'host_rollup', 0, 'ping_rollup', 0
    )
  );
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
    'rollups', '{}'::jsonb,
    'last_prune', (select value::jsonb from public.settings where key = 'history_last_prune')
  );
$function$;

CREATE OR REPLACE FUNCTION public.cfm_load_metric_window_stats(input_clients jsonb, input_start text, input_end text, input_metric text, input_threshold double precision)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with ids as (
    select distinct trim(value) as client
    from jsonb_array_elements_text(coalesce(input_clients, '[]'::jsonb)) as item(value)
    where trim(value) <> ''
  ),
  samples as (
    select
      records.client,
      case
        when input_metric = 'ram' then case when ram_total > 0 then (ram::double precision / ram_total) * 100 else 0 end
        when input_metric = 'load' then load
        when input_metric = 'disk' then case when disk_total > 0 then (disk::double precision / disk_total) * 100 else 0 end
        when input_metric = 'temp' then temp
        else coalesce(cpu, 0)
      end as metric_value
    from records
    join ids on ids.client = records.client
    where records.time >= input_start::timestamptz
      and records.time <= input_end::timestamptz
      -- 负载不可用的采样点直接排除：既不计入 samples，也不拉低均值。
      -- 若当成 0 参与统计，节点看起来「一直不超阈值」，与「没有数据」是两回事。
      and (input_metric <> 'load' or records.load is not null)
      and (input_metric <> 'disk' or (records.disk is not null and records.disk_total > 0))
      and (input_metric <> 'temp' or records.temp is not null)
  )
  select coalesce(jsonb_agg(to_jsonb(row_data) order by client), '[]'::jsonb)
  from (
    select
      client,
      count(*)::integer as samples,
      coalesce(sum(case when metric_value >= input_threshold then 1 else 0 end), 0)::integer as exceeded,
      coalesce(avg(metric_value), 0)::double precision as avg_value
    from samples
    group by client
  ) row_data;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_insert_ping_snapshot(input_client text, input_time text, input_results jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  values_json jsonb;
  observed_at timestamptz;
begin
  if input_client is null or input_results is null or jsonb_typeof(input_results) <> 'array' then
    return;
  end if;

  observed_at := coalesce(input_time::timestamptz, now());
  -- Ping uses the agent's observedAt, but a future clock must not create future
  -- buckets. Clamp it forward in time only.
  observed_at := least(observed_at, now());

  if not cfm_internal.raw_write_allowed('public.ping_snapshots'::regclass, observed_at) then
    return;
  end if;

  select coalesce(jsonb_object_agg(
      item->>'taskId',
      round((item->>'value')::numeric)::integer
    ), '{}'::jsonb)
  into values_json
  from jsonb_array_elements(input_results) item
  where (item->>'taskId') ~ '^[0-9]{1,9}$'
    and (item->>'value') is not null
    and (item->>'value') ~ '^-?[0-9]+(\.[0-9]+)?$'
    and (item->>'value')::numeric between -2147483648 and 2147483647;

  if values_json = '{}'::jsonb then
    return;
  end if;

  insert into public.ping_snapshots (client, time, values_json)
  values (input_client, observed_at, values_json)
  on conflict (client, time) do update
    set values_json = ping_snapshots.values_json || excluded.values_json
    where not (ping_snapshots.values_json @> excluded.values_json);
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_latest_record_times_for_clients(input_clients jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with requested as (
    select distinct value as client
    from jsonb_array_elements_text(coalesce(input_clients, '[]'::jsonb)) as value
    where trim(value) <> ''
  )
  select coalesce(jsonb_agg(to_jsonb(row_data) order by client), '[]'::jsonb)
  from (
    select req.client, latest.time as last_time
    from requested req
    cross join lateral (
      select r.time
      from records r
      where r.client = req.client
      order by r.time desc
      limit 1
    ) latest
  ) row_data;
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
      (item.value)::double precision as value,
      row_number() over (partition by i.tid order by s.time desc) as rn
    from ping_snapshots s
    cross join args a
    cross join lateral jsonb_each_text(s.values_json) item
    join ids i on item.key ~ '^[0-9]{1,9}$' and i.tid = item.key::integer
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
      (item.value)::integer as raw_value
    from ping_snapshots s
    cross join args a
    cross join lateral jsonb_each_text(s.values_json) item
    join ids i on item.key ~ '^[0-9]{1,9}$' and i.tid = item.key::integer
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

CREATE OR REPLACE FUNCTION public.cfm_traffic_apply_samples(input_client text, input_samples jsonb, input_from text, input_to text)
 RETURNS jsonb
 LANGUAGE plpgsql
 SET search_path TO 'public'
AS $function$
declare
  st_scope text;
  st_boot bigint;
  st_ifaces jsonb;
  st_last_ts bigint;
  sample jsonb;
  v_ts bigint;
  v_boot bigint;
  v_scope text;
  v_offset integer;
  v_ifaces jsonb;
  v_day date;
  v_name text;
  v_cur jsonb;
  v_prev jsonb;
  cur_up bigint;
  cur_down bigint;
  prev_up bigint;
  prev_down bigint;
  d_up bigint;
  d_down bigint;
  v_reboot boolean;
  v_counter_regressed boolean;
  applied integer := 0;
  now_ms bigint := (extract(epoch from now()) * 1000)::bigint;
  total_up numeric;
  total_down numeric;
begin
  if input_samples is not null and jsonb_typeof(input_samples) = 'array' and jsonb_array_length(input_samples) > 0 then
    if jsonb_array_length(input_samples) > 500 then
      raise exception 'too_many_samples' using errcode = '22023';
    end if;

    -- 保证状态行存在并加锁：scope = '' 且 last_ts = 0 表示「还没有基线」。
    insert into traffic_counter_state (client, scope) values (input_client, '')
    on conflict (client) do nothing;
    select scope, boot, interfaces, last_ts into st_scope, st_boot, st_ifaces, st_last_ts
      from traffic_counter_state where client = input_client for update;

    for sample in select value from jsonb_array_elements(input_samples) loop
      begin
        if jsonb_typeof(sample) is distinct from 'object'
          or jsonb_typeof(sample -> 'ts') is distinct from 'number'
          or jsonb_typeof(sample -> 'scope') is distinct from 'string'
          or jsonb_typeof(sample -> 'interfaces') is distinct from 'object' then
          continue;
        end if;
        v_ts := floor((sample ->> 'ts')::numeric)::bigint;
        -- 拒绝非正数和明显在未来的时间：否则一个坏时间戳会把 last_ts 顶上去，之后所有样本都被当成「旧样本」。
        if v_ts <= 0 or v_ts > now_ms + 3600000 then
          continue;
        end if;
        v_scope := sample ->> 'scope';
        v_boot := case when jsonb_typeof(sample -> 'boot') = 'number'
          then greatest(floor((sample ->> 'boot')::numeric), 0)::bigint else 0 end;
        v_offset := case when jsonb_typeof(sample -> 'utc_offset') = 'number'
          then least(greatest(floor((sample ->> 'utc_offset')::numeric), -43200), 50400)::integer else 0 end;
        v_ifaces := sample -> 'interfaces';
        if (select count(*) from jsonb_object_keys(v_ifaces)) > 128 then
          continue;
        end if;
      exception when others then
        continue;
      end;
      if v_ts <= st_last_ts then
        continue;
      end if;

      -- 增量记在样本「Agent 本地日期」上：UTC 时间 + Agent 上报的偏移。
      v_day := ((to_timestamp(v_ts / 1000.0) at time zone 'UTC') + make_interval(secs => v_offset))::date;

      d_up := 0;
      d_down := 0;
      if st_last_ts > 0 and st_scope = v_scope then
        -- boot 是由墙上时钟推导的开机时刻，NTP / 手动校时可能把它整体移动。
        -- 只有「计数器确实回退」或「样本显示刚开机不久」才当作重启；否则一次
        -- 时钟步进会把网卡自开机以来的整段累计值重复计入当天流量。
        v_counter_regressed := false;
        for v_name, v_cur in select key, value from jsonb_each(v_ifaces) loop
          if jsonb_typeof(v_cur) is distinct from 'object' then
            continue;
          end if;
          v_prev := st_ifaces -> v_name;
          if jsonb_typeof(v_prev) is distinct from 'object' then
            continue;
          end if;
          cur_up := case when jsonb_typeof(v_cur -> 'up') = 'number'
            then least(greatest(floor((v_cur ->> 'up')::numeric), 0), 1000000000000000)::bigint end;
          cur_down := case when jsonb_typeof(v_cur -> 'down') = 'number'
            then least(greatest(floor((v_cur ->> 'down')::numeric), 0), 1000000000000000)::bigint end;
          prev_up := case when jsonb_typeof(v_prev -> 'up') = 'number'
            then least(greatest(floor((v_prev ->> 'up')::numeric), 0), 1000000000000000)::bigint end;
          prev_down := case when jsonb_typeof(v_prev -> 'down') = 'number'
            then least(greatest(floor((v_prev ->> 'down')::numeric), 0), 1000000000000000)::bigint end;
          if cur_up is not null and cur_down is not null and prev_up is not null and prev_down is not null
            and (cur_up < prev_up or cur_down < prev_down) then
            v_counter_regressed := true;
            exit;
          end if;
        end loop;

        v_reboot := v_boot > 0 and st_boot > 0 and abs(v_boot - st_boot) > 60
          and (v_counter_regressed or (v_ts / 1000 - v_boot) between 0 and 600);
        for v_name, v_cur in select key, value from jsonb_each(v_ifaces) loop
          if jsonb_typeof(v_cur) is distinct from 'object' then
            continue;
          end if;
          cur_up := case when jsonb_typeof(v_cur -> 'up') = 'number'
            then least(greatest(floor((v_cur ->> 'up')::numeric), 0), 1000000000000000)::bigint end;
          cur_down := case when jsonb_typeof(v_cur -> 'down') = 'number'
            then least(greatest(floor((v_cur ->> 'down')::numeric), 0), 1000000000000000)::bigint end;
          if cur_up is null or cur_down is null then
            continue;
          end if;
          if v_reboot then
            d_up := d_up + cur_up;
            d_down := d_down + cur_down;
          else
            v_prev := st_ifaces -> v_name;
            if jsonb_typeof(v_prev) = 'object' then
              prev_up := case when jsonb_typeof(v_prev -> 'up') = 'number'
                then least(greatest(floor((v_prev ->> 'up')::numeric), 0), 1000000000000000)::bigint end;
              prev_down := case when jsonb_typeof(v_prev -> 'down') = 'number'
                then least(greatest(floor((v_prev ->> 'down')::numeric), 0), 1000000000000000)::bigint end;
              if prev_up is not null and prev_down is not null then
                d_up := d_up + case when cur_up >= prev_up then cur_up - prev_up else cur_up end;
                d_down := d_down + case when cur_down >= prev_down then cur_down - prev_down else cur_down end;
              end if;
            end if;
          end if;
        end loop;
      end if;

      if d_up > 0 or d_down > 0 then
        insert into traffic_daily (client, day, up, down, updated_at)
        values (input_client, v_day, d_up, d_down, now())
        on conflict (client, day) do update
          set up = traffic_daily.up + excluded.up,
              down = traffic_daily.down + excluded.down,
              updated_at = now();
      end if;

      st_scope := v_scope;
      if v_boot > 0 then
        st_boot := v_boot;
      end if;
      st_ifaces := v_ifaces;
      st_last_ts := v_ts;
      applied := applied + 1;
    end loop;

    if applied > 0 then
      update traffic_counter_state
        set scope = st_scope, boot = st_boot, interfaces = st_ifaces, last_ts = st_last_ts, updated_at = now()
        where client = input_client;
      -- 顺手清理该节点超出保留窗口（约 400 天）的旧日桶，走主键前缀索引，不需要单独的定时任务。
      delete from traffic_daily where client = input_client and day < current_date - 400;
    end if;
  end if;

  select coalesce(sum(up), 0), coalesce(sum(down), 0) into total_up, total_down
    from traffic_daily
    where client = input_client and day >= input_from::date and day <= input_to::date;
  return jsonb_build_object('up', total_up::bigint, 'down', total_down::bigint, 'applied', applied);
end;
$function$;

CREATE OR REPLACE FUNCTION public.cfm_insert_monitor_record(input_record jsonb)
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  observed_at timestamptz;
  client_id text;
begin
  if input_record is null or jsonb_typeof(input_record) <> 'object' then
    return;
  end if;

  client_id := nullif(input_record->>'client', '');
  if client_id is null then
    return;
  end if;

  observed_at := coalesce((input_record->>'time')::timestamptz, now());
  if not cfm_internal.raw_write_allowed('public.records'::regclass, observed_at) then
    return;
  end if;

  insert into public.records (
    client, time, cpu, gpu, ram, ram_total, swap, swap_total, load, load5, load15, temp,
    disk, disk_total, net_in, net_out, net_total_up, net_total_down,
    process_count, connections, connections_udp, uptime
  ) values (
    client_id,
    observed_at,
    coalesce((input_record->>'cpu')::double precision, 0),
    case when jsonb_typeof(input_record->'gpu') = 'null' then null
      else coalesce((input_record->>'gpu')::double precision, 0) end,
    coalesce((input_record->>'ram')::double precision, 0),
    coalesce((input_record->>'ram_total')::double precision, 0),
    coalesce((input_record->>'swap')::double precision, 0),
    coalesce((input_record->>'swap_total')::double precision, 0),
    case when jsonb_typeof(input_record->'load') = 'null' then null
      else coalesce((input_record->>'load')::double precision, 0) end,
    (input_record->>'load5')::double precision,
    (input_record->>'load15')::double precision,
    (input_record->>'temp')::double precision,
    (input_record->>'disk')::double precision,
    (input_record->>'disk_total')::double precision,
    coalesce((input_record->>'net_in')::double precision, 0),
    coalesce((input_record->>'net_out')::double precision, 0),
    coalesce((input_record->>'net_total_up')::double precision, 0),
    coalesce((input_record->>'net_total_down')::double precision, 0),
    coalesce((input_record->>'process_count')::integer, 0),
    coalesce((input_record->>'connections')::integer, 0),
    coalesce((input_record->>'connections_udp')::integer, 0),
    (input_record->>'uptime')::double precision
  )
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

end;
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

CREATE OR REPLACE FUNCTION public.cfm_traffic_totals(input_clients jsonb)
 RETURNS jsonb
 LANGUAGE sql
 STABLE
 SET search_path TO 'public'
AS $function$
  with wanted as (
    select distinct value as client
    from jsonb_array_elements_text(coalesce(input_clients, '[]'::jsonb))
  ),
  totals as (
    select t.client,
      sum(t.up)::bigint as total_up,
      sum(t.down)::bigint as total_down,
      max(t.day) as latest_day
    from traffic_daily t
    join wanted w on w.client = t.client
    group by t.client
  ),
  latest as (
    select t.client,
      sum(t.up)::bigint as day_up,
      sum(t.down)::bigint as day_down
    from traffic_daily t
    join totals a on a.client = t.client and a.latest_day = t.day
    group by t.client
  )
  select coalesce(jsonb_object_agg(a.client, jsonb_build_object(
    'day_rx', case when a.latest_day between current_date - 1 and current_date + 1
      then coalesce(l.day_down, 0) else 0 end,
    'day_tx', case when a.latest_day between current_date - 1 and current_date + 1
      then coalesce(l.day_up, 0) else 0 end,
    'total_rx', a.total_down,
    'total_tx', a.total_up
  )), '{}'::jsonb)
  from totals a
  left join latest l on l.client = a.client;
$function$;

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

CREATE OR REPLACE FUNCTION public.cfm_persist_client_report(
  input_client text,
  input_record jsonb DEFAULT NULL::jsonb,
  input_ping_rounds jsonb DEFAULT '[]'::jsonb,
  input_traffic_samples jsonb DEFAULT '[]'::jsonb,
  input_traffic_from text DEFAULT NULL::text,
  input_traffic_to text DEFAULT NULL::text
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  round_item jsonb;
  ping_count integer := 0;
  traffic_result jsonb := null;
  record_persisted boolean := false;
begin
  if input_client is null or trim(input_client) = '' then
    return jsonb_build_object(
      'record_persisted', false,
      'ping_rounds', 0,
      'traffic', null
    );
  end if;

  if input_record is not null and jsonb_typeof(input_record) = 'object' then
    perform public.cfm_insert_monitor_record(input_record);
    record_persisted := true;
  end if;

  if input_ping_rounds is not null and jsonb_typeof(input_ping_rounds) = 'array' then
    for round_item in select value from jsonb_array_elements(input_ping_rounds) loop
      if jsonb_typeof(round_item) = 'object'
        and jsonb_typeof(round_item -> 'time') = 'string'
        and jsonb_typeof(round_item -> 'results') = 'array' then
        perform public.cfm_insert_ping_snapshot(
          input_client,
          round_item ->> 'time',
          round_item -> 'results'
        );
        ping_count := ping_count + 1;
      end if;
    end loop;
  end if;

  if input_traffic_from is not null and trim(input_traffic_from) <> ''
    and input_traffic_to is not null and trim(input_traffic_to) <> '' then
    traffic_result := public.cfm_traffic_apply_samples(
      input_client,
      coalesce(input_traffic_samples, '[]'::jsonb),
      input_traffic_from,
      input_traffic_to
    );
  end if;

  return jsonb_build_object(
    'record_persisted', record_persisted,
    'ping_rounds', ping_count,
    'traffic', traffic_result
  );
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

  -- 1. 集合批量写入 records（单次查询 retention 边界，避免逐行调 cfm_insert_monitor_record）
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

  -- 3. 逐节点处理流量增量与返回结果（保持 foreign_key_violation 隔离语义）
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
    begin
      if (item ->> 'traffic_from') is not null and trim(item ->> 'traffic_from') <> ''
        and (item ->> 'traffic_to') is not null and trim(item ->> 'traffic_to') <> '' then
        traffic_result := public.cfm_traffic_apply_samples(
          item_client,
          coalesce(item -> 'traffic_samples', '[]'::jsonb),
          item ->> 'traffic_from',
          item ->> 'traffic_to'
        );
      end if;

      results := results || jsonb_build_array(
        jsonb_build_object(
          'client', item_client,
          'ok', true,
          'record_persisted', record_persisted,
          'ping_rounds', ping_count,
          'traffic', traffic_result
        )
      );
    exception when foreign_key_violation then
      results := results || jsonb_build_array(
        jsonb_build_object(
          'client', item_client,
          'ok', false,
          'error', 'foreign_key_violation',
          'record_persisted', false,
          'ping_rounds', 0,
          'traffic', null
        )
      );
    end;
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
grant execute on function cfm_internal.raw_write_allowed(regclass, timestamp with time zone) to service_role;

notify pgrst, 'reload schema';
