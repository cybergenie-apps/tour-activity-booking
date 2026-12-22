-- Use the same locked booking and posted ledger for checkout and settlement.
create function public.app_tour_payment_amount(p_item public.app_records,p_purpose text,p_paid integer)
returns integer language sql immutable set search_path=public,pg_catalog as $$
  select greatest(0, case
    when p_item.status='pending' and p_purpose='deposit' then
      least(p_item.amount_cents,coalesce((p_item.data->>'booking_deposit')::integer,0))-p_paid
    when p_item.status='pending' and p_purpose='booking' and coalesce((p_item.data->>'booking_deposit')::integer,0)=0 then p_item.amount_cents-p_paid
    when p_item.status in ('confirmed','checked_in','completed') and p_purpose='balance' then p_item.amount_cents-p_paid
    else 0 end)
$$;
revoke all on function public.app_tour_payment_amount(public.app_records,text,integer) from public,anon,authenticated;
grant execute on function public.app_tour_payment_amount(public.app_records,text,integer) to service_role;

-- Pre-upgrade saved methods have no reliable guest-ownership binding or exact consent.
-- Keep the authorization and payment history, but require a new opt-in or reconciliation.
update public.app_tour_balance_authority set state='revoked',provider_customer=null,provider_method=null
where state in ('ready','awaiting_deposit');
update public.app_tour_balance_authority set state='review' where state='running';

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
  expected_resources uuid[];
  source_record public.app_records;
  inherited_contact jsonb;
begin
  select * into previous from public.app_records where id = rid for update;
  if p_actor is not null and not exists (
    select 1 from public.app_profiles profile where profile.id=p_actor and profile.active and
      (profile.role='owner' or profile.role in ('manager','staff','vendor') and
        (profile.location_id is null or profile.location_id=case when p_row->>'kind'='location' then rid else (p_row->>'location_id')::uuid end)
        and (previous.id is null or profile.location_id is null or
          profile.location_id=case when previous.kind='location' then previous.id else previous.location_id end)
        and (profile.role<>'vendor' or previous.id is not null and previous.assignee_id=p_actor))
  ) then raise exception 'STALE: This record is outside your assigned authority.'; end if;
  if previous.id is not null and exists(select 1 from public.app_payments where record_id=rid and status in ('open','paid','issue'))
    and (previous.amount_cents is distinct from coalesce((p_row->>'amount_cents')::integer,0)
      or previous.kind='reservation' and coalesce((previous.data->>'booking_deposit')::integer,0) is distinct from coalesce((p_row->'data'->>'booking_deposit')::integer,0)) then
    raise exception 'PAYMENT: Resolve the existing payment before changing the price or deposit.';
  end if;
  if previous.kind='reservation' and exists(select 1 from public.app_payments where record_id=rid and status in ('open','issue'))
    and (previous.parent_id is distinct from (p_row->>'parent_id')::uuid
      or previous.data->'balance_due_at' is distinct from p_row->'data'->'balance_due_at'
      or previous.data->'auto_balance_offer' is distinct from p_row->'data'->'auto_balance_offer') then
    raise exception 'PAYMENT: Resolve the existing checkout before changing its terms.';
  end if;
  -- Serialize guest association with contact edits. Location-limited operators cannot redirect shared delivery settings.
  perform id from public.app_records where id=(p_row->>'customer_id')::uuid for share;
  if previous.kind='customer' and p_actor is not null and (
    previous.status is distinct from p_row->>'status' or coalesce(previous.data->>'email','') is distinct from coalesce(p_row->'data'->>'email','')
    or coalesce(previous.data->>'phone','') is distinct from coalesce(p_row->'data'->>'phone','')
    or coalesce((previous.data->>'sms_consent')::boolean,false) is distinct from coalesce((p_row->'data'->>'sms_consent')::boolean,false)
    or coalesce((previous.data->>'contact_verified')::boolean,false) is distinct from coalesce((p_row->'data'->>'contact_verified')::boolean,false)
  ) and exists(select 1 from public.app_profiles profile where profile.id=p_actor and profile.role<>'owner' and profile.location_id is not null
    and exists(select 1 from public.app_records related where related.customer_id=rid and related.location_id is distinct from profile.location_id)) then
    raise exception 'STALE: An unrestricted operator must verify delivery details for a guest shared across locations.';
  end if;
  if previous.id is not null and (
    previous.data->>'legacy_guest_review'='true' and (p_row->'data'->>'legacy_guest_review') is distinct from 'true'
    or (p_row->'data'->>'intake_contact_id')=(p_row->>'customer_id')
      and (previous.data->'intake_contact_id' is distinct from p_row->'data'->'intake_contact_id'
        or previous.data->'intake_contact_version' is distinct from p_row->'data'->'intake_contact_version'
        or previous.data->'intake_phone' is distinct from p_row->'data'->'intake_phone'
        or previous.data->'intake_email' is distinct from p_row->'data'->'intake_email'
        or previous.data->'intake_sms_consent' is distinct from p_row->'data'->'intake_sms_consent')) then
    if p_actor is null or not exists(select 1 from public.app_records contact where contact.id=(p_row->>'customer_id')::uuid
      and contact.kind='customer' and contact.status='active' and contact.data->>'contact_verified'='true'
      and contact.version=(p_row->'data'->>'intake_contact_version')::integer
      and coalesce(contact.data->>'email','')=coalesce(p_row->'data'->>'intake_email','')
      and coalesce(contact.data->>'phone','')=coalesce(p_row->'data'->>'intake_phone','')
      and ((p_row->'data'->>'intake_sms_consent') is distinct from 'true' or contact.data->>'sms_consent'='true')) then
      raise exception 'STALE: Confirm the verified guest before clearing identity review.';
    end if;
  end if;
  if previous.id is null and (p_row->>'kind'='change_request' or p_row->'data'->>'converted_enquiry' is not null) then
    select * into source_record from public.app_records where id=case when p_row->>'kind'='change_request'
      then (p_row->>'parent_id')::uuid else (p_row->'data'->>'converted_enquiry')::uuid end for share;
    if p_row->>'kind'='reservation' and (source_record.kind is distinct from 'enquiry'
      or source_record.status not in ('new','in_review','responded') or source_record.data->>'legacy_guest_review'='true'
      or source_record.version is distinct from (p_row->'data'->>'converted_enquiry_version')::integer
      or source_record.customer_id is distinct from (p_row->>'customer_id')::uuid) then
      raise exception 'STALE: Review the enquiry and guest before converting it.';
    end if;
    if source_record.customer_id is distinct from (p_row->>'customer_id')::uuid or source_record.data->>'legacy_guest_review'='true' then
      p_row:=p_row||jsonb_build_object('data',coalesce(p_row->'data','{}')||jsonb_build_object('legacy_guest_review',true));
    elsif source_record.data->>'intake_contact_id'=source_record.customer_id::text then
      select coalesce(jsonb_object_agg(key,value),'{}') into inherited_contact from jsonb_each(source_record.data)
        where key in ('intake_contact_id','intake_contact_version','intake_name','intake_email','intake_phone','intake_sms_consent',
          'intake_original_email','intake_original_phone','intake_original_sms_consent','intake_original_contact_verified');
      p_row:=p_row||jsonb_build_object('data',coalesce(p_row->'data','{}')||inherited_contact);
    end if;
  end if;
  if p_row->>'kind'='reservation' and p_row->>'status'='checked_in'
    and p_row->'data'->>'waiver_required'='true'
    and (select count(*) from public.app_tour_waivers where reservation_id=rid) < (p_row->'data'->>'quantity')::integer then
    raise exception 'SCHEDULE: Each participant must sign before check-in.';
  end if;
  if previous.id is not null then
    if previous.kind='reservation' and exists (select 1 from public.app_tour_waivers where reservation_id=rid)
      and (previous.data->'quantity' is distinct from p_row->'data'->'quantity'
        or previous.data->'waiver_text' is distinct from p_row->'data'->'waiver_text'
        or previous.data->'waiver_required' is distinct from p_row->'data'->'waiver_required') then
      raise exception 'SCHEDULE: Terms and party size are fixed after a participant signs.';
    end if;
    if p_event->>'origin'='guest_move' and (previous.guest_revision is distinct from (p_event->>'guest_revision')::integer or previous.status<>'confirmed' or exists (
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
  if p_row->>'kind'='reservation' and cardinality(p_resources)>0 then
    select * into res from public.app_records where id=(p_row->>'parent_id')::uuid and kind='departure';
    expected_resources:=array[res.id] || array(select value::uuid from jsonb_array_elements_text(coalesce(nullif(res.data->'resources','null'::jsonb),'[]')) value);
    if res.id is null or res.starts_at is distinct from begin_at or res.ends_at is distinct from finish_at
      or not (p_resources @> expected_resources and p_resources <@ expected_resources) then
      raise exception 'STALE: Departure scheduling or resources changed. Refresh before booking.';
    end if;
  end if;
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
    and exists (select 1 from public.app_allocations where resource_id = rid and (expires_at is null or expires_at > now()) and
      (previous.starts_at is distinct from begin_at or previous.ends_at is distinct from finish_at
        or ends_at>now() and not (coalesce(nullif(previous.data->'resources','null'::jsonb),'[]') @> coalesce(nullif(p_row->'data'->'resources','null'::jsonb),'[]')
         and coalesce(nullif(previous.data->'resources','null'::jsonb),'[]') <@ coalesce(nullif(p_row->'data'->'resources','null'::jsonb),'[]')))) then
    raise exception 'SCHEDULE: Resolve the current bookings before changing departure times or shared resources.';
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
  if previous.kind='reservation' and (previous.parent_id is distinct from (p_row->>'parent_id')::uuid or p_row->>'status'='cancelled'
    or previous.amount_cents is distinct from coalesce((p_row->>'amount_cents')::integer,0)
    or coalesce((previous.data->>'booking_deposit')::integer,0) is distinct from coalesce((p_row->'data'->>'booking_deposit')::integer,0)
    or previous.data->'balance_due_at' is distinct from p_row->'data'->'balance_due_at'
    or previous.data->'auto_balance_offer' is distinct from p_row->'data'->'auto_balance_offer') then
    if exists(select 1 from public.app_tour_balance_authority where reservation_id=previous.id and state='running') then
      raise exception 'PAYMENT: Finish the automatic balance before moving this booking.';
    end if;
    update public.app_tour_balance_authority set state='revoked',provider_customer=null,provider_method=null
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

drop function public.app_begin_payment(uuid,integer,text,integer,text,text,boolean);
create function public.app_begin_payment(p_record uuid,p_version integer,p_purpose text,p_amount integer,
  p_period text,p_target text,p_save_method boolean default false,p_consent_limit integer default null,p_consent_due timestamptz default null) returns public.app_payments
language plpgsql set search_path = public, pg_catalog as $$
declare
  row_data public.app_records;
  result public.app_payments;
  paid_total integer;
  consent_limit integer;
begin
  select * into row_data from public.app_records where id = p_record for update;
  if row_data.id is null or row_data.version <> p_version or row_data.status in ('cancelled','archived','refunded','void','declined','ended')
    or row_data.hold_until <= now() then
    raise exception 'PAYMENT: The record changed or its hold expired. Refresh it before collecting payment.';
  end if;
  if row_data.kind='reservation' then
    select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
      where record_id=p_record and status in ('paid','refunded');
    if row_data.data->>'payment_status'='needs_review' or
       p_amount is distinct from public.app_tour_payment_amount(row_data,p_purpose,paid_total) or p_amount<=0
       or p_target is distinct from (case when p_purpose in ('booking','deposit') then 'confirmed' else null end) then
      raise exception 'PAYMENT: This booking amount or payment state changed.';
    end if;
    if exists(select 1 from public.app_payments where record_id=p_record and
      (status='issue' or status='open' and purpose<>p_purpose)) then
      raise exception 'PAYMENT: Resolve the existing checkout before collecting another payment.';
    end if;
  end if;
  consent_limit:=greatest(0,row_data.amount_cents-least(row_data.amount_cents,coalesce((row_data.data->>'booking_deposit')::integer,0)));
  if p_save_method and (row_data.kind<>'reservation' or row_data.status<>'pending' or p_purpose<>'deposit' or
    (row_data.data->>'auto_balance_offer') is distinct from 'true' or consent_limit<=0
    or p_consent_limit is distinct from consent_limit or p_consent_due is null
    or p_consent_due is distinct from (row_data.data->>'balance_due_at')::timestamptz) then
    raise exception 'STALE: Review the current automatic balance amount and date.';
  end if;
  select * into result from public.app_payments
    where record_id = p_record and purpose = p_purpose and status = 'open' for update;
  if result.id is not null then
    if result.automatic_balance then raise exception 'PAYMENT: An automatic balance charge is processing.';end if;
    if result.amount <> p_amount or result.checkout_opt_in<>p_save_method then
      raise exception 'PAYMENT: A checkout for an earlier amount is still open. Resolve it before charging again.';
    end if;
    if p_save_method and not exists(select 1 from public.app_tour_balance_authority where reservation_id=p_record
      and deposit_id=result.id and state='awaiting_deposit' and limit_cents=p_consent_limit and due_at=p_consent_due) then
      raise exception 'PAYMENT: Resolve the existing checkout before accepting automatic balance terms again.';
    end if;
    return result;
  end if;
  if exists (select 1 from public.app_payments where record_id = p_record and purpose = p_purpose and status = 'issue') then
    raise exception 'PAYMENT: This charge has already been collected or needs reconciliation.';
  end if;
  insert into public.app_payments (record_id,purpose,amount,currency,period,target_status,checkout_opt_in)
    values (p_record,p_purpose,p_amount,'usd',p_period,p_target,p_save_method) returning * into result;
  if p_save_method then
    insert into public.app_tour_balance_authority(reservation_id,deposit_id,limit_cents,due_at,terms_version)
      values(p_record,result.id,p_consent_limit,p_consent_due,'balance:2')
      on conflict(reservation_id) do update set deposit_id=excluded.deposit_id,limit_cents=excluded.limit_cents,
        due_at=excluded.due_at,terms_version=excluded.terms_version,authorized_at=now(),state='awaiting_deposit',provider_customer=null,provider_method=null
      where app_tour_balance_authority.state in ('awaiting_deposit','revoked');
    if not found then raise exception 'PAYMENT: Resolve the previous balance authority first.'; end if;
  end if;
  return result;
end
$$;

revoke all on function public.app_begin_payment(uuid,integer,text,integer,text,text,boolean,integer,timestamptz) from public,anon,authenticated;
grant execute on function public.app_begin_payment(uuid,integer,text,integer,text,text,boolean,integer,timestamptz) to service_role;

create or replace function public.app_apply_payment(p_event_id text,p_payment uuid,p_category text,p_amount integer,
  p_currency text,p_checkout text,p_intent text,p_subscription text,p_occurred_at bigint default 0)
returns text language plpgsql set search_path = public, pg_catalog as $$
declare
  pay public.app_payments;
  item public.app_records;
  state text;
  paid_total integer;
begin
  insert into public.app_provider_events(provider,id,category) values ('stripe',p_event_id,p_category)
    on conflict do nothing;
  if not found then return 'duplicate'; end if;
  select * into pay from public.app_payments where id = p_payment;
  if pay.id is null or pay.tender <> 'stripe' then return 'unlinked'; end if;
  -- Payment creation follows the same record-then-payment lock order.
  select * into item from public.app_records where id = pay.record_id for update;
  select * into pay from public.app_payments where id = p_payment for update;
  if p_category = 'refund' then
    if pay.paid_at is null or p_amount<=0 or p_amount>pay.amount then return 'unmatched'; end if;
    -- Stripe reports a cumulative amount. Keep an earlier observation even when a later one arrived first.
    insert into public.app_tour_refunds(payment_id,cumulative_amount,refunded_at)
      values(pay.id,p_amount,case when p_occurred_at>0 then to_timestamp(p_occurred_at) else now() end)
      on conflict(payment_id,cumulative_amount) do update
        set refunded_at=least(app_tour_refunds.refunded_at,excluded.refunded_at);
    if p_amount<=pay.refunded then return 'refunded'; end if;
    update public.app_payments set refunded = p_amount,
      status = case when p_amount = amount then 'refunded' else status end where id = pay.id;
    select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
      where record_id = item.id and status in ('paid','refunded');
    update public.app_records set data = data || jsonb_build_object('paid_cents',paid_total,
      'payment_status',case when paid_total = 0 then 'refunded' else 'partial' end),
      version=version+1,updated_at=now() where id=item.id;
    insert into public.app_events(record_id,type,detail) values
      (item.id,'payment_refunded',jsonb_build_object('amount',p_amount,'payment',pay.id));
    return 'refunded';
  end if;

  if p_category in ('renewal','renewal_failed','subscription_ended') then
    if pay.period is null or pay.provider_subscription is null
      or pay.provider_subscription is distinct from p_subscription then return 'unmatched'; end if;
    state := case when p_category = 'renewal' then 'active'
      when p_category = 'subscription_ended' then 'ended' else 'overdue' end;
    if item.status not in ('cancelled','archived','ended') and
      p_occurred_at >= coalesce((item.data->>'last_billing_timestamp')::bigint,0) then
      update public.app_records set status=case when status = 'paused' and state <> 'ended' then status else state end, data=data ||
        jsonb_build_object('payment_status',case when p_category = 'renewal' then 'paid'
          when p_category = 'subscription_ended' then 'ended' else 'failed' end,
          'credit_cycle',coalesce((data->>'credit_cycle')::integer,0)+case when p_category = 'renewal' then 1 else 0 end,
          'last_billing_amount',p_amount,'last_billing_at',now(),'last_billing_timestamp',p_occurred_at),
        version=version+1,updated_at=now() where id=item.id;
    end if;
    insert into public.app_events (record_id,type,detail)
      values (item.id,p_category,jsonb_build_object('amount',p_amount,'payment',pay.id));
    return state;
  end if;
  if pay.status <> 'open' then return 'already_processed'; end if;
  if pay.provider_checkout is not null and pay.provider_checkout is distinct from p_checkout then return 'unmatched'; end if;
  if p_category = 'expired' then
    update public.app_payments set status='void' where id=pay.id;
    return 'void';
  end if;
  if p_category <> 'paid' then return 'ignored'; end if;
  perform id from public.app_records where id in (
    select resource_id from public.app_allocations where record_id = item.id
  ) order by id for update;
  if pay.automatic_balance and pay.provider_intent is not null and pay.provider_intent is distinct from p_intent then return 'unmatched';end if;
  select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
    where record_id=item.id and status in ('paid','refunded');
  if p_amount is distinct from pay.amount or p_currency is distinct from pay.currency or
    item.status in ('cancelled','archived','expired','refunded','void','declined','ended') or item.hold_until <= clock_timestamp()
    or item.kind='reservation' and (item.data->>'payment_status'='needs_review'
      or pay.amount is distinct from public.app_tour_payment_amount(item,pay.purpose,paid_total)
      or pay.target_status is distinct from (case when pay.purpose in ('booking','deposit') then 'confirmed' else null end)
      or pay.automatic_balance and not exists(select 1 from public.app_tour_balance_authority permit where permit.reservation_id=item.id
        and permit.charge_id=pay.id and permit.state='running' and permit.limit_cents>=pay.amount)) then
    update public.app_payments set status='issue',provider_intent=p_intent,
      provider_subscription=p_subscription,paid_at=now() where id=pay.id;
    update public.app_records set data = data || jsonb_build_object('payment_status','needs_review'),
      version=version+1,updated_at=now() where id=item.id;
    if pay.automatic_balance then
      update public.app_tour_balance_authority set state='review' where reservation_id=item.id and charge_id=pay.id;
    end if;
    insert into public.app_events (record_id,type,detail)
      values (item.id,'payment_needs_review',jsonb_build_object('payment',pay.id,'received',p_amount));
    return 'needs_review';
  end if;
  update public.app_payments set status='paid',provider_intent=p_intent,provider_subscription=p_subscription,
    paid_at=now() where id=pay.id;
  select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
    where record_id = item.id and status in ('paid','refunded');
  update public.app_records set
    status=coalesce(pay.target_status,status),
    hold_until=case when pay.target_status in ('confirmed','reserved') then null else hold_until end,
    data=data || jsonb_build_object('paid_cents',paid_total,
      'payment_status',case when paid_total >= greatest(item.amount_cents,p_amount) then 'paid' else 'partial' end),
    version=version+1,updated_at=now() where id=item.id;
  if pay.automatic_balance then
    update public.app_tour_balance_authority set state='settled' where reservation_id=item.id and charge_id=pay.id;
  end if;
  if pay.target_status in ('confirmed','reserved') then
    update public.app_allocations set expires_at = null where record_id=item.id;
  end if;
  insert into public.app_events (record_id,type,detail)
    values (item.id,'payment_received',jsonb_build_object('amount',p_amount,'payment',pay.id));
  return 'paid';
end
$$;
