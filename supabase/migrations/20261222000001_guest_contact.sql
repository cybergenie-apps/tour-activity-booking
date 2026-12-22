-- Older public records may have shared a contact matched solely by a supplied email.
-- Preserve them, but require a per-record operator identity decision for linked account/delivery authority.
update public.app_records r set data=r.data||jsonb_build_object('legacy_guest_review',true)
where exists(select 1 from public.app_intake i where i.record_id=r.id)
  and not (r.data ? 'intake_contact_id');

update public.app_records child set data=child.data||jsonb_build_object('legacy_guest_review',true)
from public.app_records parent where child.kind='change_request' and child.parent_id=parent.id
  and parent.kind='reservation' and parent.data->>'legacy_guest_review'='true';

-- Public requests retain their own delivery details. Only an explicit trusted link reuses a guest.
create or replace function public.app_create_intake(p_key uuid,p_bucket text,p_contact jsonb,p_row jsonb,
  p_resources uuid[],p_quantity integer,p_credit uuid,p_token_hash text,p_token_expires timestamptz)
returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  found_record public.app_records;
  contact public.app_records;
  saved public.app_records;
begin
  perform pg_advisory_xact_lock(hashtextextended(p_bucket,42));
  select r.* into found_record from public.app_records r join public.app_intake i on r.id = i.record_id
    where i.id = p_key and i.bucket = p_bucket;
  if found_record.id is not null then return found_record; end if;
  if (select count(*) from public.app_intake where bucket = p_bucket and created_at > now() - interval '15 min') >= 12 then
    raise exception 'RATE_LIMIT: Too many recent requests. Please try again in a few minutes.';
  end if;
  if nullif(p_row->>'customer_id','') is not null then
    select * into contact from public.app_records where id=(p_row->>'customer_id')::uuid
      and kind='customer' and status='active' and lower(data->>'email')=lower(p_contact->>'email') for share;
    if contact.id is null then raise exception 'ACCESS: The linked guest is unavailable.'; end if;
  elsif p_contact->>'name' is not null then
    insert into public.app_records(kind,title,status,location_id,data) values
      ('customer',p_contact->>'name','active',nullif(p_row->>'location_id','')::uuid,
        (p_contact - 'name') || jsonb_build_object('contact_verified',false)) returning * into contact;
  end if;
  if contact.id is not null then
    p_row := p_row || jsonb_build_object('customer_id',contact.id,
      'data',coalesce(p_row->'data','{}') || jsonb_build_object(
        'customer',contact.id,'intake_contact_id',contact.id,'intake_contact_version',contact.version,
        'intake_name',p_contact->>'name','intake_email',p_contact->>'email','intake_phone',p_contact->>'phone',
        'intake_original_email',coalesce(contact.data->>'email',''),'intake_original_phone',coalesce(contact.data->>'phone',''),
        'intake_original_contact_verified',coalesce((contact.data->>'contact_verified')::boolean,false),
        'intake_original_sms_consent',coalesce((contact.data->>'sms_consent')::boolean,false),
        'intake_sms_consent',coalesce((p_contact->>'sms_consent')::boolean,false)));
  end if;
  saved := public.app_save_record(null,p_row,p_resources,p_quantity,p_credit,
    jsonb_build_object('origin','public'));
  insert into public.app_portal_links(token_hash,record_id,expires_at)
    values (p_token_hash,saved.id,p_token_expires);
  insert into public.app_intake(id,bucket,record_id) values (p_key,p_bucket,saved.id);
  return saved;
end
$$;
