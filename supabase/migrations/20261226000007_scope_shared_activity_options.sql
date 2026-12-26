create function public.app_shared_reference_choices(p_location uuid,p_kinds text[])
returns table (id uuid,title text,kind text,amount_cents integer)
language sql stable set search_path=public,pg_catalog as $$
  select choice.id,choice.title,choice.kind,choice.amount_cents
  from public.app_records choice
  where choice.kind=any(p_kinds) and choice.status='active' and choice.location_id is null
    and (choice.kind not in ('ticket_tier','addon') or exists (
      select 1 from public.app_records activity where activity.kind='activity'
        and activity.id::text=lower(choice.data->>'activity')
        and (activity.location_id is null or activity.location_id=p_location)
    ))
  order by choice.title,choice.id
$$;
revoke all on function public.app_shared_reference_choices(uuid,text[]) from public,anon,authenticated;
grant execute on function public.app_shared_reference_choices(uuid,text[]) to service_role;
