-- Only listed emails may create an account. Existing accounts can still sign in.
-- The earliest account is the admin who can add and remove emails.

create table if not exists public.signup_allowlist (
  email text primary key,
  created_at timestamptz not null default now(),
  constraint signup_allowlist_email_check check (
    email = lower(email)
    and email ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
    and char_length(email) <= 320
  )
);

create table if not exists public.app_admins (
  user_id uuid primary key references auth.users (id) on delete cascade
);

insert into public.signup_allowlist (email)
select distinct lower(trim(email))
from auth.users
where email is not null
  and lower(trim(email)) ~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$'
on conflict (email) do nothing;

insert into public.app_admins (user_id)
select id
from auth.users
order by created_at asc
limit 1
on conflict (user_id) do nothing;

alter table public.signup_allowlist enable row level security;
alter table public.app_admins enable row level security;

drop policy if exists signup_allowlist_admin_select on public.signup_allowlist;
drop policy if exists signup_allowlist_admin_insert on public.signup_allowlist;
drop policy if exists signup_allowlist_admin_delete on public.signup_allowlist;
drop policy if exists app_admins_select_self on public.app_admins;

create policy signup_allowlist_admin_select
  on public.signup_allowlist
  for select
  to authenticated
  using (exists (select 1 from public.app_admins a where a.user_id = auth.uid()));

create policy signup_allowlist_admin_insert
  on public.signup_allowlist
  for insert
  to authenticated
  with check (exists (select 1 from public.app_admins a where a.user_id = auth.uid()));

create policy signup_allowlist_admin_delete
  on public.signup_allowlist
  for delete
  to authenticated
  using (exists (select 1 from public.app_admins a where a.user_id = auth.uid()));

create policy app_admins_select_self
  on public.app_admins
  for select
  to authenticated
  using (user_id = auth.uid());

revoke all on table public.signup_allowlist from public, anon, authenticated;
revoke all on table public.app_admins from public, anon, authenticated;
grant select, insert, delete on table public.signup_allowlist to authenticated;
grant select on table public.app_admins to authenticated;

create or replace function public.signup_email_allowed(candidate text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.signup_allowlist
    where email = lower(trim(candidate))
  );
$$;

revoke all on function public.signup_email_allowed(text) from public;
grant execute on function public.signup_email_allowed(text) to anon, authenticated;

create or replace function public.enforce_signup_allowlist()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if new.email is null or not exists (
    select 1
    from public.signup_allowlist
    where email = lower(trim(new.email))
  ) then
    raise exception 'This email is not approved for a Forecast account.';
  end if;
  return new;
end;
$$;

drop trigger if exists signup_allowlist_before_insert on auth.users;
create trigger signup_allowlist_before_insert
  before insert on auth.users
  for each row
  execute function public.enforce_signup_allowlist();
