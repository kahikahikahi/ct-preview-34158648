-- Receipt emails show the chosen pickup slot, e.g. Pickup today at 5:00 pm.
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
    when r.pickup_at is not null then
      'Pickup ' ||
      case
        when (r.pickup_at at time zone 'Pacific/Auckland')::date
           = (coalesce(r.created_at, now()) at time zone 'Pacific/Auckland')::date
          then 'today'
        else 'tomorrow'
      end ||
      ' at ' ||
      trim(to_char(r.pickup_at at time zone 'Pacific/Auckland', 'FMHH12:MI')) ||
      ' ' || lower(trim(to_char(r.pickup_at at time zone 'Pacific/Auckland', 'AM'))) || '.'
    else 'Pickup at ' || private.fmt_nz(r.created_at + interval '15 minutes') || '.'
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
