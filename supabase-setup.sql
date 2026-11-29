-- Watad meeting room booking: run once in Supabase (SQL Editor > New query > Run).
-- Safe to re-run.

create extension if not exists btree_gist with schema extensions;

-- Who may use the app, and who is an admin
create table if not exists public.app_settings (
  id int primary key default 1 check (id = 1),
  allowed_domain text not null default 'watadqatar.com',
  open_time time not null default '07:30',
  close_time time not null default '17:00',
  work_days int[] not null default '{0,1,2,3,4}',   -- 0 = Sunday
  days_ahead int not null default 30
);
insert into public.app_settings (id) values (1) on conflict do nothing;

create table if not exists public.admins (email text primary key);
insert into public.admins (email) values ('nicka@watadqatar.com') on conflict do nothing;

create table if not exists public.rooms (
  id text primary key,
  name text not null,
  capacity int,
  sort int default 0
);
insert into public.rooms (id, name, capacity, sort) values
  ('meeting-room', 'Meeting Room', 8, 1),
  ('board-room',   'Board Room',  12, 2)
on conflict (id) do nothing;

create table if not exists public.bookings (
  id uuid primary key default gen_random_uuid(),
  room_id text not null references public.rooms(id),
  starts_at timestamptz not null,
  ends_at timestamptz not null,
  title text not null check (length(title) between 1 and 120),
  attendees text[] not null default '{}',
  owner_email text not null,
  status text not null default 'active' check (status in ('active','cancelled')),
  priority boolean not null default false,
  admin_note text,
  changed_by text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (ends_at > starts_at),
  -- THE rule: two active bookings in the same room can never overlap
  constraint no_overlap exclude using gist (
    room_id with =, tstzrange(starts_at, ends_at, '[)') with &&
  ) where (status = 'active')
);
create index if not exists bookings_time on public.bookings (starts_at);

-- Helpers ---------------------------------------------------------------
create or replace function public.my_email() returns text
language sql stable set search_path = public as $$ select lower(coalesce(auth.jwt() ->> 'email', '')) $$;

create or replace function public.is_member() returns boolean
language sql stable security definer set search_path = public as $$
  select public.my_email() like '%@' || (select allowed_domain from app_settings where id = 1)
$$;

create or replace function public.is_admin() returns boolean
language sql stable security definer set search_path = public as $$
  select public.is_member() and exists (select 1 from admins where lower(email) = public.my_email())
$$;

-- Owners and admins keep the stored owner; stamp updated_at
create or replace function public.bookings_guard() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    new.owner_email := public.my_email();
    if not public.is_admin() then new.priority := false; new.admin_note := null; new.changed_by := null; end if;
  else
    new.owner_email := old.owner_email;
    new.created_at := old.created_at;
    if not public.is_admin() then new.priority := old.priority; new.admin_note := old.admin_note; new.changed_by := old.changed_by; end if;
  end if;
  new.updated_at := now();
  return new;
end $$;
drop trigger if exists bookings_guard on public.bookings;
create trigger bookings_guard before insert or update on public.bookings
  for each row execute function public.bookings_guard();

-- Row level security -----------------------------------------------------
alter table public.bookings enable row level security;
alter table public.rooms enable row level security;
alter table public.admins enable row level security;
alter table public.app_settings enable row level security;

drop policy if exists "members read rooms" on public.rooms;
create policy "members read rooms" on public.rooms for select to authenticated using (public.is_member());
drop policy if exists "admins edit rooms" on public.rooms;
create policy "admins edit rooms" on public.rooms for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "members read settings" on public.app_settings;
create policy "members read settings" on public.app_settings for select to authenticated using (public.is_member());
drop policy if exists "admins edit settings" on public.app_settings;
create policy "admins edit settings" on public.app_settings for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "members read admins" on public.admins;
create policy "members read admins" on public.admins for select to authenticated using (public.is_member());
drop policy if exists "admins manage admins" on public.admins;
create policy "admins manage admins" on public.admins for all to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "members read bookings" on public.bookings;
create policy "members read bookings" on public.bookings for select to authenticated using (public.is_member());
drop policy if exists "members create bookings" on public.bookings;
create policy "members create bookings" on public.bookings for insert to authenticated with check (public.is_member());
drop policy if exists "owner or admin changes bookings" on public.bookings;
create policy "owner or admin changes bookings" on public.bookings for update to authenticated
  using (public.is_admin() or owner_email = public.my_email())
  with check (public.is_admin() or owner_email = public.my_email());
-- No deletes: cancelled bookings stay as history.

-- Priority booking: admin cancels whatever is in the way and books, in one step
create or replace function public.priority_book(p_room text, p_start timestamptz, p_end timestamptz,
  p_title text, p_attendees text[], p_note text)
returns setof public.bookings
language plpgsql security definer set search_path = public as $$
declare me text := public.my_email();
begin
  if not public.is_admin() then raise exception 'Only admins can make priority bookings'; end if;
  return query
    update bookings set status = 'cancelled', admin_note = coalesce(p_note, 'Priority meeting'), changed_by = me
     where room_id = p_room and status = 'active'
       and tstzrange(starts_at, ends_at, '[)') && tstzrange(p_start, p_end, '[)')
    returning *;
  insert into bookings (room_id, starts_at, ends_at, title, attendees, priority)
    values (p_room, p_start, p_end, p_title, coalesce(p_attendees, '{}'), true);
end $$;
revoke all on function public.priority_book from public, anon;
grant execute on function public.priority_book to authenticated;

-- Live updates in the app
do $$ begin
  alter publication supabase_realtime add table public.bookings;
exception when others then null; end $$;
