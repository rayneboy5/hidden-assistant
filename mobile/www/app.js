'use strict';

/**
 * 隐藏式个人助手 —— Android / PWA 移动端逻辑
 *
 * 与 Windows 桌面端共享同一份数据契约：
 *   - Supabase Auth + workbench_profiles + workbench_snapshots (scope = 'main')
 *   - 端到端加密 PBKDF2-SHA256 (100000 iter) + AES-256-GCM (__e2ee: 2)
 *   - Schema v3：任务看板与项目默认解耦，仅显式勾选「联动项目」才关联
 */

const APP_VERSION = '2.6.0';
const GITHUB_REPO = 'rayneboy5/hidden-assistant';
const UPDATE_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;

const STORAGE = {
  kanban: 'ha.mobile.kanban.v3',
  state: 'ha.mobile.state.v1',
  cloud: 'ha.mobile.cloud.v1',
  update: 'ha.mobile.update.v1',
};

const SCHEMA_SQL = `-- 隐藏式个人助手 · Supabase 云同步建表与 RLS 策略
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
create policy "profiles_select_own" on public.workbench_profiles for select using (auth.uid() = user_id);
drop policy if exists "profiles_insert_own" on public.workbench_profiles;
create policy "profiles_insert_own" on public.workbench_profiles for insert with check (auth.uid() = user_id);
drop policy if exists "profiles_update_own" on public.workbench_profiles;
create policy "profiles_update_own" on public.workbench_profiles for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "profiles_delete_own" on public.workbench_profiles;
create policy "profiles_delete_own" on public.workbench_profiles for delete using (auth.uid() = user_id);

drop policy if exists "snapshots_select_own" on public.workbench_snapshots;
create policy "snapshots_select_own" on public.workbench_snapshots for select using (auth.uid() = user_id);
drop policy if exists "snapshots_insert_own" on public.workbench_snapshots;
create policy "snapshots_insert_own" on public.workbench_snapshots for insert with check (auth.uid() = user_id);
drop policy if exists "snapshots_update_own" on public.workbench_snapshots;
create policy "snapshots_update_own" on public.workbench_snapshots for update using (auth.uid() = user_id) with check (auth.uid() = user_id);
drop policy if exists "snapshots_delete_own" on public.workbench_snapshots;
create policy "snapshots_delete_own" on public.workbench_snapshots for delete using (auth.uid() = user_id);`;

const DEFAULT_LINKS = [
  { id: 'l-ds', name: 'DeepSeek', url: 'https://chat.deepseek.com', color: '#2f6fed' },
  { id: 'l-db', name: '豆包', url: 'https://www.doubao.com', color: '#0f9d76' },
  { id: 'l-qw', name: '千问', url: 'https://tongyi.aliyun.com', color: '#6b4fbb' },
  { id: 'l-gh', name: 'GitHub', url: 'https://github.com', color: '#24292f' },
];

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const el = {
  subTitle: $('#m-sub-title'),
  btnModePill: $('#m-btn-mode-pill'),
  pillText: $('#m-pill-text'),
  btnTopSync: $('#m-btn-top-sync'),

  kbKpis: $('#m-kb-kpis'),
  kbForm: $('#m-kb-form'),
  ktTitle: $('#m-kt-title'),
  ktStatus: $('#m-kt-status'),
  ktPriority: $('#m-kt-priority'),
  ktLinkToggle: $('#m-kt-link-toggle'),
  ktProject: $('#m-kt-project'),
  ktDesc: $('#m-kt-desc'),
  kbFilters: $('#m-kb-filters'),
  kbColsSeg: $('#m-kb-cols-seg'),
  cntTodo: $('#m-cnt-todo'),
  cntDoing: $('#m-cnt-doing'),
  cntDone: $('#m-cnt-done'),
  kbList: $('#m-kb-list'),

  btnNewProj: $('#m-btn-new-proj'),
  projNewForm: $('#m-proj-new-form'),
  projCode: $('#m-proj-code'),
  projStatus: $('#m-proj-status'),
  projName: $('#m-proj-name'),
  projStage: $('#m-proj-stage'),
  projNext: $('#m-proj-next'),
  btnProjCancel: $('#m-btn-proj-cancel'),
  projKpis: $('#m-proj-kpis'),
  projList: $('#m-proj-list'),

  todoLeft: $('#m-todo-left'),
  todoForm: $('#m-todo-form'),
  todoInput: $('#m-todo-input'),
  todoList: $('#m-todo-list'),
  noteHint: $('#m-note-hint'),
  note: $('#m-note'),
  linkForm: $('#m-link-form'),
  linkName: $('#m-link-name'),
  linkUrl: $('#m-link-url'),
  linkGrid: $('#m-link-grid'),

  cloudModeLabel: $('#m-cloud-mode-label'),
  cloudModeDesc: $('#m-cloud-mode-desc'),
  btnModeSwitch: $('#m-btn-mode-switch'),
  btnSyncBoth: $('#m-btn-sync-both'),
  btnSyncPull: $('#m-btn-sync-pull'),
  btnSyncPush: $('#m-btn-sync-push'),
  btnCopySql: $('#m-btn-copy-sql'),
  sbForm: $('#m-sb-form'),
  sbUrl: $('#m-sb-url'),
  sbKey: $('#m-sb-key'),
  btnSbTest: $('#m-btn-sb-test'),
  authBadge: $('#m-auth-badge'),
  authOut: $('#m-auth-out'),
  authIn: $('#m-auth-in'),
  authTabs: $('#m-auth-tabs'),
  authForm: $('#m-auth-form'),
  authName: $('#m-auth-name'),
  authEmail: $('#m-auth-email'),
  authPass: $('#m-auth-pass'),
  btnAuthGo: $('#m-btn-auth-go'),
  userName: $('#m-user-name'),
  userEmail: $('#m-user-email'),
  btnSignout: $('#m-btn-signout'),
  e2eeOn: $('#m-e2ee-on'),
  e2eeForm: $('#m-e2ee-form'),
  e2eePass: $('#m-e2ee-pass'),
  btnTheme: $('#m-btn-theme'),
  lastSyncAt: $('#m-last-sync-at'),
  logs: $('#m-logs'),

  tabbar: $('#m-tabbar'),
  projModal: $('#m-proj-modal'),
  pdCode: $('#m-pd-code'),
  pdName: $('#m-pd-name'),
  pdClose: $('#m-pd-close'),
  pdStatus: $('#m-pd-status'),
  pdMode: $('#m-pd-mode'),
  pdProgress: $('#m-pd-progress'),
  pdProgVal: $('#m-pd-prog-val'),
  pdMetaForm: $('#m-pd-meta-form'),
  pdStage: $('#m-pd-stage'),
  pdNext: $('#m-pd-next'),
  pdBlocker: $('#m-pd-blocker'),
  pdSubtaskForm: $('#m-pd-subtask-form'),
  pdSubtaskTitle: $('#m-pd-subtask-title'),
  pdSubtasks: $('#m-pd-subtasks'),
  pdReports: $('#m-pd-reports'),
  taskModal: $('#m-task-modal'),
  teHead: $('#m-te-head'),
  teClose: $('#m-te-close'),
  teForm: $('#m-te-form'),
  teTitle: $('#m-te-title'),
  teStatus: $('#m-te-status'),
  tePriority: $('#m-te-priority'),
  teLinkToggle: $('#m-te-link-toggle'),
  teProject: $('#m-te-project'),
  teDesc: $('#m-te-desc'),
  teAttachCnt: $('#m-te-attach-cnt'),
  btnTePick: $('#m-btn-te-pick'),
  teFile: $('#m-te-file'),
  teAttachGrid: $('#m-te-attach-grid'),
  lightbox: $('#m-lightbox'),
  lightboxName: $('#m-lightbox-name'),
  lightboxImg: $('#m-lightbox-img'),
  lightboxClose: $('#m-lightbox-close'),
  toast: $('#m-toast'),
};

const uid = () => `m${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
const todayDay = () => new Date().toISOString().slice(0, 10);

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let toastTimer = null;
function toast(msg) {
  if (!el.toast) return;
  el.toast.textContent = String(msg || '');
  el.toast.classList.add('is-show');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('is-show'), 2400);
}

function readJson(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch (_) {
    return fallback;
  }
}

function writeJson(key, val) {
  try {
    localStorage.setItem(key, JSON.stringify(val));
  } catch (_) {}
}

let kanban = readJson(STORAGE.kanban, {
  version: 3,
  updatedAt: '',
  projects: [],
  tasks: [],
  archived: [],
});
let wbState = readJson(STORAGE.state, {
  version: 1,
  updatedAt: '',
  todos: [],
  note: '',
  links: DEFAULT_LINKS,
  theme: 'light',
});
let cloud = readJson(STORAGE.cloud, {
  mode: 'offline',
  supabaseUrl: '',
  anonKey: '',
  session: null,
  e2eeEnabled: false,
  e2eePassphrase: '',
  lastSyncAt: '',
  logs: [],
});

let activeTab = 'kanban';
let activeKbCol = 'todo';
let kbFilter = 'ALL';
let authMode = 'signin';
let activeProjId = null;
let autoSyncTimer = null;

function addLog(level, message) {
  cloud.logs = [{ at: new Date().toISOString(), level, message }, ...(cloud.logs || [])].slice(0, 25);
  writeJson(STORAGE.cloud, cloud);
  renderCloud();
}

function saveKanbanLocal(triggerSync = true) {
  kanban.version = 3;
  kanban.updatedAt = new Date().toISOString();
  for (const p of kanban.projects || []) {
    const subs = Array.isArray(p.subtasks) ? p.subtasks : [];
    if (p.progressMode === 'subtasks' && subs.length > 0) {
      const done = subs.filter((t) => t && t.status === 'done').length;
      p.progress = Math.round((done / subs.length) * 100);
    } else {
      p.progress = Number(p.manualProgress ?? p.progress) || 0;
    }
  }
  writeJson(STORAGE.kanban, kanban);
  renderAll();
  if (triggerSync) scheduleAutoSync();
}

function saveStateLocal(triggerSync = true) {
  wbState.version = 1;
  wbState.updatedAt = new Date().toISOString();
  writeJson(STORAGE.state, wbState);
  renderHome();
  if (triggerSync) scheduleAutoSync();
}

function scheduleAutoSync() {
  if (cloud.mode !== 'online' || !cloud.session || !cloud.session.accessToken) return;
  if (autoSyncTimer) clearTimeout(autoSyncTimer);
  autoSyncTimer = setTimeout(() => {
    autoSyncTimer = null;
    syncWithSupabase('both', true).catch(() => {});
  }, 12000);
}

/* ---------------- Crypto (PBKDF2-SHA256 + AES-256-GCM, 100% compatible with Electron) ---------------- */

function bufToB64(buf) {
  const bytes = new Uint8Array(buf);
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

function b64ToBuf(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

async function deriveAesKey(passphrase, saltBytes, iter = 100000) {
  const rawKey = await window.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveKey']
  );
  return window.crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt: saltBytes, iterations: iter, hash: 'SHA-256' },
    rawKey,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt']
  );
}

async function encryptBundle(obj, passphrase) {
  if (!passphrase) throw new Error('已开启端到端加密，请先填写加密口令');
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const key = await deriveAesKey(passphrase, salt, 100000);
  const plainBytes = new TextEncoder().encode(JSON.stringify(obj));
  const cipherAll = new Uint8Array(
    await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, plainBytes)
  );
  const ct = cipherAll.subarray(0, cipherAll.length - 16);
  const tag = cipherAll.subarray(cipherAll.length - 16);
  return {
    __e2ee: 2,
    alg: 'aes-256-gcm',
    kdf: 'pbkdf2-sha256',
    iter: 100000,
    salt: bufToB64(salt),
    iv: bufToB64(iv),
    tag: bufToB64(tag),
    data: bufToB64(ct),
  };
}

async function decryptBundle(payload, passphrase) {
  if (!payload || !payload.__e2ee) return payload;
  if (payload.__e2ee === 1) {
    throw new Error('云端是旧版桌面端加密格式，请先在桌面端 v2.0.0 点击一次「推送到云端」升级加密格式');
  }
  if (!passphrase) throw new Error('云端数据已加密，请先填写相同的加密口令');
  try {
    const salt = b64ToBuf(payload.salt);
    const iv = b64ToBuf(payload.iv);
    const ct = b64ToBuf(payload.data);
    const tag = b64ToBuf(payload.tag);
    const combined = new Uint8Array(ct.length + tag.length);
    combined.set(ct, 0);
    combined.set(tag, ct.length);
    const key = await deriveAesKey(passphrase, salt, Number(payload.iter) || 100000);
    const plainBuf = await window.crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, tagLength: 128 },
      key,
      combined
    );
    return JSON.parse(new TextDecoder().decode(plainBuf));
  } catch (_) {
    throw new Error('加密口令不正确，无法解密云端数据');
  }
}

async function sha256Hex(text) {
  const digest = await window.crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/* ---------------- Supabase REST ---------------- */

function normSbUrl(url) {
  const val = String(url || '').trim().replace(/\/+$/, '');
  if (!val) return '';
  return /^https?:\/\//i.test(val) ? val : `https://${val}`;
}

async function sbFetch(path, options = {}) {
  const url = normSbUrl(cloud.supabaseUrl);
  const key = String(cloud.anonKey || '').trim();
  if (!url || !key) throw new Error('请先填写并保存 Supabase URL 与 Anon Key');
  const res = await fetch(`${url}${path}`, {
    ...options,
    headers: {
      apikey: key,
      ...(options.headers || {}),
    },
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch (_) {}
  if (!res.ok) {
    const msg = (json && (json.error_description || json.msg || json.message || json.error)) || `HTTP ${res.status}`;
    const err = new Error(String(msg));
    err.status = res.status;
    throw err;
  }
  return json;
}

async function ensureToken() {
  if (!cloud.session || !cloud.session.accessToken || !cloud.session.user) {
    throw new Error('请先登录 Supabase 账号');
  }
  if ((Number(cloud.session.expiresAt) || 0) > Date.now() + 120000) {
    return cloud.session.accessToken;
  }
  if (!cloud.session.refreshToken) return cloud.session.accessToken;
  try {
    const refreshed = await sbFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ refresh_token: cloud.session.refreshToken }),
    });
    applySession(refreshed);
    return cloud.session.accessToken;
  } catch (err) {
    if (err && (err.status === 400 || err.status === 401)) {
      cloud.mode = 'offline';
      cloud.session = null;
      writeJson(STORAGE.cloud, cloud);
      renderCloud();
      throw new Error('登录已过期，请重新登录');
    }
    throw err;
  }
}

function applySession(data, fallbackName = '') {
  if (!data || !data.access_token || !data.user || !data.user.id) return false;
  const meta = data.user.user_metadata || {};
  const name = String(meta.display_name || meta.name || fallbackName || '').trim() || String(data.user.email || '').split('@')[0];
  cloud.mode = 'online';
  cloud.session = {
    user: { id: String(data.user.id), email: String(data.user.email || ''), name },
    accessToken: data.access_token,
    refreshToken: data.refresh_token || '',
    expiresAt: Date.now() + (Number(data.expires_in) || 3600) * 1000,
  };
  writeJson(STORAGE.cloud, cloud);
  return true;
}

function isKanbanEmpty(k) {
  if (!k || typeof k !== 'object') return true;
  const p = Array.isArray(k.projects) ? k.projects.length : 0;
  const t = Array.isArray(k.tasks) ? k.tasks.length : 0;
  const a = Array.isArray(k.archived) ? k.archived.length : 0;
  return p === 0 && t === 0 && a === 0;
}

function isStateEmpty(s) {
  if (!s || typeof s !== 'object') return true;
  const todos = Array.isArray(s.todos) ? s.todos.length : 0;
  const note = typeof s.note === 'string' ? s.note.trim() : '';
  const links = Array.isArray(s.links) ? s.links : [];
  const def = new Set([
    'https://chat.deepseek.com',
    'https://www.doubao.com',
    'https://tongyi.aliyun.com',
    'https://github.com',
  ]);
  const hasCustom = links.some((l) => l && l.url && !def.has(String(l.url)));
  return todos === 0 && !note && !hasCustom;
}

async function pushBundleToSupabase(token, bundle) {
  const json = JSON.stringify(bundle);
  const hash = await sha256Hex(json);
  const payloadToSend = cloud.e2eeEnabled ? await encryptBundle(bundle, cloud.e2eePassphrase) : bundle;
  await sbFetch('/rest/v1/workbench_snapshots?on_conflict=user_id,scope', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
      Prefer: 'resolution=merge-duplicates,return=representation',
    },
    body: JSON.stringify({
      user_id: cloud.session.user.id,
      scope: 'main',
      payload: payloadToSend,
      content_hash: hash,
      updated_at: new Date().toISOString(),
    }),
  });
}

async function syncWithSupabase(direction = 'both', silent = false) {
  const token = await ensureToken();
  const done = [];
  const errors = [];
  try {
    const mainMsg = await syncMainSnapshot(token, direction);
    if (mainMsg) done.push(mainMsg);
  } catch (err) {
    errors.push(`看板与工作台同步失败：${err.message}`);
  }
  // 密码本用自己的主密码加密，不依赖端到端加密口令：看板那份解不开时也要照常同步
  try {
    const vRes = await syncVaultWithSupabase(token, direction);
    if (vRes.state === 'conflict') errors.push(vRes.msg);
    else if (vRes.msg) done.push(vRes.msg);
  } catch (err) {
    errors.push(`密码本同步失败：${err.message}`);
  }

  if (!errors.length) cloud.lastSyncAt = new Date().toISOString();
  const msg = done.join(' · ');
  errors.forEach((m) => addLog('error', m));
  if (msg) addLog('info', msg);
  if (!silent) toast(errors[0] || msg || '同步完成');
}

async function syncMainSnapshot(token, direction) {
  const uidStr = encodeURIComponent(cloud.session.user.id);
  const rows = await sbFetch(`/rest/v1/workbench_snapshots?user_id=eq.${uidStr}&scope=eq.main&select=*`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const remoteRow = Array.isArray(rows) && rows.length ? rows[0] : null;
  const remoteBundle = remoteRow && remoteRow.payload ? await decryptBundle(remoteRow.payload, cloud.e2eePassphrase) : null;

  const kLocalEmpty = isKanbanEmpty(kanban);
  const sLocalEmpty = isStateEmpty(wbState);
  const kRemoteEmpty = !remoteBundle || isKanbanEmpty(remoteBundle.kanban);
  const sRemoteEmpty = !remoteBundle || isStateEmpty(remoteBundle.workbenchState);

  let msg = '';
  if (direction === 'pull') {
    if (!remoteBundle) {
      msg = '云端暂无快照';
    } else {
      let pulled = false;
      if (remoteBundle.kanban && (!kRemoteEmpty || kLocalEmpty)) {
        kanban = remoteBundle.kanban;
        pulled = true;
      }
      if (remoteBundle.workbenchState && (!sRemoteEmpty || sLocalEmpty)) {
        wbState = remoteBundle.workbenchState;
        pulled = true;
      }
      if (pulled) {
        writeJson(STORAGE.kanban, kanban);
        writeJson(STORAGE.state, wbState);
        applyTheme(wbState.theme);
        renderAll();
      }
      msg = pulled ? '已从云端拉取最新数据' : '云端暂无可拉取数据';
    }
  } else if (direction === 'push') {
    if (remoteBundle && (!kRemoteEmpty || !sRemoteEmpty) && kLocalEmpty && sLocalEmpty) {
      throw new Error('手机端本地均为空，已阻止空数据覆盖云端快照；请先点「拉取」');
    }
    await pushBundleToSupabase(token, {
      version: 1,
      updatedAt: new Date().toISOString(),
      kanban,
      workbenchState: wbState,
    });
    msg = remoteBundle ? '本地改动已推送到云端' : '首次快照已上传云端';
  } else if (!remoteBundle) {
    if (kLocalEmpty && sLocalEmpty) {
      msg = '云端与本机均暂无数据';
    } else {
      await pushBundleToSupabase(token, {
        version: 1,
        updatedAt: new Date().toISOString(),
        kanban,
        workbenchState: wbState,
      });
      msg = '首次快照已上传云端';
    }
  } else {
    let pulled = false;
    let needPush = false;
    const acts = [];

    if (kLocalEmpty && !kRemoteEmpty) {
      kanban = remoteBundle.kanban;
      pulled = true;
      acts.push('拉取看板');
    } else if (!kLocalEmpty && kRemoteEmpty) {
      needPush = true;
      acts.push('上传看板');
    } else if (!kLocalEmpty && !kRemoteEmpty) {
      const kLocalTs = Date.parse(kanban.updatedAt || '') || 0;
      const kRemoteTs = Date.parse((remoteBundle.kanban && remoteBundle.kanban.updatedAt) || '') || 0;
      if (kRemoteTs > kLocalTs) {
        kanban = remoteBundle.kanban;
        pulled = true;
        acts.push('更新看板');
      } else if (kLocalTs > kRemoteTs) {
        needPush = true;
        acts.push('上传看板');
      }
    }

    if (sLocalEmpty && !sRemoteEmpty) {
      wbState = remoteBundle.workbenchState;
      pulled = true;
      acts.push('拉取工作台');
    } else if (!sLocalEmpty && sRemoteEmpty) {
      needPush = true;
      acts.push('上传工作台');
    } else if (!sLocalEmpty && !sRemoteEmpty) {
      const sLocalTs = Date.parse(wbState.updatedAt || '') || 0;
      const sRemoteTs = Date.parse((remoteBundle.workbenchState && remoteBundle.workbenchState.updatedAt) || '') || 0;
      if (sRemoteTs > sLocalTs) {
        wbState = remoteBundle.workbenchState;
        pulled = true;
        acts.push('更新工作台');
      } else if (sLocalTs > sRemoteTs) {
        needPush = true;
        acts.push('上传工作台');
      }
    }

    if (pulled) {
      writeJson(STORAGE.kanban, kanban);
      writeJson(STORAGE.state, wbState);
      applyTheme(wbState.theme);
      renderAll();
    }
    if (needPush) {
      await pushBundleToSupabase(token, {
        version: 1,
        updatedAt: new Date().toISOString(),
        kanban,
        workbenchState: wbState,
      });
    }
    msg = acts.length ? `已同步：${acts.join(' + ')}` : '云端与本机数据一致';
  }
  return msg;
}

/* ---------------- 渲染 ---------------- */

function applyTheme(theme) {
  const next = theme === 'dark' ? 'dark' : 'light';
  document.body.dataset.theme = next;
  wbState.theme = next;
}

function projById(id) {
  return (kanban.projects || []).find((p) => p.id === id) || null;
}

function renderKanban() {
  const projects = kanban.projects || [];
  el.ktProject.innerHTML = projects.length
    ? projects.map((p) => `<option value="${esc(p.id)}">${esc(p.code)} · ${esc(p.name)}</option>`).join('')
    : '<option value="">暂无项目</option>';
  el.ktLinkToggle.disabled = projects.length === 0;
  if (projects.length === 0) {
    el.ktLinkToggle.checked = false;
    el.ktProject.hidden = true;
  } else {
    el.ktProject.hidden = !el.ktLinkToggle.checked;
  }

  const tasks = kanban.tasks || [];
  const linkedMap = new Map();
  for (const t of tasks) {
    if (!t || !t.projectId) continue;
    const p = projById(t.projectId);
    if (p) linkedMap.set(p.id, (linkedMap.get(p.id) || 0) + (t.status !== 'done' ? 1 : 0));
  }

  if (linkedMap.size === 0) {
    kbFilter = 'ALL';
    el.kbFilters.hidden = true;
    el.kbFilters.innerHTML = '';
  } else {
    el.kbFilters.hidden = false;
    const pills = [
      `<button class="m-fpill ${kbFilter === 'ALL' ? 'is-on' : ''}" data-kf="ALL" type="button">全部</button>`,
      `<button class="m-fpill ${kbFilter === 'DAILY' ? 'is-on' : ''}" data-kf="DAILY" type="button">个人事项</button>`,
    ];
    for (const p of projects) {
      if (!linkedMap.has(p.id)) continue;
      pills.push(`<button class="m-fpill ${kbFilter === p.id ? 'is-on' : ''}" data-kf="${esc(p.id)}" type="button">${esc(p.code)}·${esc(p.name)}</button>`);
    }
    el.kbFilters.innerHTML = pills.join('');
  }

  let filtered = tasks;
  if (kbFilter === 'DAILY') filtered = tasks.filter((t) => !t.projectId);
  else if (kbFilter !== 'ALL') filtered = tasks.filter((t) => t.projectId === kbFilter);

  const todo = filtered.filter((t) => t.status === 'todo');
  const doing = filtered.filter((t) => t.status === 'doing');
  const done = filtered.filter((t) => t.status === 'done');

  el.cntTodo.textContent = String(todo.length);
  el.cntDoing.textContent = String(doing.length);
  el.cntDone.textContent = String(done.length);
  el.kbKpis.innerHTML = `
    <div class="m-kpi"><b>${todo.length}</b><span>待办</span></div>
    <div class="m-kpi"><b>${doing.length}</b><span>进行中</span></div>
    <div class="m-kpi"><b>${done.length}</b><span>已完成</span></div>
  `;

  const list = activeKbCol === 'doing' ? doing : activeKbCol === 'done' ? done : todo;
  el.kbList.innerHTML = list.length
    ? list
        .map((t) => {
          const isDone = t.status === 'done';
          const p = projById(t.projectId);
          const nextLabel = t.status === 'todo' ? '开始做' : t.status === 'doing' ? '完成' : '重开';
          const atts = Array.isArray(t.attachments) ? t.attachments : [];
          const thumbs = atts.length
            ? `<div class="m-thumbs">${atts
                .map(
                  (a) =>
                    `<button class="m-thumb" data-m-img-preview="${esc(a.id)}" data-kt-id="${esc(t.id)}" type="button"><img src="${esc(a.dataUrl)}" alt="" /></button>`
                )
                .join('')}</div>`
            : '';
          return `<div class="m-task-card ${isDone ? 'is-done' : ''}">
            <div class="m-task-top">
              <button class="m-check ${isDone ? 'is-on' : ''}" data-kt-act="toggle" data-kt-id="${esc(t.id)}" type="button">✓</button>
              <div style="flex:1;min-width:0" data-kt-act="edit" data-kt-id="${esc(t.id)}">
                <div class="m-task-title">${esc(t.title)}</div>
                ${t.desc ? `<div class="m-task-desc" style="padding-left:0;margin-top:3px;white-space:pre-wrap">${esc(t.desc)}</div>` : ''}
              </div>
            </div>
            ${thumbs}
            <div class="m-task-foot">
              ${p ? `<span class="m-chip">联动·${esc(p.code)}</span>` : ''}
              ${t.priority === 'high' ? '<span class="m-chip m-chip--high">高优</span>' : ''}
              ${t.when ? `<span class="m-muted">${esc(t.when)}</span>` : ''}
              <div class="m-task-acts">
                <button class="m-mini-btn" data-kt-act="edit" data-kt-id="${esc(t.id)}" type="button">编辑</button>
                <button class="m-mini-btn" data-kt-act="advance" data-kt-id="${esc(t.id)}" type="button">${nextLabel}</button>
                <button class="m-mini-btn m-mini-btn--del" data-kt-act="del" data-kt-id="${esc(t.id)}" type="button">删除</button>
              </div>
            </div>
          </div>`;
        })
        .join('')
    : '<p class="m-empty">这一列暂时没有任务</p>';
}

function renderProjects() {
  const projects = kanban.projects || [];
  const doing = projects.filter((p) => p.status === '进行中').length;
  const talk = projects.filter((p) => p.status === '洽谈').length;
  el.projKpis.innerHTML = `
    <div class="m-kpi"><b>${projects.length}</b><span>在管项目</span></div>
    <div class="m-kpi"><b>${doing}</b><span>进行中</span></div>
    <div class="m-kpi"><b>${talk}</b><span>洽谈/待定</span></div>
  `;
  el.projList.innerHTML = projects.length
    ? projects
        .map((p) => {
          const subs = Array.isArray(p.subtasks) ? p.subtasks : [];
          const doneSubs = subs.filter((s) => s && s.status === 'done').length;
          const prog = Number(p.progress) || 0;
          const devNames = p.devices && typeof p.devices === 'object'
            ? Object.values(p.devices).map((d) => (d && (d.name || d.id)) || '').filter(Boolean)
            : (p.lastDevice ? [p.lastDevice] : []);
          const devText = devNames.length ? ` · 电脑：${devNames.join('/')}` : '';
          return `<div class="m-proj-card" data-open-proj="${esc(p.id)}">
            <div class="m-proj-head">
              <div><span class="m-badge">${esc(p.code)}</span><strong>${esc(p.name)}</strong></div>
              <span class="m-chip">${esc(p.status || '进行中')} · ${prog}%</span>
            </div>
            <div class="m-prog-track"><div class="m-prog-fill" style="width:${prog}%"></div></div>
            <div class="m-kv"><b>阶段：</b>${esc(p.stage || '—')}</div>
            <div class="m-kv"><b>下一步：</b>${esc(p.nextStep || '—')}</div>
            <div class="m-muted">子任务 ${doneSubs}/${subs.length} · 资料 ${(p.reports || []).length} 份${esc(devText)}</div>
          </div>`;
        })
        .join('')
    : '<p class="m-empty">暂无项目，点右上角「新建」创建，或先去「云同步」拉取桌面数据。</p>';
}

function renderProjectModal() {
  const p = projById(activeProjId);
  if (!p) {
    el.projModal.hidden = true;
    return;
  }
  el.projModal.hidden = false;
  el.pdCode.textContent = p.code;
  el.pdName.textContent = p.name;
  el.pdStatus.value = p.status || '进行中';
  el.pdMode.value = p.progressMode === 'subtasks' ? 'subtasks' : 'manual';
  el.pdProgress.value = String(Number(p.progress) || 0);
  el.pdProgVal.textContent = `${Number(p.progress) || 0}%`;
  el.pdStage.value = p.stage || '';
  el.pdNext.value = p.nextStep || '';
  el.pdBlocker.value = p.blocker || '';

  const subs = Array.isArray(p.subtasks) ? p.subtasks : [];
  el.pdSubtasks.innerHTML = subs.length
    ? subs
        .map((s) => {
          const isDone = s.status === 'done';
          return `<div class="m-task-card ${isDone ? 'is-done' : ''}">
            <div class="m-task-top">
              <button class="m-check ${isDone ? 'is-on' : ''}" data-pd-sub-toggle="${esc(s.id)}" type="button">✓</button>
              <div class="m-task-title">${esc(s.title)}</div>
              <button class="m-mini-btn m-mini-btn--del" data-pd-sub-del="${esc(s.id)}" type="button">×</button>
            </div>
          </div>`;
        })
        .join('')
    : '<p class="m-empty">暂无子任务</p>';

  const reps = Array.isArray(p.reports) ? p.reports : [];
  el.pdReports.innerHTML = reps.length
    ? reps
        .map((r) => {
          const isUrl = /^https?:\/\//i.test(String(r.path || ''));
          return `<div class="m-link-card">
            <div style="min-width:0;flex:1">
              <strong style="font-size:12.5px">${esc(r.title)}</strong>
              <div class="m-muted" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(r.path)}</div>
            </div>
            ${isUrl ? `<button class="m-mini-btn" data-open-url="${esc(r.path)}" type="button">打开</button>` : '<span class="m-muted">桌面本地</span>'}
          </div>`;
        })
        .join('')
    : '<p class="m-empty">暂无汇报资料</p>';
}

function renderHome() {
  const todos = wbState.todos || [];
  const left = todos.filter((t) => !t.done).length;
  el.todoLeft.textContent = `${left} 项未完成`;
  el.todoList.innerHTML = todos.length
    ? todos
        .map(
          (t) => `<div class="m-task-top" style="padding:4px 0">
            <button class="m-check ${t.done ? 'is-on' : ''}" data-td-toggle="${esc(t.id)}" type="button">✓</button>
            <span class="m-task-title" style="${t.done ? 'text-decoration:line-through;color:var(--ink-3)' : ''}">${esc(t.text)}</span>
            <button class="m-mini-btn m-mini-btn--del" data-td-del="${esc(t.id)}" type="button">×</button>
          </div>`
        )
        .join('')
    : '<p class="m-empty">暂无待办</p>';

  if (document.activeElement !== el.note) el.note.value = wbState.note || '';
  const links = wbState.links || [];
  el.linkGrid.innerHTML = links.length
    ? links
        .map(
          (l) => `<div class="m-link-card">
            <button class="m-link-btn" data-open-url="${esc(l.url)}" type="button" style="text-align:left;flex:1">${esc(l.name)}</button>
            <button class="m-mini-btn m-mini-btn--del" data-lk-del="${esc(l.id)}" type="button">×</button>
          </div>`
        )
        .join('')
    : '<p class="m-empty">暂无快捷方式</p>';
}

function renderCloud() {
  const loggedIn = Boolean(cloud.session && cloud.session.accessToken && cloud.session.user);
  const online = cloud.mode === 'online';
  const name = loggedIn ? cloud.session.user.name || cloud.session.user.email : '';

  el.btnModePill.classList.toggle('is-online', online);
  el.pillText.textContent = online ? `线上${name ? ` · ${name}` : ''}` : '离线模式';
  el.cloudModeLabel.textContent = online ? '线上模式' : '离线模式';
  el.cloudModeDesc.textContent = online
    ? `已登录 ${cloud.session ? cloud.session.user.email : ''}，数据改动自动云同步。`
    : '仅在本地读写；登录 Supabase 后可切换线上模式并跨端同步。';
  el.btnModeSwitch.textContent = online ? '切回离线' : '切换线上';

  if (document.activeElement !== el.sbUrl) el.sbUrl.value = cloud.supabaseUrl || '';
  if (document.activeElement !== el.sbKey) {
    el.sbKey.placeholder = cloud.anonKey ? '已保存（留空不改）' : '粘贴 Supabase anon key';
  }
  el.authBadge.textContent = loggedIn ? cloud.session.user.email : '未登录';
  el.authOut.hidden = loggedIn;
  el.authIn.hidden = !loggedIn;
  if (loggedIn) {
    el.userName.textContent = cloud.session.user.name || '已登录';
    el.userEmail.textContent = cloud.session.user.email || '';
  }

  el.e2eeOn.checked = Boolean(cloud.e2eeEnabled);
  if (document.activeElement !== el.e2eePass) {
    el.e2eePass.placeholder = cloud.e2eePassphrase ? '已设置口令（留空不改）' : 'AES-256-GCM 口令（需与桌面端一致）';
  }
  el.lastSyncAt.textContent = cloud.lastSyncAt ? cloud.lastSyncAt.replace('T', ' ').slice(0, 19) : '尚未同步';
  el.logs.innerHTML = (cloud.logs || []).length
    ? cloud.logs
        .map((l) => `<div class="m-log-row ${l.level === 'error' ? 'is-error' : ''}">${esc(l.at.slice(11, 19))} · ${esc(l.message)}</div>`)
        .join('')
    : '<p class="m-empty">暂无同步日志</p>';
  if (activeTab === 'vault') renderMobileVault();
}

function renderAll() {
  renderKanban();
  renderProjects();
  renderHome();
  renderCloud();
  if (activeProjId) renderProjectModal();
}

function switchTab(tab) {
  if (tab !== 'vault') stopMobileFaceFlows();
  activeTab = tab;
  const titles = { kanban: '任务看板', projects: '项目管理', home: '个人工作台', cloud: '账号与云同步', vault: '加密密码本' };
  el.subTitle.textContent = titles[tab] || '隐藏式个人助手';
  $$('.m-view').forEach((v) => v.classList.toggle('is-active', v.dataset.tab === tab));
  el.tabbar.querySelectorAll('[data-nav]').forEach((b) => b.classList.toggle('is-on', b.dataset.nav === tab));
  if (tab === 'vault') {
    renderMobileVault();
    onEnterMobileVaultTab();
  }
}

/* ---------------- 事件 ---------------- */

el.tabbar.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-nav]');
  if (btn) switchTab(btn.dataset.nav);
});
el.btnModePill.addEventListener('click', () => switchTab('cloud'));
el.btnTopSync.addEventListener('click', () => syncWithSupabase('both').catch((err) => {
  addLog('error', err.message);
  toast(err.message);
}));

el.ktLinkToggle.addEventListener('change', () => {
  el.ktProject.hidden = !el.ktLinkToggle.checked;
});

el.kbForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const title = el.ktTitle.value.trim();
  if (!title) return;
  const now = new Date();
  const when = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;
  const status = el.ktStatus.value || 'todo';
  const priority = el.ktPriority.value || 'normal';
  const projectId = el.ktLinkToggle.checked && el.ktProject.value ? el.ktProject.value : '';
  kanban.tasks = [
    {
      id: uid(),
      title,
      desc: el.ktDesc.value.trim(),
      status,
      projectId,
      priority,
      tag: status === 'doing' ? '进行中' : '待办',
      tone: priority === 'high' ? 'warn' : '',
      when,
      createdAt: todayDay(),
    },
    ...(kanban.tasks || []),
  ];
  el.ktTitle.value = '';
  el.ktDesc.value = '';
  el.ktLinkToggle.checked = false;
  el.ktProject.hidden = true;
  activeKbCol = status;
  el.kbColsSeg.querySelectorAll('[data-kb-col]').forEach((b) => b.classList.toggle('is-on', b.dataset.kbCol === activeKbCol));
  saveKanbanLocal();
  toast(projectId ? '已添加（已联动项目）' : '已添加到看板');
});

el.kbFilters.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-kf]');
  if (!btn) return;
  kbFilter = btn.dataset.kf || 'ALL';
  renderKanban();
});

el.kbColsSeg.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-kb-col]');
  if (!btn) return;
  activeKbCol = btn.dataset.kbCol;
  el.kbColsSeg.querySelectorAll('[data-kb-col]').forEach((b) => b.classList.toggle('is-on', b === btn));
  renderKanban();
});

el.kbList.addEventListener('click', (e) => {
  const imgBtn = e.target.closest('[data-m-img-preview]');
  if (imgBtn) {
    const task = (kanban.tasks || []).find((t) => t.id === imgBtn.dataset.ktId);
    const att = task && (task.attachments || []).find((a) => a.id === imgBtn.dataset.mImgPreview);
    if (att) openMobileLightbox(att.dataUrl, att.name || task.title);
    return;
  }
  const btn = e.target.closest('[data-kt-act]');
  if (!btn) return;
  const id = btn.dataset.ktId;
  const act = btn.dataset.ktAct;
  const task = (kanban.tasks || []).find((t) => t.id === id);
  if (!task) return;
  if (act === 'edit') {
    openMobileTaskEdit(id);
    return;
  }
  if (act === 'del') {
    kanban.tasks = kanban.tasks.filter((t) => t.id !== id);
  } else if (act === 'toggle') {
    task.status = task.status === 'done' ? 'todo' : 'done';
    task.tag = task.status === 'done' ? '已完成' : '待办';
  } else if (act === 'advance') {
    task.status = task.status === 'todo' ? 'doing' : task.status === 'doing' ? 'done' : 'todo';
    task.tag = task.status === 'done' ? '已完成' : task.status === 'doing' ? '进行中' : '待办';
  }
  saveKanbanLocal();
});

/* ---- 移动端任务编辑、照片压缩与灯箱 ---- */

let mEditingTaskId = null;
let mEditingAttachments = [];

function openMobileLightbox(dataUrl, name = '图片预览') {
  el.lightboxImg.src = dataUrl;
  el.lightboxName.textContent = name || '图片预览';
  el.lightbox.hidden = false;
}

function closeMobileLightbox() {
  el.lightbox.hidden = true;
  el.lightboxImg.src = '';
}

function compressImageFileMobile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('无法解析该图片'));
      img.onload = () => {
        const maxSide = 1280;
        let w = img.naturalWidth || img.width || 1;
        let h = img.naturalHeight || img.height || 1;
        if (w > maxSide || h > maxSide) {
          if (w >= h) {
            h = Math.max(1, Math.round((h * maxSide) / w));
            w = maxSide;
          } else {
            w = Math.max(1, Math.round((w * maxSide) / h));
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        canvas.getContext('2d').drawImage(img, 0, 0, w, h);
        let dataUrl = canvas.toDataURL('image/webp', 0.78);
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        }
        resolve({
          id: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name: String(file.name || '照片').slice(0, 80),
          dataUrl,
          createdAt: todayDay(),
        });
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function renderMobileEditAttachments() {
  el.teAttachCnt.textContent = String(mEditingAttachments.length);
  el.teAttachGrid.innerHTML = mEditingAttachments
    .map(
      (a) => `<div class="m-attach-item">
        <img src="${esc(a.dataUrl)}" alt="" data-m-te-preview="${esc(a.id)}" />
        <button class="m-attach-del" data-m-te-del="${esc(a.id)}" type="button">×</button>
      </div>`
    )
    .join('');
}

function openMobileTaskEdit(taskId) {
  const task = (kanban.tasks || []).find((t) => t.id === taskId);
  if (!task) return;
  mEditingTaskId = taskId;
  mEditingAttachments = Array.isArray(task.attachments) ? task.attachments.map((a) => ({ ...a })) : [];
  el.teHead.textContent = task.status === 'done' ? '编辑已完成任务（可补备注/照片）' : '编辑任务';
  el.teTitle.value = task.title || '';
  el.teStatus.value = task.status || 'todo';
  el.tePriority.value = task.priority || 'normal';
  el.teDesc.value = task.desc || '';

  const projects = kanban.projects || [];
  el.teProject.innerHTML = projects.length
    ? projects.map((p) => `<option value="${esc(p.id)}">${esc(p.code)} · ${esc(p.name)}</option>`).join('')
    : '<option value="">暂无项目</option>';
  const hasProj = Boolean(task.projectId && projects.some((p) => p.id === task.projectId));
  el.teLinkToggle.disabled = projects.length === 0;
  el.teLinkToggle.checked = hasProj;
  el.teProject.hidden = !hasProj;
  if (hasProj) el.teProject.value = task.projectId;

  renderMobileEditAttachments();
  el.taskModal.hidden = false;
}

function closeMobileTaskEdit() {
  el.taskModal.hidden = true;
  mEditingTaskId = null;
  mEditingAttachments = [];
}

el.teClose.addEventListener('click', closeMobileTaskEdit);
el.taskModal.addEventListener('click', (e) => {
  if (e.target === el.taskModal) closeMobileTaskEdit();
});
el.teLinkToggle.addEventListener('change', () => {
  el.teProject.hidden = !el.teLinkToggle.checked;
});
el.btnTePick.addEventListener('click', () => el.teFile.click());
el.teFile.addEventListener('change', async () => {
  const files = Array.from(el.teFile.files || []).filter((f) => f && /^image\//i.test(f.type));
  const remain = Math.max(0, 6 - mEditingAttachments.length);
  if (remain <= 0) {
    toast('最多附带 6 张照片');
    el.teFile.value = '';
    return;
  }
  for (const f of files.slice(0, remain)) {
    try {
      mEditingAttachments.push(await compressImageFileMobile(f));
    } catch (err) {
      toast(err.message);
    }
  }
  el.teFile.value = '';
  renderMobileEditAttachments();
});
el.teAttachGrid.addEventListener('click', (e) => {
  const del = e.target.closest('[data-m-te-del]');
  if (del) {
    mEditingAttachments = mEditingAttachments.filter((a) => a.id !== del.dataset.mTeDel);
    renderMobileEditAttachments();
    return;
  }
  const prev = e.target.closest('[data-m-te-preview]');
  if (prev) {
    const att = mEditingAttachments.find((a) => a.id === prev.dataset.mTePreview);
    if (att) openMobileLightbox(att.dataUrl, att.name);
  }
});
el.teForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const task = (kanban.tasks || []).find((t) => t.id === mEditingTaskId);
  if (!task) return closeMobileTaskEdit();
  const title = el.teTitle.value.trim();
  if (!title) return;
  const status = el.teStatus.value || 'todo';
  const priority = el.tePriority.value || 'normal';
  const projectId = el.teLinkToggle.checked && el.teProject.value ? el.teProject.value : '';
  task.title = title;
  task.desc = el.teDesc.value.trim();
  task.status = status;
  task.priority = priority;
  task.projectId = projectId;
  task.tag = status === 'done' ? '已完成' : status === 'doing' ? '进行中' : '待办';
  task.tone = priority === 'high' ? 'warn' : '';
  task.attachments = mEditingAttachments.map((a) => ({ ...a }));
  activeKbCol = status;
  el.kbColsSeg.querySelectorAll('[data-kb-col]').forEach((b) => b.classList.toggle('is-on', b.dataset.kbCol === activeKbCol));
  closeMobileTaskEdit();
  saveKanbanLocal();
  toast('任务已更新');
});
el.lightboxClose.addEventListener('click', closeMobileLightbox);
el.lightbox.addEventListener('click', (e) => {
  if (e.target === el.lightbox) closeMobileLightbox();
});

el.btnNewProj.addEventListener('click', () => {
  el.projNewForm.hidden = !el.projNewForm.hidden;
});
el.btnProjCancel.addEventListener('click', () => {
  el.projNewForm.hidden = true;
  el.projNewForm.reset();
});
el.projNewForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const code = el.projCode.value.trim().toUpperCase();
  const name = el.projName.value.trim();
  if (!code || !name) return;
  kanban.projects = [
    ...(kanban.projects || []),
    {
      id: `${code}-${Date.now().toString(36)}`,
      code,
      name,
      status: el.projStatus.value || '进行中',
      progressMode: 'manual',
      manualProgress: 0,
      progress: 0,
      stage: el.projStage.value.trim(),
      nextStep: el.projNext.value.trim(),
      blocker: '',
      updatedAt: todayDay(),
      subtasks: [],
      reports: [],
    },
  ];
  el.projNewForm.hidden = true;
  el.projNewForm.reset();
  saveKanbanLocal();
  toast('已创建项目');
});

el.projList.addEventListener('click', (e) => {
  const card = e.target.closest('[data-open-proj]');
  if (!card) return;
  activeProjId = card.dataset.openProj;
  renderProjectModal();
});
el.pdClose.addEventListener('click', () => {
  activeProjId = null;
  el.projModal.hidden = true;
});
el.projModal.addEventListener('click', (e) => {
  if (e.target === el.projModal) {
    activeProjId = null;
    el.projModal.hidden = true;
  }
});
el.pdStatus.addEventListener('change', () => {
  const p = projById(activeProjId);
  if (!p) return;
  p.status = el.pdStatus.value;
  p.updatedAt = todayDay();
  saveKanbanLocal();
});
el.pdMode.addEventListener('change', () => {
  const p = projById(activeProjId);
  if (!p) return;
  p.progressMode = el.pdMode.value === 'subtasks' ? 'subtasks' : 'manual';
  p.updatedAt = todayDay();
  saveKanbanLocal();
});
el.pdProgress.addEventListener('input', () => {
  el.pdProgVal.textContent = `${el.pdProgress.value}%`;
});
el.pdProgress.addEventListener('change', () => {
  const p = projById(activeProjId);
  if (!p) return;
  p.progressMode = 'manual';
  p.manualProgress = Number(el.pdProgress.value) || 0;
  p.progress = p.manualProgress;
  p.updatedAt = todayDay();
  saveKanbanLocal();
});
el.pdMetaForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const p = projById(activeProjId);
  if (!p) return;
  p.stage = el.pdStage.value.trim();
  p.nextStep = el.pdNext.value.trim();
  p.blocker = el.pdBlocker.value.trim();
  p.updatedAt = todayDay();
  saveKanbanLocal();
  toast('已保存推进信息');
});
el.pdSubtaskForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const p = projById(activeProjId);
  const title = el.pdSubtaskTitle.value.trim();
  if (!p || !title) return;
  p.subtasks = [
    { id: uid(), title, desc: '', status: 'todo', projectId: '', priority: 'normal', tag: '待办', tone: '', when: '', createdAt: todayDay() },
    ...(p.subtasks || []),
  ];
  el.pdSubtaskTitle.value = '';
  saveKanbanLocal();
});
el.pdSubtasks.addEventListener('click', (e) => {
  const p = projById(activeProjId);
  if (!p) return;
  const tog = e.target.closest('[data-pd-sub-toggle]');
  if (tog) {
    const s = (p.subtasks || []).find((x) => x.id === tog.dataset.pdSubToggle);
    if (s) s.status = s.status === 'done' ? 'todo' : 'done';
    saveKanbanLocal();
    return;
  }
  const del = e.target.closest('[data-pd-sub-del]');
  if (del) {
    p.subtasks = (p.subtasks || []).filter((x) => x.id !== del.dataset.pdSubDel);
    saveKanbanLocal();
  }
});

document.body.addEventListener('click', (e) => {
  const urlBtn = e.target.closest('[data-open-url]');
  if (urlBtn) {
    window.open(urlBtn.dataset.openUrl, '_blank', 'noopener');
  }
});

el.todoForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const text = el.todoInput.value.trim();
  if (!text) return;
  wbState.todos = [{ id: uid(), text, done: false }, ...(wbState.todos || [])];
  el.todoInput.value = '';
  saveStateLocal();
});
el.todoList.addEventListener('click', (e) => {
  const tog = e.target.closest('[data-td-toggle]');
  if (tog) {
    const t = (wbState.todos || []).find((x) => x.id === tog.dataset.tdToggle);
    if (t) t.done = !t.done;
    saveStateLocal();
    return;
  }
  const del = e.target.closest('[data-td-del]');
  if (del) {
    wbState.todos = (wbState.todos || []).filter((x) => x.id !== del.dataset.tdDel);
    saveStateLocal();
  }
});
let noteTimer = null;
el.note.addEventListener('input', () => {
  wbState.note = el.note.value;
  el.noteHint.textContent = '保存中…';
  if (noteTimer) clearTimeout(noteTimer);
  noteTimer = setTimeout(() => {
    saveStateLocal();
    el.noteHint.textContent = '已保存';
  }, 500);
});
el.linkForm.addEventListener('submit', (e) => {
  e.preventDefault();
  const name = el.linkName.value.trim();
  let url = el.linkUrl.value.trim();
  if (!name || !url) return;
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  wbState.links = [...(wbState.links || []), { id: uid(), name, url, color: '#2f6fed' }];
  el.linkName.value = '';
  el.linkUrl.value = '';
  saveStateLocal();
});
el.linkGrid.addEventListener('click', (e) => {
  const del = e.target.closest('[data-lk-del]');
  if (!del) return;
  wbState.links = (wbState.links || []).filter((l) => l.id !== del.dataset.lkDel);
  saveStateLocal();
});

/* ---- 云同步事件 ---- */

el.btnModeSwitch.addEventListener('click', () => {
  if (cloud.mode === 'online') {
    cloud.mode = 'offline';
    writeJson(STORAGE.cloud, cloud);
    renderCloud();
    toast('已切回离线模式');
    return;
  }
  if (!cloud.session || !cloud.session.accessToken) {
    toast('请先登录 Supabase 账号');
    return;
  }
  cloud.mode = 'online';
  writeJson(STORAGE.cloud, cloud);
  renderCloud();
  toast('已开启线上模式');
});

[
  [el.btnSyncBoth, 'both'],
  [el.btnSyncPull, 'pull'],
  [el.btnSyncPush, 'push'],
].forEach(([btn, dir]) => {
  btn.addEventListener('click', () =>
    syncWithSupabase(dir).catch((err) => {
      addLog('error', err.message);
      toast(err.message);
    })
  );
});

el.btnCopySql.addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(SCHEMA_SQL);
    toast('已复制建表 SQL');
  } catch (_) {
    toast('请从项目根目录 supabase-schema.sql 复制');
  }
});

el.sbForm.addEventListener('submit', (e) => {
  e.preventDefault();
  cloud.supabaseUrl = normSbUrl(el.sbUrl.value);
  if (el.sbKey.value.trim()) cloud.anonKey = el.sbKey.value.trim();
  el.sbKey.value = '';
  writeJson(STORAGE.cloud, cloud);
  addLog('info', '已保存 Supabase 连接配置');
  toast('配置已保存');
});

el.btnSbTest.addEventListener('click', async () => {
  try {
    const url = normSbUrl(el.sbUrl.value || cloud.supabaseUrl);
    const key = el.sbKey.value.trim() || cloud.anonKey;
    if (!url || !key) throw new Error('请填写 Project URL 与 Anon Key');
    const res = await fetch(`${url}/auth/v1/settings`, { headers: { apikey: key } });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    toast('Supabase 连接正常');
  } catch (err) {
    toast(`连接失败：${err.message}`);
  }
});

el.authTabs.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-m-auth]');
  if (!btn) return;
  authMode = btn.dataset.mAuth === 'signup' ? 'signup' : 'signin';
  el.authTabs.querySelectorAll('[data-m-auth]').forEach((b) => b.classList.toggle('is-on', b === btn));
  el.authName.hidden = authMode !== 'signup';
  el.btnAuthGo.textContent = authMode === 'signup' ? '注册账号' : '登录并进入线上模式';
});

el.authForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  try {
    const email = el.authEmail.value.trim();
    const password = el.authPass.value;
    const name = el.authName.value.trim();
    if (authMode === 'signup') {
      const data = await sbFetch('/auth/v1/signup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password, data: name ? { display_name: name } : {} }),
      });
      if (applySession(data, name)) {
        addLog('info', `已注册并登录：${email}`);
        toast('注册成功，已进入线上模式');
      } else {
        addLog('info', '注册提交成功，请查收邮箱验证后登录');
        toast('请查收验证邮件后登录');
      }
    } else {
      const data = await sbFetch('/auth/v1/token?grant_type=password', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
      applySession(data);
      addLog('info', `已登录：${email}`);
      toast('登录成功，正在同步云端数据…');
      syncWithSupabase('both', true).catch((err) => addLog('error', err.message));
    }
    el.authPass.value = '';
    renderCloud();
  } catch (err) {
    addLog('error', err.message);
    toast(err.message);
  }
});

el.btnSignout.addEventListener('click', () => {
  cloud.mode = 'offline';
  cloud.session = null;
  writeJson(STORAGE.cloud, cloud);
  addLog('info', '已退出账号并切回离线模式');
  toast('已退出登录');
});

el.e2eeOn.addEventListener('change', () => {
  cloud.e2eeEnabled = el.e2eeOn.checked;
  writeJson(STORAGE.cloud, cloud);
  renderCloud();
});
el.e2eeForm.addEventListener('submit', (e) => {
  e.preventDefault();
  cloud.e2eeEnabled = el.e2eeOn.checked;
  if (el.e2eePass.value) cloud.e2eePassphrase = el.e2eePass.value;
  el.e2eePass.value = '';
  writeJson(STORAGE.cloud, cloud);
  toast('加密设置已保存');
  renderCloud();
});
el.btnTheme.addEventListener('click', () => {
  applyTheme(wbState.theme === 'dark' ? 'light' : 'dark');
  saveStateLocal();
});

/* ---------------- 手机端零知识加密密码本（saint-password-vault/v1，与桌面端互通） ---------------- */

const M_VAULT_STORAGE_KEY = 'ha.mobile.vault.enc.v1';
const M_VAULT_BACKUP_KEY = 'ha.mobile.vault.enc.v1.bak';
const M_VAULT_BIO_KEY = 'ha.mobile.vault.bio.v1';
const M_VAULT_UNLOCK_MODE_KEY = 'ha.mobile.vault.unlockMode';
const M_VAULT_SCHEMA = 'saint-password-vault/v1';
const M_VAULT_ITER = 200000;
const M_VAULT_IDLE_MS = 5 * 60 * 1000;
const M_VAULT_BG_GRACE_MS = 15 * 1000;
const M_VAULT_CATS = ['工作系统', '个人账号', '邮箱', '开发工具', '服务器', '其他'];
const M_VAULT_TONES = {
  工作系统: 'work',
  个人账号: 'personal',
  邮箱: 'mail',
  开发工具: 'dev',
  服务器: 'server',
  其他: 'other',
};
const MV_CONFLICT_MSG = '手机和云端的密码本主密码不同，已暂停自动同步，可在密码本页选择「以云端为准」';
const MV_STRENGTH_TEXT = ['', '弱', '一般', '较强', '很强'];

const MV_ICONS = {
  copy: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M13 7V5.3a1.8 1.8 0 0 0-1.8-1.8H5.3a1.8 1.8 0 0 0-1.8 1.8v5.9A1.8 1.8 0 0 0 5.3 13H7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  check: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.6 10.4 3.5 3.5 7.3-7.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  eye: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M1.9 10S4.9 4.6 10 4.6s8.1 5.4 8.1 5.4-3 5.4-8.1 5.4S1.9 10 1.9 10Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="10" cy="10" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  eyeOff: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8.3 4.8A8 8 0 0 1 10 4.6c5.1 0 8.1 5.4 8.1 5.4a13.7 13.7 0 0 1-2 2.8M12.1 15.1a7.8 7.8 0 0 1-2.1.3c-5.1 0-8.1-5.4-8.1-5.4a13.9 13.9 0 0 1 3-3.5M8.2 8.2a2.5 2.5 0 0 0 3.6 3.6M3.2 3.2l13.6 13.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  star: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2.8 2.2 4.6 5 .7-3.6 3.5.9 5L10 14.2l-4.5 2.4.9-5L2.8 8.1l5-.7L10 2.8Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  link: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11.5 3.5h5v5M16.5 3.5 9.2 10.8M14.5 11.5v3.3a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.2a1.7 1.7 0 0 1 1.7-1.7h3.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  key: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15.5" r="4.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m11 12.5 8.5-8.5M16.2 7.3l2.6 2.6M13.8 9.7l2 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m15.6 15.6 4.4 4.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  lock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.6 0v2.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="15.4" r="1.4" fill="currentColor"/></svg>',
  unlock: '<svg viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="10.5" width="14" height="10" rx="2.4" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M8.2 10.5V8a3.8 3.8 0 0 1 7.2-1.7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="12" cy="15.4" r="1.4" fill="currentColor"/></svg>',
};

let mvKey = null; // CryptoKey，只放内存，上锁即丢弃
let mvKeyRawB64 = ''; // 派生密钥原始字节 base64，仅解锁态放内存用于写入系统 Keystore，上锁即清空
let mvSaltB64 = '';
let mvIter = M_VAULT_ITER;
let mvEntries = null;
let mvEditingId = null;
let mvLockTimer = null;
let mvBgLockTimer = null;
let mvSyncTimer = null;
let mvFilterCat = 'ALL';
let mvBusy = '';
let mvConflict = false;
const mvRevealed = new Set();

function isValidVaultEnv(obj) {
  return Boolean(
    obj &&
      typeof obj === 'object' &&
      obj.schema === M_VAULT_SCHEMA &&
      obj.kdf === 'pbkdf2-sha256' &&
      obj.alg === 'aes-256-gcm' &&
      obj.salt &&
      obj.iv &&
      obj.tag &&
      typeof obj.data === 'string'
  );
}

function readLocalVaultEnv() {
  try {
    const raw = localStorage.getItem(M_VAULT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    return isValidVaultEnv(parsed) ? parsed : null;
  } catch (_) {
    return null;
  }
}

function writeLocalVaultEnv(env) {
  localStorage.setItem(M_VAULT_STORAGE_KEY, JSON.stringify(env));
}

function isVaultEnvEmpty(env) {
  return !env || (Number(env.entryCount) || 0) === 0;
}

function sameVaultCipher(a, b) {
  return Boolean(a && b && a.data === b.data && a.tag === b.tag);
}

async function importRawVaultKey(rawBytes) {
  return window.crypto.subtle.importKey('raw', rawBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

async function deriveVaultKeyBundle(passphrase, saltBytes, iter) {
  const baseKey = await window.crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(passphrase),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await window.crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations: iter, hash: 'SHA-256' },
    baseKey,
    256
  );
  const rawBytes = new Uint8Array(bits);
  const key = await importRawVaultKey(rawBytes);
  return { key, rawB64: bufToB64(rawBytes) };
}

async function deriveVaultKey(passphrase, saltBytes, iter) {
  const bundle = await deriveVaultKeyBundle(passphrase, saltBytes, iter);
  return bundle.key;
}

async function encryptVaultWithKey(key, saltB64, iter, entries) {
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const updatedAt = new Date().toISOString();
  const plainBytes = new TextEncoder().encode(JSON.stringify({ version: 1, updatedAt, entries }));
  const cipherAll = new Uint8Array(
    await window.crypto.subtle.encrypt({ name: 'AES-GCM', iv, tagLength: 128 }, key, plainBytes)
  );
  const ct = cipherAll.subarray(0, cipherAll.length - 16);
  const tag = cipherAll.subarray(cipherAll.length - 16);
  return {
    schema: M_VAULT_SCHEMA,
    kdf: 'pbkdf2-sha256',
    iter,
    alg: 'aes-256-gcm',
    salt: saltB64,
    iv: bufToB64(iv),
    tag: bufToB64(tag),
    data: bufToB64(ct),
    entryCount: entries.length,
    updatedAt,
  };
}

async function decryptVaultWithKey(key, env) {
  const iv = b64ToBuf(env.iv);
  const ct = b64ToBuf(env.data);
  const tag = b64ToBuf(env.tag);
  const combined = new Uint8Array(ct.length + tag.length);
  combined.set(ct, 0);
  combined.set(tag, ct.length);
  const plainBuf = await window.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv, tagLength: 128 },
    key,
    combined
  );
  return JSON.parse(new TextDecoder().decode(plainBuf));
}

function mvLoggedIn() {
  return Boolean(cloud.session && cloud.session.accessToken && cloud.session.user && cloud.session.user.id);
}

async function mvFetchRemoteVaultEnv(token) {
  const userId = encodeURIComponent(cloud.session.user.id);
  const rows = await sbFetch(`/rest/v1/workbench_snapshots?user_id=eq.${userId}&scope=eq.vault&select=*`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const row = Array.isArray(rows) && rows.length ? rows[0] : null;
  return row && isValidVaultEnv(row.payload) ? row.payload : null;
}

// 用云端密文替换本机密文；本机原有账号先留一份加密备份
async function adoptRemoteVaultEnv(env) {
  const current = readLocalVaultEnv();
  if (current && !isVaultEnvEmpty(current) && !sameVaultCipher(current, env)) {
    try {
      localStorage.setItem(M_VAULT_BACKUP_KEY, JSON.stringify({ savedAt: new Date().toISOString(), envelope: current }));
    } catch (_) {}
  }
  writeLocalVaultEnv(env);
  if (mvBusy === 'unlock') return 'kept';
  if (mvKey && env.salt === mvSaltB64 && (Number(env.iter) || M_VAULT_ITER) === mvIter) {
    try {
      const plain = await decryptVaultWithKey(mvKey, env);
      mvEntries = Array.isArray(plain && plain.entries) ? plain.entries : [];
      if (activeTab === 'vault') renderMobileVault();
      return 'kept';
    } catch (_) {}
  }
  lockMobileVault(mvKey ? '云端有新版本，请重新解锁' : '');
  return 'locked';
}

async function mvReconcileVault(token, direction, localEnv, remoteEnv, opts) {
  const push = async () => {
    await sbFetch('/rest/v1/workbench_snapshots?on_conflict=user_id,scope', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify({
        user_id: cloud.session.user.id,
        scope: 'vault',
        payload: localEnv,
        content_hash: await sha256Hex(`${localEnv.data}|${localEnv.tag}`),
        updated_at: new Date().toISOString(),
      }),
    });
    return { state: 'pushed', msg: '密码本：已上传密文' };
  };
  const pull = async () => {
    // 请求途中本机刚保存过，就不拿旧判断去覆盖，留给下一轮
    const now = readLocalVaultEnv();
    if (localEnv ? !sameVaultCipher(now, localEnv) : Boolean(now)) return { state: 'skip', msg: '' };
    const how = await adoptRemoteVaultEnv(remoteEnv);
    return {
      state: 'pulled',
      kept: how === 'kept',
      foreign: !localEnv || localEnv.salt !== remoteEnv.salt,
      msg: '密码本：已拉取云端密文',
    };
  };

  const localEmpty = isVaultEnvEmpty(localEnv);
  const remoteEmpty = isVaultEnvEmpty(remoteEnv);
  const foreign = Boolean(localEnv && remoteEnv && localEnv.salt !== remoteEnv.salt);

  if (direction === 'pull') {
    if (!remoteEnv) return { state: 'none', msg: '' };
    if (sameVaultCipher(localEnv, remoteEnv)) return { state: 'same', msg: '' };
    if (remoteEmpty && !localEmpty) return { state: 'protected', msg: '云端密码本是空的，已保护手机上的账号不被覆盖' };
    if (foreign && !localEmpty) {
      if (typeof opts.confirmForeign !== 'function') return { state: 'conflict', msg: MV_CONFLICT_MSG };
      if (!(await opts.confirmForeign(localEnv, remoteEnv))) return { state: 'cancelled', msg: '' };
    }
    return pull();
  }

  if (direction === 'push') {
    if (!localEnv) return { state: 'none', msg: '' };
    if (sameVaultCipher(localEnv, remoteEnv)) return { state: 'same', msg: '' };
    if (localEmpty && !remoteEmpty) return { state: 'protected', msg: '密码本：手机上是空的，没有上传，避免覆盖云端已有账号' };
    if (foreign && !remoteEmpty) return { state: 'conflict', msg: MV_CONFLICT_MSG };
    return push();
  }

  if (!localEnv && !remoteEnv) return { state: 'none', msg: '' };
  if (!localEnv) return pull();
  if (!remoteEnv) return localEmpty ? { state: 'none', msg: '' } : push();
  if (sameVaultCipher(localEnv, remoteEnv)) return { state: 'same', msg: '' };
  if (localEmpty && !remoteEmpty) return pull();
  if (!localEmpty && remoteEmpty) return push();
  if (foreign) return localEmpty ? pull() : { state: 'conflict', msg: MV_CONFLICT_MSG };
  const lt = Date.parse(localEnv.updatedAt || '') || 0;
  const rt = Date.parse(remoteEnv.updatedAt || '') || 0;
  if (rt > lt) return pull();
  if (lt > rt) return push();
  return { state: 'same', msg: '' };
}

// 返回 { state, msg }：state 为 skip / none / same / pulled / pushed / protected / cancelled / conflict
async function syncVaultWithSupabase(token, direction, opts = {}) {
  if (!token || !mvLoggedIn()) return { state: 'skip', msg: '' };
  const remoteEnv = await mvFetchRemoteVaultEnv(token);
  const res = await mvReconcileVault(token, direction, readLocalVaultEnv(), remoteEnv, opts);
  if (res.state !== 'skip' && res.state !== 'cancelled') mvConflict = res.state === 'conflict';
  if (activeTab === 'vault') renderMobileVault();
  return res;
}

async function pullMobileVault() {
  if (mvBusy) return;
  if (!mvLoggedIn()) {
    toast('先在「云同步」登录和电脑端相同的账号');
    switchTab('cloud');
    return;
  }
  mvBusy = 'pull';
  renderMobileVault();
  try {
    const token = await ensureToken();
    const res = await syncVaultWithSupabase(token, 'pull', {
      confirmForeign: (localEnv) =>
        window.confirm(
          `云端这本密码本的主密码和手机上的不同。\n\n拉取后，手机上这本（${Number(localEnv.entryCount) || 0} 个账号）会被云端版本替换，之后用电脑端的主密码解锁。\n\n确定拉取吗？`
        ),
    });
    let tip = res.msg || '同步完成';
    if (res.state === 'pulled') {
      if (res.kept) tip = '已同步云端最新账号';
      else if (res.foreign) tip = '已拉取云端密码本，用电脑端的主密码解锁';
      else tip = '已拉取云端最新版本，输入主密码解锁';
      addLog('info', '密码本：已从云端拉取');
    } else if (res.state === 'same') {
      tip = '已是最新，和云端一致';
    } else if (res.state === 'none') {
      tip = '云端还没有密码本：在电脑端「云同步」登录同一账号，点一次「立即同步」';
    } else if (res.state === 'cancelled') {
      tip = '已取消，手机上的密码本保持不变';
    } else if (res.state === 'skip') {
      tip = '手机上刚有改动，请稍后再试';
    }
    toast(tip);
  } catch (err) {
    addLog('error', `密码本拉取失败：${err.message}`);
    toast(`拉取失败：${err.message}`);
  } finally {
    mvBusy = '';
    renderMobileVault();
  }
}

function scheduleMobileVaultSync(delay = 2000) {
  if (cloud.mode !== 'online' || !mvLoggedIn()) return;
  if (mvSyncTimer) clearTimeout(mvSyncTimer);
  mvSyncTimer = setTimeout(async () => {
    mvSyncTimer = null;
    try {
      const res = await syncVaultWithSupabase(await ensureToken(), 'both');
      if (res.state === 'conflict') addLog('error', res.msg);
      else if (res.msg) addLog('info', res.msg);
    } catch (err) {
      addLog('error', `密码本同步失败：${err.message}`);
    }
  }, delay);
}

function scheduleMobileVaultLock() {
  if (mvLockTimer) clearTimeout(mvLockTimer);
  mvLockTimer = null;
  if (!mvKey) return;
  mvLockTimer = setTimeout(() => lockMobileVault('5 分钟没有操作，已自动上锁'), M_VAULT_IDLE_MS);
}

function lockMobileVault(toastMsg = '') {
  stopMobileFaceFlows();
  if (mvLockTimer) {
    clearTimeout(mvLockTimer);
    mvLockTimer = null;
  }
  if (mvBgLockTimer) {
    clearTimeout(mvBgLockTimer);
    mvBgLockTimer = null;
  }
  const had = Boolean(mvKey);
  mvKey = null;
  mvKeyRawB64 = '';
  mvSaltB64 = '';
  mvIter = M_VAULT_ITER;
  mvEntries = null;
  mvFilterCat = 'ALL';
  mvRevealed.clear();
  closeMobileVaultEditor();
  closeMobileBioModal();
  ['#m-v-unlock-pwd', '#m-v-search'].forEach((sel) => {
    const input = $(sel);
    if (input) input.value = '';
  });
  setMvError('#m-v-unlock-err', '');
  renderMobileVault();
  if (had && toastMsg) toast(toastMsg);
}

function setMvError(sel, msg) {
  const node = $(sel);
  if (!node) return;
  const text = String(msg || '').trim();
  node.textContent = text;
  node.hidden = !text;
}

function mvRandomInt(max) {
  const limit = Math.floor(0x100000000 / max) * max;
  const buf = new Uint32Array(1);
  do {
    window.crypto.getRandomValues(buf);
  } while (buf[0] >= limit);
  return buf[0] % max;
}

// 字符池与电脑端 generatePassword 一致：去掉 l/I/O/0/1 这类易混字符，四类字符至少各一个
function genMobilePassword(len = 16) {
  const pools = ['abcdefghijkmnopqrstuvwxyz', 'ABCDEFGHJKLMNPQRSTUVWXYZ', '23456789', '!@#$%^&*_-+=?'];
  const all = pools.join('');
  const chars = pools.map((p) => p[mvRandomInt(p.length)]);
  while (chars.length < len) chars.push(all[mvRandomInt(all.length)]);
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = mvRandomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

function mvNewId() {
  const rnd = window.crypto.getRandomValues(new Uint8Array(4));
  return `pw_${Date.now().toString(36)}_${Array.from(rnd, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function mvStrength(pwd) {
  const s = String(pwd || '');
  if (!s) return 0;
  if (s.length < 8) return 1;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length;
  const score = kinds + (s.length >= 12 ? 1 : 0) + (s.length >= 16 ? 1 : 0);
  if (score >= 5) return 4;
  if (score >= 4) return 3;
  if (score >= 3) return 2;
  return 1;
}

function renderMvStrength(sel, pwd) {
  const box = $(sel);
  if (!box) return;
  const level = mvStrength(pwd);
  box.dataset.level = String(level);
  const label = box.querySelector('span');
  if (label) label.textContent = MV_STRENGTH_TEXT[level];
}

async function mvCopyText(text) {
  const val = String(text || '');
  if (!val) return false;
  try {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch (_) {}
  try {
    const ta = document.createElement('textarea');
    ta.value = val;
    ta.setAttribute('readonly', '');
    ta.style.cssText = 'position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, val.length);
    const ok = document.execCommand('copy');
    ta.remove();
    return ok;
  } catch (_) {
    return false;
  }
}

function mvSetPeek(input, show) {
  if (!input) return;
  input.type = show ? 'text' : 'password';
  const btn = document.querySelector(`[data-mv-peek="${input.id}"]`);
  if (!btn) return;
  btn.innerHTML = show ? MV_ICONS.eyeOff : MV_ICONS.eye;
  btn.classList.toggle('is-on', show);
  btn.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
}

function mvFmtTime(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}-`;
  return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function mvInitial(title) {
  const ch = Array.from(String(title || '').trim())[0] || '#';
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

// 只打开网页地址；没写协议的按 https 补全，其它协议一律不打开
function mvNormUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|vbscript|file|blob|about|mailto|tel):/i.test(s)) return '';
  return `https://${s}`;
}

function mvHostOf(url) {
  const full = mvNormUrl(url);
  if (!full) return '';
  try {
    return new URL(full).host.replace(/^www\./i, '');
  } catch (_) {
    return '';
  }
}

function mvCatOf(item) {
  return M_VAULT_CATS.includes(item && item.category) ? item.category : '其他';
}

function renderMobileVault() {
  const setupEl = $('#m-v-setup');
  const lockEl = $('#m-v-lock');
  const unlockedEl = $('#m-v-unlocked');
  if (!setupEl || !lockEl || !unlockedEl) return;

  const env = readLocalVaultEnv();
  const unlocked = Boolean(mvKey && Array.isArray(mvEntries));
  const loggedIn = mvLoggedIn();
  const state = unlocked ? 'unlocked' : env ? 'locked' : 'setup';

  setupEl.hidden = state !== 'setup';
  lockEl.hidden = state !== 'locked';
  unlockedEl.hidden = state !== 'unlocked';
  $('#m-v-hero').classList.toggle('is-unlocked', unlocked);
  const bioHeroBtn = $('#m-v-btn-bio');
  if (bioHeroBtn) bioHeroBtn.hidden = !unlocked;
  $('#m-v-btn-lock').hidden = !unlocked;
  $('#m-v-btn-new').hidden = !unlocked;
  $('#m-v-hero-icon').innerHTML = unlocked ? MV_ICONS.unlock : MV_ICONS.lock;

  const count = unlocked ? mvEntries.length : env ? Number(env.entryCount) || 0 : 0;
  const chips = [];
  if (state === 'setup') chips.push('<span class="mv-chip is-warn"><i></i>本机还没有密码本</span>');
  else chips.push(unlocked ? '<span class="mv-chip is-ok"><i></i>已解锁</span>' : '<span class="mv-chip is-warn"><i></i>已锁定</span>');
  if (env) chips.push(`<span class="mv-chip"><i></i>${count} 个账号</span>`);
  chips.push(loggedIn ? '<span class="mv-chip is-ok"><i></i>云同步已登录</span>' : '<span class="mv-chip is-warn"><i></i>云同步未登录</span>');
  $('#m-v-status').innerHTML = chips.join('');

  const alertEl = $('#m-v-alert');
  if (alertEl) {
    alertEl.hidden = !(mvConflict && loggedIn && env);
    const alertBtn = $('#m-v-alert-btn');
    alertBtn.disabled = mvBusy === 'pull';
    alertBtn.textContent = mvBusy === 'pull' ? '正在拉取…' : '以云端为准';
  }

  if (state === 'setup') {
    const pullBtn = $('#m-v-pull-init');
    $('#m-v-cloud-tip').textContent = loggedIn
      ? `已登录 ${cloud.session.user.email || '云同步账号'}。拉取后用电脑端的主密码解锁，之后两边自动同步。`
      : '先在「云同步」登录和电脑端同一个账号，再回来拉取，用电脑端的主密码解锁。';
    pullBtn.hidden = !loggedIn;
    pullBtn.disabled = mvBusy === 'pull';
    pullBtn.textContent = mvBusy === 'pull' ? '正在拉取…' : '从云端拉取密码本';
    $('#m-v-go-cloud').hidden = loggedIn;
    const createBtn = $('#m-v-setup-form button[type="submit"]');
    createBtn.disabled = mvBusy === 'setup';
    createBtn.textContent = mvBusy === 'setup' ? '正在创建…' : '创建并解锁';
    return;
  }

  if (state === 'locked') {
    const upd = mvFmtTime(env.updatedAt);
    $('#m-v-lock-meta').textContent = `本机 ${count} 个加密账号${upd ? ` · 更新于 ${upd}` : ''}`;
    const unlockBtn = $('#m-v-unlock-btn');
    unlockBtn.disabled = mvBusy === 'unlock';
    unlockBtn.textContent = mvBusy === 'unlock' ? '正在解密…' : '解锁查看';
    const pullBtn = $('#m-v-pull-lock');
    pullBtn.hidden = !loggedIn;
    pullBtn.disabled = mvBusy === 'pull';
    pullBtn.textContent = mvBusy === 'pull' ? '正在拉取…' : '从云端拉取最新版本';
    $('#m-v-lock-tip').textContent = loggedIn
      ? '主密码只在本机用来解密，不保存、不上传；支持主密码、刷脸或指纹解锁'
      : '登录「云同步」后可与电脑端互通';
    renderMobileBioUi();
    return;
  }

  renderMobileBioUi();
  renderMobileVaultList();
}

function mvItemHtml(item) {
  const id = esc(item.id);
  const cat = mvCatOf(item);
  const host = mvHostOf(item.url);
  const openUrl = mvNormUrl(item.url);
  const upd = mvFmtTime(item.updatedAt);
  const rev = mvRevealed.has(item.id);
  const empty = '<span class="mv-field-val is-empty">未填写</span>';
  const userVal = item.username ? `<span class="mv-field-val">${esc(item.username)}</span>` : empty;
  let pwdVal = empty;
  if (item.password) {
    pwdVal = rev
      ? `<span class="mv-field-val">${esc(item.password)}</span>`
      : '<span class="mv-field-val is-masked">••••••••</span>';
  }
  return `<article class="mv-item" data-tone="${M_VAULT_TONES[cat]}">
    <div class="mv-item-head">
      <span class="mv-avatar" aria-hidden="true">${esc(mvInitial(item.title))}</span>
      <div class="mv-item-title">
        <strong>${esc(item.title || '未命名账号')}</strong>
        <span>${esc(host || (upd ? `更新于 ${upd}` : cat))}</span>
      </div>
      <button class="mv-star${item.favorite ? ' is-on' : ''}" type="button" data-mv-fav="${id}" aria-label="${item.favorite ? '取消星标' : '设为星标'}">${MV_ICONS.star}</button>
    </div>
    <div class="mv-fields">
      <div class="mv-field">
        <span class="mv-field-lbl">账号</span>
        ${userVal}
        ${item.username ? `<button class="mv-icon-btn" type="button" data-mv-copy-user="${id}" aria-label="复制账号">${MV_ICONS.copy}</button>` : ''}
      </div>
      <div class="mv-field">
        <span class="mv-field-lbl">密码</span>
        ${pwdVal}
        ${item.password ? `<button class="mv-icon-btn" type="button" data-mv-eye="${id}" aria-label="${rev ? '隐藏密码' : '显示密码'}">${rev ? MV_ICONS.eyeOff : MV_ICONS.eye}</button>
        <button class="mv-icon-btn" type="button" data-mv-copy-pwd="${id}" aria-label="复制密码">${MV_ICONS.copy}</button>` : ''}
      </div>
    </div>
    ${item.note ? `<p class="mv-note">${esc(item.note)}</p>` : ''}
    <div class="mv-item-foot">
      <span class="mv-tag">${esc(cat)}</span>
      ${openUrl ? `<button class="mv-link" type="button" data-open-url="${esc(openUrl)}">${MV_ICONS.link}<span>打开网址</span></button>` : ''}
      <span class="mv-spacer"></span>
      <button class="mv-text-btn" type="button" data-mv-edit="${id}">编辑</button>
      <button class="mv-text-btn mv-text-btn--danger" type="button" data-mv-del="${id}">删除</button>
    </div>
  </article>`;
}

function renderMobileVaultList() {
  const listEl = $('#m-v-list');
  const catsEl = $('#m-v-cats');
  const searchEl = $('#m-v-search');
  const countEl = $('#m-v-count');
  if (!listEl || !Array.isArray(mvEntries)) return;

  const total = mvEntries.length;
  const counts = {};
  let favCount = 0;
  mvEntries.forEach((item) => {
    const cat = mvCatOf(item);
    counts[cat] = (counts[cat] || 0) + 1;
    if (item.favorite) favCount += 1;
  });
  if ((mvFilterCat === 'FAV' && !favCount) || (mvFilterCat !== 'ALL' && mvFilterCat !== 'FAV' && !counts[mvFilterCat])) {
    mvFilterCat = 'ALL';
  }
  const chips = [['ALL', '全部', total]];
  if (favCount) chips.push(['FAV', '★ 星标', favCount]);
  M_VAULT_CATS.forEach((cat) => {
    if (counts[cat]) chips.push([cat, cat, counts[cat]]);
  });
  catsEl.hidden = total === 0;
  catsEl.innerHTML = chips
    .map(([key, label, n]) => `<button class="mv-cat${mvFilterCat === key ? ' is-on' : ''}" type="button" data-mv-cat="${esc(key)}">${esc(label)}<em>${n}</em></button>`)
    .join('');
  searchEl.closest('.mv-search').hidden = total === 0;
  countEl.textContent = total ? `共 ${total} 个账号 · 切到后台 15 秒或 5 分钟不操作自动上锁` : '';

  if (!total) {
    listEl.innerHTML = `<div class="mv-empty">
      <span class="mv-empty-icon">${MV_ICONS.key}</span>
      <strong>还没有保存账号</strong>
      <p>点「新增」把常用账号加密存进来；电脑端加的账号同步后也会出现在这里。</p>
      <button class="m-btn m-btn--primary" type="button" data-mv-new>新增第一个账号</button>
    </div>`;
    return;
  }

  const q = searchEl.value.trim().toLowerCase();
  const list = mvEntries
    .filter((item) => {
      if (mvFilterCat === 'FAV' && !item.favorite) return false;
      if (mvFilterCat !== 'ALL' && mvFilterCat !== 'FAV' && mvCatOf(item) !== mvFilterCat) return false;
      if (!q) return true;
      return `${item.title || ''} ${item.url || ''} ${item.username || ''} ${item.note || ''} ${item.category || ''}`.toLowerCase().includes(q);
    })
    .sort((a, b) =>
      Boolean(a.favorite) !== Boolean(b.favorite)
        ? (a.favorite ? -1 : 1)
        : String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))
    );

  if (!list.length) {
    listEl.innerHTML = `<div class="mv-empty">
      <span class="mv-empty-icon">${MV_ICONS.search}</span>
      <strong>没有找到匹配的账号</strong>
      <p>换个关键词，或切回「全部」看看。</p>
    </div>`;
    return;
  }
  listEl.innerHTML = list.map(mvItemHtml).join('');
}

function openMobileVaultEditor(item = null) {
  if (!mvKey || !Array.isArray(mvEntries)) {
    toast('密码本已上锁，请先解锁');
    return;
  }
  mvEditingId = item ? item.id : null;
  let cat = '工作系统';
  if (item) cat = mvCatOf(item);
  else if (M_VAULT_CATS.includes(mvFilterCat)) cat = mvFilterCat;
  $('#m-ve-head').textContent = item ? '编辑账号' : '新增账号';
  $('#m-ve-title').value = item ? item.title || '' : '';
  $$('input[name="m-ve-cat"]').forEach((radio) => {
    radio.checked = radio.value === cat;
  });
  $('#m-ve-url').value = item ? item.url || '' : '';
  $('#m-ve-user').value = item ? item.username || '' : '';
  $('#m-ve-pwd').value = item ? item.password || '' : '';
  mvSetPeek($('#m-ve-pwd'), false);
  renderMvStrength('#m-ve-strength', $('#m-ve-pwd').value);
  $('#m-ve-note').value = item ? item.note || '' : '';
  $('#m-ve-fav').checked = item ? Boolean(item.favorite) : mvFilterCat === 'FAV';
  $('#m-vault-modal').hidden = false;
}

function closeMobileVaultEditor() {
  const modal = $('#m-vault-modal');
  if (modal) modal.hidden = true;
  mvEditingId = null;
  const form = $('#m-ve-form');
  if (form) form.reset();
  mvSetPeek($('#m-ve-pwd'), false);
  renderMvStrength('#m-ve-strength', '');
}

// 先加密写盘，成功后才更新内存里的明文列表
async function persistMobileVault(nextEntries) {
  const key = mvKey;
  if (!key) throw new Error('密码本已上锁');
  const env = await encryptVaultWithKey(key, mvSaltB64, mvIter, nextEntries);
  writeLocalVaultEnv(env);
  if (mvKey === key) {
    mvEntries = nextEntries;
    scheduleMobileVaultLock();
  }
  renderMobileVault();
  scheduleMobileVaultSync();
}

function initMobileVault() {
  $$('[data-mv-peek]').forEach((btn) => {
    btn.innerHTML = MV_ICONS.eye;
  });
  document.addEventListener('click', (e) => {
    const peek = e.target.closest('[data-mv-peek]');
    if (!peek) return;
    const input = document.getElementById(peek.dataset.mvPeek);
    if (input) mvSetPeek(input, input.type === 'password');
  });

  const touch = () => {
    if (mvKey) scheduleMobileVaultLock();
  };
  [$('.m-view[data-tab="vault"]'), $('#m-vault-modal')].forEach((node) => {
    if (!node) return;
    node.addEventListener('pointerdown', touch, { passive: true });
    node.addEventListener('input', touch);
  });

  const setupPwd = $('#m-v-setup-pwd');
  setupPwd.addEventListener('input', () => {
    setMvError('#m-v-setup-err', '');
    renderMvStrength('#m-v-setup-strength', setupPwd.value);
  });
  $('#m-v-setup-pwd2').addEventListener('input', () => setMvError('#m-v-setup-err', ''));
  const unlockPwdInput = $('#m-v-unlock-pwd');
  unlockPwdInput.addEventListener('input', () => setMvError('#m-v-unlock-err', ''));
  const vePwd = $('#m-ve-pwd');
  vePwd.addEventListener('input', () => renderMvStrength('#m-ve-strength', vePwd.value));

  const setupForm = $('#m-v-setup-form');
  setupForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (mvBusy) return;
    setMvError('#m-v-setup-err', '');
    const p1 = setupPwd.value;
    const p2 = $('#m-v-setup-pwd2').value;
    if (p1.length < 6) {
      setMvError('#m-v-setup-err', '主密码至少需要 6 位');
      return toast('主密码至少 6 位');
    }
    if (p1 !== p2) {
      setMvError('#m-v-setup-err', '两次输入的主密码不一致');
      return toast('两次输入的主密码不一致');
    }
    if (!window.crypto || !window.crypto.subtle) {
      const msg = `当前运行环境不支持加密模块（${location.protocol}），请使用正式安装包运行`;
      setMvError('#m-v-setup-err', msg);
      return toast(msg);
    }
    setupPwd.blur();
    $('#m-v-setup-pwd2').blur();
    mvBusy = 'setup';
    renderMobileVault();
    try {
      if (mvLoggedIn()) {
        let remote = null;
        try {
          remote = await mvFetchRemoteVaultEnv(await ensureToken());
        } catch (_) {
          // 网络不通也允许先建；之后同步时按主密码是否一致处理，不会互相覆盖账号
        }
        if (remote) {
          const msg = '云端已经有密码本了：请点上方「从云端拉取密码本」，再用电脑端的主密码解锁';
          setMvError('#m-v-setup-err', msg);
          toast(msg);
          return;
        }
      }
      if (readLocalVaultEnv()) {
        toast('本机已经有密码本了，请直接解锁');
        return;
      }
      const saltBytes = window.crypto.getRandomValues(new Uint8Array(16));
      const saltB64 = bufToB64(saltBytes);
      const bundle = await deriveVaultKeyBundle(p1, saltBytes, M_VAULT_ITER);
      writeLocalVaultEnv(await encryptVaultWithKey(bundle.key, saltB64, M_VAULT_ITER, []));
      mvKey = bundle.key;
      mvKeyRawB64 = bundle.rawB64;
      mvSaltB64 = saltB64;
      mvIter = M_VAULT_ITER;
      mvEntries = [];
      mvConflict = false;
      setupForm.reset();
      mvSetPeek(setupPwd, false);
      renderMvStrength('#m-v-setup-strength', '');
      scheduleMobileVaultLock();
      scheduleMobileVaultSync();
      toast('密码本已创建并解锁');
    } catch (err) {
      const msg = `创建失败：${(err && err.message) || err}`;
      setMvError('#m-v-setup-err', msg);
      toast(msg);
    } finally {
      mvBusy = '';
      renderMobileVault();
    }
  });

  async function submitMobileVaultUnlock() {
    if (mvBusy) return;
    setMvError('#m-v-unlock-err', '');
    const input = $('#m-v-unlock-pwd');
    const pwd = input ? input.value : '';
    const env = readLocalVaultEnv();
    if (!env) {
      const msg = '本机还没有拉取到密码本密文，请先点「从云端拉取最新版本」';
      setMvError('#m-v-unlock-err', msg);
      return toast(msg);
    }
    if (!pwd) {
      const msg = '请先输入主密码';
      setMvError('#m-v-unlock-err', msg);
      return toast(msg);
    }
    if (!window.crypto || !window.crypto.subtle) {
      const msg = `当前运行环境不支持 Web Crypto 解密（${location.protocol}），请使用正式安装包运行`;
      setMvError('#m-v-unlock-err', msg);
      return toast(msg);
    }
    if (input) input.blur();
    mvBusy = 'unlock';
    renderMobileVault();
    try {
      const iter = Number(env.iter) || M_VAULT_ITER;
      const bundle = await deriveVaultKeyBundle(pwd, b64ToBuf(env.salt), iter);
      const plain = await decryptVaultWithKey(bundle.key, env);
      mvKey = bundle.key;
      mvKeyRawB64 = bundle.rawB64;
      mvSaltB64 = env.salt;
      mvIter = iter;
      mvEntries = Array.isArray(plain && plain.entries) ? plain.entries : [];
      mvFilterCat = 'ALL';
      mvRevealed.clear();
      if (input) {
        input.value = '';
        mvSetPeek(input, false);
      }
      setMvError('#m-v-unlock-err', '');
      scheduleMobileVaultLock();
      rebindMobileBioSecretIfNeeded().catch(() => {});
      const mainEl = $('.m-main');
      if (mainEl) mainEl.scrollTop = 0;
      toast('已解锁');
    } catch (err) {
      const isWrongPwd = Boolean(err && err.name === 'OperationError');
      let msg = '';
      if (isWrongPwd) {
        msg =
          pwd !== pwd.trim()
            ? '主密码不正确（检测到首尾带有空格，请去掉空格重试）'
            : '主密码不正确（请确认是电脑端「密码本」设置的主密码，注意区分大小写；不是云同步登录密码）';
      } else {
        msg = `解锁失败（${(err && err.name) || 'Error'}）：${(err && err.message) || err}`;
      }
      setMvError('#m-v-unlock-err', msg);
      toast(isWrongPwd ? '主密码不正确' : msg);
    } finally {
      mvBusy = '';
      renderMobileVault();
    }
  }

  $('#m-v-unlock-form').addEventListener('submit', (e) => {
    e.preventDefault();
    submitMobileVaultUnlock();
  });

  ['#m-v-pull-init', '#m-v-pull-lock', '#m-v-alert-btn'].forEach((sel) => {
    $(sel).addEventListener('click', () => pullMobileVault());
  });
  $('#m-v-go-cloud').addEventListener('click', () => switchTab('cloud'));
  $('#m-v-btn-lock').addEventListener('click', () => lockMobileVault('已上锁'));
  $('#m-v-btn-new').addEventListener('click', () => openMobileVaultEditor(null));
  $('#m-v-search').addEventListener('input', renderMobileVaultList);
  $('#m-v-cats').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-mv-cat]');
    if (!btn) return;
    mvFilterCat = btn.dataset.mvCat;
    renderMobileVaultList();
  });

  const modal = $('#m-vault-modal');
  modal.addEventListener('click', (e) => {
    if (e.target === modal) closeMobileVaultEditor();
  });
  $('#m-ve-close').addEventListener('click', closeMobileVaultEditor);
  $('#m-ve-gen').addEventListener('click', () => {
    vePwd.value = genMobilePassword(16);
    mvSetPeek(vePwd, true);
    renderMvStrength('#m-ve-strength', vePwd.value);
  });

  const form = $('#m-ve-form');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (!mvKey || !Array.isArray(mvEntries)) return toast('密码本已上锁，请先解锁');
    const title = $('#m-ve-title').value.trim().slice(0, 80);
    if (!title) return toast('请填写平台或名称');
    const picked = form.querySelector('input[name="m-ve-cat"]:checked');
    const now = new Date().toISOString();
    const old = mvEditingId ? mvEntries.find((x) => x.id === mvEditingId) : null;
    const entry = {
      id: old ? old.id : mvNewId(),
      title,
      category: picked && M_VAULT_CATS.includes(picked.value) ? picked.value : '其他',
      url: $('#m-ve-url').value.trim().slice(0, 300),
      username: $('#m-ve-user').value.trim().slice(0, 160),
      password: vePwd.value.slice(0, 500),
      note: $('#m-ve-note').value.trim().slice(0, 1000),
      favorite: $('#m-ve-fav').checked,
      createdAt: old ? old.createdAt || now : now,
      updatedAt: now,
    };
    const next = old ? mvEntries.map((x) => (x.id === old.id ? entry : x)) : [entry, ...mvEntries];
    try {
      await persistMobileVault(next);
      closeMobileVaultEditor();
      toast(old ? '已更新并加密保存' : '已加密保存');
    } catch (err) {
      toast(`保存失败：${err.message}`);
    }
  });

  $('#m-v-list').addEventListener('click', async (e) => {
    if (!mvKey || !Array.isArray(mvEntries)) return;
    const t = e.target;
    const find = (id) => mvEntries.find((x) => x.id === id);
    if (t.closest('[data-mv-new]')) {
      openMobileVaultEditor(null);
      return;
    }
    const eye = t.closest('[data-mv-eye]');
    if (eye) {
      const id = eye.dataset.mvEye;
      if (mvRevealed.has(id)) mvRevealed.delete(id);
      else mvRevealed.add(id);
      renderMobileVaultList();
      return;
    }
    const copyBtn = t.closest('[data-mv-copy-user], [data-mv-copy-pwd]');
    if (copyBtn) {
      const isPwd = copyBtn.hasAttribute('data-mv-copy-pwd');
      const item = find(isPwd ? copyBtn.dataset.mvCopyPwd : copyBtn.dataset.mvCopyUser);
      if (!item) return;
      if (!(await mvCopyText(isPwd ? item.password : item.username))) {
        toast(isPwd ? '复制失败：点眼睛图标显示后长按复制' : '复制失败：长按账号文字手动复制');
        return;
      }
      copyBtn.classList.add('is-done');
      copyBtn.innerHTML = MV_ICONS.check;
      setTimeout(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.classList.remove('is-done');
        copyBtn.innerHTML = MV_ICONS.copy;
      }, 1500);
      toast(isPwd ? '密码已复制' : '账号已复制');
      return;
    }
    const fav = t.closest('[data-mv-fav]');
    if (fav) {
      const item = find(fav.dataset.mvFav);
      if (!item) return;
      const now = new Date().toISOString();
      try {
        await persistMobileVault(mvEntries.map((x) => (x.id === item.id ? { ...x, favorite: !x.favorite, updatedAt: now } : x)));
        toast(item.favorite ? '已取消星标' : '已设为星标');
      } catch (err) {
        toast(`保存失败：${err.message}`);
      }
      return;
    }
    const ed = t.closest('[data-mv-edit]');
    if (ed) {
      const item = find(ed.dataset.mvEdit);
      if (item) openMobileVaultEditor(item);
      return;
    }
    const dl = t.closest('[data-mv-del]');
    if (dl) {
      const item = find(dl.dataset.mvDel);
      if (!item || !window.confirm(`确定删除「${item.title || '未命名账号'}」吗？删除后无法恢复。`)) return;
      mvRevealed.delete(item.id);
      try {
        await persistMobileVault(mvEntries.filter((x) => x.id !== item.id));
        toast('已删除');
      } catch (err) {
        toast(`删除失败：${err.message}`);
      }
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopMobileFaceFlows();
      // 手机端输入法切换、系统自动填充弹窗等会触发极短的 hidden，给 15 秒宽限期避免误锁
      if (mvKey && !mvBgLockTimer) {
        mvBgLockTimer = setTimeout(() => {
          mvBgLockTimer = null;
          if (document.hidden && mvKey) lockMobileVault();
        }, M_VAULT_BG_GRACE_MS);
      }
      return;
    }
    if (mvBgLockTimer) {
      clearTimeout(mvBgLockTimer);
      mvBgLockTimer = null;
    }
    scheduleMobileVaultSync(600);
  });

  initMobileBioEvents();
}

/* ---------------- 手机端密码本：人脸识别（2 槽位）+ 指纹识别 ---------------- */

let mvBio = readJson(M_VAULT_BIO_KEY, {
  fingerprintEnabled: false,
  strictness: 'strict',
  faces: [],
  boundSalt: '',
  webFallbackSecret: '',
});
if (!Array.isArray(mvBio.faces)) mvBio.faces = [];
if (mvBio.strictness !== 'standard') mvBio.strictness = 'strict';

let mvBioCaps = {
  biometricAvailable: false,
  biometricStatus: 'unknown',
  hasProtectedSecret: false,
  cameraGranted: false,
};
let mvFaceModelsReady = false;
let mvUnlockMode = localStorage.getItem(M_VAULT_UNLOCK_MODE_KEY) || 'password';
if (!['password', 'face', 'fingerprint'].includes(mvUnlockMode)) mvUnlockMode = 'password';
let mvFaceRunId = 0;
let mvBioBusy = false;

function getNativeBiometric() {
  const cap = window.Capacitor;
  if (!cap || !cap.Plugins) return null;
  return cap.Plugins.VaultBiometric || null;
}

function saveMvBioMeta() {
  writeJson(M_VAULT_BIO_KEY, mvBio);
}

async function saveMobileBioProtectedSecret() {
  if (!mvKeyRawB64 || !mvSaltB64) throw new Error('密码本尚未解锁');
  const secret = JSON.stringify({ k: mvKeyRawB64, s: mvSaltB64, i: mvIter || M_VAULT_ITER });
  const bio = getNativeBiometric();
  if (bio && typeof bio.saveProtectedSecret === 'function') {
    await bio.saveProtectedSecret({ secret });
    mvBio.webFallbackSecret = '';
    mvBioCaps.hasProtectedSecret = true;
  } else {
    // 非原生浏览器预览模式兜底（原生 Android 安装包一律走硬件 Keystore）
    mvBio.webFallbackSecret = secret;
    mvBioCaps.hasProtectedSecret = true;
  }
  mvBio.boundSalt = mvSaltB64;
  saveMvBioMeta();
}

async function clearMobileBioProtectedSecretIfEmpty() {
  if (mvBio.fingerprintEnabled || mvBio.faces.length > 0) return;
  const bio = getNativeBiometric();
  if (bio && typeof bio.clearProtectedSecret === 'function') {
    await bio.clearProtectedSecret().catch(() => {});
  }
  mvBio.boundSalt = '';
  mvBio.webFallbackSecret = '';
  mvBioCaps.hasProtectedSecret = false;
  saveMvBioMeta();
}

async function rebindMobileBioSecretIfNeeded() {
  const env = readLocalVaultEnv();
  if (!env) return;
  if (!mvBio.fingerprintEnabled && mvBio.faces.length === 0) return;
  if (mvBio.boundSalt === env.salt && mvBioCaps.hasProtectedSecret) return;
  await saveMobileBioProtectedSecret();
  renderMobileBioUi();
}

async function unlockMobileWithProtectedSecretJson(secretJson, viaLabel) {
  const env = readLocalVaultEnv();
  if (!env) throw new Error('本机还没有密码本密文');
  let parsed = null;
  try {
    parsed = JSON.parse(String(secretJson || ''));
  } catch (_) {}
  if (!parsed || !parsed.k || parsed.s !== env.salt) {
    throw new Error('密码本主密码已变更，请先输入一次新主密码解锁以自动同步快捷授权');
  }
  const key = await importRawVaultKey(b64ToBuf(parsed.k));
  const plain = await decryptVaultWithKey(key, env);
  mvKey = key;
  mvKeyRawB64 = String(parsed.k);
  mvSaltB64 = env.salt;
  mvIter = Number(parsed.i || env.iter) || M_VAULT_ITER;
  mvEntries = Array.isArray(plain && plain.entries) ? plain.entries : [];
  mvFilterCat = 'ALL';
  mvRevealed.clear();
  setMvError('#m-v-unlock-err', '');
  scheduleMobileVaultLock();
  const mainEl = $('.m-main');
  if (mainEl) mainEl.scrollTop = 0;
  renderMobileVault();
  toast(`${viaLabel}解锁成功`);
}

function stopMobileFaceFlows() {
  mvFaceRunId += 1;
  mvBioBusy = false;
  if (window.MobileFaceAuth) {
    window.MobileFaceAuth.stopCamera($('#m-v-face-video'));
    window.MobileFaceAuth.stopCamera($('#m-vb-enroll-video'));
  }
  const ph = $('#m-v-face-placeholder');
  if (ph) ph.hidden = false;
  const ring = $('#m-v-face-ring');
  if (ring) ring.classList.remove('is-scanning', 'is-ok', 'is-err');
  const stage = $('#m-vb-enroll-stage');
  if (stage) stage.hidden = true;
  const slotsBox = $('#m-vb-slots');
  if (slotsBox) slotsBox.hidden = false;
}

function setMvBioText(sel, text, tone = '') {
  const node = $(sel);
  if (!node) return;
  node.textContent = String(text || '');
  node.classList.toggle('is-ok', tone === 'ok');
  node.classList.toggle('is-err', tone === 'err');
}

function updateMvFaceDlProgress(barSel, txtSel, p) {
  const pct = Math.max(0, Math.min(100, Number(p && p.percent) || 0));
  const bar = $(barSel);
  const txt = $(txtSel);
  if (bar) bar.style.width = `${pct}%`;
  if (txt) {
    const file = p && p.currentFile ? `（${p.currentFile}）` : '';
    txt.textContent = pct >= 100 ? '离线模型已缓存，正在加载…' : `首次下载离线人脸模型 ${pct}% ${file}`;
  }
}

async function refreshMobileBioCaps() {
  const bio = getNativeBiometric();
  if (bio && typeof bio.getCapabilities === 'function') {
    try {
      const caps = await bio.getCapabilities();
      if (caps) mvBioCaps = { ...mvBioCaps, ...caps };
    } catch (_) {}
  } else {
    mvBioCaps = {
      biometricAvailable: false,
      biometricStatus: 'web_unsupported',
      hasProtectedSecret: Boolean(mvBio.webFallbackSecret),
      cameraGranted: false,
    };
  }
  if (window.MobileFaceAuth && typeof window.MobileFaceAuth.getModelsStatus === 'function') {
    try {
      const ms = await window.MobileFaceAuth.getModelsStatus();
      mvFaceModelsReady = Boolean(ms && ms.ready);
    } catch (_) {}
  }
  renderMobileBioUi();
}

function isMobileBioSaltReady() {
  const env = readLocalVaultEnv();
  return Boolean(env && mvBio.boundSalt && mvBio.boundSalt === env.salt && mvBioCaps.hasProtectedSecret);
}

function renderMobileBioUi() {
  const modes = $('#m-v-unlock-modes');
  if (modes) {
    modes.querySelectorAll('[data-mv-mode]').forEach((btn) => {
      btn.classList.toggle('is-on', btn.dataset.mvMode === mvUnlockMode);
    });
  }
  const pPwd = $('#m-v-panel-pwd');
  const pFace = $('#m-v-panel-face');
  const pFp = $('#m-v-panel-fp');
  if (pPwd) pPwd.hidden = mvUnlockMode !== 'password';
  if (pFace) pFace.hidden = mvUnlockMode !== 'face';
  if (pFp) pFp.hidden = mvUnlockMode !== 'fingerprint';

  // 指纹解锁面板文案
  const fpGo = $('#m-v-fp-go');
  if (fpGo) {
    if (!getNativeBiometric()) {
      setMvBioText('#m-v-fp-status', '指纹识别仅在手机安装包（APK）中可用，请使用主密码或人脸识别');
      fpGo.disabled = true;
    } else if (!mvBio.fingerprintEnabled) {
      setMvBioText('#m-v-fp-status', '尚未开启指纹解锁：先用主密码解锁，点右上角「刷脸/指纹」开启');
      fpGo.disabled = true;
    } else if (!isMobileBioSaltReady()) {
      setMvBioText('#m-v-fp-status', '密码本主密码已更新，请先用新主密码解锁一次以自动同步指纹授权', 'err');
      fpGo.disabled = true;
    } else {
      setMvBioText('#m-v-fp-status', '点击下方按钮验证手机指纹，秒开密码本');
      fpGo.disabled = false;
    }
  }

  // 管理弹层状态
  const fpToggle = $('#m-vb-fp-toggle');
  const fpTip = $('#m-vb-fp-tip');
  if (fpToggle) {
    fpToggle.checked = Boolean(mvBio.fingerprintEnabled);
    fpToggle.disabled = !mvBioCaps.biometricAvailable && !mvBio.fingerprintEnabled;
  }
  if (fpTip) {
    if (!getNativeBiometric()) {
      fpTip.textContent = '仅在 Android 安装包中支持系统指纹';
    } else if (mvBioCaps.biometricAvailable) {
      fpTip.textContent = mvBio.fingerprintEnabled ? '已启用 · 锁定页可直接按指纹秒开' : '开启后可在锁定页直接用手机指纹解锁';
    } else if (mvBioCaps.biometricStatus === 'none_enrolled') {
      fpTip.textContent = '请先在手机「设置 → 指纹与密码」录入系统指纹';
    } else {
      fpTip.textContent = '当前设备不支持系统指纹识别';
    }
  }

  const modelTip = $('#m-vb-model-tip');
  if (modelTip) {
    modelTip.textContent = mvFaceModelsReady ? '高精度模型已缓存' : '首次录入自动下载约 4.5MB';
  }
  const strictSel = $('#m-vb-strictness');
  if (strictSel) strictSel.value = mvBio.strictness === 'standard' ? 'standard' : 'strict';

  const slotMap = new Map((mvBio.faces || []).map((s) => [s.id, s]));
  ['slot1', 'slot2'].forEach((id) => {
    const slot = slotMap.get(id);
    const nameEl = $(`#m-vb-name-${id}`);
    const stEl = $(`#m-vb-state-${id}`);
    const enBtn = $(`#m-vb-enroll-${id}`);
    const delBtn = $(`#m-vb-del-${id}`);
    if (nameEl && document.activeElement !== nameEl && slot && slot.name) {
      nameEl.value = slot.name;
    }
    if (stEl) {
      if (slot) {
        const t = mvFmtTime(slot.enrolledAt);
        stEl.textContent = t ? `已录入 · ${t}` : '已录入';
        stEl.classList.add('is-ok');
      } else {
        stEl.textContent = '未录入';
        stEl.classList.remove('is-ok');
      }
    }
    if (enBtn) enBtn.textContent = slot ? '重新录入' : `录入${id === 'slot1' ? '人脸 1' : '人脸 2'}`;
    if (delBtn) delBtn.hidden = !slot;
  });
}

async function startMobileFaceUnlock() {
  stopMobileFaceFlows();
  const env = readLocalVaultEnv();
  if (!env || mvKey || activeTab !== 'vault' || mvUnlockMode !== 'face') return;

  const retryBtn = $('#m-v-face-retry');
  if (retryBtn) retryBtn.hidden = true;

  if (!mvBio.faces.length) {
    setMvBioText('#m-v-face-status', '尚未录入人脸：请先用主密码解锁，点右上角「刷脸/指纹」录入（支持 2 张人脸）');
    return;
  }
  if (!isMobileBioSaltReady()) {
    setMvBioText('#m-v-face-status', '主密码已变更，请先用新主密码解锁一次以自动同步刷脸授权', 'err');
    return;
  }
  if (!window.MobileFaceAuth) {
    setMvBioText('#m-v-face-status', '人脸识别模块未加载，请改用主密码解锁', 'err');
    return;
  }

  const runId = ++mvFaceRunId;
  mvBioBusy = true;
  const videoEl = $('#m-v-face-video');
  const phEl = $('#m-v-face-placeholder');
  const ringEl = $('#m-v-face-ring');
  const dlBox = $('#m-v-face-dl');

  try {
    if (!mvFaceModelsReady && dlBox) dlBox.hidden = false;
    setMvBioText('#m-v-face-status', mvFaceModelsReady ? '正在打开前置摄像头…' : '首次使用正在下载并缓存离线人脸模型…');
    if (ringEl) ringEl.classList.add('is-scanning');

    await window.MobileFaceAuth.ensureLoaded((p) => {
      if (runId !== mvFaceRunId) return;
      updateMvFaceDlProgress('#m-v-face-dl-bar', '#m-v-face-dl-txt', p);
    });
    mvFaceModelsReady = true;
    if (dlBox) dlBox.hidden = true;
    if (runId !== mvFaceRunId) return;

    await window.MobileFaceAuth.startCamera(videoEl);
    if (runId !== mvFaceRunId) {
      window.MobileFaceAuth.stopCamera(videoEl);
      return;
    }
    if (phEl) phEl.hidden = true;
    setMvBioText('#m-v-face-status', '请正对前置摄像头，正在快速识别…');

    const started = Date.now();
    const timeoutMs = 20000;
    let streakSlotId = '';
    let streakCount = 0;

    while (runId === mvFaceRunId && Date.now() - started < timeoutMs) {
      const det = await window.MobileFaceAuth.detectDescriptor(videoEl, { scoreThreshold: 0.48 });
      if (runId !== mvFaceRunId) return;
      if (!det.ok) {
        streakSlotId = '';
        streakCount = 0;
        const tip =
          det.reason === 'black-frame'
            ? '前置摄像头画面全黑，请检查相机是否被遮挡或被其他应用占用'
            : det.reason === 'too-small'
            ? '人脸距离偏远，请靠近前置摄像头'
            : det.reason === 'invalid'
            ? '正在切换本地推理引擎，请稍候…'
            : '未检测到清晰正脸，请正对镜头并保持光线充足';
        setMvBioText('#m-v-face-status', tip, det.reason === 'black-frame' ? 'err' : '');
        await new Promise((r) => setTimeout(r, 240));
        continue;
      }
      const m = window.MobileFaceAuth.matchSlots(det.descriptor, mvBio.faces, mvBio.strictness);
      if (m.matched && m.slot) {
        if (m.slot.id === streakSlotId) streakCount += 1;
        else {
          streakSlotId = m.slot.id;
          streakCount = 1;
        }
        if (streakCount >= 2) {
          if (ringEl) {
            ringEl.classList.remove('is-scanning', 'is-err');
            ringEl.classList.add('is-ok');
          }
          setMvBioText('#m-v-face-status', `识别成功 · ${m.slot.name}（${m.similarityPct}%）`, 'ok');
          window.MobileFaceAuth.stopCamera(videoEl);

          const bio = getNativeBiometric();
          let secretJson = '';
          if (bio && typeof bio.getFaceProtectedSecret === 'function') {
            const res = await bio.getFaceProtectedSecret();
            if (!res || !res.ok || !res.secret) throw new Error((res && res.error) || '读取授权密钥失败');
            secretJson = res.secret;
          } else {
            secretJson = mvBio.webFallbackSecret;
          }
          await new Promise((r) => setTimeout(r, 220));
          if (runId !== mvFaceRunId) return;
          mvBioBusy = false;
          await unlockMobileWithProtectedSecretJson(secretJson, `刷脸（${m.slot.name}）`);
          return;
        }
        setMvBioText('#m-v-face-status', `正在确认身份（${m.slot.name}）…`);
        await new Promise((r) => setTimeout(r, 150));
      } else {
        streakSlotId = '';
        streakCount = 0;
        setMvBioText(
          '#m-v-face-status',
          `人脸不匹配（相似度 ${m.similarityPct || 0}%，需 ≥ ${m.requiredPct || 95}%）`,
          'err'
        );
        await new Promise((r) => setTimeout(r, 320));
      }
    }

    if (runId !== mvFaceRunId) return;
    window.MobileFaceAuth.stopCamera(videoEl);
    if (phEl) phEl.hidden = false;
    if (ringEl) {
      ringEl.classList.remove('is-scanning');
      ringEl.classList.add('is-err');
    }
    setMvBioText('#m-v-face-status', '识别超时，点下方重试或切回主密码解锁', 'err');
    if (retryBtn) retryBtn.hidden = false;
  } catch (err) {
    if (runId !== mvFaceRunId) return;
    window.MobileFaceAuth.stopCamera(videoEl);
    if (dlBox) dlBox.hidden = true;
    if (phEl) phEl.hidden = false;
    if (ringEl) {
      ringEl.classList.remove('is-scanning');
      ringEl.classList.add('is-err');
    }
    setMvBioText('#m-v-face-status', (err && err.message) || '人脸识别失败', 'err');
    if (retryBtn) retryBtn.hidden = false;
  } finally {
    if (runId === mvFaceRunId) mvBioBusy = false;
  }
}

async function triggerMobileFingerprintUnlock() {
  if (mvBioBusy || mvKey) return;
  const bio = getNativeBiometric();
  if (!bio || typeof bio.authenticateFingerprint !== 'function') {
    toast('请在手机安装包（APK）中使用指纹解锁');
    return;
  }
  if (!mvBio.fingerprintEnabled || !isMobileBioSaltReady()) {
    renderMobileBioUi();
    return;
  }
  mvBioBusy = true;
  setMvBioText('#m-v-fp-status', '请按压指纹传感器…');
  try {
    const res = await bio.authenticateFingerprint({
      title: '指纹解锁密码本',
      subtitle: '验证指纹以解密查看账号密码',
      negativeText: '改用主密码',
      verifyOnly: false,
    });
    if (res && res.ok && res.secret) {
      await unlockMobileWithProtectedSecretJson(res.secret, '指纹');
      return;
    }
    if (res && res.canceled) {
      setMvBioText('#m-v-fp-status', '已取消指纹验证，可再次点击或切回主密码');
    } else {
      const msg = (res && res.error) || '指纹验证失败';
      setMvBioText('#m-v-fp-status', msg, 'err');
      toast(msg);
    }
  } catch (err) {
    const msg = (err && err.message) || '指纹验证出错';
    setMvBioText('#m-v-fp-status', msg, 'err');
    toast(msg);
  } finally {
    mvBioBusy = false;
  }
}

function setMobileUnlockMode(mode, autoTrigger = true) {
  const next = ['password', 'face', 'fingerprint'].includes(mode) ? mode : 'password';
  mvUnlockMode = next;
  try { localStorage.setItem(M_VAULT_UNLOCK_MODE_KEY, next); } catch (_) {}
  if (next !== 'face') stopMobileFaceFlows();
  renderMobileBioUi();
  if (!autoTrigger || mvKey || !readLocalVaultEnv() || activeTab !== 'vault') return;
  if (next === 'face') {
    startMobileFaceUnlock();
  } else if (next === 'fingerprint' && mvBio.fingerprintEnabled && isMobileBioSaltReady()) {
    triggerMobileFingerprintUnlock();
  }
}

async function onEnterMobileVaultTab() {
  await refreshMobileBioCaps();
  if (activeTab !== 'vault' || mvKey || !readLocalVaultEnv()) return;
  if (mvUnlockMode === 'face' && mvBio.faces.length > 0 && isMobileBioSaltReady()) {
    startMobileFaceUnlock();
  }
}

function openMobileBioModal() {
  if (!mvKey) return toast('请先解锁密码本');
  stopMobileFaceFlows();
  const modal = $('#m-vault-bio-modal');
  if (modal) modal.hidden = false;
  refreshMobileBioCaps();
}

function closeMobileBioModal() {
  stopMobileFaceFlows();
  const modal = $('#m-vault-bio-modal');
  if (modal) modal.hidden = true;
}

function renderMvEnrollDots(count) {
  const box = $('#m-vb-enroll-dots');
  if (!box) return;
  box.querySelectorAll('i').forEach((dot, idx) => dot.classList.toggle('is-done', idx < count));
}

async function startMobileFaceEnroll(slotId) {
  stopMobileFaceFlows();
  if (!mvKey || !mvKeyRawB64) return toast('请先解锁密码本后再录入人脸');
  if (!window.MobileFaceAuth) return toast('人脸识别模块未加载');

  const runId = ++mvFaceRunId;
  mvBioBusy = true;
  const nameInput = $(`#m-vb-name-${slotId}`);
  const slotName = (nameInput && nameInput.value.trim()) || (slotId === 'slot1' ? '本人' : '备用人脸');
  const dlBox = $('#m-vb-dl');
  const stage = $('#m-vb-enroll-stage');
  const videoEl = $('#m-vb-enroll-video');

  try {
    setMvError('#m-vb-enroll-err', '');
    if (!mvFaceModelsReady && dlBox) dlBox.hidden = false;
    const slotsBox = $('#m-vb-slots');
    if (slotsBox) slotsBox.hidden = true;
    if (stage) stage.hidden = false;
    renderMvEnrollDots(0);
    setMvBioText('#m-vb-enroll-status', mvFaceModelsReady ? '正在打开前置摄像头…' : '首次录入正在下载高精度离线模型…');

    await window.MobileFaceAuth.ensureLoaded((p) => {
      if (runId !== mvFaceRunId) return;
      updateMvFaceDlProgress('#m-vb-dl-bar', '#m-vb-dl-txt', p);
    });
    mvFaceModelsReady = true;
    if (dlBox) dlBox.hidden = true;
    if (runId !== mvFaceRunId) return;

    await window.MobileFaceAuth.startCamera(videoEl);
    if (runId !== mvFaceRunId) {
      window.MobileFaceAuth.stopCamera(videoEl);
      return;
    }
    setMvBioText('#m-vb-enroll-status', `正在录入「${slotName}」：请正对前置摄像头保持不动…`);

    const samples = [];
    const deadline = Date.now() + 30000;
    let lastReason = '';
    while (runId === mvFaceRunId && samples.length < 4 && Date.now() < deadline) {
      let det;
      try {
        det = await window.MobileFaceAuth.detectDescriptor(videoEl, { scoreThreshold: 0.46 });
      } catch (detErr) {
        throw new Error(`人脸特征提取出错：${(detErr && detErr.message) || detErr}`);
      }
      if (runId !== mvFaceRunId) return;
      if (!det.ok) {
        lastReason = det.reason || 'no-face';
        const dim = det.width ? `（${det.width}×${det.height}·${det.backend || ''}）` : '';
        const tip =
          det.reason === 'black-frame'
            ? `前置摄像头画面全黑${dim}，请确认未遮挡镜头`
            : det.reason === 'not-ready'
            ? '等待摄像头输出首帧画面…'
            : det.reason === 'too-small'
            ? '人脸偏小，请靠近手机前置摄像头'
            : det.reason === 'invalid'
            ? '正在切换本地推理引擎，请保持不动…'
            : `请正对前置摄像头并保持光线充足${dim}`;
        setMvBioText('#m-vb-enroll-status', tip, det.reason === 'black-frame' ? 'err' : '');
        await new Promise((r) => setTimeout(r, 260));
        continue;
      }
      if (samples.length > 0 && window.MobileFaceAuth.euclidean(samples[0], det.descriptor) > 0.36) {
        setMvBioText('#m-vb-enroll-status', '请保持同一人正对摄像头');
        await new Promise((r) => setTimeout(r, 260));
        continue;
      }
      samples.push(det.descriptor);
      renderMvEnrollDots(samples.length);
      setMvBioText('#m-vb-enroll-status', `已采集 ${samples.length} / 4 帧，请保持不动…`, 'ok');
      await new Promise((r) => setTimeout(r, 300));
    }

    if (runId !== mvFaceRunId) return;
    window.MobileFaceAuth.stopCamera(videoEl);
    if (samples.length < 4) {
      throw new Error(`录入超时（已采集 ${samples.length}/4 帧，状态：${lastReason || '未检出人脸'}），请在光线充足处正对前置镜头重试`);
    }

    const avg = window.MobileFaceAuth.averageDescriptors(samples);
    if (!avg) throw new Error('特征均值计算无效，请重试');
    await saveMobileBioProtectedSecret();
    const nextSlot = {
      id: slotId,
      name: slotName.slice(0, 20),
      descriptor: avg,
      metric: window.MobileFaceAuth.FACE_METRIC_V2,
      enrolledAt: new Date().toISOString(),
    };
    mvBio.faces = [...mvBio.faces.filter((s) => s.id !== slotId), nextSlot].sort((a, b) => a.id.localeCompare(b.id));
    saveMvBioMeta();
    stopMobileFaceFlows();
    renderMobileBioUi();
    toast(`已录入「${slotName}」，下次可直接刷脸解锁`);
  } catch (err) {
    if (runId !== mvFaceRunId) return;
    stopMobileFaceFlows();
    if (dlBox) dlBox.hidden = true;
    const msg = (err && err.message) || String(err || '人脸录入失败');
    setMvError('#m-vb-enroll-err', msg);
    toast(msg);
  } finally {
    if (runId === mvFaceRunId) mvBioBusy = false;
  }
}

function initMobileBioEvents() {
  const modeTabs = $('#m-v-unlock-modes');
  if (modeTabs) {
    modeTabs.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-mv-mode]');
      if (btn) setMobileUnlockMode(btn.dataset.mvMode, true);
    });
  }
  const faceRetry = $('#m-v-face-retry');
  if (faceRetry) faceRetry.addEventListener('click', () => startMobileFaceUnlock());
  const fpGo = $('#m-v-fp-go');
  if (fpGo) fpGo.addEventListener('click', () => triggerMobileFingerprintUnlock());

  const bioBtn = $('#m-v-btn-bio');
  if (bioBtn) bioBtn.addEventListener('click', () => openMobileBioModal());
  const bioClose = $('#m-vb-close');
  if (bioClose) bioClose.addEventListener('click', () => closeMobileBioModal());
  const bioModal = $('#m-vault-bio-modal');
  if (bioModal) {
    bioModal.addEventListener('click', (e) => {
      if (e.target === bioModal) closeMobileBioModal();
    });
  }
  const cancelEnroll = $('#m-vb-enroll-cancel');
  if (cancelEnroll) {
    cancelEnroll.addEventListener('click', () => {
      stopMobileFaceFlows();
      toast('已取消录入');
    });
  }

  const fpToggle = $('#m-vb-fp-toggle');
  if (fpToggle) {
    fpToggle.addEventListener('change', async () => {
      const wantOn = fpToggle.checked;
      if (!wantOn) {
        mvBio.fingerprintEnabled = false;
        saveMvBioMeta();
        await clearMobileBioProtectedSecretIfEmpty();
        renderMobileBioUi();
        toast('已关闭指纹解锁');
        return;
      }
      const bio = getNativeBiometric();
      if (!bio || typeof bio.authenticateFingerprint !== 'function') {
        fpToggle.checked = false;
        toast('仅在 Android 安装包中支持指纹解锁');
        return;
      }
      try {
        const res = await bio.authenticateFingerprint({
          title: '验证指纹',
          subtitle: '验证本机指纹以启用密码本快捷解锁',
          negativeText: '取消',
          verifyOnly: true,
        });
        if (!res || !res.ok) {
          fpToggle.checked = false;
          if (!res || !res.canceled) toast((res && res.error) || '指纹验证未通过');
          return;
        }
        await saveMobileBioProtectedSecret();
        mvBio.fingerprintEnabled = true;
        saveMvBioMeta();
        renderMobileBioUi();
        toast('指纹解锁已开启');
      } catch (err) {
        fpToggle.checked = false;
        toast((err && err.message) || '开启指纹解锁失败');
      }
    });
  }

  const strictSel = $('#m-vb-strictness');
  if (strictSel) {
    strictSel.addEventListener('change', () => {
      mvBio.strictness = strictSel.value === 'standard' ? 'standard' : 'strict';
      saveMvBioMeta();
      toast(mvBio.strictness === 'strict' ? '已设为严格识别（防他人误解锁）' : '已设为标准识别');
    });
  }

  const slotsBox = $('#m-vb-slots');
  if (slotsBox) {
    slotsBox.addEventListener('click', async (e) => {
      const en = e.target.closest('[data-mvb-enroll]');
      if (en) {
        startMobileFaceEnroll(en.dataset.mvbEnroll);
        return;
      }
      const del = e.target.closest('[data-mvb-del]');
      if (del) {
        const slotId = del.dataset.mvbDel;
        const slot = mvBio.faces.find((s) => s.id === slotId);
        const label = (slot && slot.name) || (slotId === 'slot1' ? '人脸 1' : '人脸 2');
        if (!window.confirm(`确定删除已录入的「${label}」吗？`)) return;
        mvBio.faces = mvBio.faces.filter((s) => s.id !== slotId);
        saveMvBioMeta();
        await clearMobileBioProtectedSecretIfEmpty();
        renderMobileBioUi();
        toast(`已删除「${label}」`);
      }
    });
  }

  refreshMobileBioCaps();
}

/* ---------------- 手机端自动检查更新与覆盖安装 ---------------- */

let updPrefs = readJson(STORAGE.update, {
  autoCheck: true,
  lastCheckAt: 0,
  dismissedVersion: '',
});
let updLatest = null;
let updBusy = '';
let updCurrentVer = APP_VERSION;
let updProgressHandle = null;

function parseSemver(ver) {
  const m = String(ver || '')
    .trim()
    .replace(/^v/i, '')
    .match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/);
  if (!m) return [0, 0, 0];
  return [Number(m[1]) || 0, Number(m[2]) || 0, Number(m[3]) || 0];
}

function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa[i] !== pb[i]) return pa[i] > pb[i] ? 1 : -1;
  }
  return 0;
}

function getNativeUpdater() {
  const cap = window.Capacitor;
  if (!cap || !cap.Plugins) return null;
  return cap.Plugins.AppUpdater || null;
}

function fmtBytesMB(bytes) {
  const n = Number(bytes) || 0;
  if (n <= 0) return '';
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function renderMobileUpdateUI() {
  const verEl = $('#m-app-ver');
  const statusEl = $('#m-upd-status');
  const autoEl = $('#m-upd-auto');
  const checkBtn = $('#m-btn-upd-check');
  const installBtn = $('#m-btn-upd-install');
  const banner = $('#m-update-banner');
  const bannerTitle = $('#m-upd-banner-title');
  const bannerDesc = $('#m-upd-banner-desc');
  const bannerGo = $('#m-upd-banner-go');
  if (!verEl || !statusEl) return;

  verEl.textContent = `v${updCurrentVer}`;
  if (autoEl) autoEl.checked = updPrefs.autoCheck !== false;
  if (checkBtn) {
    checkBtn.disabled = Boolean(updBusy);
    checkBtn.textContent = updBusy === 'check' ? '检查中…' : '检查更新';
  }

  const hasNew = Boolean(updLatest && compareSemver(updLatest.version, updCurrentVer) > 0);
  if (installBtn) {
    installBtn.hidden = !hasNew;
    installBtn.disabled = updBusy === 'download';
    installBtn.textContent = updBusy === 'download' ? '下载中…' : hasNew ? `更新到 v${updLatest.version}` : '立即更新';
  }

  if (hasNew) {
    const sizeTxt = fmtBytesMB(updLatest.apkSize);
    statusEl.textContent = `发现新版本 v${updLatest.version}${sizeTxt ? `（${sizeTxt}）` : ''} · 直接覆盖更新，保留 Supabase 配置与本地数据`;
  } else if (updLatest) {
    statusEl.textContent = `当前 v${updCurrentVer} 已是最新版本 · 后续新版本可直接覆盖更新，无需重填配置`;
  } else {
    statusEl.textContent = '点「检查更新」查看 GitHub 最新版本；正式签名支持直接覆盖安装，保留 Supabase 配置与本地数据。';
  }

  if (banner) {
    const showBanner = hasNew && updPrefs.dismissedVersion !== updLatest.version;
    banner.hidden = !showBanner;
    if (showBanner) {
      if (bannerTitle) bannerTitle.textContent = `发现新版本 v${updLatest.version}`;
      if (bannerDesc) {
        bannerDesc.textContent =
          updBusy === 'download' ? '正在下载安装包，完成后自动弹出覆盖安装…' : '直接覆盖安装，保留 Supabase 配置与本地数据';
      }
      if (bannerGo) {
        bannerGo.disabled = updBusy === 'download';
        bannerGo.textContent = updBusy === 'download' ? '下载中' : '更新';
      }
    }
  }
}

async function checkMobileUpdate(silent = false) {
  if (updBusy) return;
  updBusy = 'check';
  renderMobileUpdateUI();
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), 12000) : null;
  try {
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
      signal: controller ? controller.signal : undefined,
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const rel = await res.json();
    const version = String((rel && rel.tag_name) || '').replace(/^v/i, '').trim();
    const assets = Array.isArray(rel && rel.assets) ? rel.assets : [];
    const apk =
      assets.find((a) => a && /\.apk$/i.test(String(a.name || ''))) ||
      null;
    if (!version) throw new Error('未获取到有效版本号');
    updLatest = {
      version,
      apkUrl: apk ? String(apk.browser_download_url || '') : '',
      apkName: apk ? String(apk.name || `HiddenAssistant-${version}.apk`) : `HiddenAssistant-${version}.apk`,
      apkSize: apk ? Number(apk.size) || 0 : 0,
      htmlUrl: String((rel && rel.html_url) || `https://github.com/${GITHUB_REPO}/releases/latest`),
    };
    updPrefs.lastCheckAt = Date.now();
    writeJson(STORAGE.update, updPrefs);
    if (!silent) {
      if (compareSemver(version, updCurrentVer) > 0) {
        toast(`发现新版本 v${version}，可一键覆盖更新`);
      } else {
        toast(`当前 v${updCurrentVer} 已是最新版本`);
      }
    }
  } catch (err) {
    if (!silent) {
      const msg = err && err.name === 'AbortError' ? '检查更新超时，请确认网络可访问 GitHub' : `检查更新失败：${(err && err.message) || err}`;
      toast(msg);
    }
  } finally {
    if (timer) clearTimeout(timer);
    updBusy = '';
    renderMobileUpdateUI();
  }
}

async function startMobileUpdate() {
  if (!updLatest || updBusy === 'download') return;
  const targetUrl = updLatest.apkUrl || updLatest.htmlUrl;
  if (!targetUrl) return toast('未找到新版本安装包地址');

  const nativeUpdater = getNativeUpdater();
  if (!nativeUpdater || typeof nativeUpdater.downloadAndInstall !== 'function' || !updLatest.apkUrl) {
    window.open(targetUrl, '_blank', 'noopener');
    toast('已打开下载页，下载完成后点安装包即可直接覆盖更新');
    return;
  }

  const progBox = $('#m-upd-prog');
  const progBar = $('#m-upd-prog-bar');
  const progTxt = $('#m-upd-prog-txt');
  updBusy = 'download';
  if (progBox) progBox.hidden = false;
  if (progBar) progBar.style.width = '4%';
  if (progTxt) progTxt.textContent = '正在连接 GitHub 下载安装包…';
  renderMobileUpdateUI();

  try {
    if (updProgressHandle && typeof updProgressHandle.remove === 'function') {
      try {
        await updProgressHandle.remove();
      } catch (_) {}
      updProgressHandle = null;
    }
    if (typeof nativeUpdater.addListener === 'function') {
      updProgressHandle = await nativeUpdater.addListener('downloadProgress', (info) => {
        const pct = Math.max(0, Math.min(100, Number(info && info.percent) || 0));
        if (progBar) progBar.style.width = `${pct}%`;
        if (progTxt) {
          const dl = fmtBytesMB(info && info.downloaded);
          const tot = fmtBytesMB(info && info.total);
          progTxt.textContent = tot ? `正在下载 ${pct}%（${dl} / ${tot}）` : `正在下载 ${dl || `${pct}%`}…`;
        }
      });
    }
    const res = await nativeUpdater.downloadAndInstall({
      url: updLatest.apkUrl,
      fileName: `HiddenAssistant-${updLatest.version}.apk`,
    });
    if (res && res.needsPermission) {
      if (progTxt) progTxt.textContent = '安装包已就绪：请在系统设置中允许「安装未知应用」，返回后再点「更新」即可直接覆盖';
      toast('请在系统设置中允许安装未知应用，返回后再点一次更新');
    } else {
      if (progBar) progBar.style.width = '100%';
      if (progTxt) progTxt.textContent = '已调起系统覆盖安装，请点击「更新 / 安装」完成升级';
      toast('已调起覆盖安装，保留全部数据与配置');
    }
  } catch (err) {
    const msg = (err && err.message) || String(err || '下载失败');
    if (progTxt) progTxt.textContent = `应用内下载失败（${msg}），已改用浏览器打开下载`;
    toast('应用内下载失败，改用浏览器打开');
    window.open(targetUrl, '_blank', 'noopener');
  } finally {
    updBusy = '';
    renderMobileUpdateUI();
  }
}

function initMobileUpdater() {
  const nativeUpdater = getNativeUpdater();
  if (nativeUpdater && typeof nativeUpdater.getAppInfo === 'function') {
    nativeUpdater
      .getAppInfo()
      .then((info) => {
        if (info && info.versionName && /^\d+\.\d+/.test(String(info.versionName))) {
          updCurrentVer = String(info.versionName);
          renderMobileUpdateUI();
        }
      })
      .catch(() => {});
  }

  const autoEl = $('#m-upd-auto');
  if (autoEl) {
    autoEl.addEventListener('change', () => {
      updPrefs.autoCheck = autoEl.checked;
      writeJson(STORAGE.update, updPrefs);
    });
  }
  const checkBtn = $('#m-btn-upd-check');
  if (checkBtn) checkBtn.addEventListener('click', () => checkMobileUpdate(false));
  const installBtn = $('#m-btn-upd-install');
  if (installBtn) installBtn.addEventListener('click', () => startMobileUpdate());
  const bannerGo = $('#m-upd-banner-go');
  if (bannerGo) bannerGo.addEventListener('click', () => startMobileUpdate());
  const bannerClose = $('#m-upd-banner-close');
  if (bannerClose) {
    bannerClose.addEventListener('click', () => {
      if (updLatest) {
        updPrefs.dismissedVersion = updLatest.version;
        writeJson(STORAGE.update, updPrefs);
      }
      renderMobileUpdateUI();
    });
  }

  renderMobileUpdateUI();
  if (updPrefs.autoCheck !== false && Date.now() - (Number(updPrefs.lastCheckAt) || 0) >= UPDATE_CHECK_INTERVAL_MS) {
    setTimeout(() => {
      checkMobileUpdate(true).catch(() => {});
    }, 4000);
  }
}

/* ---------------- 启动 ---------------- */

function isNativeApp() {
  const cap = window.Capacitor;
  if (!cap) return false;
  if (typeof cap.isNativePlatform === 'function') return cap.isNativePlatform();
  return typeof cap.getPlatform === 'function' && cap.getPlatform() !== 'web';
}

function setupServiceWorker() {
  if (!('serviceWorker' in navigator)) return;
  if (isNativeApp()) {
    // 安装包里的页面本来就在本地；旧版注册过的离线缓存会让升级后还跑旧文件
    navigator.serviceWorker
      .getRegistrations()
      .then((regs) => Promise.all(regs.map((r) => r.unregister())))
      .catch(() => {});
    if (window.caches) {
      caches
        .keys()
        .then((keys) =>
          Promise.all(
            keys
              .filter((k) => k.startsWith('hidden-assistant-mobile-'))
              .map((k) => caches.delete(k))
          )
        )
        .catch(() => {});
    }
    return;
  }
  if (location.protocol.startsWith('http')) navigator.serviceWorker.register('./sw.js').catch(() => {});
}

function boot() {
  initMobileVault();
  initMobileUpdater();
  applyTheme(wbState.theme);
  renderAll();
  setupServiceWorker();
  if (cloud.mode === 'online' && cloud.session && cloud.session.accessToken) {
    setTimeout(() => {
      syncWithSupabase('both', true).catch((err) => addLog('error', err.message));
    }, 1500);
  }
}

boot();
