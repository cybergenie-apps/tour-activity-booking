create function public.app_departure_availability(p_departures uuid[])
returns table (id uuid, available integer)
language sql stable set search_path = public, pg_catalog as $$
  select departure.id,
    greatest(0, min(case when resource.id is null or resource.status in ('archived','cancelled','inactive','closed')
      then 0 else coalesce((resource.data->>'capacity')::integer, 1) - peak.used end))::integer
  from public.app_records departure
  join public.app_records activity
    on activity.id = (departure.data->>'activity')::uuid and activity.kind = 'activity' and activity.status = 'active'
  cross join lateral (
    select departure.id as resource_id
    union
    select value::uuid from jsonb_array_elements_text(coalesce(departure.data->'resources', '[]'::jsonb))
  ) required
  left join public.app_records resource on resource.id = required.resource_id
  cross join lateral (
    with occupied as (
      select greatest(allocation.starts_at, departure.starts_at) as point, allocation.ends_at, allocation.quantity
      from public.app_allocations allocation
      where allocation.resource_id = required.resource_id and allocation.starts_at < departure.ends_at
        and allocation.ends_at > departure.starts_at
        and (allocation.expires_at is null or allocation.expires_at > now())
    ), points as (
      select departure.starts_at as at union select occupied.point from occupied
    )
    select max((select coalesce(sum(quantity), 0) from occupied
      where occupied.point <= points.at and occupied.ends_at > points.at)) as used
    from points
  ) peak
  where departure.id = any(p_departures) and departure.kind = 'departure' and departure.status = 'open'
    and departure.data->>'public' = 'true' and departure.starts_at > now()
  group by departure.id
$$;
revoke all on function public.app_departure_availability(uuid[]) from public, anon, authenticated;
grant execute on function public.app_departure_availability(uuid[]) to service_role;
