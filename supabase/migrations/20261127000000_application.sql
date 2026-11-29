create table public.app_profiles (
  id uuid primary key references auth.users(id) on delete cascade,
  name text not null check (length(name) between 1 and 120),
  role text not null check (role in ('owner','manager','staff','vendor','customer')),
  location_id uuid,
  customer_id uuid,
  active boolean not null default true
);

create table public.app_records (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind ~ '^[a-z][a-z_]{1,39}$'),
  title text not null check (length(title) between 1 and 180),
  status text not null check (status ~ '^[a-z][a-z_]{1,39}$'),
  data jsonb not null default '{}' check (jsonb_typeof(data) = 'object' and octet_length(data::text) <= 32000),
  customer_id uuid references public.app_records(id),
  location_id uuid references public.app_records(id),
  parent_id uuid references public.app_records(id),
  assignee_id uuid references public.app_profiles(id),
  starts_at timestamptz,
  ends_at timestamptz,
  hold_until timestamptz,
  amount_cents integer not null default 0 check (amount_cents >= 0),
  version integer not null default 1,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at is null or starts_at is not null and ends_at > starts_at)
);
alter table public.app_profiles add foreign key (location_id) references public.app_records(id);
alter table public.app_profiles add foreign key (customer_id) references public.app_records(id);
create index app_records_kind on public.app_records(kind, starts_at, created_at desc);
create index app_records_customer on public.app_records(customer_id);
create index app_records_parent on public.app_records(parent_id);
create index app_records_assignee on public.app_records(assignee_id);

create table public.app_tour_waivers (
  reservation_id uuid not null references public.app_records(id),
  position integer not null check (position between 1 and 50),
  participant text not null check (length(participant) between 2 and 120),
  signer text not null check (length(signer) between 2 and 120),
  revision text not null,
  digest text not null check (digest ~ '^[a-f0-9]{64}$'),
  signed_at timestamptz not null default now(),
  primary key(reservation_id,position)
);
alter table public.app_tour_waivers enable row level security;
revoke all on public.app_tour_waivers from anon,authenticated;
grant select,insert on public.app_tour_waivers to service_role;

create table public.app_events (
  id bigint generated always as identity primary key,
  record_id uuid not null references public.app_records(id) on delete cascade,
  actor_id uuid references public.app_profiles(id) on delete set null,
  type text not null,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index app_events_recent on public.app_events(record_id, created_at desc);

create table public.app_allocations (
  record_id uuid references public.app_records(id) on delete cascade,
  resource_id uuid references public.app_records(id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  quantity integer not null check (quantity > 0),
  expires_at timestamptz,
  primary key (record_id, resource_id),
  check (record_id <> resource_id and ends_at > starts_at)
);
create index app_allocations_lookup on public.app_allocations(resource_id, starts_at, ends_at);

create table public.app_credit_uses (
  enrollment_id uuid primary key references public.app_records(id) on delete cascade,
  pass_id uuid not null references public.app_records(id),
  cycle integer not null default 0 check (cycle >= 0)
);
create index app_credit_uses_pass on public.app_credit_uses(pass_id,cycle);

create table public.app_portal_links (
  token_hash text primary key,
  record_id uuid not null references public.app_records(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create table public.app_intake (
  id uuid primary key,
  bucket text not null,
  record_id uuid not null references public.app_records(id) on delete cascade,
  created_at timestamptz not null default now()
);
create index app_intake_bucket on public.app_intake(bucket, created_at);

create table public.app_files (
  id uuid primary key default gen_random_uuid(),
  record_id uuid not null references public.app_records(id) on delete cascade,
  path text not null unique,
  filename text not null,
  mime text not null,
  created_at timestamptz not null default now()
);

create table public.app_payments (
  id uuid primary key default gen_random_uuid(),
  record_id uuid not null references public.app_records(id),
  purpose text not null check (purpose in ('deposit','balance','invoice','booking','membership','class')),
  amount integer not null check (amount > 0),
  currency text not null check (currency = 'usd'),
  status text not null default 'open' check (status in ('open','paid','void','issue','refunded')),
  target_status text,
  checkout_opt_in boolean not null default false,
  automatic_balance boolean not null default false,
  period text check (period in ('month','year')),
  tender text not null default 'stripe' check (tender in ('stripe','cash','check','bank','other')),
  reference text,
  recorded_by uuid references public.app_profiles(id),
  provider_checkout text unique,
  provider_intent text,
  provider_subscription text,
  checkout_url text,
  refunded integer not null default 0 check (refunded >= 0 and refunded <= amount),
  paid_at timestamptz,
  created_at timestamptz not null default now()
);
create unique index app_payments_open on public.app_payments(record_id, purpose) where status = 'open';
create index app_payments_record on public.app_payments(record_id, created_at desc);
create index app_payments_intent on public.app_payments(provider_intent);

create table public.app_tour_balance_authority (
  reservation_id uuid primary key references public.app_records(id),
  deposit_id uuid not null unique references public.app_payments(id),
  charge_id uuid unique references public.app_payments(id),
  limit_cents integer not null check(limit_cents>0),
  due_at timestamptz not null,
  authorized_at timestamptz not null default now(),
  terms_version text not null default 'balance:1',
  state text not null default 'awaiting_deposit'
    check(state in ('awaiting_deposit','ready','running','settled','fallback','revoked','review')),
  provider_customer text,
  provider_method text,
  claimed_at timestamptz,
  first_attempt_at timestamptz
);
alter table public.app_tour_balance_authority enable row level security;
revoke all on public.app_tour_balance_authority from anon,authenticated;
grant select,insert,update on public.app_tour_balance_authority to service_role;

create table public.app_provider_events (
  provider text not null,
  id text not null,
  category text not null,
  created_at timestamptz not null default now(),
  primary key (provider,id)
);

create table public.app_messages (
  id uuid primary key default gen_random_uuid(),
  record_id uuid not null references public.app_records(id),
  channel text not null check (channel in ('email','sms')),
  recipient text not null,
  subject text not null,
  body text not null check (length(body) between 1 and 4000),
  status text not null default 'queued' check (status in ('queued','sending','unconfirmed','sent','delivered','retry','failed','suppressed','simulated','received')),
  due_at timestamptz not null default now(),
  leased_at timestamptz,
  provider_id text,
  last_error text,
  dedup_key text unique,
  expected_start timestamptz,
  message_type text check (message_type in ('reminder','waitlist','move','balance','confirmation','cancellation','automatic_fallback')),
  template_revision text,
  attempts integer not null default 0,
  created_at timestamptz not null default now()
);
create index app_messages_due on public.app_messages(status,due_at);
create index app_messages_recent on public.app_messages(record_id, created_at desc);
create index app_messages_provider on public.app_messages(provider_id);
create table public.app_sms_opt_out (
  phone text primary key,
  recorded_at timestamptz not null default now()
);

alter table public.app_profiles enable row level security;
alter table public.app_records enable row level security;
alter table public.app_events enable row level security;
alter table public.app_allocations enable row level security;
alter table public.app_credit_uses enable row level security;
alter table public.app_portal_links enable row level security;
alter table public.app_intake enable row level security;
alter table public.app_files enable row level security;
alter table public.app_payments enable row level security;
alter table public.app_provider_events enable row level security;
alter table public.app_messages enable row level security;
alter table public.app_sms_opt_out enable row level security;

revoke all on public.app_profiles, public.app_records, public.app_events, public.app_allocations,
  public.app_credit_uses, public.app_portal_links, public.app_intake, public.app_files, public.app_payments,
  public.app_provider_events, public.app_messages, public.app_sms_opt_out from anon, authenticated;
grant select on public.app_profiles, public.app_records to authenticated;
grant all on public.app_profiles, public.app_records, public.app_events, public.app_allocations,
  public.app_credit_uses, public.app_portal_links, public.app_intake, public.app_files, public.app_payments,
  public.app_provider_events, public.app_messages, public.app_sms_opt_out to service_role;
grant usage, select on sequence public.app_events_id_seq to service_role;
create policy own_profile on public.app_profiles for select to authenticated using (id = (select auth.uid()));
-- Visitors and vendors use filtered server views so internal JSON fields remain private.
create policy staff_records on public.app_records for select to authenticated using (exists (
  select 1 from public.app_profiles p where p.id = (select auth.uid()) and p.active and (
    p.role in ('owner','manager') or p.role = 'staff' and
    (p.location_id is null or p.location_id = app_records.location_id)
  )
));

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('app-files', 'app-files', false, 5242880, array['image/jpeg','image/png','image/webp','application/pdf'])
on conflict (id) do nothing;

create function public.app_save_record(p_actor uuid, p_row jsonb, p_resources uuid[] default '{}',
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

create function public.app_create_intake(p_key uuid,p_bucket text,p_contact jsonb,p_row jsonb,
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
  if p_contact->>'email' is not null then
    select * into contact from public.app_records where kind = 'customer'
      and lower(data->>'email') = lower(p_contact->>'email') order by created_at limit 1;
  end if;
  if contact.id is null and p_contact->>'name' is not null then
    insert into public.app_records(kind,title,status,data) values
      ('customer',p_contact->>'name','active',p_contact - 'name') returning * into contact;
  end if;
  if contact.id is not null then
    p_row := p_row || jsonb_build_object('customer_id',contact.id,
      'data',coalesce(p_row->'data','{}') || jsonb_build_object('customer',contact.id));
  end if;
  saved := public.app_save_record(null,p_row,p_resources,p_quantity,p_credit,
    jsonb_build_object('origin','public'));
  insert into public.app_portal_links(token_hash,record_id,expires_at)
    values (p_token_hash,saved.id,p_token_expires);
  insert into public.app_intake(id,bucket,record_id) values (p_key,p_bucket,saved.id);
  return saved;
end
$$;

create function public.app_begin_payment(p_record uuid,p_version integer,p_purpose text,p_amount integer,
  p_period text,p_target text,p_save_method boolean default false) returns public.app_payments
language plpgsql set search_path = public, pg_catalog as $$
declare
  row_data public.app_records;
  result public.app_payments;
begin
  select * into row_data from public.app_records where id = p_record for update;
  if row_data.id is null or row_data.version <> p_version or row_data.status in ('cancelled','archived','refunded','void','declined','ended')
    or row_data.hold_until <= now() then
    raise exception 'PAYMENT: The record changed or its hold expired. Refresh it before collecting payment.';
  end if;
  select * into result from public.app_payments
    where record_id = p_record and purpose = p_purpose and status = 'open' for update;
  if result.id is not null then
    if result.automatic_balance then raise exception 'PAYMENT: An automatic balance charge is processing.';end if;
    if result.amount <> p_amount or result.checkout_opt_in<>p_save_method then
      raise exception 'PAYMENT: A checkout for an earlier amount is still open. Resolve it before charging again.';
    end if;
    return result;
  end if;
  if exists (select 1 from public.app_payments where record_id = p_record and purpose = p_purpose and status = 'issue') then
    raise exception 'PAYMENT: This charge has already been collected or needs reconciliation.';
  end if;
  if p_save_method and (row_data.kind<>'reservation' or row_data.status<>'pending' or p_purpose<>'deposit' or
    (row_data.data->>'auto_balance_offer') is distinct from 'true' or row_data.amount_cents<=p_amount or
    row_data.data->>'balance_due_at' is null) then raise exception 'PAYMENT: This booking cannot save a card for its balance.';end if;
  insert into public.app_payments (record_id,purpose,amount,currency,period,target_status,checkout_opt_in)
    values (p_record,p_purpose,p_amount,'usd',p_period,p_target,p_save_method) returning * into result;
  if p_save_method then
    insert into public.app_tour_balance_authority(reservation_id,deposit_id,limit_cents,due_at)
      values(p_record,result.id,row_data.amount_cents-p_amount,(row_data.data->>'balance_due_at')::timestamptz)
      on conflict(reservation_id) do update set deposit_id=excluded.deposit_id,limit_cents=excluded.limit_cents,
        due_at=excluded.due_at,authorized_at=now(),state='awaiting_deposit',provider_customer=null,provider_method=null
      where app_tour_balance_authority.state in ('awaiting_deposit','revoked');
  end if;
  return result;
end
$$;

create table public.app_tour_refunds (
  id bigint generated always as identity primary key,
  payment_id uuid not null references public.app_payments(id) on delete cascade,
  cumulative_amount integer not null check(cumulative_amount>0),
  refunded_at timestamptz not null default now(),
  unique(payment_id,cumulative_amount)
);
create index app_tour_refunds_date on public.app_tour_refunds(refunded_at,payment_id);
alter table public.app_tour_refunds enable row level security;
revoke all on public.app_tour_refunds from public,anon,authenticated;
grant select,insert,update on public.app_tour_refunds to service_role;
grant usage on sequence public.app_tour_refunds_id_seq to service_role;

create function public.app_apply_payment(p_event_id text,p_payment uuid,p_category text,p_amount integer,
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
    item.status in ('cancelled','archived','expired','refunded','void','declined','ended') or item.hold_until <= clock_timestamp() then
    update public.app_payments set status='issue',provider_intent=p_intent,
      provider_subscription=p_subscription,paid_at=now() where id=pay.id;
    update public.app_records set data = data || jsonb_build_object('payment_status','needs_review'),
      version=version+1,updated_at=now() where id=item.id;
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

create function public.app_claim_messages(p_limit integer default 20) returns setof public.app_messages
language sql set search_path = public, pg_catalog as $$
  update public.app_messages set status='sending', leased_at=now(), attempts=attempts+1
    where id in (select id from public.app_messages where attempts < 5 and due_at <= now() and
      (status in ('queued','retry') or status='sending' and leased_at < now()-interval '10 minutes')
      order by due_at limit least(greatest(p_limit,1),40) for update skip locked)
    returning *
$$;

revoke all on function public.app_save_record(uuid,jsonb,uuid[],integer,uuid,jsonb),
  public.app_create_intake(uuid,text,jsonb,jsonb,uuid[],integer,uuid,text,timestamptz),
  public.app_begin_payment(uuid,integer,text,integer,text,text,boolean),
  public.app_apply_payment(text,uuid,text,integer,text,text,text,text,bigint),
  public.app_claim_messages(integer) from public, anon, authenticated;
grant execute on function public.app_save_record(uuid,jsonb,uuid[],integer,uuid,jsonb),
  public.app_create_intake(uuid,text,jsonb,jsonb,uuid[],integer,uuid,text,timestamptz),
  public.app_begin_payment(uuid,integer,text,integer,text,text,boolean),
  public.app_apply_payment(text,uuid,text,integer,text,text,text,text,bigint),
  public.app_claim_messages(integer) to service_role;

create function public.app_departure_availability(p_departures uuid[])
returns table (id uuid, available integer)
language sql stable set search_path = public, pg_catalog as $$
  select departure.id,
    greatest(0, min(case when resource.id is null or resource.status in ('archived','cancelled','inactive','closed')
      then 0 else coalesce((resource.data->>'capacity')::integer, 1) - peak.used end))::integer
  from public.app_records departure
  join public.app_records activity
    on activity.id = (departure.data->>'activity')::uuid and activity.kind = 'activity' and activity.status = 'active'
  cross join lateral (
    select departure.id as resource_id
    union
    select value::uuid from jsonb_array_elements_text(coalesce(departure.data->'resources', '[]'::jsonb))
  ) required
  left join public.app_records resource on resource.id = required.resource_id
  cross join lateral (
    with occupied as (
      select greatest(allocation.starts_at, departure.starts_at) as point, allocation.ends_at, allocation.quantity
      from public.app_allocations allocation
      where allocation.resource_id = required.resource_id and allocation.starts_at < departure.ends_at
        and allocation.ends_at > departure.starts_at
        and (allocation.expires_at is null or allocation.expires_at > now())
    ), points as (
      select departure.starts_at as at union select occupied.point from occupied
    )
    select max((select coalesce(sum(quantity), 0) from occupied
      where occupied.point <= points.at and occupied.ends_at > points.at)) as used
    from points
  ) peak
  where departure.id = any(p_departures) and departure.kind = 'departure' and departure.status = 'open'
    and departure.starts_at > now()
  group by departure.id
$$;
revoke all on function public.app_departure_availability(uuid[]) from public, anon, authenticated;
grant execute on function public.app_departure_availability(uuid[]) to service_role;

create function public.app_record_offline_payment(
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
  select * into prior from public.app_payments where id=p_key;
  if prior.id is not null then
    if prior.record_id<>p_record or prior.amount<>p_amount or prior.tender<>p_tender or prior.reference is distinct from p_note
      or prior.paid_at is distinct from p_received then
      raise exception 'PAYMENT: This payment request has already been used.';
    end if;
    return item;
  end if;
  if not exists (select 1 from public.app_profiles where id=p_actor and active and role in ('owner','manager')) then
    raise exception 'PAYMENT: A manager is needed to record offline payments.';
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
  if item.kind='reservation' and item.status='pending' and paid_total>=coalesce(nullif((item.data->>'booking_deposit')::integer,0),item.amount_cents) then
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

create function public.app_reverse_offline_payment(p_actor uuid,p_record uuid,p_payment uuid,p_reason text)
returns public.app_records language plpgsql set search_path = public, pg_catalog as $$
declare
  item public.app_records;
  payment public.app_payments;
  paid_total integer;
begin
  if not exists (select 1 from public.app_profiles where id=p_actor and active and role in ('owner','manager')) then
    raise exception 'PAYMENT: A manager is needed to reverse offline payments.';
  end if;
  select * into item from public.app_records where id=p_record for update;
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

revoke all on function public.app_record_offline_payment(uuid,uuid,uuid,integer,text,text,timestamptz,text,text),
  public.app_reverse_offline_payment(uuid,uuid,uuid,text) from public, anon, authenticated;
grant execute on function public.app_record_offline_payment(uuid,uuid,uuid,integer,text,text,timestamptz,text,text),
  public.app_reverse_offline_payment(uuid,uuid,uuid,text) to service_role;

create function public.app_materialize_schedule(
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
       or (actor.role='staff' and actor.location_id is not null and actor.location_id is distinct from source.location_id)
       or source.status<>'open' or source.starts_at<=now() then
      raise exception 'SCHEDULE: Use an open session that you can edit.';
    end if;
  else
    select * into rule from public.app_records where id=p_rule and kind='schedule_rule' for update;
    if rule.id is null or rule.parent_id is distinct from source.id or rule.version is distinct from p_rule_version
       or rule.status<>'active' or source.status in ('archived','cancelled') then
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
revoke all on function public.app_materialize_schedule(uuid,uuid,integer,jsonb,uuid,integer) from public, anon, authenticated;
grant execute on function public.app_materialize_schedule(uuid,uuid,integer,jsonb,uuid,integer) to service_role;

create function public.app_sign_tour_waiver(p_booking uuid,p_version integer,p_slot integer,
  p_participant text,p_signer text,p_revision text,p_digest text)
returns text language plpgsql set search_path=public,pg_catalog as $$
declare item public.app_records; existing public.app_tour_waivers;
begin
  select * into item from public.app_records where id=p_booking and kind='reservation' for update;
  if item.id is null or item.version<>p_version or item.status not in ('pending','confirmed')
    or item.hold_until<=clock_timestamp() or item.data->>'waiver_text' is null
    or p_slot<1 or p_slot>(item.data->>'quantity')::integer then
    raise exception 'STALE: This waiver changed. Refresh the booking before signing.';
  end if;
  select * into existing from public.app_tour_waivers where reservation_id=p_booking and position=p_slot;
  if existing.reservation_id is not null then
    if existing.participant=p_participant and existing.signer=p_signer and existing.digest=p_digest then return 'signed'; end if;
    return 'different';
  end if;
  insert into public.app_tour_waivers(reservation_id,position,participant,signer,revision,digest)
    values(p_booking,p_slot,p_participant,p_signer,p_revision,p_digest);
  update public.app_records set data=data||jsonb_build_object('participants_signed_count',
    (select count(*) from public.app_tour_waivers where reservation_id=p_booking)),
    version=version+1,updated_at=now() where id=p_booking;
  insert into public.app_events(record_id,type,detail)
    values(p_booking,'participant_waiver_signed',jsonb_build_object('position',p_slot,'revision',p_revision,'digest',p_digest));
  return 'signed';
end;
$$;
revoke all on function public.app_sign_tour_waiver(uuid,integer,integer,text,text,text,text) from public,anon,authenticated;
grant execute on function public.app_sign_tour_waiver(uuid,integer,integer,text,text,text,text) to service_role;

create function public.app_claim_tour_auto_balances(p_limit integer default 6)
returns table(reservation_id uuid,charge_id uuid,amount integer,provider_customer text,provider_method text,
  provider_intent text,first_attempt_at timestamptz)
language plpgsql set search_path=public,pg_catalog as $$
declare row_data public.app_records; permit public.app_tour_balance_authority; payment public.app_payments; balance integer;
begin
  for row_data in
    select r.* from public.app_records r join public.app_tour_balance_authority a on a.reservation_id=r.id
    where (a.state='ready' and a.due_at<=now()) or (a.state='running' and a.claimed_at<now()-interval '3 minutes')
    order by a.due_at limit least(greatest(p_limit,1),10) for update of r skip locked
  loop
    select * into permit from public.app_tour_balance_authority a where a.reservation_id=row_data.id for update;
    if permit.state='running' and permit.claimed_at>=now()-interval '3 minutes' then continue;end if;
    if permit.state not in ('ready','running') then continue;end if;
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
      update public.app_tour_balance_authority a set claimed_at=now() where a.reservation_id=permit.reservation_id;
    end if;
    reservation_id:=row_data.id;charge_id:=payment.id;amount:=payment.amount;
    provider_customer:=permit.provider_customer;provider_method:=permit.provider_method;provider_intent:=payment.provider_intent;
    first_attempt_at:=permit.first_attempt_at;return next;
  end loop;
end;
$$;
revoke all on function public.app_claim_tour_auto_balances(integer) from public,anon,authenticated;
grant execute on function public.app_claim_tour_auto_balances(integer) to service_role;

create function public.app_finish_tour_balance(p_reservation uuid,p_payment uuid,p_state text)
returns void language plpgsql set search_path=public,pg_catalog as $$
declare pay public.app_payments;
begin
  perform id from public.app_records where id=p_reservation for update;
  select * into pay from public.app_payments where id=p_payment and record_id=p_reservation and automatic_balance for update;
  if pay.id is null or p_state not in ('fallback','review') then return;end if;
  if pay.status<>'open' then return;end if;
  update public.app_payments set status=case when p_state='fallback' then 'void' else 'issue' end where id=pay.id;
  update public.app_tour_balance_authority set state=p_state where reservation_id=p_reservation and charge_id=p_payment;
  insert into public.app_events(record_id,type,detail) values(p_reservation,'automatic_balance_'||p_state,jsonb_build_object('payment',p_payment));
end;
$$;
revoke all on function public.app_finish_tour_balance(uuid,uuid,text) from public,anon,authenticated;
grant execute on function public.app_finish_tour_balance(uuid,uuid,text) to service_role;

create function public.app_tour_report_rows(p_location uuid,p_from timestamptz,p_through timestamptz,p_cash boolean)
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
  left join public.app_records activity on activity.id=(departure.data->>'activity')::uuid and activity.kind='activity'
  where p_location is null or booking.location_id=p_location
  order by facts.stamp,facts.key
$$;
revoke all on function public.app_tour_report_rows(uuid,timestamptz,timestamptz,boolean) from public,anon,authenticated;
grant execute on function public.app_tour_report_rows(uuid,timestamptz,timestamptz,boolean) to service_role;
create index app_tour_paid_report on public.app_payments(paid_at,record_id) where status in ('paid','refunded');

create function public.app_mark_tour_no_show(p_actor uuid,p_id uuid,p_version integer,p_mark boolean)
returns public.app_records language plpgsql set search_path=public,pg_catalog as $$
declare
  reservation public.app_records;
  end_at timestamptz;
begin
  select * into reservation from public.app_records where id=p_id and kind='reservation' for update;
  if reservation.id is null or not exists(select 1 from public.app_profiles actor where actor.id=p_actor and actor.active
    and (actor.role in ('owner','manager') or actor.role='staff' and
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
revoke all on function public.app_mark_tour_no_show(uuid,uuid,integer,boolean) from public,anon,authenticated;
grant execute on function public.app_mark_tour_no_show(uuid,uuid,integer,boolean) to service_role;
