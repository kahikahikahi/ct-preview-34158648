-- Optional customer receipt emails, hide CT-XXXX from customer/staff-facing email text,
-- and store email_receipt on the order (default true).

alter table public.orders
  add column if not exists email_receipt boolean not null default true;


do $patch$
declare
  src text;
begin
  src := pg_get_functiondef('private.place_order(jsonb)'::regprocedure);

  if src not like '%v_email_receipt%' then
    if src not like '%v_order_id uuid;%' then
      raise exception 'private.place_order does not have the expected declarations';
    end if;
    src := replace(
      src,
      '  v_order_id uuid;',
      E'  v_order_id uuid;\n  v_email_receipt boolean := true;'
    );
  end if;

  if src not like '%payload ? ''email_receipt''%' then
    if src not like '%if jsonb_typeof(payload) <> ''object'' then raise exception ''Invalid order''%' then
      raise exception 'private.place_order does not have the expected start of body';
    end if;
    src := replace(
      src,
      E'  if jsonb_typeof(payload) <> ''object'' then raise exception ''Invalid order'' using errcode = ''22023''; end if;\n',
      E'  if jsonb_typeof(payload) <> ''object'' then raise exception ''Invalid order'' using errcode = ''22023''; end if;\n\n'
      || E'  if payload ? ''email_receipt'' then\n'
      || E'    begin\n'
      || E'      if jsonb_typeof(payload->''email_receipt'') in (''boolean'', ''string'') then\n'
      || E'        v_email_receipt := coalesce((payload->>''email_receipt'')::boolean, true);\n'
      || E'      end if;\n'
      || E'    exception when others then\n'
      || E'      v_email_receipt := true;\n'
      || E'    end;\n'
      || E'  end if;\n'
    );
  end if;

  if src like '%email_receipt, payment_status%' or src like '%(customer_name, phone, email, pickup_type, pickup_at, notes, payment_method, email_receipt,%' then
    null; -- already patched insert
  else
    if src not like '%insert into public.orders (customer_name, phone, email, pickup_type, pickup_at, notes, payment_method, payment_status, total_cents, request_id)%' then
      raise exception 'private.place_order does not have the expected INSERT';
    end if;
    src := replace(
      src,
      'insert into public.orders (customer_name, phone, email, pickup_type, pickup_at, notes, payment_method, payment_status, total_cents, request_id)
    values (v_name, v_phone, v_email, v_type, v_pickup_at, v_notes, v_pay, ''unpaid'', v_total, v_rid)',
      'insert into public.orders (customer_name, phone, email, pickup_type, pickup_at, notes, payment_method, payment_status, total_cents, request_id, email_receipt)
    values (v_name, v_phone, v_email, v_type, v_pickup_at, v_notes, v_pay, ''unpaid'', v_total, v_rid, v_email_receipt)'
    );
  end if;

  execute src;
end
$patch$;

-- ASAP customer receipts and live order views say "ASAP" until staff set a time.

create or replace function private.maybe_queue_order_receipt(p_order_id uuid) returns void
language plpgsql security definer set search_path = '' as $$
declare
  r public.orders%rowtype;
  v_email text;
  v_when text;
  v_items text;
  v_pay text;
  v_body text;
  v_at timestamptz;
  v_sign text := E'\n\nCafé Turquoise\n81 Devon Street West, New Plymouth\n06 757 8921';
begin
  select * into r from public.orders where id = p_order_id;
  if not found then return; end if;
  v_email := lower(btrim(coalesce(r.email, '')));
  if v_email = '' or not private.valid_email(v_email) then return; end if;
  if r.email_receipt is distinct from true then return; end if;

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

  v_at := coalesce(r.ready_at, case when r.pickup_type is distinct from 'asap' then r.pickup_at end);
  v_when := case
    when v_at is not null then
      'Pickup ' ||
      case
        when (v_at at time zone 'Pacific/Auckland')::date
           = (coalesce(r.created_at, now()) at time zone 'Pacific/Auckland')::date
          then 'today'
        else 'tomorrow'
      end ||
      ' at ' ||
      trim(to_char(v_at at time zone 'Pacific/Auckland', 'FMHH12:MI')) ||
      ' ' || lower(trim(to_char(v_at at time zone 'Pacific/Auckland', 'AM'))) || '.'
    else 'Pickup ASAP.'
  end;
  v_pay := case
    when r.payment_method = 'online' and r.payment_status = 'paid' then 'Paid online. Total ' || private.money_cents(r.total_cents) || '.'
    when r.payment_method = 'counter' then 'Please pay at the counter when you pick up. Total ' || private.money_cents(r.total_cents) || '.'
    else 'Total ' || private.money_cents(r.total_cents) || '.'
  end;

  v_body := 'Hello ' || coalesce(r.customer_name, '') || E',\n\n' ||
    'Thank you for your order.' || E'\n\n' ||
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
    'Café Turquoise: your order',
    v_body,
    null
  );
end $$;

create or replace function public.get_live_order(payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_request_id uuid;
  v_id uuid;
  v_ref text;
  v_order public.orders%rowtype;
  v_items jsonb;
begin
  begin
    v_request_id := nullif(btrim(coalesce(payload->>'request_id', '')), '')::uuid;
  exception when invalid_text_representation then
    return jsonb_build_object('live', false);
  end;
  begin
    v_id := nullif(btrim(coalesce(payload->>'id', '')), '')::uuid;
  exception when invalid_text_representation then
    v_id := null;
  end;
  v_ref := nullif(btrim(coalesce(payload->>'ref', '')), '');

  if v_request_id is null or (v_id is null and v_ref is null) then
    return jsonb_build_object('live', false);
  end if;

  select * into v_order
    from public.orders o
   where o.request_id = v_request_id
     and (v_id is null or o.id = v_id)
     and (v_ref is null or o.ref = v_ref);

  if not found then
    return jsonb_build_object('live', false);
  end if;

  if v_order.status not in ('new', 'accepted', 'preparing', 'ready') then
    return jsonb_build_object('live', false);
  end if;

  if v_order.payment_method = 'online' and v_order.payment_status is distinct from 'paid' then
    return jsonb_build_object('live', false);
  end if;

  select coalesce(
           jsonb_agg(
             jsonb_build_object(
               'name', i.name,
               'qty', i.qty,
               'total', i.line_cents
             ) order by i.id
           ),
           '[]'::jsonb
         )
    into v_items
    from public.order_items i
   where i.order_id = v_order.id;

  return jsonb_build_object(
    'live', true,
    'id', v_order.id,
    'ref', v_order.ref,
    'name', v_order.customer_name,
    'notes', v_order.notes,
    'pay', v_order.payment_method,
    'status', v_order.status,
    'total_cents', v_order.total_cents,
    'pickup_type', v_order.pickup_type,
    'pickup_at', v_order.pickup_at,
    'ready_at', v_order.ready_at,
    'email_receipt', coalesce(v_order.email_receipt, true),
    'items', v_items
  );
end;
$function$;

revoke all on function public.get_live_order(jsonb) from public;
grant execute on function public.get_live_order(jsonb) to anon, authenticated;

-- Fix NZ date formatting (D is weekday 1-7, not day of month) and
-- slim the order-accepted customer email to pickup time plus the shop sign-off.

create or replace function private.fmt_nz(ts timestamp with time zone)
returns text
language sql
stable
set search_path to ''
as $$
  select to_char(ts at time zone 'Pacific/Auckland', 'FMDay FMDD FMMonth YYYY, FMHH12:MIam');
$$;

create or replace function private.notify_on_status_change()
returns trigger
language plpgsql
security definer
set search_path to ''
as $$
declare
  v_kind text;
  v_subject text;
  v_body text;
  v_name text;
  v_email text;
  v_msg text;
  v_when text;
  v_due timestamptz;
  v_sign text := E'\n\nCafé Turquoise\n81 Devon Street West, New Plymouth\n06 757 8921';
begin
  if tg_table_name = 'orders' then
    if old.status is not distinct from new.status then
      return new;
    end if;
    v_name := new.customer_name;
    v_email := new.email;
    v_msg := new.staff_message;
    if old.status = 'new' and new.status = 'cancelled' then
      v_kind := 'order_declined';
      v_subject := 'Café Turquoise: we could not take your order';
      v_body := 'Hello ' || v_name || E',\n\nWe are sorry, we were not able to accept your order.';
      if v_msg is not null then
        v_body := v_body || E'\n\n' || v_msg;
      end if;
      if new.payment_method = 'online' then
        v_body := v_body || E'\n\nIf you have already paid, we will refund you.';
      end if;
      v_body := v_body || v_sign;
      perform private.queue_customer_email(v_kind, new.id, null, v_email, v_name, v_subject, v_body, v_msg);
    elsif old.status = 'new' and new.status = 'accepted' then
      v_kind := 'order_accepted';
      v_subject := 'Café Turquoise: order accepted';
      v_due := coalesce(new.ready_at, new.pickup_at);
      v_body := 'We have accepted your order.';
      if v_due is not null then
        v_body := v_body || '  Pickup time: ' || private.fmt_nz(v_due) || '.';
      end if;
      v_body := v_body || v_sign;
      perform private.queue_customer_email(v_kind, new.id, null, v_email, v_name, v_subject, v_body, v_msg);
    end if;
    return new;
  end if;

  if tg_table_name = 'bookings' then
    if old.status is not distinct from new.status then
      return new;
    end if;
    v_name := new.name;
    v_email := new.email;
    v_msg := new.staff_message;
    v_when := to_char(new.booking_date, 'FMDay FMDD FMMonth YYYY') || ' at ' ||
              to_char(new.booking_time, 'FMHH12:MIam');
    if old.status = 'pending' and new.status = 'declined' then
      v_kind := 'booking_declined';
      v_subject := 'Café Turquoise: booking update';
      v_body := 'Hello ' || v_name || E',\n\nWe are sorry, we were not able to accept your booking for ' ||
        new.party_size || case when new.party_size = 1 then ' person' else ' people' end ||
        ' on ' || v_when || '.';
      if v_msg is not null then
        v_body := v_body || E'\n\n' || v_msg;
      end if;
      v_body := v_body || v_sign;
      perform private.queue_customer_email(v_kind, null, new.id, v_email, v_name, v_subject, v_body, v_msg);
    elsif old.status = 'pending' and new.status = 'accepted' then
      v_kind := 'booking_accepted';
      v_subject := 'Café Turquoise: your booking is confirmed';
      v_body := 'Hello ' || v_name || E',\n\nYour booking is confirmed for ' ||
        new.party_size || case when new.party_size = 1 then ' person' else ' people' end ||
        ' on ' || v_when || E'.\n\nWe look forward to seeing you.';
      if v_msg is not null then
        v_body := v_body || E'\n\n' || v_msg;
      end if;
      v_body := v_body || v_sign;
      perform private.queue_customer_email(v_kind, null, new.id, v_email, v_name, v_subject, v_body, v_msg);
    end if;
    return new;
  end if;

  return new;
end
$$;
