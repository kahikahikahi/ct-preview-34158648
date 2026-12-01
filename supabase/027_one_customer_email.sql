-- One customer email per order: only when staff accept (with ready time) or decline.
-- Stops the order-received receipt that was queued on item insert / Stripe paid.

create or replace function private.maybe_queue_order_receipt(p_order_id uuid)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
begin
  -- Receipts are no longer emailed at place/pay. The only customer emails for an
  -- order are queued by notify_on_status_change on accept or decline.
  return;
end
$function$;

create or replace function private.notify_on_status_change()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_kind text;
  v_subject text;
  v_body text;
  v_name text;
  v_email text;
  v_msg text;
  v_when text;
  v_due timestamptz;
  v_items text;
  v_pay text;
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
      v_body := 'Hello ' || coalesce(v_name, '') || E',\n\nWe have accepted your order.';
      if private.order_due_is_asap(new.pickup_type, new.pickup_at, new.ready_at, new.accepted_at) then
        v_body := v_body || E'\n\nReady ASAP.';
      elsif v_due is not null then
        v_body := v_body || E'\n\nReady at ' || private.fmt_nz(v_due) || '.';
      end if;
      select string_agg(oi.qty::text || ' × ' || oi.name || '  ' || private.money_cents(oi.line_cents), E'\n' order by oi.id)
        into v_items
        from public.order_items oi
       where oi.order_id = new.id;
      if v_items is not null and v_items <> '' then
        v_body := v_body || E'\n\n' || v_items;
      end if;
      v_pay := case
        when new.payment_method = 'online' and new.payment_status = 'paid' then
          'Paid online. Total ' || private.money_cents(new.total_cents) || '.'
        when new.payment_method = 'counter' then
          'Please pay at the counter when you pick up. Total ' || private.money_cents(new.total_cents) || '.'
        else
          'Total ' || private.money_cents(new.total_cents) || '.'
      end;
      v_body := v_body || E'\n' || v_pay;
      if new.notes is not null and btrim(new.notes) <> '' then
        v_body := v_body || E'\n\nNotes: ' || new.notes;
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
$function$;
