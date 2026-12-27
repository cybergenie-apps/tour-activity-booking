-- Departure shares have no guest contact in the model. Preserve legacy, unexpired shares
-- after ordinary departure edits while leaving booking and enquiry authority conservative.
update public.app_portal_links link set guest_authority=record.guest_authority
from public.app_records record
where link.record_id=record.id and record.kind='departure' and record.customer_id is null
  and record.guest_authority=1 and link.guest_authority=0 and link.expires_at>now();

create or replace function public.app_update_guest_authority() returns trigger
language plpgsql set search_path=public,pg_catalog as $$
declare
  contact_email text;
  contact_phone text;
  phone_digits text;
  recipient_changed boolean := false;
  guest_text_key text;
begin
  if old.data->>'intake_contact_state'='submitted' and new.data->>'intake_contact_state'='confirmed'
    and old.customer_id=new.customer_id then
    select lower(btrim(coalesce(data->>'email',''))),btrim(coalesce(data->>'phone',''))
      into contact_email,contact_phone
      from public.app_records where id=new.customer_id and kind='customer' for share;
    if found then
      phone_digits:=regexp_replace(contact_phone,'[^0-9]','','g');
      contact_phone:=case
        when length(phone_digits)=10 and left(contact_phone,1)<>'+' then '+1'||phone_digits
        when length(phone_digits)=11 and left(phone_digits,1)='1' then '+'||phone_digits
        when left(contact_phone,1)='+' and length(phone_digits) between 8 and 15 then '+'||phone_digits
        else ''
      end;
      recipient_changed:=contact_email is distinct from lower(btrim(coalesce(old.data->>'intake_contact_email','')))
        or coalesce(old.data->>'intake_contact_phone','')<>'' and contact_phone is distinct from old.data->>'intake_contact_phone';
    end if;
  end if;
  if recipient_changed then
    guest_text_key:=case old.kind when 'reservation' then 'guest_notes' when 'enquiry' then 'question' end;
    if nullif(btrim(new.data->>guest_text_key,E' \t\n\r'),'') is not null
      and btrim(new.data->>guest_text_key,E' \t\n\r') is distinct from btrim(old.data->>guest_text_key,E' \t\n\r') then
      raise exception 'CONTACT: Save the guest confirmation before writing new guest text.';
    end if;
  end if;
  if recipient_changed or new.customer_id is distinct from old.customer_id or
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

create or replace trigger review_booking_change_requests after update on public.app_records
for each row when (new.kind='reservation' and new.guest_authority is distinct from old.guest_authority)
execute function public.app_review_booking_change_requests();
