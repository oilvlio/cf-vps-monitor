-- Apply AFTER deploying the updated 1_schema.sql / 2_functions.sql and Worker.
-- Existing installations keep their settings on migration replay. Opt this
-- deployment into the host raw-window plan without shortening Ping retention.
-- No history tables or rows are removed by this script.
begin;

insert into public.settings(key, value) values ('record_preserve_time', '720')
on conflict (key) do update set value = excluded.value;

-- The existing retention validator requires rollups to outlive the largest
-- raw retention plus 2h. Keep at least 31 days; preserve any longer setting.
insert into public.settings(key, value) values ('rollup_preserve_time', '744')
on conflict (key) do update set value = greatest(
  case when settings.value ~ '^[0-9]{1,7}$' then settings.value::integer else 744 end,
  744
)::text;

commit;

select key, value from public.settings
where key in ('record_preserve_time', 'ping_record_preserve_time', 'rollup_preserve_time')
order by key;
