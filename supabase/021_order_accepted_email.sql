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
      v_body := 'Hello ' || v_name || E',\n\nWe are sorry, we were not able to accept your order (' || new.ref || ').';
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
