-- Keep the direct read policy aligned with the application's location assignment.
drop policy staff_records on public.app_records;
create policy staff_records on public.app_records for select to authenticated using (exists (
  select 1 from public.app_profiles p where p.id = (select auth.uid()) and p.active and (
    p.role = 'owner' or p.role in ('manager','staff') and
    (p.location_id is null or p.location_id = case when app_records.kind='location'
      then app_records.id else app_records.location_id end)
  )
));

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
  if not exists (select 1 from public.app_profiles where id=p_actor and active and
    (role='owner' or role='manager' and (location_id is null or location_id=item.location_id))) then
    raise exception 'PAYMENT: A manager at this location is needed to record offline payments.';
  end if;
  select * into prior from public.app_payments where id=p_key;
  if prior.id is not null then
    if prior.record_id<>p_record or prior.amount<>p_amount or prior.tender<>p_tender or prior.reference is distinct from p_note
      or prior.paid_at is distinct from p_received then
      raise exception 'PAYMENT: This payment request has already been used.';
    end if;
    return item;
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

create or replace function public.app_reverse_offline_payment(p_actor uuid,p_record uuid,p_payment uuid,p_reason text)
returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  item public.app_records;
  payment public.app_payments;
  paid_total integer;
begin
  select * into item from public.app_records where id=p_record for update;
  if not exists (select 1 from public.app_profiles where id=p_actor and active and
    (role='owner' or role='manager' and (location_id is null or location_id=item.location_id))) then
    raise exception 'PAYMENT: A manager at this location is needed to reverse offline payments.';
  end if;
  select * into payment from public.app_payments where id=p_payment and record_id=p_record for update;
  if item.id is null or payment.id is null or payment.tender='stripe' then
    raise exception 'PAYMENT: This offline receipt is unavailable.';
  end if;
  if payment.status='refunded' then return item; end if;
  if exists (select 1 from public.app_payments where record_id=item.id and status in ('open','issue')) then
    raise exception 'PAYMENT: Finish or expire the active online checkout before reversing an offline payment.';
  end if;
  if payment.amount>payment.refunded then
    insert into public.app_tour_refunds(payment_id,cumulative_amount) values(payment.id,payment.amount);
  end if;
  update public.app_payments set status='refunded',refunded=amount where id=payment.id;
  select coalesce(sum(amount-refunded),0)::integer into paid_total from public.app_payments
    where record_id=item.id and status in ('paid','refunded');
  update public.app_records set status=case when kind in ('invoice','sale') and status='paid' then 'open' else status end,
    data=data || jsonb_build_object('paid_cents',paid_total,'payment_status',
      case when paid_total=0 then 'unpaid' else 'partial' end),
    version=version+1, updated_at=now() where id=item.id returning * into item;
  insert into public.app_events(record_id,actor_id,type,detail) values(item.id,p_actor,'offline_payment_reversed',
    jsonb_build_object('payment',p_payment,'amount',payment.amount,'reason',p_reason));
  return item;
end;
$$;

create or replace function public.app_materialize_schedule(
  p_actor uuid,p_source uuid,p_version integer,p_copies jsonb,p_rule uuid default null,p_rule_version integer default null
) returns jsonb language plpgsql set search_path = public, pg_catalog as $$
declare
  actor public.app_profiles;
  source public.app_records;
  rule public.app_records;
  entry jsonb;
  draft jsonb;
  item_date text;
  result jsonb := '[]'::jsonb;
  failure text;
begin
  select * into source from public.app_records where id=p_source and kind in ('session','departure') for update;
  if source.id is null or source.version<>p_version then raise exception 'STALE: This schedule changed. Refresh and try again.'; end if;
  if p_rule is null then
    select * into actor from public.app_profiles where id=p_actor and active;
    if actor.id is null or actor.role not in ('owner','manager','staff')
       or (actor.role in ('manager','staff') and actor.location_id is not null and actor.location_id is distinct from source.location_id)
       or source.status<>'open' or source.starts_at<=now() then
      raise exception 'SCHEDULE: Use an open session that you can edit.';
    end if;
  else
    select * into rule from public.app_records where id=p_rule and kind='schedule_rule' for update;
    if rule.id is null or rule.parent_id is distinct from source.id or rule.version is distinct from p_rule_version
       or rule.status<>'active' or rule.location_id is distinct from source.location_id or source.status in ('archived','cancelled') then
      raise exception 'STALE: The schedule rule changed. Refresh and try again.';
    end if;
  end if;
  if jsonb_array_length(p_copies) not between 1 and 12 then raise exception 'SCHEDULE: Choose one to twelve occurrences.'; end if;
  for entry in select value from jsonb_array_elements(p_copies) loop
    item_date := entry->>'day';
    draft := entry->'row';
    if entry ? 'issue' then
      result := result || jsonb_build_object('day',item_date,'state','unavailable','detail',entry->>'issue');
      continue;
    end if;
    if (draft->>'kind') is distinct from source.kind or (draft->>'status') is distinct from 'open'
      or (draft->>'location_id')::uuid is distinct from source.location_id then
      raise exception 'SCHEDULE: Copies must use the original location and record type.';
    end if;
    if exists (select 1 from public.app_records where id=(draft->>'id')::uuid) then
      result := result || jsonb_build_object('day',item_date,'state','already_scheduled');
      continue;
    end if;
    begin
      perform public.app_save_record(p_actor,draft,
        array(select value::uuid from jsonb_array_elements_text(entry->'resources')),
        p_event=>jsonb_build_object('origin','schedule_series','source_id',p_source,'rule_id',p_rule));
      result := result || jsonb_build_object('day',item_date,'state','created');
    exception when raise_exception then
      get stacked diagnostics failure=message_text;
      if failure !~ '^(CAPACITY|SCHEDULE):' then raise; end if;
      result := result || jsonb_build_object('day',item_date,'state','conflict','detail',regexp_replace(failure,'^[A-Z_]+: *',''));
    end;
  end loop;
  return result;
end;
$$;

create or replace function public.app_mark_tour_no_show(p_actor uuid,p_id uuid,p_version integer,p_mark boolean)
returns public.app_records language plpgsql set search_path=public,pg_catalog as $$
declare
  reservation public.app_records;
  end_at timestamptz;
begin
  select * into reservation from public.app_records where id=p_id and kind='reservation' for update;
  if reservation.id is null or not exists(select 1 from public.app_profiles actor where actor.id=p_actor and actor.active
    and (actor.role='owner' or actor.role in ('manager','staff') and
      (actor.location_id is null or actor.location_id=reservation.location_id))) then
    raise exception 'SCHEDULE: This booking is unavailable.';
  end if;
  if reservation.version<>p_version then raise exception 'STALE: Reopen this booking before changing attendance.'; end if;
  if reservation.status<>'confirmed' then raise exception 'SCHEDULE: Choose a confirmed booking to record attendance.'; end if;
  if p_mark then
    select coalesce(reservation.ends_at,ends_at) into end_at from public.app_records
      where id=reservation.parent_id and kind='departure' for share;
    if end_at is null or end_at>now() then raise exception 'SCHEDULE: Wait until the departure ends to record a no-show.'; end if;
  end if;
  if p_mark=(reservation.data ? 'no_show_at') then return reservation; end if;
  update public.app_records set data=case when p_mark then data||jsonb_build_object('no_show_at',now()) else data-'no_show_at' end,
    version=version+1,updated_at=now() where id=p_id returning * into reservation;
  insert into public.app_events(record_id,actor_id,type,detail)
    values(p_id,p_actor,case when p_mark then 'attendance_no_show' else 'attendance_no_show_cleared' end,'{}');
  return reservation;
end;
$$;

-- Scope related report metadata to the same location or an installation-wide activity.
create or replace function public.app_tour_report_rows(p_location uuid,p_from timestamptz,p_through timestamptz,p_cash boolean)
returns table(event_key text,record_id uuid,title text,state text,occurred_at timestamptz,basis text,activity_id uuid,
  trip text,destination text,coupon text,bookings integer,seats integer,capacity integer,booked integer,receipts integer,refunds integer)
language sql stable set search_path=public,pg_catalog as $$
  with refund_amounts as (
    select refund.id,refund.payment_id,refund.refunded_at,refund.cumulative_amount
      -lag(refund.cumulative_amount,1,0) over(partition by refund.payment_id order by refund.cumulative_amount) as amount
    from public.app_tour_refunds refund where p_cash and refund.payment_id in (
      select dated.payment_id from public.app_tour_refunds dated where dated.refunded_at>=p_from and dated.refunded_at<p_through
    )
  ), facts as (
    select 'capacity:'||departure.id as key,departure.id as record_id,departure.starts_at as stamp,'Departure' as basis,
      0 as bookings,0 as seats,coalesce((departure.data->>'capacity')::integer,0) as capacity,0 as booked,0 as receipts,0 as refunds
    from public.app_records departure where departure.kind='departure' and departure.status in ('open','closed','completed')
      and departure.starts_at>=p_from and departure.starts_at<p_through
      and (p_location is null or departure.location_id=p_location)
    union all
    select 'booking:'||booking.id,booking.id,booking.starts_at,'Departure',
      1,coalesce((booking.data->>'quantity')::integer,0),0,booking.amount_cents,0,0
    from public.app_records booking where booking.kind='reservation' and booking.status in ('confirmed','checked_in','completed')
      and booking.starts_at>=p_from and booking.starts_at<p_through
      and (p_location is null or booking.location_id=p_location)
    union all
    select 'payment:'||payment.id,payment.record_id,payment.paid_at,'Payment',0,0,0,0,payment.amount,0
    from public.app_payments payment where p_cash and payment.status in ('paid','refunded')
      and payment.paid_at>=p_from and payment.paid_at<p_through
    union all
    select 'refund:'||refund.id,payment.record_id,refund.refunded_at,'Refund',0,0,0,0,0,refund.amount
    from refund_amounts refund join public.app_payments payment on payment.id=refund.payment_id
    where refund.refunded_at>=p_from and refund.refunded_at<p_through
  )
  select facts.key,booking.id,booking.title,booking.status,facts.stamp,facts.basis,activity.id,
    coalesce(activity.title,'Unassigned trip'),coalesce(nullif(activity.data->>'destination',''),'Unassigned destination'),
    coalesce(booking.data->>'coupon',''),facts.bookings,facts.seats,facts.capacity,facts.booked,facts.receipts,facts.refunds
  from facts
  join public.app_records booking on booking.id=facts.record_id and booking.kind in ('departure','reservation')
  left join public.app_records departure on departure.id=case when booking.kind='departure' then booking.id else booking.parent_id end
    and (p_location is null or departure.location_id=p_location)
  left join public.app_records activity on activity.id=(departure.data->>'activity')::uuid and activity.kind='activity'
    and (p_location is null or activity.location_id is null or activity.location_id=p_location)
  where p_location is null or booking.location_id=p_location
  order by facts.stamp,facts.key
$$;
revoke all on function public.app_tour_report_rows(uuid,timestamptz,timestamptz,boolean) from public,anon,authenticated;
grant execute on function public.app_tour_report_rows(uuid,timestamptz,timestamptz,boolean) to service_role;
