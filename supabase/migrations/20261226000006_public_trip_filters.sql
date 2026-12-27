create function public.app_public_trip_destinations() returns text[]
language sql stable set search_path=public,pg_catalog as $$
  select coalesce(array_agg(distinct data->>'destination' order by data->>'destination'),'{}')
  from public.app_records
  where kind='activity' and status='active' and data->>'public'='true'
    and nullif(btrim(data->>'destination'),'') is not null
$$;
revoke all on function public.app_public_trip_destinations() from public,anon,authenticated;
grant execute on function public.app_public_trip_destinations() to service_role;
