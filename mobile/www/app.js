'use strict';

/**
 * 隐藏式个人助手 —— Android / PWA 移动端逻辑
 *
 * 与 Windows 桌面端共享同一份数据契约：
 *   - Supabase Auth + workbench_profiles + workbench_snapshots (scope = 'main')
 *   - 端到端加密 PBKDF2-SHA256 (100000 iter) + AES-256-GCM (__e2ee: 2)
 *   - Schema v3：任务看板与项目默认解耦，仅显式勾选「联动项目」才关联
 */

const STORAGE = {
  kanban: 'ha.mobile.kanban.v3',
  state: 'ha.mobile.state.v1',
  cloud: 'ha.mobile.cloud.v1',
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

  try {
    const vMsg = await syncVaultWithSupabase(token, direction);
    if (vMsg) msg = msg ? `${msg} · ${vMsg}` : vMsg;
  } catch (vErr) {
    addLog('error', `密码本同步失败：${vErr.message}`);
  }

  cloud.lastSyncAt = new Date().toISOString();
  addLog('info', msg);
  if (!silent) toast(msg);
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
          return `<div class="m-proj-card" data-open-proj="${esc(p.id)}">
            <div class="m-proj-head">
              <div><span class="m-badge">${esc(p.code)}</span><strong>${esc(p.name)}</strong></div>
              <span class="m-chip">${esc(p.status || '进行中')} · ${prog}%</span>
            </div>
            <div class="m-prog-track"><div class="m-prog-fill" style="width:${prog}%"></div></div>
            <div class="m-kv"><b>阶段：</b>${esc(p.stage || '—')}</div>
            <div class="m-kv"><b>下一步：</b>${esc(p.nextStep || '—')}</div>
            <div class="m-muted">子任务 ${doneSubs}/${subs.length} · 资料 ${(p.reports || []).length} 份</div>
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
}

function renderAll() {
  renderKanban();
  renderProjects();
  renderHome();
  renderCloud();
  if (activeProjId) renderProjectModal();
}

function switchTab(tab) {
  activeTab = tab;
  const titles = { kanban: '任务看板', projects: '项目管理', home: '个人工作台', cloud: '账号与云同步', vault: '加密密码本' };
  el.subTitle.textContent = titles[tab] || '隐藏式个人助手';
  $$('.m-view').forEach((v) => v.classList.toggle('is-active', v.dataset.tab === tab));
  el.tabbar.querySelectorAll('[data-nav]').forEach((b) => b.classList.toggle('is-on', b.dataset.nav === tab));
  if (tab === 'vault') renderMobileVault();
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
const M_VAULT_SCHEMA = 'saint-password-vault/v1';
const M_VAULT_ITER = 200000;

let mvKey = null; // CryptoKey (内存持有，上锁清空)
let mvSaltB64 = '';
let mvIter = M_VAULT_ITER;
let mvEntries = null;
let mvEditingId = null;
let mvLockTimer = null;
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

async function deriveVaultKey(passphrase, saltBytes, iter) {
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

function scheduleMobileVaultLock() {
  if (mvLockTimer) clearTimeout(mvLockTimer);
  if (!mvKey) return;
  mvLockTimer = setTimeout(() => {
    lockMobileVault('空闲超时已自动上锁');
  }, 5 * 60 * 1000);
}

function lockMobileVault(toastMsg = '') {
  if (mvLockTimer) {
    clearTimeout(mvLockTimer);
    mvLockTimer = null;
  }
  const had = Boolean(mvKey);
  mvKey = null;
  mvSaltB64 = '';
  mvEntries = null;
  mvEditingId = null;
  mvRevealed.clear();
  const modal = $('#m-vault-modal');
  if (modal) modal.hidden = true;
  const uPwd = $('#m-v-unlock-pwd');
  if (uPwd) uPwd.value = '';
  renderMobileVault();
  if (had && toastMsg) toast(toastMsg);
}

async function syncVaultWithSupabase(token, direction) {
  const uid = cloud.user && cloud.user.id;
  if (!uid || !token) return '';
  const localEnv = readLocalVaultEnv();
  const rows = await sbFetch(`/rest/v1/workbench_snapshots?user_id=eq.${encodeURIComponent(uid)}&scope=eq.vault&select=*`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
  });
  const remoteRow = Array.isArray(rows) && rows.length ? rows[0] : null;
  const remoteEnv = remoteRow && isValidVaultEnv(remoteRow.payload) ? remoteRow.payload : null;

  const pushEnv = async (env) => {
    const hash = await sha256Hex(`${env.data}|${env.tag}`);
    await sbFetch('/rest/v1/workbench_snapshots?on_conflict=user_id,scope', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Prefer: 'resolution=merge-duplicates,return=minimal',
      },
      body: JSON.stringify({
        user_id: uid,
        scope: 'vault',
        payload: env,
        content_hash: hash,
        updated_at: new Date().toISOString(),
      }),
    });
  };

  const isVaultEmpty = (env) => !env || (Number(env.entryCount) || 0) === 0;

  if (direction === 'pull') {
    if (!remoteEnv) return '';
    if (localEnv && localEnv.data === remoteEnv.data && localEnv.tag === remoteEnv.tag) {
      return '';
    }
    if (isVaultEmpty(remoteEnv) && !isVaultEmpty(localEnv)) {
      return '云端密码本为空，已保护本地账号不被覆盖';
    }
    writeLocalVaultEnv(remoteEnv);
    lockMobileVault('已拉取云端新密文，请重新解锁');
    return '拉取密码本密文';
  }
  if (direction === 'push') {
    if (!localEnv) {
      if (remoteEnv && !isVaultEmpty(remoteEnv)) {
        throw new Error('本地暂无密码本，已阻止空数据覆盖云端密文；请先点「拉取」');
      }
      return '';
    }
    if (isVaultEmpty(localEnv) && !isVaultEmpty(remoteEnv)) {
      throw new Error('本地密码本为空，已阻止空数据覆盖云端已有账号；请先点「拉取」');
    }
    await pushEnv(localEnv);
    return '上传密码本密文';
  }
  if (!localEnv && !remoteEnv) return '';
  if (!localEnv && remoteEnv) {
    writeLocalVaultEnv(remoteEnv);
    renderMobileVault();
    return '拉取密码本密文';
  }
  if (localEnv && !remoteEnv) {
    if (isVaultEmpty(localEnv)) return '';
    await pushEnv(localEnv);
    return '上传密码本密文';
  }
  if (localEnv.data === remoteEnv.data && localEnv.tag === remoteEnv.tag) return '';
  if (isVaultEmpty(localEnv) && !isVaultEmpty(remoteEnv)) {
    writeLocalVaultEnv(remoteEnv);
    lockMobileVault('已更新云端新密文，请重新解锁');
    return '拉取密码本密文';
  }
  if (!isVaultEmpty(localEnv) && isVaultEmpty(remoteEnv)) {
    await pushEnv(localEnv);
    return '上传密码本密文';
  }
  const lt = Date.parse(localEnv.updatedAt || '') || 0;
  const rt = Date.parse(remoteEnv.updatedAt || '') || 0;
  if (rt > lt) {
    writeLocalVaultEnv(remoteEnv);
    lockMobileVault('已更新云端新密文，请重新解锁');
    return '更新密码本密文';
  }
  await pushEnv(localEnv);
  return '上传密码本密文';
}

function genMobilePassword(len = 16) {
  const chars = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789!@#$%^&*_-+=';
  const arr = window.crypto.getRandomValues(new Uint8Array(len));
  return Array.from(arr, (b) => chars[b % chars.length]).join('');
}

function renderMobileVault() {
  const setupEl = $('#m-v-setup');
  const lockEl = $('#m-v-lock');
  const unlockedEl = $('#m-v-unlocked');
  const newBtn = $('#m-v-btn-new');
  if (!setupEl || !lockEl || !unlockedEl) return;

  const env = readLocalVaultEnv();
  const initialized = Boolean(env);
  const unlocked = Boolean(mvKey && Array.isArray(mvEntries));

  setupEl.hidden = initialized;
  lockEl.hidden = !initialized || unlocked;
  unlockedEl.hidden = !unlocked;
  if (newBtn) newBtn.hidden = !unlocked;

  if (initialized && !unlocked) {
    const meta = $('#m-v-lock-meta');
    if (meta) {
      const upd = env.updatedAt ? env.updatedAt.replace('T', ' ').slice(0, 16) : '—';
      meta.textContent = `本地已存 ${env.entryCount || 0} 条加密账号（更新于 ${upd}）`;
    }
    return;
  }

  if (!unlocked) return;
  const searchEl = $('#m-v-search');
  const q = searchEl ? searchEl.value.trim().toLowerCase() : '';
  const list = mvEntries
    .filter((item) => {
      if (!q) return true;
      return `${item.title || ''} ${item.url || ''} ${item.username || ''} ${item.note || ''} ${item.category || ''}`.toLowerCase().includes(q);
    })
    .sort((a, b) => (Boolean(a.favorite) !== Boolean(b.favorite) ? (a.favorite ? -1 : 1) : String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''))));

  const cntEl = $('#m-v-count');
  if (cntEl) cntEl.textContent = `共 ${mvEntries.length} 条账号 · 切后台或 5 分钟自动上锁`;
  const listEl = $('#m-v-list');
  if (!listEl) return;
  if (!list.length) {
    listEl.innerHTML = '<p class="m-empty">暂无匹配记录，点右上角「新增」添加</p>';
    return;
  }
  listEl.innerHTML = list
    .map((item) => {
      const rev = mvRevealed.has(item.id);
      const pwdTxt = item.password ? (rev ? item.password : '••••••••••') : '（未填）';
      return `<div class="m-card m-vault-card">
        <div class="m-card-head">
          <strong>${item.favorite ? '★ ' : ''}${esc(item.title)}</strong>
          <span class="m-badge">${esc(item.category || '其他')}</span>
        </div>
        <div class="m-vault-row">
          <span>账号</span>
          <span class="m-vault-mono">${esc(item.username || '—')}</span>
          ${item.username ? `<button class="m-btn" type="button" data-mv-copy-user="${esc(item.id)}">复制</button>` : ''}
        </div>
        <div class="m-vault-row">
          <span>密码</span>
          <span class="m-vault-mono">${esc(pwdTxt)}</span>
          ${item.password ? `<button class="m-btn" type="button" data-mv-eye="${esc(item.id)}">${rev ? '隐藏' : '查看'}</button>` : ''}
          ${item.password ? `<button class="m-btn" type="button" data-mv-copy-pwd="${esc(item.id)}">复制</button>` : ''}
        </div>
        ${item.note ? `<div class="m-muted">${esc(item.note)}</div>` : ''}
        <div class="m-vault-actions">
          <button class="m-btn" type="button" data-mv-edit="${esc(item.id)}">编辑</button>
          <button class="m-btn" type="button" data-mv-del="${esc(item.id)}">删除</button>
        </div>
      </div>`;
    })
    .join('');
}

function initMobileVault() {
  const setupForm = $('#m-v-setup-form');
  if (setupForm) {
    setupForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const p1 = $('#m-v-setup-pwd').value;
      const p2 = $('#m-v-setup-pwd2').value;
      if (p1.length < 6) return toast('主密码至少 6 位');
      if (p1 !== p2) return toast('两次密码不一致');
      try {
        const saltBytes = window.crypto.getRandomValues(new Uint8Array(16));
        const saltB64 = bufToB64(saltBytes);
        const key = await deriveVaultKey(p1, saltBytes, M_VAULT_ITER);
        const env = await encryptVaultWithKey(key, saltB64, M_VAULT_ITER, []);
        writeLocalVaultEnv(env);
        mvKey = key;
        mvSaltB64 = saltB64;
        mvIter = M_VAULT_ITER;
        mvEntries = [];
        $('#m-v-setup-pwd').value = '';
        $('#m-v-setup-pwd2').value = '';
        scheduleMobileVaultLock();
        renderMobileVault();
        toast('密码本已创建');
      } catch (err) {
        toast(`创建失败：${err.message}`);
      }
    });
  }

  const unlockForm = $('#m-v-unlock-form');
  if (unlockForm) {
    unlockForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const pwd = $('#m-v-unlock-pwd').value;
      const env = readLocalVaultEnv();
      if (!env || !pwd) return;
      try {
        const iter = Number(env.iter) || M_VAULT_ITER;
        const key = await deriveVaultKey(pwd, b64ToBuf(env.salt), iter);
        const plain = await decryptVaultWithKey(key, env);
        mvKey = key;
        mvSaltB64 = env.salt;
        mvIter = iter;
        mvEntries = Array.isArray(plain && plain.entries) ? plain.entries : [];
        $('#m-v-unlock-pwd').value = '';
        scheduleMobileVaultLock();
        renderMobileVault();
        toast('已解锁');
      } catch (_) {
        toast('主密码不正确');
      }
    });
  }

  const pullBtnClick = () => syncWithSupabase('pull').catch((err) => toast(err.message));
  if ($('#m-v-pull-init')) $('#m-v-pull-init').addEventListener('click', pullBtnClick);
  if ($('#m-v-pull-lock')) $('#m-v-pull-lock').addEventListener('click', pullBtnClick);
  if ($('#m-v-btn-lock')) $('#m-v-btn-lock').addEventListener('click', () => lockMobileVault('已上锁'));
  if ($('#m-v-search')) $('#m-v-search').addEventListener('input', renderMobileVault);

  const openModal = (item = null) => {
    mvEditingId = item ? item.id : null;
    $('#m-ve-head').textContent = item ? '编辑账号' : '新增账号';
    $('#m-ve-title').value = item ? (item.title || '') : '';
    $('#m-ve-cat').value = item ? (item.category || '工作系统') : '工作系统';
    $('#m-ve-url').value = item ? (item.url || '') : '';
    $('#m-ve-user').value = item ? (item.username || '') : '';
    $('#m-ve-pwd').value = item ? (item.password || '') : '';
    $('#m-ve-note').value = item ? (item.note || '') : '';
    $('#m-ve-fav').checked = Boolean(item && item.favorite);
    $('#m-vault-modal').hidden = false;
  };
  if ($('#m-v-btn-new')) $('#m-v-btn-new').addEventListener('click', () => openModal(null));
  if ($('#m-ve-close')) $('#m-ve-close').addEventListener('click', () => { $('#m-vault-modal').hidden = true; });
  if ($('#m-ve-gen')) $('#m-ve-gen').addEventListener('click', () => {
    $('#m-ve-pwd').value = genMobilePassword(16);
    $('#m-ve-pwd').type = 'text';
  });

  if ($('#m-ve-form')) {
    $('#m-ve-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!mvKey || !Array.isArray(mvEntries)) return toast('请先解锁密码本');
      const now = new Date().toISOString();
      const idx = mvEditingId ? mvEntries.findIndex((x) => x.id === mvEditingId) : -1;
      const entry = {
        id: mvEditingId || `pw_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        title: $('#m-ve-title').value.trim(),
        category: $('#m-ve-cat').value || '其他',
        url: $('#m-ve-url').value.trim(),
        username: $('#m-ve-user').value.trim(),
        password: $('#m-ve-pwd').value,
        note: $('#m-ve-note').value.trim(),
        favorite: Boolean($('#m-ve-fav').checked),
        createdAt: idx >= 0 ? (mvEntries[idx].createdAt || now) : now,
        updatedAt: now,
      };
      if (idx >= 0) mvEntries[idx] = entry;
      else mvEntries.unshift(entry);
      const env = await encryptVaultWithKey(mvKey, mvSaltB64, mvIter, mvEntries);
      writeLocalVaultEnv(env);
      $('#m-vault-modal').hidden = true;
      scheduleMobileVaultLock();
      renderMobileVault();
      scheduleMobileVaultSync();
      toast('已加密保存');
    });
  }

  if ($('#m-v-list')) {
    $('#m-v-list').addEventListener('click', async (e) => {
      const eye = e.target.closest('[data-mv-eye]');
      if (eye) {
        const id = eye.dataset.mvEye;
        if (mvRevealed.has(id)) mvRevealed.delete(id);
        else mvRevealed.add(id);
        scheduleMobileVaultLock();
        return renderMobileVault();
      }
      const cu = e.target.closest('[data-mv-copy-user]');
      if (cu) {
        const item = mvEntries.find((x) => x.id === cu.dataset.mvCopyUser);
        if (item && navigator.clipboard) {
          await navigator.clipboard.writeText(item.username).catch(() => {});
          toast('账号已复制');
        }
        return;
      }
      const cp = e.target.closest('[data-mv-copy-pwd]');
      if (cp) {
        const item = mvEntries.find((x) => x.id === cp.dataset.mvCopyPwd);
        if (item && navigator.clipboard) {
          await navigator.clipboard.writeText(item.password).catch(() => {});
          toast('密码已复制');
        }
        return;
      }
      const ed = e.target.closest('[data-mv-edit]');
      if (ed) {
        const item = mvEntries.find((x) => x.id === ed.dataset.mvEdit);
        if (item) openModal(item);
        return;
      }
      const dl = e.target.closest('[data-mv-del]');
      if (dl) {
        const item = mvEntries.find((x) => x.id === dl.dataset.mvDel);
        if (!item || !window.confirm(`确定删除「${item.title}」吗？`)) return;
        mvEntries = mvEntries.filter((x) => x.id !== item.id);
        const env = await encryptVaultWithKey(mvKey, mvSaltB64, mvIter, mvEntries);
        writeLocalVaultEnv(env);
        renderMobileVault();
        scheduleMobileVaultSync();
        toast('已删除并重新加密');
      }
    });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden && mvKey) lockMobileVault();
  });
}

let mvSyncTimer = null;
function scheduleMobileVaultSync() {
  if (cloud.mode !== 'online' || !cloud.session || !cloud.session.accessToken) return;
  if (mvSyncTimer) clearTimeout(mvSyncTimer);
  mvSyncTimer = setTimeout(() => {
    mvSyncTimer = null;
    syncWithSupabase('both', true).catch((err) => addLog('error', `密码本同步失败：${err.message}`));
  }, 2000);
}

/* ---------------- 启动 ---------------- */

function boot() {
  initMobileVault();
  applyTheme(wbState.theme);
  renderAll();
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if (cloud.mode === 'online' && cloud.session && cloud.session.accessToken) {
    setTimeout(() => {
      syncWithSupabase('both', true).catch((err) => addLog('error', err.message));
    }, 1500);
  }
}

boot();
