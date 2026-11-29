-- Queue order receipts into the existing customer email outbox, add service-role
-- claim/mark RPCs for the Gmail SMTP sender, and dispatch pending rows via pg_net
-- using a vault secret (the Gmail app password is never stored in the database).

alter table private.customer_notifications drop constraint if exists customer_notifications_kind_check;
alter table private.customer_notifications add constraint customer_notifications_kind_check
  check (kind = any (array[
    'order_declined', 'order_accepted',
    'booking_declined', 'booking_accepted',
    'order_receipt'
  ]));

create or replace function private.money_cents(cents integer) returns text
language sql immutable set search_path = '' as $$
  select '$' || to_char(round(coalesce(cents, 0) / 100.0, 2), 'FM999990.00');
$$;

create or replace function private.dispatch_customer_emails() returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_secret text;
  v_url text := 'https://nljzrxvfccxdcltbpava.supabase.co/functions/v1/send-customer-emails';
begin
  select s.decrypted_secret into v_secret
    from vault.decrypted_secrets s
   where s.name = 'email_dispatch_secret'
   limit 1;
  if v_secret is null or btrim(v_secret) = '' then
    return;
  end if;
  perform net.http_post(
    url := v_url,
    body := jsonb_build_object('drain', true),
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-email-dispatch-secret', v_secret
    ),
    timeout_milliseconds := 8000
  );
exception when others then
  -- Never block order/booking writes if dispatch fails; the sender can be invoked later.
  return;
end $$;

revoke all on function private.dispatch_customer_emails() from public, anon, authenticated;

create or replace function private.queue_customer_email(
  p_kind text,
  p_order_id uuid,
  p_booking_id uuid,
  p_to_email text,
  p_to_name text,
  p_subject text,
  p_body text,
  p_staff_message text
) returns void
language plpgsql security definer set search_path = '' as $$
declare
  v_email text := lower(btrim(coalesce(p_to_email, '')));
begin
  if v_email = '' or not private.valid_email(v_email) then
    return;
  end if;
  insert into private.customer_notifications (
    kind, order_id, booking_id, to_email, to_name, subject, body, staff_message
  ) values (
    p_kind, p_order_id, p_booking_id, v_email, p_to_name, p_subject, p_body, p_staff_message
  )
  on conflict do nothing;
  perform private.dispatch_customer_emails();
end $$;

revoke all on function private.queue_customer_email(text, uuid, uuid, text, text, text, text, text) from public, anon, authenticated;

create or replace function private.maybe_queue_order_receipt(p_order_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.orders%rowtype;
  v_email text;
  v_when text;
  v_items text;
  v_pay text;
  v_body text;
  v_sign text := E'\n\nCafé Turquoise\n81 Devon Street West, New Plymouth\n06 757 8921';
begin
  select * into r from public.orders where id = p_order_id;
  if not found then return; end if;
  v_email := lower(btrim(coalesce(r.email, '')));
  if v_email = '' or not private.valid_email(v_email) then return; end if;

  if r.payment_method = 'online' and r.payment_status is distinct from 'paid' then
    return;
  end if;

  -- Wait until line items exist (place_order inserts the order first, then the items).
  if not exists (select 1 from public.order_items oi where oi.order_id = r.id) then
    return;
  end if;

  select string_agg(oi.qty::text || ' × ' || oi.name || '  ' || private.money_cents(oi.line_cents), E'\n' order by oi.id)
    into v_items
    from public.order_items oi
   where oi.order_id = r.id;

  v_when := case
    when r.pickup_type = 'later' and r.pickup_at is not null then 'Pickup at ' || private.fmt_nz(r.pickup_at) || '.'
    else 'We will have it ready as soon as we can.'
  end;
  v_pay := case
    when r.payment_method = 'online' and r.payment_status = 'paid' then 'Paid online. Total ' || private.money_cents(r.total_cents) || '.'
    when r.payment_method = 'counter' then 'Please pay at the counter when you pick up. Total ' || private.money_cents(r.total_cents) || '.'
    else 'Total ' || private.money_cents(r.total_cents) || '.'
  end;

  v_body := 'Hello ' || coalesce(r.customer_name, '') || E',\n\n' ||
    'Thank you for your order (' || r.ref || ').' || E'\n\n' ||
    coalesce(v_items, '') || E'\n' || v_pay || E'\n' || v_when;
  if r.notes is not null and btrim(r.notes) <> '' then
    v_body := v_body || E'\n\nNotes: ' || r.notes;
  end if;
  v_body := v_body || v_sign;

  perform private.queue_customer_email(
    'order_receipt',
    r.id,
    null,
    v_email,
    r.customer_name,
    'Café Turquoise: your order ' || r.ref,
    v_body,
    null
  );
end $$;

revoke all on function private.maybe_queue_order_receipt(uuid) from public, anon, authenticated;

create or replace function private.queue_order_receipt_on_items() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  perform private.maybe_queue_order_receipt(new.order_id);
  return new;
end $$;

create or replace function private.queue_order_receipt_on_paid() returns trigger
language plpgsql security definer set search_path = '' as $$
begin
  if tg_op = 'UPDATE' and new.payment_status = 'paid' and old.payment_status is distinct from 'paid' then
    perform private.maybe_queue_order_receipt(new.id);
  end if;
  return new;
end $$;

drop trigger if exists orders_receipt_on_paid on public.orders;
create trigger orders_receipt_on_paid
  after update of payment_status on public.orders
  for each row execute function private.queue_order_receipt_on_paid();

drop trigger if exists order_items_receipt_notify on public.order_items;
create constraint trigger order_items_receipt_notify
  after insert on public.order_items
  deferrable initially deferred
  for each row execute function private.queue_order_receipt_on_items();

create or replace function public.claim_pending_customer_emails(max_n integer)
returns table (
  id bigint,
  kind text,
  to_email text,
  subject text,
  body text
)
language plpgsql security definer set search_path = '' as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if max_n is null or max_n < 1 then
    max_n := 10;
  end if;
  if max_n > 25 then
    max_n := 25;
  end if;
  return query
  with picked as (
    select n.id
      from private.customer_notifications n
     where n.status = 'pending'
     order by n.created_at
     limit max_n
     for update skip locked
  )
  update private.customer_notifications n
     set status = 'sending',
         attempts = n.attempts + 1
    from picked
   where n.id = picked.id
  returning n.id, n.kind, n.to_email, n.subject, n.body;
end $$;

create or replace function public.mark_customer_email_result(p_id bigint, p_status text, p_error text)
returns void
language plpgsql security definer set search_path = '' as $$
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  if p_status not in ('sent', 'failed', 'skipped') then
    raise exception 'Invalid status' using errcode = '22023';
  end if;
  update private.customer_notifications n
     set status = p_status,
         last_error = case when p_status = 'sent' then null else left(p_error, 500) end,
         sent_at = case when p_status = 'sent' then now() else n.sent_at end
   where n.id = p_id
     and n.status = 'sending';
end $$;

revoke all on function public.claim_pending_customer_emails(integer) from public, anon, authenticated;
revoke all on function public.mark_customer_email_result(bigint, text, text) from public, anon, authenticated;
grant execute on function public.claim_pending_customer_emails(integer) to service_role;
grant execute on function public.mark_customer_email_result(bigint, text, text) to service_role;
