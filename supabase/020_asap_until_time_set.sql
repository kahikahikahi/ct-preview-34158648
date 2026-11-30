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
    'items', v_items
  );
end;
$function$;

revoke all on function public.get_live_order(jsonb) from public;
grant execute on function public.get_live_order(jsonb) to anon, authenticated;
