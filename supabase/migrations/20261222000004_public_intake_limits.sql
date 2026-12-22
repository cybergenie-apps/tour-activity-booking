-- Count bounded attempts before public offer/option lookups. No address or raw email is stored.
create table public.app_intake_attempts (
  id bigint generated always as identity primary key,
  bucket text not null,
  offer_id uuid,
  requester text,
  created_at timestamptz not null default now()
);
create index app_intake_attempts_time on public.app_intake_attempts(created_at);
create index app_intake_attempts_bucket on public.app_intake_attempts(bucket,created_at);
create index app_intake_attempts_requester on public.app_intake_attempts(requester,created_at);
create index app_intake_attempts_offer on public.app_intake_attempts(offer_id,created_at);
alter table public.app_intake_attempts enable row level security;
revoke all on public.app_intake_attempts from anon,authenticated;
grant select,insert,delete on public.app_intake_attempts to service_role;
grant usage on sequence public.app_intake_attempts_id_seq to service_role;

create function public.app_check_intake_attempt(p_key uuid,p_bucket text,p_offer uuid,p_requester text default null)
returns uuid language plpgsql set search_path=public,pg_catalog as $$
declare existing uuid; stamp timestamptz;
begin
  select record_id into existing from public.app_intake where id=p_key and bucket=p_bucket;
  if existing is not null then return existing; end if;
  -- One short installation-wide lock makes the attempt counters atomic across workers.
  perform pg_advisory_xact_lock(hashtextextended('public-intake-attempts',42));
  select record_id into existing from public.app_intake where id=p_key and bucket=p_bucket;
  if existing is not null then return existing; end if;
  stamp:=clock_timestamp();
  delete from public.app_intake_attempts where created_at<=stamp-interval '15 minutes';
  if (select count(*) from public.app_intake_attempts where bucket=p_bucket)>=12
    or p_requester is not null and (select count(*) from public.app_intake_attempts where requester=p_requester)>=30
    or (select count(*) from public.app_intake_attempts where created_at>stamp-interval '5 minutes')>=240
    or (p_offer is not null and (select count(*) from public.app_intake_attempts
      where offer_id=p_offer and created_at>stamp-interval '5 minutes')>=60) then
    raise exception 'RATE_LIMIT: Too many recent requests. Please try again in a few minutes.';
  end if;
  insert into public.app_intake_attempts(bucket,offer_id,requester,created_at) values(p_bucket,p_offer,p_requester,stamp);
  return null;
end;
$$;
revoke all on function public.app_check_intake_attempt(uuid,text,uuid,text) from public,anon,authenticated;
grant execute on function public.app_check_intake_attempt(uuid,text,uuid,text) to service_role;
