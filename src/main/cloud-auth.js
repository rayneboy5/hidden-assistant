'use strict';

/**
 * Supabase 原生 REST 账号认证与云端快照存取（零外部 SDK 依赖）。
 *
 * 边界：
 *   - 仅使用 Electron 内置 fetch 请求用户自行配置的 Supabase 项目（GoTrue + PostgREST）。
 *   - 绝不在代码里写死任何 Project URL、Anon Key 或 Token。
 *   - 用户配置写入 workbench_profiles.sync_prefs 时，严格剔除密码/口令等敏感字段。
 */

const fs = require('fs');
const path = require('path');

const DEFAULT_SQL = `-- 隐藏式个人助手 · Supabase 云同步建表与 RLS 策略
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
  for delete using (auth.uid() = user_id);`;

function getSchemaSql() {
  try {
    const sqlPath = path.join(__dirname, '..', '..', 'supabase-schema.sql');
    if (fs.existsSync(sqlPath)) return fs.readFileSync(sqlPath, 'utf8');
  } catch (_) {}
  return DEFAULT_SQL;
}

function normalizeBaseUrl(url) {
  const val = String(url || '').trim().replace(/\/+$/, '');
  if (!val) return '';
  if (!/^https?:\/\//i.test(val)) return `https://${val}`;
  return val;
}

async function fetchJson(url, options = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs || 15000);
  try {
    const res = await fetch(url, {
      ...options,
      signal: controller.signal,
    });
    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch (_) {
      json = null;
    }
    if (!res.ok) {
      const msg =
        (json && (json.error_description || json.msg || json.message || json.error)) ||
        `HTTP ${res.status}`;
      const err = new Error(String(msg));
      err.status = res.status;
      err.body = json || text;
      throw err;
    }
    return json;
  } catch (err) {
    if (err && err.name === 'AbortError') {
      throw new Error('请求 Supabase 超时，请检查网络或项目 URL');
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

function createCloudAuth(vault) {
  function requireConfig() {
    const raw = vault.getRawCopy();
    const secrets = vault.getSecrets();
    const url = normalizeBaseUrl(raw.supabase.url);
    const anonKey = secrets.supabaseAnonKey;
    if (!url || !anonKey) {
      throw new Error('请先填写 Supabase Project URL 和 Anon Key 并保存');
    }
    return { url, anonKey };
  }

  function applyAuthPayload(data, fallbackName = '') {
    if (!data || !data.access_token || !data.user || !data.user.id) return false;
    const meta = data.user.user_metadata || {};
    const displayName =
      String(meta.display_name || meta.name || fallbackName || '').trim() ||
      String(data.user.email || '').split('@')[0];
    const expiresIn = Number(data.expires_in) || 3600;
    const expiresAt = Date.now() + expiresIn * 1000;

    vault.update((v) => {
      v.mode = 'online';
      v.session = {
        user: {
          id: String(data.user.id),
          email: String(data.user.email || ''),
          name: displayName,
        },
        expiresAt,
        accessTokenEnc: vault.protectSecret(data.access_token),
        refreshTokenEnc: vault.protectSecret(data.refresh_token || ''),
      };
    });
    return true;
  }

  async function testConfig(override = {}) {
    const raw = vault.getRawCopy();
    const secrets = vault.getSecrets();
    const url = normalizeBaseUrl(override.url !== undefined ? override.url : raw.supabase.url);
    const anonKey = override.anonKey ? String(override.anonKey).trim() : secrets.supabaseAnonKey;
    if (!url || !anonKey) {
      return { ok: false, error: '请填写 Project URL 与 Anon Key' };
    }
    try {
      const info = await fetchJson(`${url}/auth/v1/settings`, {
        method: 'GET',
        headers: { apikey: anonKey },
      });
      return {
        ok: true,
        message: 'Supabase 连接正常',
        signupDisabled: Boolean(info && info.disable_signup),
      };
    } catch (err) {
      return { ok: false, error: (err && err.message) || '连接 Supabase 失败' };
    }
  }

  async function signUp({ email, password, displayName }) {
    const { url, anonKey } = requireConfig();
    const mail = String(email || '').trim();
    const pwd = String(password || '');
    const name = String(displayName || '').trim();
    if (!mail || !pwd) {
      throw new Error('请输入邮箱与密码');
    }
    const data = await fetchJson(`${url}/auth/v1/signup`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        email: mail,
        password: pwd,
        data: name ? { display_name: name } : {},
      }),
    });

    if (applyAuthPayload(data, name)) {
      return {
        ok: true,
        needsEmailConfirm: false,
        state: vault.getPublicState(),
      };
    }
    return {
      ok: true,
      needsEmailConfirm: true,
      message: '注册请求已提交，请查收邮箱验证链接后再登录',
      state: vault.getPublicState(),
    };
  }

  async function signIn({ email, password }) {
    const { url, anonKey } = requireConfig();
    const mail = String(email || '').trim();
    const pwd = String(password || '');
    if (!mail || !pwd) {
      throw new Error('请输入邮箱与密码');
    }
    const data = await fetchJson(`${url}/auth/v1/token?grant_type=password`, {
      method: 'POST',
      headers: {
        apikey: anonKey,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ email: mail, password: pwd }),
    });
    if (!applyAuthPayload(data)) {
      throw new Error('登录返回缺少有效凭证');
    }
    return { ok: true, state: vault.getPublicState() };
  }

  async function ensureAccessToken() {
    const { url, anonKey } = requireConfig();
    const raw = vault.getRawCopy();
    const secrets = vault.getSecrets();
    if (!raw.session.user || !secrets.accessToken) {
      throw new Error('当前未登录云端账号');
    }
    const expiresAt = Number(raw.session.expiresAt) || 0;
    if (expiresAt > Date.now() + 120 * 1000) {
      return { url, anonKey, token: secrets.accessToken, user: raw.session.user };
    }
    if (!secrets.refreshToken) {
      return { url, anonKey, token: secrets.accessToken, user: raw.session.user };
    }
    try {
      const refreshed = await fetchJson(`${url}/auth/v1/token?grant_type=refresh_token`, {
        method: 'POST',
        headers: {
          apikey: anonKey,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ refresh_token: secrets.refreshToken }),
      });
      applyAuthPayload(refreshed);
      const nextSecrets = vault.getSecrets();
      const nextRaw = vault.getRawCopy();
      return {
        url,
        anonKey,
        token: nextSecrets.accessToken,
        user: nextRaw.session.user,
      };
    } catch (err) {
      if (err && (err.status === 400 || err.status === 401)) {
        vault.update((v) => {
          v.mode = 'offline';
          v.session = { user: null, expiresAt: 0, accessTokenEnc: '', refreshTokenEnc: '' };
        });
        throw new Error('登录已过期，请重新登录云端账号');
      }
      throw err;
    }
  }

  async function signOut() {
    try {
      const { url, anonKey } = requireConfig();
      const secrets = vault.getSecrets();
      if (secrets.accessToken) {
        await fetchJson(`${url}/auth/v1/logout`, {
          method: 'POST',
          headers: {
            apikey: anonKey,
            Authorization: `Bearer ${secrets.accessToken}`,
          },
        }).catch(() => {});
      }
    } catch (_) {}

    const state = vault.update((v) => {
      v.mode = 'offline';
      v.session = {
        user: null,
        expiresAt: 0,
        accessTokenEnc: '',
        refreshTokenEnc: '',
      };
    });
    return { ok: true, state };
  }

  async function pullProfile() {
    const { url, anonKey, token, user } = await ensureAccessToken();
    const rows = await fetchJson(
      `${url}/rest/v1/workbench_profiles?user_id=eq.${encodeURIComponent(user.id)}&select=*`,
      {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
        },
      }
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async function pushProfile(syncPrefs) {
    const { url, anonKey, token, user } = await ensureAccessToken();
    const body = {
      user_id: user.id,
      display_name: user.name || '',
      sync_prefs: syncPrefs || {},
      updated_at: new Date().toISOString(),
    };
    const rows = await fetchJson(
      `${url}/rest/v1/workbench_profiles?on_conflict=user_id`,
      {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=representation',
        },
        body: JSON.stringify(body),
      }
    );
    return Array.isArray(rows) && rows.length ? rows[0] : body;
  }

  async function pullSnapshot(scope = 'main') {
    const { url, anonKey, token, user } = await ensureAccessToken();
    const rows = await fetchJson(
      `${url}/rest/v1/workbench_snapshots?user_id=eq.${encodeURIComponent(user.id)}&scope=eq.${encodeURIComponent(scope)}&select=*`,
      {
        method: 'GET',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
        },
      }
    );
    return Array.isArray(rows) && rows.length ? rows[0] : null;
  }

  async function pushSnapshot(payloadObj, contentHash, scope = 'main') {
    const { url, anonKey, token, user } = await ensureAccessToken();
    const body = {
      user_id: user.id,
      scope,
      payload: payloadObj || {},
      content_hash: String(contentHash || ''),
      updated_at: new Date().toISOString(),
    };
    const rows = await fetchJson(
      `${url}/rest/v1/workbench_snapshots?on_conflict=user_id,scope`,
      {
        method: 'POST',
        headers: {
          apikey: anonKey,
          Authorization: `Bearer ${token}`,
          'Content-Type': 'application/json',
          Prefer: 'resolution=merge-duplicates,return=representation',
        },
        body: JSON.stringify(body),
      }
    );
    return Array.isArray(rows) && rows.length ? rows[0] : body;
  }

  return {
    getSchemaSql,
    testConfig,
    signUp,
    signIn,
    signOut,
    ensureAccessToken,
    pullProfile,
    pushProfile,
    pullSnapshot,
    pushSnapshot,
  };
}

module.exports = {
  createCloudAuth,
  getSchemaSql,
};
