-- ===========================================================================
-- HighLevel -> Deals & PNL connection
--
-- Run once in Supabase: SQL Editor -> New query -> paste all of this -> Run.
-- Safe to run again.
--
-- What it adds:
--   ghl_links   one secret code per account. HighLevel sends it with every
--               message, and it decides whose tracker the deal goes into.
--   ghl_inbox   deals HighLevel has sent that the tracker hasn't picked up yet.
--   ghl_intake  the one door HighLevel can knock on. It only accepts a message
--               carrying a valid secret code, and it can only ADD to the inbox:
--               it can't read, change or delete anything.
--   ghl_my_code the signed-in user's own secret code (made on first use).
--   ghl_new_code replaces the code, so an old one stops working.
-- ===========================================================================

create table if not exists public.ghl_links (
  user_id    uuid primary key references auth.users(id) on delete cascade,
  token      text not null unique,
  created_at timestamptz not null default now()
);

create table if not exists public.ghl_inbox (
  id          bigserial primary key,
  user_id     uuid not null references auth.users(id) on delete cascade,
  contact_id  text,
  stage       text,
  data        jsonb not null,
  received_at timestamptz not null default now(),
  done        boolean not null default false
);
create index if not exists ghl_inbox_user_pending on public.ghl_inbox (user_id, done, id);

alter table public.ghl_links enable row level security;
alter table public.ghl_inbox enable row level security;

-- Nobody reads the codes table directly; the functions below do it.
drop policy if exists "ghl_links none" on public.ghl_links;

-- You see and tick off only your own inbox rows.
drop policy if exists "ghl_inbox own select" on public.ghl_inbox;
create policy "ghl_inbox own select" on public.ghl_inbox
  for select to authenticated using (user_id = auth.uid());
drop policy if exists "ghl_inbox own update" on public.ghl_inbox;
create policy "ghl_inbox own update" on public.ghl_inbox
  for update to authenticated using (user_id = auth.uid()) with check (user_id = auth.uid());
drop policy if exists "ghl_inbox own delete" on public.ghl_inbox;
create policy "ghl_inbox own delete" on public.ghl_inbox
  for delete to authenticated using (user_id = auth.uid());

revoke all on public.ghl_links from anon, authenticated;
revoke all on public.ghl_inbox from anon;
grant select, update, delete on public.ghl_inbox to authenticated;

-- ---------------------------------------------------------------------------
-- The door HighLevel uses. Takes the whole message body as one JSON object.
-- ---------------------------------------------------------------------------
create or replace function public.ghl_intake(jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  body  jsonb := $1;
  owner uuid;
  clean jsonb;
begin
  if body is null or jsonb_typeof(body) <> 'object' then
    raise exception 'bad request' using errcode = '22023';
  end if;
  if length(body::text) > 20000 then
    raise exception 'too large' using errcode = '22023';
  end if;

  select user_id into owner from public.ghl_links
   where token = coalesce(body->>'token', '') and length(coalesce(body->>'token', '')) >= 24;
  if owner is null then
    raise exception 'not allowed' using errcode = '42501';
  end if;

  clean := body - 'token';      -- never store the secret code with the deal

  insert into public.ghl_inbox (user_id, contact_id, stage, data)
  values (owner, nullif(clean->>'contact_id', ''), nullif(clean->>'stage', ''), clean);

  -- keep the inbox tidy: drop picked-up rows older than 60 days
  delete from public.ghl_inbox where user_id = owner and done and received_at < now() - interval '60 days';

  return jsonb_build_object('ok', true);
end;
$$;

revoke all on function public.ghl_intake(jsonb) from public;
grant execute on function public.ghl_intake(jsonb) to anon, authenticated;

-- ---------------------------------------------------------------------------
-- Your own secret code (created the first time you ask for it).
-- ---------------------------------------------------------------------------
create or replace function public.ghl_my_code()
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare t text;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  select token into t from public.ghl_links where user_id = auth.uid();
  if t is null then
    t := encode(gen_random_bytes(24), 'hex');
    insert into public.ghl_links (user_id, token) values (auth.uid(), t);
  end if;
  return t;
end;
$$;

create or replace function public.ghl_new_code()
returns text
language plpgsql
security definer
set search_path = public, extensions
as $$
declare t text;
begin
  if auth.uid() is null then raise exception 'not signed in' using errcode = '42501'; end if;
  t := encode(gen_random_bytes(24), 'hex');
  insert into public.ghl_links (user_id, token) values (auth.uid(), t)
  on conflict (user_id) do update set token = excluded.token, created_at = now();
  return t;
end;
$$;

revoke all on function public.ghl_my_code() from public;
revoke all on function public.ghl_new_code() from public;
grant execute on function public.ghl_my_code() to authenticated;
grant execute on function public.ghl_new_code() to authenticated;

notify pgrst, 'reload schema';
