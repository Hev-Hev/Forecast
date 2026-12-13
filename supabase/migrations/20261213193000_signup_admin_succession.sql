-- Keep one account able to manage the approval list.
-- With no admin yet, the next signup is allowed and becomes the admin.
-- Deleting the admin promotes the earliest remaining account.

create or replace function public.signup_email_allowed(candidate text)
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select not exists (select 1 from public.app_admins)
    or exists (
      select 1
      from public.signup_allowlist
      where email = lower(trim(candidate))
    );
$$;

create or replace function public.enforce_signup_allowlist()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.app_admins) then
    return new;
  end if;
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

create or replace function public.claim_signup_admin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  if not exists (select 1 from public.app_admins) then
    insert into public.app_admins (user_id)
    values (new.id)
    on conflict (user_id) do nothing;
  end if;
  return new;
end;
$$;

create or replace function public.succeed_signup_admin()
returns trigger
language plpgsql
security definer
set search_path = public
as $$
begin
  delete from public.app_admins where user_id = old.id;
  if not exists (select 1 from public.app_admins) then
    insert into public.app_admins (user_id)
    select id
    from auth.users
    where id is distinct from old.id
    order by created_at asc
    limit 1
    on conflict (user_id) do nothing;
  end if;
  return old;
end;
$$;

drop trigger if exists signup_admin_after_insert on auth.users;
create trigger signup_admin_after_insert
  after insert on auth.users
  for each row
  execute function public.claim_signup_admin();

drop trigger if exists signup_admin_before_delete on auth.users;
create trigger signup_admin_before_delete
  before delete on auth.users
  for each row
  execute function public.succeed_signup_admin();
