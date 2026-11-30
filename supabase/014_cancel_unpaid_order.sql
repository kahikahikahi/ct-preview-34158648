-- Customer can void their own unpaid online order (payment step back).
-- Possession of the order's request_id plus its id/ref is required.
-- Paid, accepted, and other people's orders cannot be touched.
-- service_role has no grant on orders.status, so this DEFINER function
-- is the only way to set cancelled. Execute is granted to service_role only.

create or replace function public.cancel_unpaid_order(payload jsonb)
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
begin
  begin
    v_request_id := nullif(btrim(coalesce(payload->>'request_id', '')), '')::uuid;
  exception when invalid_text_representation then
    raise exception 'Missing order details.' using errcode = '22023';
  end;
  begin
    v_id := nullif(btrim(coalesce(payload->>'id', '')), '')::uuid;
  exception when invalid_text_representation then
    raise exception 'Missing order details.' using errcode = '22023';
  end;
  v_ref := nullif(btrim(coalesce(payload->>'ref', '')), '');

  if v_request_id is null or (v_id is null and v_ref is null) then
    raise exception 'Missing order details.' using errcode = '22023';
  end if;

  select * into v_order
    from public.orders o
   where o.request_id = v_request_id
     and (v_id is null or o.id = v_id)
     and (v_ref is null or o.ref = v_ref)
   for update;

  if not found then
    raise exception 'Order not found.' using errcode = 'P0002';
  end if;

  if v_order.status = 'cancelled' then
    if v_order.payment_status = 'paid' then
      raise exception 'This order is already paid.' using errcode = '22023';
    end if;
    return jsonb_build_object(
      'ok', true,
      'already', true,
      'id', v_order.id,
      'ref', v_order.ref,
      'payment_ref', v_order.payment_ref
    );
  end if;

  if v_order.payment_method is distinct from 'online' then
    raise exception 'This order is not an online payment.' using errcode = '22023';
  end if;
  if v_order.payment_status = 'paid' then
    raise exception 'This order is already paid.' using errcode = '22023';
  end if;
  if v_order.status is distinct from 'new' or v_order.payment_status not in ('unpaid', 'failed') then
    raise exception 'This order can’t be cancelled.' using errcode = '22023';
  end if;

  update public.orders o
     set status = 'cancelled',
         updated_at = now()
   where o.id = v_order.id
     and o.status = 'new'
     and o.payment_status in ('unpaid', 'failed');

  if not found then
    raise exception 'This order can’t be cancelled.' using errcode = '22023';
  end if;

  return jsonb_build_object(
    'ok', true,
    'already', false,
    'id', v_order.id,
    'ref', v_order.ref,
    'payment_ref', v_order.payment_ref
  );
end;
$function$;

revoke all on function public.cancel_unpaid_order(jsonb) from public, anon, authenticated;
grant execute on function public.cancel_unpaid_order(jsonb) to service_role;
