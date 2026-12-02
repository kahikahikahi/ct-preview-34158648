-- After staff accept an order, customer emails and live order views should name
-- the ready clock time, not "ASAP". "ASAP" is only for orders not yet accepted
-- (no ready_at yet). The staff app shows clock times in the client and does not
-- read this helper.

create or replace function private.order_due_is_asap(
  p_pickup_type text,
  p_pickup_at timestamp with time zone,
  p_ready_at timestamp with time zone,
  p_accepted_at timestamp with time zone
) returns boolean
language sql
immutable
as $fn$
  select (p_pickup_type is distinct from 'later' or p_pickup_at is null)
     and p_ready_at is null;
$fn$;
