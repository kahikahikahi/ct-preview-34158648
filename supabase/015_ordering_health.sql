-- Ordering health monitor: state table (service_role only) and a 5-minute
-- pg_cron + pg_net call to the ordering-health edge function.
-- The function hits PostgREST and other public endpoints; this SQL only
-- stores state and invokes the function. No public access.

create extension if not exists pg_cron with schema pg_catalog;

create table if not exists private.ordering_health (
  id integer primary key default 1 check (id = 1),
  last_run_at timestamptz,
  last_ok boolean,
  consecutive_failures integer not null default 0,
  down_since timestamptz,
  last_alert_at timestamptz,
  last_recovery_at timestamptz,
  last_error text,
  last_checks jsonb,
  accepting_orders boolean,
  last_email_kind text,
  updated_at timestamptz not null default now()
);

insert into private.ordering_health (id) values (1)
on conflict (id) do nothing;

alter table private.ordering_health enable row level security;

revoke all on table private.ordering_health from public, anon, authenticated;
grant select, insert, update on table private.ordering_health to service_role;

-- No policies for anon/authenticated: RLS on + no policy = no public access.
-- service_role bypasses RLS.

create or replace function private.invoke_ordering_health(p_body jsonb default '{}'::jsonb)
returns bigint
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_secret text;
  v_url text := 'https://nljzrxvfccxdcltbpava.supabase.co/functions/v1/ordering-health';
  v_id bigint;
  v_body jsonb := coalesce(p_body, '{}'::jsonb);
begin
  select s.decrypted_secret into v_secret
    from vault.decrypted_secrets s
   where s.name = 'email_dispatch_secret'
   limit 1;
  if v_secret is null or btrim(v_secret) = '' then
    raise exception 'Health monitor dispatch secret is not configured.';
  end if;
  select net.http_post(
    url := v_url,
    body := v_body,
    headers := jsonb_build_object(
      'Content-Type', 'application/json',
      'x-email-dispatch-secret', v_secret
    ),
    timeout_milliseconds := 20000
  ) into v_id;
  return v_id;
end;
$function$;

revoke all on function private.invoke_ordering_health(jsonb) from public, anon, authenticated;

-- Schedule: every 5 minutes. Idempotent reschedule.
do $do$
begin
  perform cron.unschedule(j.jobid)
    from cron.job j
   where j.jobname = 'ordering-health-every-5-min';
exception when undefined_table then
  -- pg_cron just created; no jobs yet
  null;
end;
$do$;

select cron.schedule(
  'ordering-health-every-5-min',
  '*/5 * * * *',
  $cron$select private.invoke_ordering_health('{}'::jsonb)$cron$
);

create or replace function public.ordering_health_get()
returns jsonb
language plpgsql
security definer
set search_path to ''
as $function$
declare
  r private.ordering_health%rowtype;
begin
  select * into r from private.ordering_health where id = 1;
  if not found then
    return jsonb_build_object(
      'last_ok', null,
      'consecutive_failures', 0,
      'down_since', null,
      'last_alert_at', null
    );
  end if;
  return jsonb_build_object(
    'last_ok', r.last_ok,
    'consecutive_failures', r.consecutive_failures,
    'down_since', r.down_since,
    'last_alert_at', r.last_alert_at
  );
end;
$function$;

revoke all on function public.ordering_health_get() from public, anon, authenticated;
grant execute on function public.ordering_health_get() to service_role;

create or replace function public.ordering_health_put(payload jsonb)
returns void
language plpgsql
security definer
set search_path to ''
as $function$
begin
  insert into private.ordering_health (id) values (1)
  on conflict (id) do nothing;

  update private.ordering_health h
     set last_run_at = now(),
         last_ok = coalesce((payload->>'last_ok')::boolean, h.last_ok),
         consecutive_failures = coalesce((payload->>'consecutive_failures')::integer, h.consecutive_failures),
         down_since = case
           when payload ? 'down_since' then nullif(payload->>'down_since', '')::timestamptz
           else h.down_since
         end,
         last_alert_at = case
           when payload ? 'last_alert_at' then nullif(payload->>'last_alert_at', '')::timestamptz
           else h.last_alert_at
         end,
         last_recovery_at = coalesce(nullif(payload->>'last_recovery_at', '')::timestamptz, h.last_recovery_at),
         last_error = case when payload ? 'last_error' then payload->>'last_error' else h.last_error end,
         last_checks = coalesce(payload->'last_checks', h.last_checks),
         accepting_orders = case
           when payload ? 'accepting_orders' then (payload->>'accepting_orders')::boolean
           else h.accepting_orders
         end,
         last_email_kind = case when payload ? 'last_email_kind' then payload->>'last_email_kind' else h.last_email_kind end,
         updated_at = now()
   where h.id = 1;
end;
$function$;

revoke all on function public.ordering_health_put(jsonb) from public, anon, authenticated;
grant execute on function public.ordering_health_put(jsonb) to service_role;
