-- The save RPC locks the departure before inserting the reservation's allocations.
create function public.app_guard_departure_allocation_time() returns trigger
language plpgsql set search_path=public,pg_catalog as $$
begin
  if exists (select 1 from public.app_records booking join public.app_records departure on departure.id=booking.parent_id
    where booking.id=new.record_id and booking.kind='reservation' and departure.kind='departure' and departure.id=new.resource_id
      and (departure.starts_at is distinct from new.starts_at or departure.ends_at is distinct from new.ends_at)) then
    raise exception 'SCHEDULE: The departure time changed. Refresh before booking.';
  end if;
  return new;
end
$$;
revoke all on function public.app_guard_departure_allocation_time() from public,anon,authenticated;
create trigger guard_departure_allocation_time before insert on public.app_allocations
for each row execute function public.app_guard_departure_allocation_time();
