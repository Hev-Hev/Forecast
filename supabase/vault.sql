-- Forecast vault: one encrypted row per account.
-- Run this once in the Supabase SQL editor (Dashboard → SQL → New query).
-- It stores ciphertext only. Do not paste a budget, a passphrase, or a service_role key here.
--
-- Before the site can sign in, also do this in the dashboard:
-- 1. Authentication → Providers → Email: leave Email enabled.
-- 2. For a private family site, turn Confirm email OFF so a new account can sign in immediately.
--    If you leave it on, each person must open the confirmation email before the vault screen.
-- 3. Authentication → URL Configuration → Site URL: set the deployed site URL
--    (needed for confirmation or reset links).
-- 4. Project Settings → API: copy the Project URL and the anon public key into
--    forecast.config.js (url and anonKey). Do not copy the service_role key.
-- 5. After every person who needs an account has signed up, turn off new sign-ups
--    (Authentication → Sign In / Providers, or "Allow new users to sign up").

create table if not exists public.vaults (
  user_id uuid primary key references auth.users (id) on delete cascade,
  ciphertext text not null,
  version bigint not null default 1,
  updated_at timestamptz not null default now(),
  constraint vaults_version_positive check (version >= 1),
  constraint vaults_ciphertext_size check (char_length(ciphertext) between 32 and 20000000)
);

comment on table public.vaults is
  'One encrypted Forecast vault per account. Ciphertext only.';
comment on column public.vaults.ciphertext is
  'AES-256-GCM envelope (forecast-html v3). The passphrase and plaintext do not belong here.';
comment on column public.vaults.version is
  'Increments by 1 on each save so an older device cannot overwrite a newer vault.';

alter table public.vaults enable row level security;

revoke all on table public.vaults from public, anon;
grant select, insert, update on table public.vaults to authenticated;

drop policy if exists vaults_select_own on public.vaults;
drop policy if exists vaults_insert_own on public.vaults;
drop policy if exists vaults_update_own on public.vaults;

create policy vaults_select_own
  on public.vaults
  for select
  to authenticated
  using (user_id = auth.uid());

create policy vaults_insert_own
  on public.vaults
  for insert
  to authenticated
  with check (user_id = auth.uid());

create policy vaults_update_own
  on public.vaults
  for update
  to authenticated
  using (user_id = auth.uid())
  with check (user_id = auth.uid());

-- No delete policy: the client cannot delete a vault.

create or replace function public.vaults_before_write()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  if tg_op = 'INSERT' then
    if new.user_id is null then
      new.user_id := auth.uid();
    end if;
    if new.user_id is distinct from auth.uid() then
      raise exception 'vault user_id must match the signed-in account';
    end if;
    if new.version is null or new.version < 1 then
      new.version := 1;
    end if;
  elsif tg_op = 'UPDATE' then
    if new.user_id is distinct from old.user_id then
      raise exception 'vault user_id cannot change';
    end if;
    if new.version is distinct from old.version + 1 then
      raise exception 'vault version must increase by 1';
    end if;
  end if;

  if position('"format":"forecast-local"' in new.ciphertext) > 0 then
    raise exception 'plaintext budget rejected';
  end if;
  if position('"format":"forecast-html"' in new.ciphertext) = 0
     or position('"payload"' in new.ciphertext) = 0 then
    raise exception 'vault ciphertext must be a Forecast encrypted envelope';
  end if;

  new.updated_at := now();
  return new;
end;
$$;

drop trigger if exists vaults_before_write on public.vaults;
create trigger vaults_before_write
  before insert or update on public.vaults
  for each row
  execute function public.vaults_before_write();

revoke all on function public.vaults_before_write() from public, anon;
grant execute on function public.vaults_before_write() to authenticated;
