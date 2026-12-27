-- Earlier intake associated guests by email alone. Review those links before reusing the contact.
update public.app_records record set
  data=record.data || jsonb_build_object('intake_contact_state','review'),
  version=record.version+1,updated_at=now()
from public.app_intake intake
where intake.record_id=record.id and record.customer_id is not null
  and record.kind in ('reservation','enquiry') and not record.data ? 'intake_contact_state';

update public.app_records request set
  data=request.data || jsonb_build_object('intake_contact_state','review'),
  version=request.version+1,updated_at=now()
from public.app_records booking
where request.parent_id=booking.id and request.kind='change_request'
  and booking.data->>'intake_contact_state'='review'
  and request.data->>'intake_contact_state' is distinct from 'review';

create function public.app_review_booking_change_requests() returns trigger
language plpgsql set search_path = public, pg_catalog as $$
begin
  update public.app_records request set
    data=request.data || jsonb_build_object('intake_contact_state','review'),
    version=request.version+1,updated_at=now()
  where request.parent_id=new.id and request.kind='change_request';
  return new;
end
$$;
revoke all on function public.app_review_booking_change_requests() from public, anon, authenticated;
create trigger review_booking_change_requests after update of data,customer_id on public.app_records
for each row when (new.kind='reservation' and (new.customer_id is distinct from old.customer_id or
  new.data->>'intake_contact_state'='review' and old.data->>'intake_contact_state' is distinct from 'review'))
execute function public.app_review_booking_change_requests();

create function public.app_inherit_booking_contact() returns trigger
language plpgsql set search_path = public, pg_catalog as $$
declare booking public.app_records;
begin
  if tg_op='INSERT' then
    -- The record-save RPC takes this insert path before updating an existing row.
    if exists(select 1 from public.app_records where id=new.id) then return new; end if;
  elsif old.parent_id is not distinct from new.parent_id then
    return new;
  end if;
  select * into booking from public.app_records where id=new.parent_id and kind='reservation' for share;
  if (tg_op='UPDATE' and new.data ? 'intake_contact_state') or booking.data ? 'intake_contact_state' then
    if tg_op='UPDATE' or booking.customer_id is distinct from new.customer_id then
      new.data := new.data || jsonb_build_object('intake_contact_state','review','intake_contact_sms',false);
    else
      new.data := new.data || (select jsonb_object_agg(key,value) from jsonb_each(booking.data)
        where key in ('intake_contact_state','intake_contact_name','intake_contact_email','intake_contact_phone',
          'intake_contact_sms','intake_contact_account'));
    end if;
  end if;
  return new;
end
$$;
revoke all on function public.app_inherit_booking_contact() from public, anon, authenticated;
create trigger inherit_booking_contact before insert or update of parent_id on public.app_records
for each row when (new.kind='change_request' and new.parent_id is not null)
execute function public.app_inherit_booking_contact();

create or replace function public.app_create_intake(p_key uuid,p_bucket text,p_contact jsonb,p_row jsonb,
  p_resources uuid[],p_quantity integer,p_credit uuid,p_token_hash text,p_token_expires timestamptz)
returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  found_record public.app_records;
  contact public.app_records;
  saved public.app_records;
  linked_account boolean;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_bucket,42));
  select r.* into found_record from public.app_records r join public.app_intake i on r.id = i.record_id
    where i.id = p_key and i.bucket = p_bucket;
  if found_record.id is not null then return found_record; end if;
  if (select count(*) from public.app_intake where bucket = p_bucket and created_at > now() - interval '15 min') >= 12 then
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
  saved := public.app_save_record(null,p_row,p_resources,p_quantity,p_credit,
    jsonb_build_object('origin','public'));
  insert into public.app_portal_links(token_hash,record_id,expires_at)
    values (p_token_hash,saved.id,p_token_expires);
  insert into public.app_intake(id,bucket,record_id) values (p_key,p_bucket,saved.id);
  return saved;
end
$$;
