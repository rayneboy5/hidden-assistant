'use strict';

/**
 * 统一云同步协调器。
 *
 * 组合：
 *   - cloud-vault（DPAPI 凭据加密与策略持久化）
 *   - cloud-auth（Supabase 账号认证 + 云端快照/配置同步）
 *   - webdav-sync（坚果云 / 百度网盘-Alist / 夸克网盘-Alist / 通用 WebDAV）
 *
 * 永久排除绝不上云：
 *   mes-last.json / auth-vault.json / cloud-vault.json / sync-manifest.json
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const vaultApi = require('./cloud-vault');
const authApi = require('./cloud-auth');
const webdavApi = require('./webdav-sync');

function defaultWorkbenchState() {
  return {
    version: 1,
    updatedAt: '',
    todos: [],
    note: '',
    links: [
      { id: 'l-ds', name: 'DeepSeek', url: 'https://chat.deepseek.com', color: '#2f6fed' },
      { id: 'l-db', name: '豆包', url: 'https://www.doubao.com', color: '#0f9d76' },
      { id: 'l-qw', name: '千问', url: 'https://tongyi.aliyun.com', color: '#6b4fbb' },
      { id: 'l-gh', name: 'GitHub', url: 'https://github.com', color: '#24292f' },
    ],
    theme: 'light',
  };
}

function normalizeWorkbenchState(raw) {
  const base = defaultWorkbenchState();
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    version: 1,
    updatedAt: String(src.updatedAt || ''),
    todos: Array.isArray(src.todos) ? src.todos : base.todos,
    note: typeof src.note === 'string' ? src.note : base.note,
    links: Array.isArray(src.links) ? src.links : base.links,
    theme: src.theme === 'dark' ? 'dark' : 'light',
  };
}

function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text || ''), 'utf8').digest('hex');
}

function createCloudSync(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || process.cwd();
  const kbRoot = opts.kbRoot || '';
  const kanbanStore = opts.kanbanStore;
  const stateFilePath = path.join(userDataDir, 'workbench-state.json');

  const vault = vaultApi.createCloudVault({ userDataDir });
  const auth = authApi.createCloudAuth(vault);
  const listeners = new Set();
  const logs = [];

  let syncing = false;
  let debounceTimer = null;
  let intervalTimer = null;
  let startupTimer = null;

  function pushLog(level, message) {
    logs.unshift({
      at: new Date().toISOString(),
      level,
      message: String(message || ''),
    });
    if (logs.length > 30) logs.length = 30;
  }

  function emit(extra = {}) {
    const payload = {
      status: getStatus(),
      ...extra,
    };
    for (const fn of listeners) {
      try {
        fn(payload);
      } catch (_) {}
    }
  }

  function loadWorkbenchState() {
    try {
      if (!fs.existsSync(stateFilePath)) return defaultWorkbenchState();
      const parsed = JSON.parse(fs.readFileSync(stateFilePath, 'utf8'));
      return normalizeWorkbenchState(parsed);
    } catch (_) {
      return defaultWorkbenchState();
    }
  }

  function saveWorkbenchState(raw, { fromCloud = false } = {}) {
    const norm = normalizeWorkbenchState(raw);
    if (!fromCloud || !norm.updatedAt) {
      norm.updatedAt = new Date().toISOString();
    }
    fs.mkdirSync(path.dirname(stateFilePath), { recursive: true });
    const tmp = `${stateFilePath}.tmp`;
    const text = JSON.stringify(norm, null, 2) + '\n';
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, stateFilePath);
    } catch (_) {
      fs.writeFileSync(stateFilePath, text, 'utf8');
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (_) {}
    }
    if (!fromCloud) {
      notifyLocalChange('workbenchState');
    }
    return { ok: true, state: norm };
  }

  function getStatus() {
    return {
      ...vault.getPublicState(),
      syncing,
      presets: webdavApi.WEBDAV_PRESETS,
      conflictsDir: path.join(userDataDir, 'conflicts'),
      logs: [...logs],
    };
  }

  function setMode(mode) {
    const target = mode === 'online' ? 'online' : 'offline';
    const cur = vault.getPublicState();
    if (target === 'online' && !cur.session.loggedIn && !cur.webdav.enabled) {
      return { ok: false, error: '请先登录 Supabase 云端账号或开启网盘 WebDAV 同步，再切换线上模式' };
    }
    vault.update((v) => {
      v.mode = target;
    });
    pushLog('info', target === 'online' ? '已切换为线上模式' : '已切换为离线模式');
    restartInterval();
    emit();
    return { ok: true, status: getStatus() };
  }

  function saveSupabaseConfig({ url, anonKey }) {
    vault.update((v) => {
      if (url !== undefined) v.supabase.url = String(url || '').trim().replace(/\/+$/, '');
      if (anonKey) v.supabase.anonKeyEnc = vault.protectSecret(String(anonKey).trim());
    });
    pushLog('info', '已保存 Supabase 连接配置');
    emit();
    return { ok: true, status: getStatus() };
  }

  async function testSupabase(override) {
    return auth.testConfig(override);
  }

  async function signUp(payload) {
    const res = await auth.signUp(payload);
    pushLog('info', res.needsEmailConfirm ? '注册提交成功（等待邮件确认）' : `已注册并登录：${payload.email}`);
    restartInterval();
    emit();
    return { ...res, status: getStatus() };
  }

  async function signIn(payload) {
    const res = await auth.signIn(payload);
    pushLog('info', `云端账号已登录：${payload.email}`);
    // 尝试拉取账号同步偏好（非敏感）
    try {
      const prof = await auth.pullProfile();
      if (prof && prof.sync_prefs && typeof prof.sync_prefs === 'object') {
        const sp = prof.sync_prefs;
        vault.update((v) => {
          if (sp.webdav && typeof sp.webdav === 'object') {
            if (sp.webdav.provider) v.webdav.provider = sp.webdav.provider;
            if (sp.webdav.url) v.webdav.url = sp.webdav.url;
            if (sp.webdav.username !== undefined) v.webdav.username = sp.webdav.username;
            if (sp.webdav.remoteDir) v.webdav.remoteDir = sp.webdav.remoteDir;
          }
          if (sp.scopes && typeof sp.scopes === 'object') {
            v.scopes = { ...v.scopes, ...sp.scopes };
          }
          if (sp.autoSync && typeof sp.autoSync === 'object') {
            v.autoSync = { ...v.autoSync, ...sp.autoSync };
          }
          if (typeof sp.e2eeEnabled === 'boolean') {
            v.e2eeEnabled = sp.e2eeEnabled;
          }
        });
        pushLog('info', '已从云端账号拉取同步偏好');
      }
    } catch (_) {}
    restartInterval();
    emit();
    return { ...res, status: getStatus() };
  }

  async function signOut() {
    const res = await auth.signOut();
    pushLog('info', '已退出云端账号并切回离线模式');
    restartInterval();
    emit();
    return { ...res, status: getStatus() };
  }

  function saveWebdavConfig(payload) {
    const p = payload || {};
    vault.update((v) => {
      if (typeof p.enabled === 'boolean') v.webdav.enabled = p.enabled;
      if (p.provider) v.webdav.provider = String(p.provider);
      if (p.url !== undefined) v.webdav.url = String(p.url || '').trim();
      if (p.username !== undefined) v.webdav.username = String(p.username || '').trim();
      if (p.password) v.webdav.passwordEnc = vault.protectSecret(String(p.password));
      if (p.remoteDir !== undefined) {
        v.webdav.remoteDir = String(p.remoteDir || '').trim() || '/隐藏式个人助手';
      }
    });
    pushLog('info', '已保存网盘 WebDAV 配置');
    emit();
    return { ok: true, status: getStatus() };
  }

  async function testWebdav(override = {}) {
    const raw = vault.getRawCopy();
    const secrets = vault.getSecrets();
    return webdavApi.testConnection({
      url: override.url !== undefined ? override.url : raw.webdav.url,
      username: override.username !== undefined ? override.username : raw.webdav.username,
      password: override.password ? String(override.password) : secrets.webdavPassword,
    });
  }

  function savePrefs(payload) {
    const p = payload || {};
    vault.update((v) => {
      if (p.scopes && typeof p.scopes === 'object') {
        v.scopes = {
          kanban: p.scopes.kanban !== false,
          workbenchState: p.scopes.workbenchState !== false,
          kb: Boolean(p.scopes.kb),
        };
      }
      if (p.autoSync && typeof p.autoSync === 'object') {
        v.autoSync = {
          onStartup: p.autoSync.onStartup !== false,
          onChange: p.autoSync.onChange !== false,
          intervalMin: Math.max(0, Math.min(120, Number(p.autoSync.intervalMin) || 0)),
        };
      }
      if (typeof p.e2eeEnabled === 'boolean') {
        v.e2eeEnabled = p.e2eeEnabled;
      }
      if (p.e2eePassphrase) {
        v.e2eePassphraseEnc = vault.protectSecret(String(p.e2eePassphrase));
      }
    });
    pushLog('info', '已更新同步范围与加密策略');
    restartInterval();
    emit();
    return { ok: true, status: getStatus() };
  }

  function buildLocalSnapshotBundle(scopes) {
    const bundle = { version: 1, updatedAt: new Date().toISOString() };
    if (scopes.kanban && kanbanStore) {
      const k = kanbanStore.load();
      bundle.kanban = {
        version: k.version || 3,
        updatedAt: k.updatedAt || '',
        projects: k.projects || [],
        tasks: k.tasks || [],
        archived: k.archived || [],
      };
    }
    if (scopes.workbenchState) {
      bundle.workbenchState = loadWorkbenchState();
    }
    return bundle;
  }

  function applyCloudBundle(bundle, scopes, { overwrite }) {
    let reloadedKanban = false;
    let reloadedState = false;
    if (!bundle || typeof bundle !== 'object') return { reloadedKanban, reloadedState };

    if (scopes.kanban && bundle.kanban && kanbanStore) {
      const localK = kanbanStore.load();
      const localTs = Date.parse(localK.updatedAt || '') || 0;
      const remoteTs = Date.parse(bundle.kanban.updatedAt || '') || 0;
      if (overwrite || remoteTs > localTs) {
        kanbanStore.save(bundle.kanban);
        reloadedKanban = true;
      }
    }

    if (scopes.workbenchState && bundle.workbenchState) {
      const localS = loadWorkbenchState();
      const localTs = Date.parse(localS.updatedAt || '') || 0;
      const remoteTs = Date.parse(bundle.workbenchState.updatedAt || '') || 0;
      if (overwrite || remoteTs > localTs) {
        saveWorkbenchState(bundle.workbenchState, { fromCloud: true });
        reloadedState = true;
      }
    }
    return { reloadedKanban, reloadedState };
  }

  async function syncSupabaseSnapshot({ direction, e2ee, scopes }) {
    const localBundle = buildLocalSnapshotBundle(scopes);
    const localJson = JSON.stringify(localBundle);
    const localHash = sha256Text(localJson);

    // 同步非敏感偏好（绝不含密码）
    const pub = vault.getPublicState();
    await auth
      .pushProfile({
        webdav: {
          provider: pub.webdav.provider,
          url: pub.webdav.url,
          username: pub.webdav.username,
          remoteDir: pub.webdav.remoteDir,
        },
        scopes: pub.scopes,
        autoSync: pub.autoSync,
        e2eeEnabled: pub.e2eeEnabled,
      })
      .catch(() => {});

    const remoteRow = await auth.pullSnapshot('main');
    let remoteBundle = null;
    if (remoteRow && remoteRow.payload) {
      const rawPayload = remoteRow.payload;
      if (rawPayload.__e2ee) {
        const plain = vaultApi.decryptData(Buffer.from(JSON.stringify(rawPayload), 'utf8'), e2ee.passphrase);
        remoteBundle = JSON.parse(plain.toString('utf8'));
      } else {
        remoteBundle = rawPayload;
      }
    }

    let reloadedKanban = false;
    let reloadedState = false;
    let detail = '';

    if (direction === 'pull') {
      if (!remoteBundle) {
        detail = 'Supabase: 云端暂无快照';
      } else {
        const applied = applyCloudBundle(remoteBundle, scopes, { overwrite: true });
        reloadedKanban = applied.reloadedKanban;
        reloadedState = applied.reloadedState;
        detail = 'Supabase: 已从云端拉取快照';
      }
    } else if (direction === 'push' || !remoteBundle) {
      const payloadToSend = e2ee.enabled
        ? JSON.parse(vaultApi.encryptData(localJson, e2ee.passphrase).toString('utf8'))
        : localBundle;
      await auth.pushSnapshot(payloadToSend, localHash, 'main');
      detail = remoteBundle ? 'Supabase: 已推送本地快照' : 'Supabase: 首次上传云端快照';
    } else {
      // 双向比较时间戳
      const kLocalTs = Date.parse((localBundle.kanban && localBundle.kanban.updatedAt) || '') || 0;
      const sLocalTs = Date.parse((localBundle.workbenchState && localBundle.workbenchState.updatedAt) || '') || 0;
      const maxLocalTs = Math.max(kLocalTs, sLocalTs);

      const kRemoteTs = Date.parse((remoteBundle.kanban && remoteBundle.kanban.updatedAt) || '') || 0;
      const sRemoteTs = Date.parse((remoteBundle.workbenchState && remoteBundle.workbenchState.updatedAt) || '') || 0;
      const maxRemoteTs = Math.max(kRemoteTs, sRemoteTs);

      if (maxRemoteTs > maxLocalTs) {
        const applied = applyCloudBundle(remoteBundle, scopes, { overwrite: false });
        reloadedKanban = applied.reloadedKanban;
        reloadedState = applied.reloadedState;
        detail = 'Supabase: 已拉取较新的云端快照';
      } else if (remoteRow.content_hash !== localHash) {
        const payloadToSend = e2ee.enabled
          ? JSON.parse(vaultApi.encryptData(localJson, e2ee.passphrase).toString('utf8'))
          : localBundle;
        await auth.pushSnapshot(payloadToSend, localHash, 'main');
        detail = 'Supabase: 本地改动已上传云端';
      } else {
        detail = 'Supabase: 一致';
      }
    }

    return { detail, reloadedKanban, reloadedState };
  }

  async function syncNow(optsSync = {}) {
    if (syncing) {
      return { ok: false, error: '正在同步中，请稍候' };
    }
    const direction = optsSync.direction || 'both';
    const target = optsSync.target || 'all';
    const raw = vault.getRawCopy();
    const secrets = vault.getSecrets();
    const e2ee = {
      enabled: raw.e2eeEnabled,
      passphrase: secrets.e2eePassphrase,
    };

    const canSupabase =
      (target === 'all' || target === 'supabase') &&
      Boolean(raw.session.user && secrets.accessToken && raw.supabase.url && secrets.supabaseAnonKey);
    const canWebdav =
      (target === 'all' || target === 'webdav') &&
      Boolean(raw.webdav.enabled && raw.webdav.url && raw.webdav.username && secrets.webdavPassword);

    if (!canSupabase && !canWebdav) {
      return { ok: false, error: '尚未配置可用的云同步渠道（请先登录 Supabase 账号或启用并配置网盘 WebDAV）' };
    }

    if (e2ee.enabled && !e2ee.passphrase) {
      return { ok: false, error: '已开启端到端加密，请先设置加密口令' };
    }

    syncing = true;
    emit();

    const details = [];
    const errors = [];
    let reloadedKanban = false;
    let reloadedState = false;
    let reloadedKb = false;

    try {
      if (canSupabase) {
        try {
          const sbRes = await syncSupabaseSnapshot({ direction, e2ee, scopes: raw.scopes });
          details.push(sbRes.detail);
          if (sbRes.reloadedKanban) reloadedKanban = true;
          if (sbRes.reloadedState) reloadedState = true;
        } catch (err) {
          const msg = `Supabase 同步失败：${(err && err.message) || '未知错误'}`;
          errors.push(msg);
          details.push(msg);
        }
      }

      if (canWebdav) {
        try {
          const davRes = await webdavApi.syncWithWebdav({
            cfg: {
              url: raw.webdav.url,
              username: raw.webdav.username,
              password: secrets.webdavPassword,
              remoteDir: raw.webdav.remoteDir,
            },
            e2ee,
            scopes: raw.scopes,
            direction,
            userDataDir,
            kbRoot,
            readKanbanPlain: () => {
              const k = kanbanStore.load();
              return JSON.stringify(
                {
                  version: k.version || 3,
                  updatedAt: k.updatedAt || '',
                  projects: k.projects || [],
                  tasks: k.tasks || [],
                  archived: k.archived || [],
                },
                null,
                2
              );
            },
            applyKanbanPlain: (text) => {
              const parsed = JSON.parse(text);
              kanbanStore.save(parsed);
            },
            readStatePlain: () => JSON.stringify(loadWorkbenchState(), null, 2),
            applyStatePlain: (text) => {
              saveWorkbenchState(JSON.parse(text), { fromCloud: true });
            },
          });
          details.push(...davRes.details);
          if (davRes.reloadedKanban) reloadedKanban = true;
          if (davRes.reloadedState) reloadedState = true;
          if (davRes.reloadedKb) reloadedKb = true;
        } catch (err) {
          const msg = `网盘同步失败：${(err && err.message) || '未知错误'}`;
          errors.push(msg);
          details.push(msg);
        }
      }

      const ok = errors.length === 0;
      const summary = ok ? details.join(' · ') : errors[0];
      vault.update((v) => {
        v.lastSync = {
          at: new Date().toISOString(),
          ok,
          summary,
          details,
        };
      });
      pushLog(ok ? 'info' : 'error', summary);

      return {
        ok,
        error: ok ? undefined : errors.join('；'),
        summary,
        details,
        reloadedKanban,
        reloadedState,
        reloadedKb,
        status: getStatus(),
      };
    } finally {
      syncing = false;
      emit({ reloadedKanban, reloadedState, reloadedKb });
    }
  }

  function notifyLocalChange(scopeName) {
    const pub = vault.getPublicState();
    if (pub.mode !== 'online' || !pub.autoSync.onChange) return;
    if (scopeName === 'kanban' && !pub.scopes.kanban) return;
    if (scopeName === 'workbenchState' && !pub.scopes.workbenchState) return;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      syncNow({ direction: 'both' }).catch(() => {});
    }, 15000);
  }

  function restartInterval() {
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    const pub = vault.getPublicState();
    const min = Number(pub.autoSync.intervalMin) || 0;
    if (pub.mode === 'online' && min > 0) {
      intervalTimer = setInterval(() => {
        syncNow({ direction: 'both' }).catch(() => {});
      }, min * 60 * 1000);
      if (intervalTimer && typeof intervalTimer.unref === 'function') intervalTimer.unref();
    }
  }

  function start() {
    restartInterval();
    const pub = vault.getPublicState();
    if (pub.mode === 'online' && pub.autoSync.onStartup) {
      if (startupTimer) clearTimeout(startupTimer);
      startupTimer = setTimeout(() => {
        startupTimer = null;
        syncNow({ direction: 'both' }).catch(() => {});
      }, 5000);
      if (startupTimer && typeof startupTimer.unref === 'function') startupTimer.unref();
    }
  }

  function stop() {
    if (debounceTimer) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (intervalTimer) {
      clearInterval(intervalTimer);
      intervalTimer = null;
    }
    if (startupTimer) {
      clearTimeout(startupTimer);
      startupTimer = null;
    }
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    getStatus,
    getSchemaSql: auth.getSchemaSql,
    loadWorkbenchState,
    saveWorkbenchState,
    setMode,
    saveSupabaseConfig,
    testSupabase,
    signUp,
    signIn,
    signOut,
    saveWebdavConfig,
    testWebdav,
    savePrefs,
    syncNow,
    notifyLocalChange,
    start,
    stop,
    onChange,
  };
}

module.exports = {
  createCloudSync,
};
