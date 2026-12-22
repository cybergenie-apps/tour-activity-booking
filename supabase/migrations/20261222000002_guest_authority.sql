-- Bind links and delivery jobs to the booking's current ownership generation.
alter table public.app_records add column guest_revision integer not null default 1 check(guest_revision>0);
alter table public.app_portal_links add column customer_id uuid, add column guest_revision integer;
alter table public.app_messages add column customer_id uuid, add column guest_revision integer;

-- Retain existing hashes and messages. Only unchanged records with a known guest
-- can safely retain legacy link authority if the initial intake issued the token in the same transaction. Other unbound links fail closed.
update public.app_portal_links l set customer_id=r.customer_id, guest_revision=r.guest_revision
from public.app_records r join public.app_intake i on i.record_id=r.id
where r.id=l.record_id and r.customer_id is not null and r.version=1
  and r.updated_at=r.created_at and i.created_at=r.created_at and l.created_at=i.created_at;
update public.app_messages set status='suppressed',leased_at=null
where status in ('queued','retry','sending') and coalesce(dedup_key,'') not like 'alert:%';

create function public.app_guest_transfer() returns trigger language plpgsql set search_path=public,pg_catalog as $$
declare
  transferred boolean := old.customer_id is distinct from new.customer_id;
  reconciled boolean := new.data->>'intake_contact_id'=new.customer_id::text and
    (old.data->>'legacy_guest_review'='true' and new.data->>'legacy_guest_review'='false'
      or old.data->'intake_contact_id' is distinct from new.data->'intake_contact_id'
      or old.data->'intake_email' is distinct from new.data->'intake_email'
      or old.data->'intake_phone' is distinct from new.data->'intake_phone');
begin
  if not transferred and not coalesce(reconciled,false) then return new; end if;
  if transferred then
    if old.kind='reservation' and exists(select 1 from public.app_tour_waivers where reservation_id=old.id) then
      raise exception 'SCHEDULE: Signed participant waivers belong to this booking. Create a new booking to transfer the guests.';
    end if;
    if exists(select 1 from public.app_payments where record_id=old.id and status in ('open','issue'))
      or exists(select 1 from public.app_tour_balance_authority where reservation_id=old.id and state='running') then
      raise exception 'PAYMENT: Resolve the current payment before transferring a guest.';
    end if;
    update public.app_tour_balance_authority set state='revoked',provider_customer=null,provider_method=null
      where reservation_id=old.id and state in ('ready','awaiting_deposit');
  end if;
  update public.app_messages set status='suppressed',leased_at=null
    where record_id=old.id and (status in ('queued','retry') or status='sending' and leased_at<clock_timestamp()-interval '10 minutes')
      and coalesce(dedup_key,'') not like 'alert:%';
  if exists(select 1 from public.app_messages where record_id=old.id and
    (status='sending' or status='unconfirmed' and leased_at>clock_timestamp()-interval '10 minutes')) then
    raise exception 'STALE: Wait for the current guest message to finish before transferring.';
  end if;
  new.guest_revision:=old.guest_revision+1;
  new.version:=greatest(new.version,old.version+1);
  new.updated_at:=now();
  if not transferred then return new; end if;
  new.data:=(new.data - array['intake_verified','intake_pay_later']) || jsonb_build_object('customer',new.customer_id);
  -- An operator may reconcile an explicitly verified new contact in the same save.
  -- Otherwise discard the prior guest's request-specific delivery details.
  if new.customer_id is null or new.data->>'intake_contact_id' is distinct from new.customer_id::text
    or new.data->>'intake_contact_id' is not distinct from old.data->>'intake_contact_id' then
    new.data:=new.data - array['intake_contact_id','intake_contact_version','intake_name','intake_email','intake_phone','intake_sms_consent',
      'intake_original_email','intake_original_phone','intake_original_sms_consent','intake_original_contact_verified'];
  end if;
  return new;
end;
$$;
revoke all on function public.app_guest_transfer() from public,anon,authenticated;
create trigger app_guest_transfer before update of customer_id on public.app_records
for each row execute function public.app_guest_transfer();

create function public.app_save_guest_message(p_record uuid,p_revision integer,p_text text,p_row jsonb default null)
returns void language plpgsql set search_path=public,pg_catalog as $$
declare item public.app_records;
begin
  select * into item from public.app_records where id=p_record for update;
  if item.id is null or item.guest_revision<>p_revision
    or item.status in ('cancelled','refunded','closed','completed','expired') then
    raise exception 'STALE: This booking changed. Ask the operator for a current link.';
  end if;
  if item.kind='reservation' and p_row is not null
    and p_row->>'kind'='change_request' and (p_row->>'parent_id')::uuid=item.id
    and (p_row->>'customer_id')::uuid is not distinct from item.customer_id then
    perform public.app_save_record(null,p_row,'{}',1,null,jsonb_build_object('origin','guest'));
  elsif item.kind='enquiry' and p_row is null then
    insert into public.app_events(record_id,type,detail)
      values(item.id,'guest_message',jsonb_build_object('message',p_text));
  else
    raise exception 'STALE: This message is unavailable.';
  end if;
end;
$$;
revoke all on function public.app_save_guest_message(uuid,integer,text,jsonb) from public,anon,authenticated;
grant execute on function public.app_save_guest_message(uuid,integer,text,jsonb) to service_role;

create function public.app_revoke_guest_balance(p_record uuid,p_revision integer)
returns boolean language plpgsql set search_path=public,pg_catalog as $$
declare item public.app_records;
begin
  select * into item from public.app_records where id=p_record for update;
  if item.id is null or item.guest_revision<>p_revision then
    raise exception 'STALE: This booking changed. Ask the operator for a current link.';
  end if;
  update public.app_tour_balance_authority set state='revoked',provider_customer=null,provider_method=null
    where reservation_id=p_record and state in ('awaiting_deposit','ready');
  if not found then return false; end if;
  update public.app_records set version=version+1,updated_at=now() where id=p_record;
  return true;
end;
$$;
revoke all on function public.app_revoke_guest_balance(uuid,integer) from public,anon,authenticated;
grant execute on function public.app_revoke_guest_balance(uuid,integer) to service_role;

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
  insert into public.app_portal_links(token_hash,record_id,expires_at,customer_id,guest_revision)
    values (p_token_hash,saved.id,p_token_expires,saved.customer_id,saved.guest_revision);
  insert into public.app_intake(id,bucket,record_id) values (p_key,p_bucket,saved.id);
  return saved;
end
$$;
