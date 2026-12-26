-- Keep creation and settlement on the same rules with the reservation locked.
create function public.app_tour_checkout_amount(booking public.app_records,purpose text)
returns integer language sql stable set search_path=public,pg_catalog as $$
  select case
    when purpose='deposit' then greatest(0,terms.deposit-terms.paid)
    when purpose in ('booking','balance') then greatest(0,booking.amount_cents-terms.paid)
    else 0
  end from (select
    greatest(0,least(booking.amount_cents,coalesce((booking.data->>'booking_deposit')::integer,0))) as deposit,
    coalesce((booking.data->>'paid_cents')::integer,0) as paid) terms
$$;
revoke all on function public.app_tour_checkout_amount(public.app_records,text) from public,anon,authenticated;
grant execute on function public.app_tour_checkout_amount(public.app_records,text) to service_role;

-- Existing terms did not bind the displayed maximum in every partial-deposit case.
with locked as materialized (
  select record.id,record.data->>'payment_status' as previous_payment_status
  from public.app_records record join public.app_tour_balance_authority authority on authority.reservation_id=record.id
  where authority.terms_version='balance:1' and authority.state in ('ready','awaiting_deposit','running','review')
  order by record.id for update of record
), outcomes as (
  select locked.id,locked.previous_payment_status,authority.state as previous_state,
    case
      when authority.state in ('ready','awaiting_deposit') then 'revoked'
      when payment.status in ('paid','refunded') then 'settled'
      when authority.state='running' and payment.provider_intent is null then 'review'
    end as next_state
  from locked join public.app_tour_balance_authority authority on authority.reservation_id=locked.id
    left join public.app_payments payment on payment.id=authority.charge_id
), changed as (
  update public.app_tour_balance_authority authority set state=outcomes.next_state,
    provider_customer=case when outcomes.next_state='revoked' then null else authority.provider_customer end,
    provider_method=case when outcomes.next_state='revoked' then null else authority.provider_method end
  from outcomes where authority.reservation_id=outcomes.id and authority.state=outcomes.previous_state
    and authority.terms_version='balance:1' and outcomes.next_state is not null
  returning authority.reservation_id,authority.charge_id,authority.state,outcomes.previous_payment_status
), logged as (
  insert into public.app_events(record_id,type,detail)
  select reservation_id,'automatic_balance_needs_review',jsonb_build_object('payment',charge_id,'reason','legacy_consent',
    'previous_payment_status',previous_payment_status) from changed where state='review'
)
update public.app_records record set data=record.data || jsonb_build_object('payment_status','needs_review'),version=version+1,updated_at=now()
from changed where record.id=changed.reservation_id and changed.state='review';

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
  current_departure uuid := (p_row->>'parent_id')::uuid;
  departure_resources uuid[];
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
    if previous.kind='reservation' and (previous.amount_cents is distinct from (p_row->>'amount_cents')::integer
      or previous.data->'booking_deposit' is distinct from p_row->'data'->'booking_deposit')
      and exists(select 1 from public.app_payments where record_id=rid and status in ('open','issue')) then
      raise exception 'PAYMENT: Resolve the active checkout before changing the booking price.';
    end if;
  elsif coalesce((p_row->>'version')::integer,0) <> 0 then
    raise exception 'STALE: This record is no longer available.';
  end if;

  -- Lock the old and new resources in consistent order. Include released resources so a
  -- concurrent booking observes the end of a cancellation after acquiring the lock.
  perform id from public.app_records
    where id = any(p_resources) or id in (select resource_id from public.app_allocations where record_id = rid)
    order by id for update;
  if previous.hold_until <= clock_timestamp() and cardinality(p_resources)>0
    and p_row->>'status' in ('confirmed','reserved','checked_in') then
    raise exception 'HOLD_EXPIRED: The hold expired. Create a new hold before confirming.';
  end if;
  if p_row->>'kind'='reservation' and current_departure is not null and cardinality(p_resources)>0 then
    if not current_departure=any(p_resources) then
      raise exception 'SCHEDULE: Refresh the booking and review the departure resources.';
    end if;
    select array(
      select resource_id from (
        select current_departure as resource_id
        union
        select item::uuid from jsonb_array_elements_text(coalesce(nullif(departure.data->'resources','null'::jsonb),'[]')) item
      ) resources order by resource_id)
    into departure_resources from public.app_records departure where departure.id=current_departure and departure.kind='departure';
    if departure_resources is distinct from array(select distinct unnest(p_resources) order by 1) then
      raise exception 'SCHEDULE: The departure resources changed. Refresh before booking.';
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
    and (previous.starts_at is distinct from begin_at or previous.ends_at is distinct from finish_at)
    and exists (select 1 from public.app_allocations where resource_id = rid and (expires_at is null or expires_at > now())) then
    raise exception 'SCHEDULE: Resolve the current bookings before changing departure times.';
  end if;

  if previous.kind='departure'
    and not (
      coalesce(nullif(previous.data->'resources','null'::jsonb),'[]') @> coalesce(nullif(p_row->'data'->'resources','null'::jsonb),'[]')
      and coalesce(nullif(p_row->'data'->'resources','null'::jsonb),'[]') @> coalesce(nullif(previous.data->'resources','null'::jsonb),'[]')
    )
    and exists (select 1 from public.app_allocations where resource_id=rid and ends_at>now()
      and (expires_at is null or expires_at>now())) then
    raise exception 'SCHEDULE: Resolve the current bookings before changing departure resources.';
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
    if exists(select 1 from public.app_tour_balance_authority where reservation_id=previous.id and state='running') or
      exists(select 1 from public.app_payments where record_id=previous.id and automatic_balance and status in ('open','issue')) then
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

create function public.app_begin_payment(p_record uuid,p_version integer,p_purpose text,p_amount integer,
  p_period text,p_target text,p_save_method boolean,p_balance_consent jsonb) returns public.app_payments
language plpgsql set search_path = public, pg_catalog as $$
declare
  row_data public.app_records;
  result public.app_payments;
  balance_limit integer;
begin
  select * into row_data from public.app_records where id = p_record for update;
  if row_data.id is null or row_data.version <> p_version or row_data.status in ('cancelled','archived','refunded','void','declined','ended')
    or row_data.hold_until <= clock_timestamp() then
    raise exception 'PAYMENT: The record changed or its hold expired. Refresh it before collecting payment.';
  end if;
  if row_data.kind='reservation' and (p_amount<=0 or p_amount is distinct from public.app_tour_checkout_amount(row_data,p_purpose)
    or p_purpose in ('deposit','booking') and row_data.status<>'pending'
    or p_purpose='booking' and coalesce((row_data.data->>'booking_deposit')::integer,0)>0
    or p_purpose='balance' and row_data.status not in ('confirmed','checked_in','completed')
    or p_target is distinct from (case when p_purpose in ('deposit','booking') then 'confirmed' end)) then
    raise exception 'PAYMENT: The booking amount changed. Refresh it before collecting payment.';
  end if;
  if row_data.kind='reservation' and exists (select 1 from public.app_payments
    where record_id=p_record and purpose<>p_purpose and status in ('open','issue')) then
    raise exception 'PAYMENT: Resolve the existing checkout before collecting another payment.';
  end if;
  balance_limit := row_data.amount_cents-coalesce((row_data.data->>'paid_cents')::integer,0)-p_amount;
  if p_save_method and (row_data.kind<>'reservation' or row_data.status<>'pending' or p_purpose<>'deposit' or
    (row_data.data->>'auto_balance_offer') is distinct from 'true' or balance_limit<=0 or
    row_data.data->>'balance_due_at' is null or balance_limit is distinct from (p_balance_consent->>'amount')::integer or
    (row_data.data->>'balance_due_at')::timestamptz is distinct from (p_balance_consent->>'due')::timestamptz) then
    raise exception 'PAYMENT: The automatic balance terms changed. Review the updated amount and date before agreeing.';
  end if;
  select * into result from public.app_payments
    where record_id = p_record and purpose = p_purpose and status = 'open' for update;
  if result.id is not null then
    if result.automatic_balance then raise exception 'PAYMENT: An automatic balance charge is processing.';end if;
    if result.amount <> p_amount or result.checkout_opt_in<>p_save_method then
      raise exception 'PAYMENT: A checkout for an earlier amount is still open. Resolve it before charging again.';
    end if;
  elsif exists (select 1 from public.app_payments where record_id = p_record and purpose = p_purpose and status = 'issue') then
    raise exception 'PAYMENT: This charge has already been collected or needs reconciliation.';
  else
    insert into public.app_payments (record_id,purpose,amount,currency,period,target_status,checkout_opt_in)
      values (p_record,p_purpose,p_amount,'usd',p_period,p_target,p_save_method) returning * into result;
  end if;
  if p_save_method then
    insert into public.app_tour_balance_authority(reservation_id,deposit_id,limit_cents,due_at,terms_version)
      values(p_record,result.id,balance_limit,(row_data.data->>'balance_due_at')::timestamptz,'balance:2')
      on conflict(reservation_id) do update set deposit_id=excluded.deposit_id,limit_cents=excluded.limit_cents,
        due_at=excluded.due_at,authorized_at=now(),terms_version=excluded.terms_version,state='awaiting_deposit',
        provider_customer=null,provider_method=null,charge_id=null,claimed_at=null,first_attempt_at=null
      where app_tour_balance_authority.state in ('awaiting_deposit','revoked');
  end if;
  return result;
end
$$;
revoke all on function public.app_begin_payment(uuid,integer,text,integer,text,text,boolean,jsonb) from public,anon,authenticated;
grant execute on function public.app_begin_payment(uuid,integer,text,integer,text,text,boolean,jsonb) to service_role;

-- Keep ordinary checkout available to older app instances while requiring attestation for new consent.
create or replace function public.app_begin_payment(p_record uuid,p_version integer,p_purpose text,p_amount integer,
  p_period text,p_target text,p_save_method boolean default false) returns public.app_payments
language plpgsql set search_path=public,pg_catalog as $$
begin
  if p_save_method then raise exception 'PAYMENT: Refresh the booking to review the updated automatic balance terms.'; end if;
  return public.app_begin_payment(p_record,p_version,p_purpose,p_amount,p_period,p_target,false,null);
end
$$;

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
  if p_amount is distinct from pay.amount or p_currency is distinct from pay.currency or
    item.kind='reservation' and pay.amount is distinct from public.app_tour_checkout_amount(item,pay.purpose) or
    pay.automatic_balance and exists (select 1 from public.app_tour_balance_authority
      where reservation_id=item.id and charge_id=pay.id and terms_version<>'balance:2') or
    item.status in ('cancelled','archived','expired','refunded','void','declined','ended') or item.hold_until <= clock_timestamp() then
    update public.app_payments set status='issue',provider_intent=p_intent,
      provider_subscription=p_subscription,paid_at=now() where id=pay.id;
    update public.app_records set data = data || jsonb_build_object('payment_status','needs_review'),
      version=version+1,updated_at=now() where id=item.id;
    insert into public.app_events (record_id,type,detail)
      values (item.id,'payment_needs_review',jsonb_build_object('payment',pay.id,'received',p_amount));
    if pay.automatic_balance then
      update public.app_tour_balance_authority set state='review' where reservation_id=item.id and charge_id=pay.id;
    end if;
    return 'needs_review';
  end if;
  update public.app_payments set status='paid',provider_intent=p_intent,provider_subscription=p_subscription,
    paid_at=now() where id=pay.id;
  select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
    where record_id = item.id and status in ('paid','refunded');
  update public.app_records set
    status=case when kind='reservation' and pay.target_status='confirmed' and status in ('checked_in','completed')
      then status else coalesce(pay.target_status,status) end,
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

create or replace function public.app_record_offline_payment(
  p_actor uuid,p_record uuid,p_key uuid,p_amount integer,p_tender text,p_note text,
  p_received timestamptz,p_purpose text,p_target text
) returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  item public.app_records;
  prior public.app_payments;
  paid_total integer;
begin
  select * into item from public.app_records where id=p_record for update;
  if item.id is null then raise exception 'PAYMENT: This billing record is unavailable.'; end if;
  if not exists (select 1 from public.app_profiles where id=p_actor and active and (
    role='owner' or role='manager' and (location_id is null or location_id=item.location_id)
  )) then
    raise exception 'PAYMENT: A manager with access to this location is needed.';
  end if;
  select * into prior from public.app_payments where id=p_key;
  if prior.id is not null then
    if prior.record_id<>p_record or prior.amount<>p_amount or prior.tender<>p_tender or prior.reference is distinct from p_note
      or prior.paid_at is distinct from p_received then
      raise exception 'PAYMENT: This payment request has already been used.';
    end if;
    return item;
  end if;
  if item.kind='reservation' and item.status='pending' then
    perform id from public.app_records where id in (select resource_id from public.app_allocations where record_id=item.id)
      order by id for update;
  end if;
  if item.kind not in ('invoice','pass','reservation','sale') or item.status not in ('open','overdue','pending','confirmed','checked_in','completed')
      or item.hold_until <= clock_timestamp() then
    raise exception 'PAYMENT: This record does not currently accept payment.';
  end if;
  if p_tender not in ('cash','check','bank','other') or p_amount is null or p_amount<=0 then
    raise exception 'PAYMENT: Enter a positive amount and choose a tender.';
  end if;
  if exists (select 1 from public.app_payments where record_id=item.id and status in ('open','issue')) then
    raise exception 'PAYMENT: Finish or expire the active online checkout before recording an offline payment.';
  end if;
  select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
    where record_id=item.id and status in ('paid','refunded');
  if p_amount > item.amount_cents - paid_total then
    raise exception 'PAYMENT: This receipt exceeds the remaining balance.';
  end if;
  insert into public.app_payments (id,record_id,purpose,amount,currency,status,tender,reference,paid_at,recorded_by)
    values(p_key,item.id,p_purpose,p_amount,'usd','paid',p_tender,p_note,p_received,p_actor);
  paid_total := paid_total + p_amount;
  if item.kind='reservation' and item.status='pending' and paid_total>=least(item.amount_cents,coalesce(nullif((item.data->>'booking_deposit')::integer,0),item.amount_cents)) then
    p_target:='confirmed';
  elsif item.kind='reservation' then
    p_target:=null;
  end if;
  update public.app_records set
    status = case when paid_total>=item.amount_cents or p_target='confirmed' then coalesce(p_target,status) else status end,
    hold_until = case when p_target='confirmed' or paid_total>=item.amount_cents and p_target='reserved' then null else hold_until end,
    data=data || jsonb_build_object('paid_cents',paid_total,'payment_status',
      case when paid_total>=item.amount_cents then 'paid' else 'partial' end),
    version=version+1,updated_at=now() where id=item.id returning * into item;
  if p_target='confirmed' or paid_total>=item.amount_cents and p_target='reserved' then
    update public.app_allocations set expires_at=null where record_id=item.id;
  end if;
  insert into public.app_events(record_id,actor_id,type,detail) values(item.id,p_actor,'offline_payment_received',
    jsonb_build_object('payment',p_key,'amount',p_amount,'tender',p_tender,'received_at',p_received));
  return item;
end;
$$;

-- An older running attempt stays in reconciliation and cannot start a new charge.
create or replace function public.app_claim_tour_auto_balances(p_limit integer default 6)
returns table(reservation_id uuid,charge_id uuid,amount integer,provider_customer text,provider_method text,
  provider_intent text,first_attempt_at timestamptz)
language plpgsql set search_path=public,pg_catalog as $$
declare row_data public.app_records; permit public.app_tour_balance_authority; payment public.app_payments; balance integer;
begin
  for row_data in
    select r.* from public.app_records r join public.app_tour_balance_authority a on a.reservation_id=r.id
    where (a.terms_version='balance:2' and (a.state='ready' and a.due_at<=now() or
      a.state='running' and a.claimed_at<now()-interval '3 minutes'))
      or (a.terms_version<>'balance:2' and a.state in ('running','review')
        and (a.claimed_at is null or a.claimed_at<now()-interval '3 minutes') and exists (
          select 1 from public.app_payments p where p.id=a.charge_id and
            (p.status in ('paid','refunded') or p.status='open' and p.provider_intent is not null)))
    order by a.due_at limit least(greatest(p_limit,1),10) for update of r skip locked
  loop
    select * into permit from public.app_tour_balance_authority a where a.reservation_id=row_data.id for update;
    if permit.state in ('running','review') and permit.claimed_at>=now()-interval '3 minutes' then continue;end if;
    if permit.state not in ('ready','running') and not (permit.state='review' and permit.terms_version<>'balance:2') then continue;end if;
    if permit.state='ready' then
      balance:=row_data.amount_cents-coalesce((row_data.data->>'paid_cents')::integer,0);
      if row_data.status<>'confirmed' or row_data.starts_at<=now() or
        (row_data.data->>'balance_due_at')::timestamptz is distinct from permit.due_at or not exists (
          select 1 from public.app_records d join public.app_records t on t.id=(d.data->>'activity')::uuid
          where d.id=row_data.parent_id and d.status<>'cancelled' and t.data->>'auto_charge_balance'='true'
        ) then
        update public.app_tour_balance_authority a set state='revoked' where a.reservation_id=permit.reservation_id;continue;
      end if;
      if balance<=0 or balance>permit.limit_cents then
        update public.app_tour_balance_authority a set state=case when balance<=0 then 'settled' else 'fallback' end
          where a.reservation_id=permit.reservation_id;continue;
      end if;
      if exists(select 1 from public.app_payments p where p.record_id=row_data.id and p.status in ('open','issue')) then continue;end if;
      insert into public.app_payments(record_id,purpose,amount,currency,automatic_balance)
        values(row_data.id,'balance',balance,'usd',true) returning * into payment;
      update public.app_tour_balance_authority a set state='running',charge_id=payment.id,
        claimed_at=now(),first_attempt_at=now() where a.reservation_id=permit.reservation_id returning * into permit;
      insert into public.app_events(record_id,type,detail) values(row_data.id,'automatic_balance_started',jsonb_build_object('payment',payment.id));
    else
      select * into payment from public.app_payments p where p.id=permit.charge_id;
      if payment.status='paid' or payment.status='refunded' then
        update public.app_tour_balance_authority a set state='settled' where a.reservation_id=permit.reservation_id;continue;
      end if;
      if permit.terms_version<>'balance:2' and (payment.provider_intent is null or payment.status<>'open') then continue; end if;
      update public.app_tour_balance_authority a set claimed_at=now() where a.reservation_id=permit.reservation_id;
    end if;
    reservation_id:=row_data.id;charge_id:=payment.id;amount:=payment.amount;
    provider_customer:=permit.provider_customer;provider_method:=permit.provider_method;provider_intent:=payment.provider_intent;
    first_attempt_at:=permit.first_attempt_at;return next;
  end loop;
end;
$$;

-- An unresolved automatic payment keeps the existing reassignment guard.
create or replace function public.app_update_guest_authority() returns trigger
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
        status='issue' or status='open' and (automatic_balance or checkout_started_at is not null or provider_checkout is not null or provider_intent is not null)))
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

create or replace function public.app_finish_tour_balance(p_reservation uuid,p_payment uuid,p_state text)
returns void language plpgsql set search_path=public,pg_catalog as $$
declare pay public.app_payments; previous_status text;
begin
  perform id from public.app_records where id=p_reservation for update;
  select * into pay from public.app_payments where id=p_payment and record_id=p_reservation and automatic_balance for update;
  if pay.id is null or p_state not in ('fallback','review') then return;end if;
  if pay.status<>'open' then return;end if;
  update public.app_payments set status=case when p_state='fallback' then 'void' else 'issue' end where id=pay.id;
  update public.app_tour_balance_authority set state=p_state where reservation_id=p_reservation and charge_id=p_payment;
  if p_state='review' then
    update public.app_records set data=data || jsonb_build_object('payment_status','needs_review'),version=version+1,updated_at=now()
      where id=p_reservation;
  else
    select detail->>'previous_payment_status' into previous_status from public.app_events
    where record_id=p_reservation and type='automatic_balance_needs_review'
      and detail->>'payment'=p_payment::text and detail->>'reason'='legacy_consent' limit 1;
    if found and previous_status is distinct from 'needs_review'
      and not exists (select 1 from public.app_payments where record_id=p_reservation and status in ('open','issue')) then
      update public.app_records set data=data||jsonb_build_object('payment_status',case
        when previous_status='refunded' and coalesce((data->>'paid_cents')::integer,0)=0 then 'refunded'
        when coalesce((data->>'paid_cents')::integer,0)>=amount_cents then 'paid'
        when coalesce((data->>'paid_cents')::integer,0)>0 then 'partial' else 'unpaid' end),version=version+1,updated_at=now()
      where id=p_reservation and data->>'payment_status'='needs_review';
    end if;
  end if;
  insert into public.app_events(record_id,type,detail) values(p_reservation,'automatic_balance_'||p_state,jsonb_build_object('payment',p_payment));
end;
$$;
