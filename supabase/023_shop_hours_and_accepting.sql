-- Shop hours, close early / today, and a timed pause of online orders.
-- place_order rejects new checkouts when the shop is not accepting.
-- cafe_windows reads weekly hours plus same-day close overrides.

alter table public.shop_settings
  add column if not exists pause_until timestamptz,
  add column if not exists closed_on date,
  add column if not exists close_early_on date,
  add column if not exists close_early_min integer,
  add column if not exists hours jsonb;

alter table public.shop_settings
  drop constraint if exists shop_settings_close_early_min_check;
alter table public.shop_settings
  add constraint shop_settings_close_early_min_check
  check (close_early_min is null or (close_early_min >= 0 and close_early_min <= 1439));

update public.shop_settings
   set hours = '{
     "Mon":[[660,900],[990,1260]],
     "Tue":[[660,900],[990,1260]],
     "Wed":[[660,900],[990,1260]],
     "Thu":[[660,900],[990,1260]],
     "Fri":[[660,1260]],
     "Sat":[[660,1260]],
     "Sun":[[660,1260]]
   }'::jsonb
 where id = 1 and hours is null;

alter table public.shop_settings
  alter column hours set default '{
    "Mon":[[660,900],[990,1260]],
    "Tue":[[660,900],[990,1260]],
    "Wed":[[660,900],[990,1260]],
    "Thu":[[660,900],[990,1260]],
    "Fri":[[660,1260]],
    "Sat":[[660,1260]],
    "Sun":[[660,1260]]
  }'::jsonb;

grant select (pause_until, closed_on, close_early_on, close_early_min, hours)
  on public.shop_settings to anon, authenticated;
grant update (pause_until, closed_on, close_early_on, close_early_min, hours, updated_at)
  on public.shop_settings to authenticated;

create or replace function private.shop_is_accepting()
returns boolean
language sql
stable
set search_path to ''
as $fn$
  select coalesce((
    select s.accepting_orders
       and (s.pause_until is null or s.pause_until <= now())
      from public.shop_settings s
     where s.id = 1
  ), true);
$fn$;

revoke all on function private.shop_is_accepting() from public, anon, authenticated;

create or replace function private.cafe_windows(d date)
returns table(open_min integer, close_min integer)
language plpgsql
stable
set search_path to ''
as $fn$
declare
  v_key text;
  v_hours jsonb;
  v_day jsonb;
  v_closed date;
  v_early_on date;
  v_early int;
  v_win jsonb;
  v_open int;
  v_close int;
begin
  v_key := (array['Mon','Tue','Wed','Thu','Fri','Sat','Sun'])[extract(isodow from d)::int];

  select s.hours, s.closed_on, s.close_early_on, s.close_early_min
    into v_hours, v_closed, v_early_on, v_early
    from public.shop_settings s
   where s.id = 1;

  if v_closed is not null and v_closed = d then
    return;
  end if;

  if v_hours is not null and jsonb_typeof(v_hours) = 'object' then
    v_day := v_hours -> v_key;
  end if;

  if v_day is null or jsonb_typeof(v_day) is distinct from 'array' then
    if extract(isodow from d) between 1 and 4 then
      v_day := '[[660,900],[990,1260]]'::jsonb;
    else
      v_day := '[[660,1260]]'::jsonb;
    end if;
  end if;

  for v_win in select * from jsonb_array_elements(v_day) loop
    if jsonb_typeof(v_win) is distinct from 'array' then
      continue;
    end if;
    begin
      v_open := (v_win->>0)::int;
      v_close := (v_win->>1)::int;
    exception when others then
      continue;
    end;
    if v_early_on is not null and v_early_on = d and v_early is not null then
      v_close := least(v_close, v_early);
    end if;
    if v_open is not null and v_close is not null and v_close > v_open then
      open_min := v_open;
      close_min := v_close;
      return next;
    end if;
  end loop;
end;
$fn$;

do $migrate$
declare
  src text;
  needle text := '  if v_name is null or length(v_name) > 80 then';
  extra text := $ins$  if not private.shop_is_accepting() then
    raise exception 'Sorry, we''re not taking online orders right now.' using errcode = '22023';
  end if;

  if v_name is null or length(v_name) > 80 then$ins$;
begin
  src := pg_get_functiondef('private.place_order(jsonb)'::regprocedure);
  if src like '%shop_is_accepting%' then
    return;
  end if;
  if strpos(src, needle) = 0 then
    raise exception 'place_order source did not contain the expected insertion point';
  end if;
  src := replace(src, needle, extra);
  execute src;
end;
$migrate$;
