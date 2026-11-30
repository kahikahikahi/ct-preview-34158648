-- Allow accept_order p_minutes = 0 so staff can accept an ASAP order as due now.
-- ready_at is still date_trunc('minute', now()) + the minutes, so customer emails
-- show the actual clock time as usual.

create or replace function public.accept_order(p_order_id uuid, p_minutes integer default null)
returns table(id uuid, ref text, status text, accepted_at timestamptz, ready_at timestamptz)
language plpgsql
set search_path to ''
as $function$
declare
  v_type text;
  v_pickup_at timestamptz;
  v_ready timestamptz;
begin
  if not private.is_staff() then
    raise exception 'Not allowed' using errcode = '42501';
  end if;
  select o.pickup_type, o.pickup_at into v_type, v_pickup_at
    from public.orders o where o.id = p_order_id and o.status = 'new';
  if not found then
    raise exception 'This order was already accepted or declined.' using errcode = 'P0002';
  end if;
  if p_minutes is null then
    if v_type <> 'later' or v_pickup_at is null then
      raise exception 'Enter how many minutes it will take.' using errcode = '22023';
    end if;
    v_ready := v_pickup_at;
  else
    if p_minutes < 0 or p_minutes > 300 then
      raise exception 'Minutes must be between 0 and 300.' using errcode = '22023';
    end if;
    v_ready := date_trunc('minute', now()) + make_interval(mins => p_minutes);
  end if;
  return query
    update public.orders o
       set status = 'accepted', accepted_at = now(), ready_at = v_ready
     where o.id = p_order_id and o.status = 'new'
    returning o.id, o.ref, o.status, o.accepted_at, o.ready_at;
end
$function$;

grant execute on function public.accept_order(uuid, integer) to authenticated;
