-- 隐藏式个人助手 · Supabase 云同步建表与 RLS 策略
-- 在 Supabase 控制台 -> SQL Editor 中粘贴并执行一次即可。

create table if not exists public.workbench_profiles (
  user_id uuid primary key references auth.users(id) on delete cascade,
  display_name text not null default '',
  sync_prefs jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default now()
);

create table if not exists public.workbench_snapshots (
  user_id uuid not null references auth.users(id) on delete cascade,
  scope text not null default 'main',
  payload jsonb not null default '{}'::jsonb,
  content_hash text not null default '',
  updated_at timestamptz not null default now(),
  primary key (user_id, scope)
);

alter table public.workbench_profiles enable row level security;
alter table public.workbench_snapshots enable row level security;

drop policy if exists "profiles_select_own" on public.workbench_profiles;
create policy "profiles_select_own" on public.workbench_profiles
  for select using (auth.uid() = user_id);

drop policy if exists "profiles_insert_own" on public.workbench_profiles;
create policy "profiles_insert_own" on public.workbench_profiles
  for insert with check (auth.uid() = user_id);

drop policy if exists "profiles_update_own" on public.workbench_profiles;
create policy "profiles_update_own" on public.workbench_profiles
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "profiles_delete_own" on public.workbench_profiles;
create policy "profiles_delete_own" on public.workbench_profiles
  for delete using (auth.uid() = user_id);

drop policy if exists "snapshots_select_own" on public.workbench_snapshots;
create policy "snapshots_select_own" on public.workbench_snapshots
  for select using (auth.uid() = user_id);

drop policy if exists "snapshots_insert_own" on public.workbench_snapshots;
create policy "snapshots_insert_own" on public.workbench_snapshots
  for insert with check (auth.uid() = user_id);

drop policy if exists "snapshots_update_own" on public.workbench_snapshots;
create policy "snapshots_update_own" on public.workbench_snapshots
  for update using (auth.uid() = user_id) with check (auth.uid() = user_id);

drop policy if exists "snapshots_delete_own" on public.workbench_snapshots;
create policy "snapshots_delete_own" on public.workbench_snapshots
  for delete using (auth.uid() = user_id);
