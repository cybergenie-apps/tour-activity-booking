alter table public.app_intake add column requester_hash text;
-- Count recent submissions without scanning an installation's full intake history.
create index app_intake_recent on public.app_intake(created_at,record_id);
create index app_intake_requester on public.app_intake(requester_hash,created_at) where requester_hash is not null;

create or replace function public.app_create_intake(p_key uuid,p_bucket text,p_contact jsonb,p_row jsonb,
  p_resources uuid[],p_quantity integer,p_credit uuid,p_token_hash text,p_token_expires timestamptz)
returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  found_record public.app_records;
  contact public.app_records;
  saved public.app_records;
  linked_account boolean;
  departure uuid := (p_row->>'parent_id')::uuid;
  requester text := p_row->>'requester_hash';
  recent_requests integer;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_bucket,42));
  select r.* into found_record from public.app_records r join public.app_intake i on r.id = i.record_id
    where i.id = p_key and i.bucket = p_bucket;
  if found_record.id is not null then return found_record; end if;
  if requester is not null then perform pg_advisory_xact_lock(hashtextextended(requester,44)); end if;
  if (select count(*) from public.app_intake where (bucket=p_bucket or requester_hash=requester)
    and created_at>now()-interval '15 minutes') >= 12 then
    raise exception 'RATE_LIMIT: Too many recent requests. Please try again in a few minutes.';
  end if;
  if p_contact->>'verified_profile_id' is not null then
    select record.* into contact
      from public.app_profiles profile join public.app_records record on record.id=profile.customer_id
      where profile.id=(p_contact->>'verified_profile_id')::uuid and profile.role='customer' and profile.active
        and (profile.location_id is null or profile.location_id=(p_row->>'location_id')::uuid)
        and record.kind='customer' and lower(record.data->>'email')=lower(p_contact->>'email');
  end if;
  linked_account := contact.id is not null;
  if p_row->>'kind'='reservation' and (p_row->>'status'='waitlisted' or p_row->>'status'='confirmed' and not linked_account) then
    perform 1 from public.app_records slot join public.app_records activity on activity.id=(slot.data->>'activity')::uuid
      where slot.id=departure and slot.kind='departure' and slot.status='open' and slot.starts_at>clock_timestamp()
        and slot.data->>'public'='true' and activity.kind='activity' and activity.status='active'
        and (p_row->>'status'<>'waitlisted' or activity.data->>'auto_waitlist'='true')
      for share of slot,activity;
    if not found then raise exception 'SCHEDULE: This departure is no longer taking requests.'; end if;
  end if;
  if p_row->>'kind'='reservation' and not linked_account then
    if p_row->>'status'='confirmed' then
      if coalesce((select available from public.app_departure_availability(array[departure])),0)<p_quantity then
        raise exception 'CAPACITY: There are not enough places on this departure.';
      end if;
      p_row := p_row || jsonb_build_object('status','requested','hold_until',null);
      p_resources := '{}';
    end if;
    if p_row->>'status' in ('pending','requested','waitlisted') then
      select count(*) into recent_requests
        from public.app_intake i join public.app_records r on r.id=i.record_id
        where (i.bucket=p_bucket or i.requester_hash=requester) and i.created_at>now()-interval '15 minutes'
          and r.parent_id=departure and (r.status in ('requested','waitlisted') or r.status='pending' and r.hold_until>now())
          and r.data->>'intake_contact_account' is distinct from 'true'
          and r.data->>'intake_contact_state' is distinct from 'confirmed';
      if recent_requests>=4 then
        raise exception 'RATE_LIMIT: Too many recent requests for this departure. Please use your existing booking link or try again shortly.';
      end if;
    end if;
    if p_row->>'status' in ('requested','waitlisted') then
      perform pg_advisory_xact_lock(hashtextextended(departure::text,43));
      select count(*) into recent_requests
        from public.app_intake i join public.app_records r on r.id=i.record_id
        where i.created_at>now()-interval '15 minutes' and r.parent_id=departure
          and r.status in ('requested','waitlisted')
          and r.data->>'intake_contact_account' is distinct from 'true'
          and r.data->>'intake_contact_state' is distinct from 'confirmed';
      if recent_requests>=24 then
        raise exception 'RATE_LIMIT: This departure has many requests awaiting review. Please try again shortly.';
      end if;
    end if;
  end if;
  if contact.id is null and p_contact->>'name' is not null then
    insert into public.app_records(kind,title,status,location_id,data) values
      ('customer',p_contact->>'name','active',(p_row->>'location_id')::uuid,p_contact - 'name' - 'verified_profile_id') returning * into contact;
  end if;
  if contact.id is not null then
    p_row := p_row || jsonb_build_object('customer_id',contact.id,
      'data',coalesce(p_row->'data','{}') || jsonb_build_object('customer',contact.id,
        'intake_contact_state','submitted','intake_contact_name',p_contact->>'name',
        'intake_contact_email',p_contact->>'email','intake_contact_phone',p_contact->>'phone',
        'intake_contact_account',linked_account,
        'intake_contact_sms',coalesce(p_contact->'sms_consent','false'::jsonb)));
  end if;
  begin
    saved := public.app_save_record(null,p_row,p_resources,p_quantity,p_credit,
      jsonb_build_object('origin','public'));
  exception when raise_exception then
    -- The shared save RPC also uses CAPACITY for coupon redemption limits.
    if sqlerrm = 'CAPACITY: This coupon has reached its booking limit.' then
      raise exception 'COUPON_LIMIT: This coupon has reached its booking limit.';
    end if;
    raise;
  end;
  insert into public.app_portal_links(token_hash,record_id,expires_at)
    values (p_token_hash,saved.id,p_token_expires);
  insert into public.app_intake(id,bucket,record_id,requester_hash) values (p_key,p_bucket,saved.id,requester);
  return saved;
end
$$;

-- The save RPC holds the departure resource lock before it updates a reservation.
create function public.app_guard_requested_confirmation() returns trigger
language plpgsql set search_path=public,pg_catalog as $$
begin
  if not exists (select 1 from public.app_records departure where departure.id=new.parent_id
    and departure.kind='departure' and departure.status='open' and departure.starts_at>clock_timestamp()
    and departure.starts_at=new.starts_at and departure.ends_at=new.ends_at
    and departure.location_id is not distinct from new.location_id) then
    raise exception 'SCHEDULE: The departure changed. Refresh before confirming the request.';
  end if;
  return new;
end
$$;
revoke all on function public.app_guard_requested_confirmation() from public,anon,authenticated;
create trigger guard_requested_confirmation before update on public.app_records
for each row when (old.kind='reservation' and old.status='requested' and new.status='confirmed')
execute function public.app_guard_requested_confirmation();
