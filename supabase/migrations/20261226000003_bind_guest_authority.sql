alter table public.app_records add column guest_authority integer not null default 1;
alter table public.app_portal_links add column guest_authority integer not null default 0;
alter table public.app_messages add column guest_authority integer not null default 0;
alter table public.app_messages add column submission_started_at timestamptz;
alter table public.app_payments add column checkout_started_at timestamptz;
alter table public.app_payments add column checkout_attempts integer not null default 0;
alter table public.app_portal_links alter column guest_authority set default 1;
alter table public.app_messages alter column guest_authority set default 1;

-- Older saves had no owner history. An untouched record can keep its issued link.
-- For public requests held for contact review, keep only the original submission link.
update public.app_portal_links link set guest_authority=record.guest_authority
from public.app_records record
where link.record_id=record.id and record.customer_id is not null
  and not exists (select 1 from public.app_events event where event.record_id=record.id and event.type in ('updated','status_changed'))
  and (record.data->>'intake_contact_state' is distinct from 'review' or exists (
    select 1 from public.app_intake intake where intake.record_id=record.id and intake.created_at=link.created_at));

update public.app_messages message set guest_authority=record.guest_authority
from public.app_records record join public.app_records contact on contact.id=record.customer_id
where message.record_id=record.id and record.data->>'intake_contact_state' is distinct from 'review'
  and not exists (select 1 from public.app_events event where event.record_id=record.id and event.type in ('updated','status_changed'))
  and message.recipient=case message.channel when 'email' then contact.data->>'email' else contact.data->>'phone' end;

update public.app_messages set status='suppressed',last_error='Guest contact needs verification',leased_at=null,
  dedup_key=case when attempts=0 or channel='sms' and status='retry' and provider_id is null
    and last_error='Twilio rate limited the message.' then null else dedup_key end
where guest_authority=0 and status in ('queued','retry');

-- A legacy open checkout may already have reached Stripe without a saved session ID.
update public.app_payments set checkout_started_at=created_at,checkout_attempts=1
where tender='stripe' and status='open' and not automatic_balance;

update public.app_tour_balance_authority authority set state='revoked',provider_customer=null,provider_method=null
from public.app_records record
where record.id=authority.reservation_id and authority.state in ('awaiting_deposit','ready')
  and (record.customer_id is null or record.data->>'intake_contact_state'='review' or exists (
    select 1 from public.app_events event where event.record_id=record.id and event.type in ('updated','status_changed')));

alter table public.app_tour_waivers rename to app_tour_waiver_signatures;
alter table public.app_tour_waiver_signatures add column guest_authority integer not null default 1;
alter table public.app_tour_waiver_signatures drop constraint app_tour_waivers_pkey,
  add primary key(reservation_id,position,guest_authority);

-- Keep unattributed guest text in the private history before prompting for a new contact confirmation.
with ambiguous as materialized (
  select record.id,record.data from public.app_records record where record.kind in ('reservation','enquiry')
    and (record.customer_id is null or exists (select 1 from public.app_events event
      where event.record_id=record.id and event.type in ('updated','status_changed')))
), archive as (
  insert into public.app_events(record_id,type,detail)
  select id,'guest_text_archived',jsonb_strip_nulls(jsonb_build_object('guest_notes',data->'guest_notes','question',data->'question'))
  from ambiguous where data ? 'guest_notes' or data ? 'question'
)
update public.app_records record set
  data=(case when record.status in ('checked_in','completed') then record.data else record.data - 'participants_signed_count' end)
    || case when record.kind='reservation' then jsonb_build_object('guest_notes','') else jsonb_build_object('question','') end
    || jsonb_build_object('guest_content_authority',0,'intake_contact_state',coalesce(record.data->>'intake_contact_state','review')),
  version=record.version+1,updated_at=now()
from ambiguous where record.id=ambiguous.id;

update public.app_tour_waiver_signatures signature set guest_authority=0
from public.app_records record
where record.id=signature.reservation_id and record.data->>'guest_content_authority'='0';

create function public.app_stamp_waiver_authority() returns trigger
language plpgsql set search_path=public,pg_catalog as $$
begin
  select guest_authority into new.guest_authority from public.app_records where id=new.reservation_id;
  return new;
end
$$;
revoke all on function public.app_stamp_waiver_authority() from public,anon,authenticated;
create trigger stamp_waiver_authority before insert on public.app_tour_waiver_signatures
for each row execute function public.app_stamp_waiver_authority();

-- Keep active waiver reads and signing on the current guest while retaining earlier signatures.
create view public.app_tour_waivers with (security_invoker=true) as
select reservation_id,position,participant,signer,revision,digest,signed_at,guest_authority
from public.app_tour_waiver_signatures signature where exists (
  select 1 from public.app_records record where record.id=signature.reservation_id
    and record.guest_authority=signature.guest_authority);
revoke all on public.app_tour_waivers from public,anon,authenticated;
grant select,insert on public.app_tour_waivers to service_role;

create function public.app_update_guest_authority() returns trigger
language plpgsql set search_path=public,pg_catalog as $$
begin
  if new.customer_id is distinct from old.customer_id or
    new.data->>'intake_contact_state'='review' and old.data->>'intake_contact_state' is distinct from 'review' or
    old.data->>'intake_contact_state'='review' and new.data->>'intake_contact_state'='confirmed' then
    if old.kind='reservation' then
      if (old.status in ('checked_in','completed') or new.status in ('checked_in','completed'))
        and (old.data->>'waiver_required'='true' or new.data->>'waiver_required'='true')
        and (new.customer_id is distinct from old.customer_id or old.status not in ('checked_in','completed')) then
        raise exception 'SCHEDULE: Transfer bookings with a required waiver before check-in.';
      end if;
      if exists(select 1 from public.app_payments where record_id=old.id and tender='stripe' and (
        status='issue' or status='open' and (checkout_started_at is not null or provider_checkout is not null or provider_intent is not null)))
        or exists(select 1 from public.app_tour_balance_authority where reservation_id=old.id and state='running') then
        raise exception 'PAYMENT: Resolve the payment in progress before changing the guest.';
      end if;
      update public.app_payments set status='void' where record_id=old.id and tender='stripe' and status='open';
      update public.app_tour_balance_authority set state='revoked',provider_customer=null,provider_method=null
        where reservation_id=old.id and state in ('ready','awaiting_deposit');
      if old.status not in ('checked_in','completed') then new.data := new.data - 'participants_signed_count'; end if;
    end if;
    update public.app_messages set status='suppressed',last_error='Guest contact changed',leased_at=null
      where record_id=old.id and (status in ('queued','retry') or status='sending' and submission_started_at is null);
    if coalesce((old.data->>'guest_content_authority')::integer,1)=old.guest_authority
      and (old.data ? 'guest_notes' or old.data ? 'question') then
      insert into public.app_events(record_id,type,detail) values(old.id,'guest_text_archived',
        jsonb_strip_nulls(jsonb_build_object('guest_notes',old.data->'guest_notes','question',old.data->'question')));
    end if;
    if new.kind='reservation' then new.data := new.data || jsonb_build_object('guest_notes',''); end if;
    if new.kind='enquiry' then new.data := new.data || jsonb_build_object('question',''); end if;
    new.guest_authority := old.guest_authority+1;
    new.version := greatest(new.version,old.version+1);
    new.updated_at := now();
  elsif (new.kind='reservation' and btrim(new.data->>'guest_notes',E' \t\n\r') is distinct from btrim(old.data->>'guest_notes',E' \t\n\r')) or
    (new.kind='enquiry' and btrim(new.data->>'question',E' \t\n\r') is distinct from btrim(old.data->>'question',E' \t\n\r')) then
    new.data := new.data || jsonb_build_object('guest_content_authority',new.guest_authority);
  end if;
  return new;
end
$$;
revoke all on function public.app_update_guest_authority() from public,anon,authenticated;
create trigger update_guest_authority before update of customer_id,data on public.app_records
for each row execute function public.app_update_guest_authority();

create function public.app_begin_checkout_submission(p_record uuid,p_payment uuid,p_authority integer,p_version integer)
returns integer language plpgsql set search_path=public,pg_catalog as $$
declare attempt integer; hold_deadline timestamptz; first_submission timestamptz;
begin
  select hold_until into hold_deadline from public.app_records
    where id=p_record and guest_authority=p_authority and version=p_version for update;
  if not found then return null; end if;
  select checkout_started_at into first_submission from public.app_payments
    where id=p_payment and record_id=p_record and status='open' and tender='stripe' and not automatic_balance for update;
  if not found or hold_deadline<=clock_timestamp() or first_submission<=clock_timestamp()-interval '23 hours' then
    return null;
  end if;
  update public.app_payments set checkout_started_at=coalesce(checkout_started_at,now()),checkout_attempts=checkout_attempts+1
    where id=p_payment returning checkout_attempts into attempt;
  return attempt;
end
$$;

create function public.app_void_first_rejected_checkout(p_record uuid,p_payment uuid) returns void
language plpgsql set search_path=public,pg_catalog as $$
begin
  perform id from public.app_records where id=p_record for update;
  update public.app_payments set status='void' where id=p_payment and record_id=p_record and tender='stripe'
    and status='open' and checkout_attempts=1 and provider_checkout is null and provider_intent is null;
  if found then
    update public.app_tour_balance_authority set state='revoked' where deposit_id=p_payment and state='awaiting_deposit';
  end if;
end
$$;

create or replace function public.app_claim_messages(p_limit integer default 20) returns setof public.app_messages
language sql set search_path=public,pg_catalog as $$
  update public.app_messages set status='sending',leased_at=now(),attempts=attempts+1,submission_started_at=null
    where id in (select id from public.app_messages where attempts<5 and due_at<=now() and
      (status in ('queued','retry') or status='sending' and leased_at<now()-interval '10 minutes')
      order by due_at limit least(greatest(p_limit,1),40) for update skip locked)
    returning *
$$;

create function public.app_begin_message_delivery(p_message uuid,p_attempt integer,p_unconfirmed_note text default null)
returns boolean language plpgsql set search_path=public,pg_catalog as $$
declare authority integer;
begin
  select record.guest_authority into authority from public.app_records record
    join public.app_messages message on message.record_id=record.id where message.id=p_message for share of record;
  update public.app_messages set submission_started_at=now(),
    status=case when p_unconfirmed_note is null then 'sending' else 'unconfirmed' end,
    leased_at=case when p_unconfirmed_note is null then leased_at else null end,last_error=p_unconfirmed_note
  where id=p_message and status='sending' and attempts=p_attempt and guest_authority=authority and submission_started_at is null;
  return found;
end
$$;

create function public.app_add_guest_message(p_record uuid,p_authority integer,p_text text,p_request jsonb)
returns void language plpgsql set search_path=public,pg_catalog as $$
begin
  perform id from public.app_records where id=p_record and guest_authority=p_authority for share;
  if not found then raise exception 'NOT_FOUND: This link is missing or expired.'; end if;
  if p_request is null then
    insert into public.app_events(record_id,type,detail) values(p_record,'guest_message',jsonb_build_object('message',p_text));
  else
    perform public.app_save_record(null,p_request,'{}',1,null,jsonb_build_object('origin','guest'));
  end if;
end
$$;

create function public.app_revoke_guest_balance(p_record uuid,p_authority integer)
returns void language plpgsql set search_path=public,pg_catalog as $$
begin
  perform id from public.app_records where id=p_record and guest_authority=p_authority for update;
  if not found then raise exception 'NOT_FOUND: This link is missing or expired.'; end if;
  update public.app_tour_balance_authority set state='revoked',provider_customer=null,provider_method=null
    where reservation_id=p_record and state in ('awaiting_deposit','ready');
  if not found then raise exception 'PAYMENT: This automatic charge is unavailable or already processing.'; end if;
end
$$;

revoke all on function public.app_begin_message_delivery(uuid,integer,text),public.app_begin_checkout_submission(uuid,uuid,integer,integer),
  public.app_void_first_rejected_checkout(uuid,uuid),
  public.app_add_guest_message(uuid,integer,text,jsonb),
  public.app_revoke_guest_balance(uuid,integer) from public,anon,authenticated;
grant execute on function public.app_begin_message_delivery(uuid,integer,text),public.app_begin_checkout_submission(uuid,uuid,integer,integer),
  public.app_void_first_rejected_checkout(uuid,uuid),
  public.app_add_guest_message(uuid,integer,text,jsonb),
  public.app_revoke_guest_balance(uuid,integer) to service_role;

-- The active view verifies new check-ins. An earlier attendance stays recorded.
create or replace function public.app_save_record(p_actor uuid, p_row jsonb, p_resources uuid[] default '{}',
  p_quantity integer default 1, p_credit uuid default null, p_event jsonb default '{}')
returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  saved public.app_records;
  previous public.app_records;
  rid uuid := (p_row->>'id')::uuid;
  res public.app_records;
  pass public.app_records;
  begin_at timestamptz := (p_row->>'starts_at')::timestamptz;
  finish_at timestamptz := (p_row->>'ends_at')::timestamptz;
  hold timestamptz := (p_row->>'hold_until')::timestamptz;
  cap integer;
  pass_cycle integer;
begin
  select * into previous from public.app_records where id = rid for update;
  if p_row->>'kind'='reservation' and p_row->>'status'='checked_in'
    and previous.status is distinct from 'checked_in' and p_row->'data'->>'waiver_required'='true'
    and (select count(*) from public.app_tour_waivers where reservation_id=rid) < (p_row->'data'->>'quantity')::integer then
    raise exception 'SCHEDULE: Each participant must sign before check-in.';
  end if;
  if previous.id is not null then
    if previous.kind='reservation' and (exists (select 1 from public.app_tour_waivers where reservation_id=rid)
      or previous.status in ('checked_in','completed') and coalesce((previous.data->>'participants_signed_count')::integer,0)>0)
      and (previous.data->'quantity' is distinct from p_row->'data'->'quantity'
        or previous.data->'waiver_text' is distinct from p_row->'data'->'waiver_text'
        or previous.data->'waiver_required' is distinct from p_row->'data'->'waiver_required') then
      raise exception 'SCHEDULE: Terms and party size are fixed after a participant signs.';
    end if;
    if p_event->>'origin'='guest_move' and (previous.status<>'confirmed' or exists (
      select 1 from public.app_payments where record_id=previous.id and status in ('open','issue')
    )) then
      raise exception 'PAYMENT: Complete the pending payment before moving this booking.';
    end if;
    if previous.kind <> p_row->>'kind' or previous.version <> coalesce((p_row->>'version')::integer,0) then
      raise exception 'STALE: This record changed. Refresh it before saving.';
    end if;
    if previous.hold_until is not null and previous.hold_until <= now()
      and cardinality(p_resources) > 0 and p_row->>'status' in ('confirmed','reserved','checked_in') then
      raise exception 'HOLD_EXPIRED: The hold expired. Create a new hold before confirming.';
    end if;
  elsif coalesce((p_row->>'version')::integer,0) <> 0 then
    raise exception 'STALE: This record is no longer available.';
  end if;

  -- Lock the old and new resources in consistent order. Include released resources so a
  -- concurrent booking observes the end of a cancellation after acquiring the lock.
  perform id from public.app_records
    where id = any(p_resources) or id in (select resource_id from public.app_allocations where record_id = rid)
    order by id for update;
  if cardinality(p_resources) > 0 and
     (p_quantity < 1 or begin_at is null or finish_at is null or finish_at <= begin_at) then
    raise exception 'SCHEDULE: Enter a valid time range and quantity.';
  end if;
  for res in select * from public.app_records where id = any(p_resources) loop
    cap := coalesce((res.data->>'capacity')::integer,1);
    if res.id = rid or res.status in ('archived','cancelled','inactive') or
      (res.status = 'closed' and not exists (
        select 1 from public.app_allocations where record_id = rid and resource_id = res.id
          and starts_at = begin_at and ends_at = finish_at and quantity >= p_quantity
      )) then
      raise exception 'SCHEDULE: % is unavailable.', res.title;
    end if;
    if p_quantity > cap or exists (
      with occupied as (
        select greatest(a.starts_at,begin_at) as point, a.ends_at, a.quantity
        from public.app_allocations a
        where a.resource_id = res.id and a.record_id <> rid
          and a.starts_at < finish_at and a.ends_at > begin_at
          and (a.expires_at is null or a.expires_at > now())
      ), points as (
        select begin_at as point union select occupied.point from occupied
      )
      select 1 from points
      where p_quantity + (select coalesce(sum(quantity),0) from occupied
        where occupied.point <= points.point and occupied.ends_at > points.point) > cap
    ) then
      raise exception 'CAPACITY: % has no room for this time and quantity.', res.title;
    end if;
  end loop;
  if (select count(*) from public.app_records where id = any(p_resources)) <> cardinality(p_resources) then
    raise exception 'SCHEDULE: A selected resource could not be found.';
  end if;

  perform id from public.app_records where id = p_credit or id in (
    select pass_id from public.app_credit_uses where enrollment_id = rid
  ) order by id for update;
  if p_credit is not null then
    select * into pass from public.app_records where id = p_credit;
    if pass.kind is distinct from 'pass' or pass.status <> 'active'
      or pass.customer_id is distinct from (p_row->>'customer_id')::uuid or pass.customer_id is null
      or (pass.data->>'expires_on')::date < current_date then
      raise exception 'CREDIT: Select an active pass for this customer.';
    end if;
    select cycle into pass_cycle from public.app_credit_uses where enrollment_id = rid and pass_id = p_credit;
    pass_cycle := coalesce(pass_cycle,(pass.data->>'credit_cycle')::integer,0);
    if not coalesce((pass.data->>'unlimited')::boolean,false) and
      (select count(*) from public.app_credit_uses where pass_id = p_credit and cycle = pass_cycle and enrollment_id <> rid)
        >= coalesce((pass.data->>'credits')::integer,0) then
      raise exception 'CREDIT: This pass has no credits left.';
    end if;
  end if;
  if previous.kind = 'pass' and not coalesce((p_row->'data'->>'unlimited')::boolean,false)
    and (select count(*) from public.app_credit_uses where pass_id = rid and cycle = coalesce((previous.data->>'credit_cycle')::integer,0)) >
      coalesce((p_row->'data'->>'credits')::integer,0) then
    raise exception 'CREDIT: The pass has already used more credits than this new balance allows.';
  end if;
  if previous.id is not null and p_row->'data' ? 'capacity' and exists (
    with active as (
      select a.starts_at, a.ends_at, a.quantity from public.app_allocations a
      where a.resource_id = rid and a.ends_at > now() and (a.expires_at is null or a.expires_at > now())
    )
    select 1 from active origin where (select coalesce(sum(quantity),0) from active
      where starts_at <= greatest(origin.starts_at,now()) and ends_at > greatest(origin.starts_at,now())) >
      (p_row->'data'->>'capacity')::integer
  ) then
    raise exception 'CAPACITY: The new capacity is below existing reservations.';
  end if;
  if previous.id is not null and previous.kind = 'session'
    and (previous.starts_at is distinct from begin_at or previous.ends_at is distinct from finish_at)
    and exists (select 1 from public.app_allocations where resource_id = rid and (expires_at is null or expires_at > now())) then
    raise exception 'SCHEDULE: Resolve the existing enrollments before rescheduling this class.';
  end if;
  if previous.id is not null and previous.kind = 'departure'
    and (previous.starts_at is distinct from begin_at or previous.ends_at is distinct from finish_at)
    and exists (select 1 from public.app_allocations where resource_id = rid and (expires_at is null or expires_at > now())) then
    raise exception 'SCHEDULE: Resolve the current bookings before changing departure times.';
  end if;

  if p_row->>'kind'='reservation' and p_row->>'status' in ('pending','confirmed','checked_in','completed') and
    nullif(p_row->'data'->>'coupon_id','') is not null then
    perform id from public.app_records where id=(p_row->'data'->>'coupon_id')::uuid and kind='coupon' for update;
    if exists (select 1 from public.app_records coupon where coupon.id=(p_row->'data'->>'coupon_id')::uuid and
      coalesce((coupon.data->>'redemption_cap')::integer,0)>0 and (select count(*) from public.app_records booking
        where booking.kind='reservation' and booking.id<>rid and booking.data->>'coupon_id'=coupon.id::text
          and (booking.status in ('confirmed','checked_in','completed') or booking.status='pending' and booking.hold_until>now()))
          >= (coupon.data->>'redemption_cap')::integer) then
      raise exception 'CAPACITY: This coupon has reached its booking limit.';
    end if;
  end if;
  if previous.kind='reservation' and (previous.parent_id is distinct from (p_row->>'parent_id')::uuid or p_row->>'status'='cancelled') then
    if exists(select 1 from public.app_tour_balance_authority where reservation_id=previous.id and state='running') then
      raise exception 'PAYMENT: Finish the automatic balance before moving this booking.';
    end if;
    update public.app_tour_balance_authority set state='revoked'
      where reservation_id=previous.id and state in ('ready','awaiting_deposit');
  end if;
  insert into public.app_records (id,kind,title,status,data,customer_id,location_id,parent_id,assignee_id,
    starts_at,ends_at,hold_until,amount_cents)
  values (rid,p_row->>'kind',p_row->>'title',p_row->>'status',coalesce(p_row->'data','{}'),
    (p_row->>'customer_id')::uuid,(p_row->>'location_id')::uuid,(p_row->>'parent_id')::uuid,
    (p_row->>'assignee_id')::uuid,begin_at,finish_at,hold,coalesce((p_row->>'amount_cents')::integer,0))
  on conflict (id) do update set title = excluded.title, status = excluded.status, data = excluded.data,
    customer_id = excluded.customer_id, location_id = excluded.location_id, parent_id = excluded.parent_id,
    assignee_id = excluded.assignee_id, starts_at = excluded.starts_at, ends_at = excluded.ends_at,
    hold_until = excluded.hold_until, amount_cents = excluded.amount_cents,
    version = app_records.version + 1, updated_at = now()
  returning * into saved;

  delete from public.app_allocations where record_id = rid;
  insert into public.app_allocations(record_id,resource_id,starts_at,ends_at,quantity,expires_at)
    select rid, unnest(p_resources), begin_at, finish_at, p_quantity, hold;
  delete from public.app_credit_uses where enrollment_id = rid;
  if p_credit is not null then
    insert into public.app_credit_uses(enrollment_id, pass_id, cycle) values (rid,p_credit,pass_cycle);
  end if;
  insert into public.app_events(record_id,actor_id,type,detail)
    values (rid,p_actor,case when previous.id is null then 'created'
      when previous.status <> saved.status then 'status_changed' else 'updated' end,
      jsonb_build_object('from',previous.status,'to',saved.status) || coalesce(p_event,'{}'));
  return saved;
end
$$;
