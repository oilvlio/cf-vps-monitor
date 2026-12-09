-- 合并多个节点在同一窗口内的主机指标、Ping 快照与流量样本为单次批量 RPC，
-- 进一步减少 Supabase HTTP 网关请求数，并支持 DO 侧可靠缓存与幂等重试。
set local search_path = public;

CREATE OR REPLACE FUNCTION public.cfm_persist_client_reports_batch(
  input_reports jsonb DEFAULT '[]'::jsonb
)
 RETURNS jsonb
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'pg_catalog', 'public', 'pg_temp'
AS $function$
declare
  item jsonb;
  item_client text;
  item_records jsonb;
  item_record jsonb;
  extra_record jsonb;
  records_len integer;
  idx integer;
  item_result jsonb;
  results jsonb := '[]'::jsonb;
begin
  if input_reports is null or jsonb_typeof(input_reports) <> 'array' then
    return '[]'::jsonb;
  end if;

  for item in select value from jsonb_array_elements(input_reports) loop
    if jsonb_typeof(item) <> 'object' then
      continue;
    end if;

    item_client := nullif(trim(coalesce(item ->> 'client', '')), '');
    if item_client is null then
      continue;
    end if;

    item_record := case
      when jsonb_typeof(item -> 'record') = 'object' then item -> 'record'
      else null
    end;
    item_records := item -> 'records';

    begin
      if jsonb_typeof(item_records) = 'array' then
        records_len := jsonb_array_length(item_records);
        if records_len > 0 then
          if item_record is null then
            for idx in 0 .. records_len - 2 loop
              extra_record := item_records -> idx;
              if jsonb_typeof(extra_record) = 'object' then
                perform public.cfm_insert_monitor_record(extra_record);
              end if;
            end loop;
            if jsonb_typeof(item_records -> (records_len - 1)) = 'object' then
              item_record := item_records -> (records_len - 1);
            end if;
          else
            for idx in 0 .. records_len - 1 loop
              extra_record := item_records -> idx;
              if jsonb_typeof(extra_record) = 'object' then
                perform public.cfm_insert_monitor_record(extra_record);
              end if;
            end loop;
          end if;
        end if;
      end if;

      item_result := public.cfm_persist_client_report(
        item_client,
        item_record,
        coalesce(item -> 'ping_rounds', '[]'::jsonb),
        coalesce(item -> 'traffic_samples', '[]'::jsonb),
        item ->> 'traffic_from',
        item ->> 'traffic_to'
      );

      results := results || jsonb_build_array(
        jsonb_build_object(
          'client', item_client,
          'ok', true
        ) || item_result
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

revoke all on function public.cfm_persist_client_reports_batch(jsonb) from public, anon, authenticated;
grant execute on function public.cfm_persist_client_reports_batch(jsonb) to service_role;

notify pgrst, 'reload schema';
