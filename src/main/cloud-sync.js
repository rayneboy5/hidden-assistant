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
  const passwordVault = opts.passwordVault || null;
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
          vault: p.scopes.vault !== false,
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
    const defaultUrls = new Set([
      'https://chat.deepseek.com',
      'https://www.doubao.com',
      'https://tongyi.aliyun.com',
      'https://github.com',
      'https://www.workbuddy.cn',
      'https://ima.qq.com',
      'https://docs.qq.com',
    ]);
    const hasCustomLinks = links.some((l) => l && l.url && !defaultUrls.has(String(l.url)));
    return todos === 0 && !note && !hasCustomLinks;
  }

  function backupBeforeOverwrite(name, obj) {
    try {
      const dir = path.join(userDataDir, 'conflicts');
      fs.mkdirSync(dir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
      const out = path.join(dir, `${name}.before-sync-${stamp}.json`);
      fs.writeFileSync(out, JSON.stringify(obj, null, 2) + '\n', 'utf8');
    } catch (_) {}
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

  function applyKanbanFromCloud(remoteKanban) {
    if (!remoteKanban || !kanbanStore) return false;
    const localK = kanbanStore.load();
    if (!isKanbanEmpty(localK)) {
      backupBeforeOverwrite('kanban', {
        version: localK.version || 3,
        updatedAt: localK.updatedAt || '',
        projects: localK.projects || [],
        tasks: localK.tasks || [],
        archived: localK.archived || [],
      });
    }
    kanbanStore.save(remoteKanban, { preserveUpdatedAt: true });
    return true;
  }

  function applyStateFromCloud(remoteState) {
    if (!remoteState) return false;
    const localS = loadWorkbenchState();
    if (!isStateEmpty(localS)) {
      backupBeforeOverwrite('workbench-state', localS);
    }
    saveWorkbenchState(remoteState, { fromCloud: true });
    return true;
  }

  async function syncSupabaseSnapshot({ direction, e2ee, scopes }) {
    const localBundle = buildLocalSnapshotBundle(scopes);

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
    const actions = [];

    const kLocalEmpty = isKanbanEmpty(localBundle.kanban);
    const sLocalEmpty = isStateEmpty(localBundle.workbenchState);
    const kRemoteEmpty = !remoteBundle || isKanbanEmpty(remoteBundle.kanban);
    const sRemoteEmpty = !remoteBundle || isStateEmpty(remoteBundle.workbenchState);

    if (direction === 'pull') {
      if (!remoteBundle) {
        return { detail: 'Supabase: 云端暂无快照', reloadedKanban, reloadedState };
      }
      if (scopes.kanban && remoteBundle.kanban && (!kRemoteEmpty || kLocalEmpty)) {
        reloadedKanban = applyKanbanFromCloud(remoteBundle.kanban);
      }
      if (scopes.workbenchState && remoteBundle.workbenchState && (!sRemoteEmpty || sLocalEmpty)) {
        reloadedState = applyStateFromCloud(remoteBundle.workbenchState);
      }
      return {
        detail: reloadedKanban || reloadedState ? 'Supabase: 已从云端拉取快照' : 'Supabase: 云端无可拉取的新内容',
        reloadedKanban,
        reloadedState,
      };
    }

    if (direction === 'push') {
      if (remoteBundle && (!kRemoteEmpty || !sRemoteEmpty) && kLocalEmpty && sLocalEmpty) {
        throw new Error('本地看板与工作台均为空，已阻止空数据覆盖云端快照；请先点「从云端拉取」');
      }
      const localJson = JSON.stringify(localBundle);
      const localHash = sha256Text(localJson);
      const payloadToSend = e2ee.enabled
        ? JSON.parse(vaultApi.encryptData(localJson, e2ee.passphrase).toString('utf8'))
        : localBundle;
      await auth.pushSnapshot(payloadToSend, localHash, 'main');
      return {
        detail: remoteBundle ? 'Supabase: 已推送本地快照' : 'Supabase: 首次上传云端快照',
        reloadedKanban,
        reloadedState,
      };
    }

    // 双向分域独立判定（防呆：新设备空数据绝不覆盖云端）
    if (!remoteBundle) {
      if (kLocalEmpty && sLocalEmpty) {
        return { detail: 'Supabase: 云端与本地均暂无数据', reloadedKanban, reloadedState };
      }
      const localJson = JSON.stringify(localBundle);
      const localHash = sha256Text(localJson);
      const payloadToSend = e2ee.enabled
        ? JSON.parse(vaultApi.encryptData(localJson, e2ee.passphrase).toString('utf8'))
        : localBundle;
      await auth.pushSnapshot(payloadToSend, localHash, 'main');
      return { detail: 'Supabase: 首次上传云端快照', reloadedKanban, reloadedState };
    }

    let needPush = false;

    if (scopes.kanban) {
      if (kLocalEmpty && !kRemoteEmpty) {
        reloadedKanban = applyKanbanFromCloud(remoteBundle.kanban);
        actions.push('拉取看板');
      } else if (!kLocalEmpty && kRemoteEmpty) {
        needPush = true;
        actions.push('上传看板');
      } else if (!kLocalEmpty && !kRemoteEmpty) {
        const kLocalTs = Date.parse((localBundle.kanban && localBundle.kanban.updatedAt) || '') || 0;
        const kRemoteTs = Date.parse((remoteBundle.kanban && remoteBundle.kanban.updatedAt) || '') || 0;
        if (kRemoteTs > kLocalTs) {
          reloadedKanban = applyKanbanFromCloud(remoteBundle.kanban);
          actions.push('更新看板');
        } else if (kLocalTs > kRemoteTs || sha256Text(JSON.stringify(localBundle.kanban)) !== sha256Text(JSON.stringify(remoteBundle.kanban))) {
          needPush = true;
          actions.push('上传看板');
        }
      }
    }

    if (scopes.workbenchState) {
      if (sLocalEmpty && !sRemoteEmpty) {
        reloadedState = applyStateFromCloud(remoteBundle.workbenchState);
        actions.push('拉取工作台');
      } else if (!sLocalEmpty && sRemoteEmpty) {
        needPush = true;
        actions.push('上传工作台');
      } else if (!sLocalEmpty && !sRemoteEmpty) {
        const sLocalTs = Date.parse((localBundle.workbenchState && localBundle.workbenchState.updatedAt) || '') || 0;
        const sRemoteTs = Date.parse((remoteBundle.workbenchState && remoteBundle.workbenchState.updatedAt) || '') || 0;
        if (sRemoteTs > sLocalTs) {
          reloadedState = applyStateFromCloud(remoteBundle.workbenchState);
          actions.push('更新工作台');
        } else if (sLocalTs > sRemoteTs || sha256Text(JSON.stringify(localBundle.workbenchState)) !== sha256Text(JSON.stringify(remoteBundle.workbenchState))) {
          needPush = true;
          actions.push('上传工作台');
        }
      }
    }

    if (needPush) {
      const mergedBundle = buildLocalSnapshotBundle(scopes);
      const mergedJson = JSON.stringify(mergedBundle);
      const mergedHash = sha256Text(mergedJson);
      const payloadToSend = e2ee.enabled
        ? JSON.parse(vaultApi.encryptData(mergedJson, e2ee.passphrase).toString('utf8'))
        : mergedBundle;
      await auth.pushSnapshot(payloadToSend, mergedHash, 'main');
    }

    return {
      detail: actions.length ? `Supabase: ${actions.join(' + ')}` : 'Supabase: 一致',
      reloadedKanban,
      reloadedState,
    };
  }

  async function syncSupabaseVault({ direction, scopes }) {
    if (!passwordVault || scopes.vault === false) {
      return { detail: '', reloadedVault: false };
    }
    const localEnv = passwordVault.readEnvelope();
    const remoteRow = await auth.pullSnapshot('vault');
    const remoteEnv =
      remoteRow && remoteRow.payload && passwordVault.isValidEnvelope(remoteRow.payload)
        ? remoteRow.payload
        : null;

    const hashEnv = (env) => sha256Text(`${env.data}|${env.tag}`);
    const isVaultEmpty = (env) => !env || (Number(env.entryCount) || 0) === 0;

    if (direction === 'pull') {
      if (!remoteEnv) return { detail: '密码本: 云端还没有密码本', reloadedVault: false };
      if (localEnv && hashEnv(localEnv) === hashEnv(remoteEnv)) {
        return { detail: '密码本: 已是最新', reloadedVault: false };
      }
      if (isVaultEmpty(remoteEnv) && !isVaultEmpty(localEnv)) {
        return {
          detail: '密码本: 云端为空，已保护本地已有账号不被覆盖',
          reloadedVault: false,
        };
      }
      const res = passwordVault.applyRemoteEnvelope(remoteEnv);
      return {
        detail: res && res.ok ? '密码本: 已拉取密文' : '',
        reloadedVault: Boolean(res && res.ok),
      };
    }

    if (direction === 'push') {
      if (!localEnv) {
        if (remoteEnv) {
          throw new Error('本地暂无密码本，已阻止空数据覆盖云端密文；请先点「从云端拉取」');
        }
        return { detail: '', reloadedVault: false };
      }
      if (isVaultEmpty(localEnv) && !isVaultEmpty(remoteEnv)) {
        throw new Error('本地密码本为空，已阻止空数据覆盖云端已有账号；请先点「从云端拉取」');
      }
      await auth.pushSnapshot(localEnv, hashEnv(localEnv), 'vault');
      return { detail: '密码本: 已上传密文', reloadedVault: false };
    }

    if (!localEnv && !remoteEnv) return { detail: '', reloadedVault: false };
    if (!localEnv && remoteEnv) {
      const res = passwordVault.applyRemoteEnvelope(remoteEnv);
      return {
        detail: res && res.ok ? '密码本: 拉取密文' : '',
        reloadedVault: Boolean(res && res.ok),
      };
    }
    if (localEnv && !remoteEnv) {
      if (isVaultEmpty(localEnv)) return { detail: '', reloadedVault: false };
      await auth.pushSnapshot(localEnv, hashEnv(localEnv), 'vault');
      return { detail: '密码本: 上传密文', reloadedVault: false };
    }

    if (hashEnv(localEnv) === hashEnv(remoteEnv)) {
      return { detail: '', reloadedVault: false };
    }

    if (isVaultEmpty(localEnv) && !isVaultEmpty(remoteEnv)) {
      const res = passwordVault.applyRemoteEnvelope(remoteEnv);
      return {
        detail: res && res.ok ? '密码本: 拉取密文' : '',
        reloadedVault: Boolean(res && res.ok),
      };
    }
    if (!isVaultEmpty(localEnv) && isVaultEmpty(remoteEnv)) {
      await auth.pushSnapshot(localEnv, hashEnv(localEnv), 'vault');
      return { detail: '密码本: 上传密文', reloadedVault: false };
    }

    const localTs = Date.parse(localEnv.updatedAt || '') || 0;
    const remoteTs = Date.parse(remoteEnv.updatedAt || '') || 0;
    if (remoteTs > localTs) {
      const res = passwordVault.applyRemoteEnvelope(remoteEnv);
      return {
        detail: res && res.ok ? '密码本: 更新密文' : '',
        reloadedVault: Boolean(res && res.ok),
      };
    }
    await auth.pushSnapshot(localEnv, hashEnv(localEnv), 'vault');
    return { detail: '密码本: 上传密文', reloadedVault: false };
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

    // target 'vault'：只同步密码本密文（密码本页的「从云端拉取」），不碰看板和工作台
    const vaultOnly = target === 'vault';
    const canSupabase =
      (target === 'all' || target === 'supabase' || vaultOnly) &&
      Boolean(raw.session.user && secrets.accessToken && raw.supabase.url && secrets.supabaseAnonKey);
    const canWebdav =
      (target === 'all' || target === 'webdav') &&
      Boolean(raw.webdav.enabled && raw.webdav.url && raw.webdav.username && secrets.webdavPassword);

    if (vaultOnly && !canSupabase) {
      return { ok: false, error: '密码本通过云同步账号同步，请先在「云同步」页登录' };
    }
    if (vaultOnly && raw.scopes && raw.scopes.vault === false) {
      return { ok: false, error: '云同步设置里没有勾选「密码本」' };
    }
    if (!canSupabase && !canWebdav) {
      return { ok: false, error: '尚未配置可用的云同步渠道（请先登录 Supabase 账号或启用并配置网盘 WebDAV）' };
    }

    // 密码本本身就是密文，缺端到端加密口令只挡看板/工作台快照和网盘
    const e2eeError = e2ee.enabled && !e2ee.passphrase ? '已开启端到端加密，请先设置加密口令' : '';

    syncing = true;
    emit();

    const details = [];
    const errors = [];
    let reloadedKanban = false;
    let reloadedState = false;
    let reloadedKb = false;
    let reloadedVault = false;

    try {
      if (canSupabase && !vaultOnly) {
        try {
          if (e2eeError) throw new Error(e2eeError);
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

      // 主快照失败（口令不对、云端格式异常等）不能连带密码本不同步
      if (canSupabase) {
        try {
          const vtRes = await syncSupabaseVault({ direction, scopes: raw.scopes });
          if (vtRes.detail) details.push(vtRes.detail);
          if (vtRes.reloadedVault) reloadedVault = true;
        } catch (err) {
          const msg = `密码本同步失败：${(err && err.message) || '未知错误'}`;
          errors.push(msg);
          details.push(msg);
        }
      }

      if (canWebdav) {
        try {
          if (e2eeError) throw new Error(e2eeError);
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
              kanbanStore.save(parsed, { preserveUpdatedAt: true });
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
        reloadedVault,
        status: getStatus(),
      };
    } finally {
      syncing = false;
      emit({ reloadedKanban, reloadedState, reloadedKb, reloadedVault });
    }
  }

  function notifyLocalChange(scopeName) {
    const pub = vault.getPublicState();
    if (pub.mode !== 'online' || !pub.autoSync.onChange) return;
    if (scopeName === 'kanban' && !pub.scopes.kanban) return;
    if (scopeName === 'workbenchState' && !pub.scopes.workbenchState) return;
    if (scopeName === 'vault' && pub.scopes.vault === false) return;
    const delayMs = scopeName === 'vault' ? 2000 : 15000;
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      syncNow({ direction: 'both' }).catch(() => {});
    }, delayMs);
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
