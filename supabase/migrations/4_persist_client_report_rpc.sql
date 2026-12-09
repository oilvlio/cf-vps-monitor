-- 合并单周期内的主机指标落库、Ping 快照写入与流量样本累加为单次 RPC，减少 Supabase HTTP 网关请求数。
set local search_path = public;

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

revoke all on function public.cfm_persist_client_report(text, jsonb, jsonb, jsonb, text, text) from public, anon, authenticated;
grant execute on function public.cfm_persist_client_report(text, jsonb, jsonb, jsonb, text, text) to service_role;

notify pgrst, 'reload schema';
