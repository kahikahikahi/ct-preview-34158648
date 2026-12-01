-- Customer live-order lookup still requires request_id plus id or ref.
-- Drop orders older than 24 hours, and return created_at so the site can
-- forget them too. Collected, cancelled, and unpaid online stay not live.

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

  if v_order.created_at is not null and v_order.created_at < now() - interval '24 hours' then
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
    'accepted_at', v_order.accepted_at,
    'created_at', v_order.created_at,
    'due_asap', private.order_due_is_asap(v_order.pickup_type, v_order.pickup_at, v_order.ready_at, v_order.accepted_at),
    'email_receipt', coalesce(v_order.email_receipt, true),
    'items', v_items
  );
end;
$function$;

revoke all on function public.get_live_order(jsonb) from public;
grant execute on function public.get_live_order(jsonb) to anon, authenticated;
