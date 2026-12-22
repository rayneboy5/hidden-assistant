'use strict';

/**
 * 零知识端到端加密密码本模块（%APPDATA%/deepseek-floatball/password-vault.enc.json）。
 *
 * 安全设计：
 *   1. 存储隔离：仅保存在系统 userDataDir，绝不写入项目源码目录，绝不被知识库扫描。
 *   2. 零知识加密：主密码通过 PBKDF2-SHA256（200,000 次迭代 + 随机 16B Salt）派生 256 位密钥，
 *      再经 AES-256-GCM 认证加密（随机 12B IV + 16B Auth Tag）落盘。
 *   3. 主密码绝不落盘、不走 DPAPI、不进日志、不上传云端；仅在解锁态把派生密钥与明文放于内存。
 *   4. 上锁时调用 activeKey.fill(0) 清零密钥缓冲并丢弃明文引用；支持空闲超时自动上锁与窗口隐藏即锁。
 *   5. 密文信封格式与手机端 Web Crypto 100% 互通（schema: saint-password-vault/v1）。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const VAULT_SCHEMA = 'saint-password-vault/v1';
const KDF_NAME = 'pbkdf2-sha256';
const KDF_ITER = 200000;
const ALG_NAME = 'aes-256-gcm';
const KEY_LEN = 32;
const SALT_LEN = 16;
const IV_LEN = 12;
const VALID_CATEGORIES = new Set(['工作系统', '个人账号', '邮箱', '开发工具', '服务器', '其他']);
const VALID_AUTOLOCK = new Set([1, 5, 15, 30]);

function makeEntryId() {
  return `pw_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

function isValidEnvelope(obj) {
  if (!obj || typeof obj !== 'object') return false;
  if (obj.schema !== VAULT_SCHEMA) return false;
  if (obj.kdf !== KDF_NAME || obj.alg !== ALG_NAME) return false;
  if (!obj.salt || !obj.iv || !obj.tag || typeof obj.data !== 'string') return false;
  return true;
}

function deriveKey(masterPassword, saltBuf, iter = KDF_ITER) {
  const pwd = String(masterPassword || '');
  if (!pwd) throw new Error('主密码不能为空');
  return crypto.pbkdf2Sync(pwd, saltBuf, iter, KEY_LEN, 'sha256');
}

function encryptWithKey(keyBuf, plainObj, saltBuf, iter = KDF_ITER) {
  const iv = crypto.randomBytes(IV_LEN);
  const cipher = crypto.createCipheriv(ALG_NAME, keyBuf, iv);
  const plainBuf = Buffer.from(JSON.stringify(plainObj), 'utf8');
  const ct = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  const entries = Array.isArray(plainObj.entries) ? plainObj.entries : [];
  return {
    schema: VAULT_SCHEMA,
    kdf: KDF_NAME,
    iter,
    alg: ALG_NAME,
    salt: saltBuf.toString('base64'),
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: ct.toString('base64'),
    entryCount: entries.length,
    updatedAt: plainObj.updatedAt || new Date().toISOString(),
  };
}

function decryptWithKey(keyBuf, envelope) {
  const iv = Buffer.from(String(envelope.iv || ''), 'base64');
  const tag = Buffer.from(String(envelope.tag || ''), 'base64');
  const ct = Buffer.from(String(envelope.data || ''), 'base64');
  const decipher = crypto.createDecipheriv(ALG_NAME, keyBuf, iv);
  decipher.setAuthTag(tag);
  const plainBuf = Buffer.concat([decipher.update(ct), decipher.final()]);
  return JSON.parse(plainBuf.toString('utf8'));
}

function normalizeEntry(raw, existing = null) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const catRaw = String(src.category || (existing && existing.category) || '其他').trim();
  const now = new Date().toISOString();
  return {
    id: String(src.id || (existing && existing.id) || makeEntryId()).trim(),
    title: String(src.title || '').trim().slice(0, 80) || '未命名账号',
    category: VALID_CATEGORIES.has(catRaw) ? catRaw : '其他',
    url: String(src.url || '').trim().slice(0, 300),
    username: String(src.username || '').trim().slice(0, 160),
    password: String(src.password !== undefined ? src.password : (existing ? existing.password : '')).slice(0, 500),
    note: String(src.note || '').trim().slice(0, 1000),
    favorite: Boolean(src.favorite),
    createdAt: String((existing && existing.createdAt) || src.createdAt || now),
    updatedAt: now,
  };
}

function randomChar(charset) {
  const max = Math.floor(256 / charset.length) * charset.length;
  while (true) {
    const b = crypto.randomBytes(1)[0];
    if (b < max) return charset[b % charset.length];
  }
}

function generatePassword(options = {}) {
  const length = Math.max(8, Math.min(64, Math.round(Number(options.length) || 16)));
  const useSymbols = options.symbols !== false;
  const lower = 'abcdefghijkmnopqrstuvwxyz';
  const upper = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  const digits = '23456789';
  const symbols = '!@#$%^&*_-+=?';
  const pools = [lower, upper, digits];
  if (useSymbols) pools.push(symbols);
  const all = pools.join('');
  const chars = pools.map((p) => randomChar(p));
  while (chars.length < length) {
    chars.push(randomChar(all));
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const b = crypto.randomBytes(2).readUInt16BE(0) % (i + 1);
    const tmp = chars[i];
    chars[i] = chars[b];
    chars[b] = tmp;
  }
  return chars.join('');
}

function createPasswordVault(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || process.cwd();
  const onLock = typeof opts.onLock === 'function' ? opts.onLock : () => {};
  const filePath = path.join(userDataDir, 'password-vault.enc.json');
  const prefsPath = path.join(userDataDir, 'password-vault-prefs.json');

  let activeKey = null; // Buffer (32 bytes)
  let activeSalt = null; // Buffer (16 bytes)
  let activeIter = KDF_ITER;
  let unlockedEntries = null; // Array<Entry> | null
  let lastUpdatedAt = '';
  let autoLockMinutes = loadAutoLockPref();
  let lockTimer = null;

  function loadAutoLockPref() {
    try {
      if (fs.existsSync(prefsPath)) {
        const parsed = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
        const m = Number(parsed && parsed.autoLockMinutes);
        if (VALID_AUTOLOCK.has(m)) return m;
      }
    } catch (_) {}
    return 5;
  }

  function saveAutoLockPref(minutes) {
    try {
      fs.mkdirSync(path.dirname(prefsPath), { recursive: true });
      fs.writeFileSync(prefsPath, JSON.stringify({ autoLockMinutes: minutes }, null, 2) + '\n', 'utf8');
    } catch (_) {}
  }

  function writeAtomic(targetPath, text) {
    fs.mkdirSync(path.dirname(targetPath), { recursive: true });
    const tmp = `${targetPath}.tmp`;
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, targetPath);
    } catch (_) {
      fs.writeFileSync(targetPath, text, 'utf8');
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (_) {}
    }
  }

  function backupEnvelope(tag, envelope) {
    try {
      const dir = path.join(userDataDir, 'sync-conflicts');
      fs.mkdirSync(dir, { recursive: true });
      const ts = new Date().toISOString().replace(/[:.]/g, '-');
      const target = path.join(dir, `vault-${tag}-${ts}.enc.json`);
      fs.writeFileSync(target, JSON.stringify(envelope, null, 2) + '\n', 'utf8');
    } catch (_) {}
  }

  function readEnvelope() {
    try {
      if (!fs.existsSync(filePath)) return null;
      const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return isValidEnvelope(parsed) ? parsed : null;
    } catch (_) {
      return null;
    }
  }

  function clearLockTimer() {
    if (lockTimer) {
      clearTimeout(lockTimer);
      lockTimer = null;
    }
  }

  function scheduleAutoLock() {
    clearLockTimer();
    if (!activeKey) return;
    const ms = autoLockMinutes * 60 * 1000;
    lockTimer = setTimeout(() => {
      lock('timeout');
    }, ms);
    if (lockTimer && typeof lockTimer.unref === 'function') {
      lockTimer.unref();
    }
  }

  function touchActivity() {
    if (activeKey) scheduleAutoLock();
  }

  function lock(reason = 'manual') {
    const wasUnlocked = Boolean(activeKey || unlockedEntries);
    clearLockTimer();
    if (activeKey) {
      try { activeKey.fill(0); } catch (_) {}
    }
    if (activeSalt) {
      try { activeSalt.fill(0); } catch (_) {}
    }
    activeKey = null;
    activeSalt = null;
    activeIter = KDF_ITER;
    unlockedEntries = null;
    if (wasUnlocked) {
      try { onLock({ reason, status: getStatus() }); } catch (_) {}
    }
    return getStatus();
  }

  function persistCurrentEntries() {
    if (!activeKey || !activeSalt || !Array.isArray(unlockedEntries)) {
      throw new Error('密码本尚未解锁');
    }
    const now = new Date().toISOString();
    const plain = {
      version: 1,
      updatedAt: now,
      entries: unlockedEntries,
    };
    const envelope = encryptWithKey(activeKey, plain, activeSalt, activeIter);
    writeAtomic(filePath, JSON.stringify(envelope, null, 2) + '\n');
    lastUpdatedAt = now;
    return envelope;
  }

  function getStatus() {
    const env = readEnvelope();
    const initialized = Boolean(env);
    const unlocked = Boolean(activeKey && Array.isArray(unlockedEntries));
    return {
      initialized,
      unlocked,
      entryCount: unlocked ? unlockedEntries.length : (env ? Math.max(0, Number(env.entryCount) || 0) : 0),
      updatedAt: unlocked ? lastUpdatedAt : (env ? String(env.updatedAt || '') : ''),
      autoLockMinutes,
      filePath,
      schema: VAULT_SCHEMA,
      categories: Array.from(VALID_CATEGORIES),
    };
  }

  function initVault(masterPassword) {
    const pwd = String(masterPassword || '');
    if (pwd.length < 6) {
      return { ok: false, error: '主密码长度至少需要 6 位' };
    }
    if (readEnvelope()) {
      return { ok: false, error: '密码本已存在，请直接输入主密码解锁' };
    }
    const salt = crypto.randomBytes(SALT_LEN);
    const key = deriveKey(pwd, salt, KDF_ITER);
    activeKey = key;
    activeSalt = salt;
    activeIter = KDF_ITER;
    unlockedEntries = [];
    const env = persistCurrentEntries();
    scheduleAutoLock();
    return {
      ok: true,
      status: getStatus(),
      entries: [],
      envelopeUpdatedAt: env.updatedAt,
    };
  }

  function unlock(masterPassword) {
    const pwd = String(masterPassword || '');
    if (!pwd) return { ok: false, error: '请输入主密码' };
    const env = readEnvelope();
    if (!env) {
      return { ok: false, error: '尚未创建密码本' };
    }
    let key = null;
    try {
      const salt = Buffer.from(String(env.salt || ''), 'base64');
      const iter = Number(env.iter) || KDF_ITER;
      key = deriveKey(pwd, salt, iter);
      const plain = decryptWithKey(key, env);
      // normalizeEntry 会把 updatedAt 记成当前时间，解锁只是读取，要保留原值
      const list = Array.isArray(plain && plain.entries)
        ? plain.entries.map((item) => {
            const entry = normalizeEntry(item, item);
            if (item && item.updatedAt) entry.updatedAt = String(item.updatedAt);
            return entry;
          })
        : [];
      if (activeKey) {
        try { activeKey.fill(0); } catch (_) {}
      }
      activeKey = key;
      activeSalt = salt;
      activeIter = iter;
      unlockedEntries = list;
      lastUpdatedAt = String((plain && plain.updatedAt) || env.updatedAt || '');
      scheduleAutoLock();
      return {
        ok: true,
        status: getStatus(),
        entries: getEntries(),
      };
    } catch (_) {
      if (key) {
        try { key.fill(0); } catch (_) {}
      }
      return { ok: false, error: '主密码错误或密文已损坏' };
    }
  }

  function getEntries() {
    if (!activeKey || !Array.isArray(unlockedEntries)) {
      return [];
    }
    touchActivity();
    return unlockedEntries.map((item) => ({ ...item }));
  }

  function upsertEntry(rawEntry) {
    if (!activeKey || !Array.isArray(unlockedEntries)) {
      return { ok: false, error: '密码本已锁定，请先解锁' };
    }
    const src = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
    const targetId = String(src.id || '').trim();
    const idx = targetId ? unlockedEntries.findIndex((e) => e.id === targetId) : -1;
    const nextItem = normalizeEntry(src, idx >= 0 ? unlockedEntries[idx] : null);
    if (!nextItem.title) {
      return { ok: false, error: '请填写名称' };
    }
    if (idx >= 0) {
      unlockedEntries[idx] = nextItem;
    } else {
      unlockedEntries.unshift(nextItem);
    }
    persistCurrentEntries();
    touchActivity();
    return {
      ok: true,
      entry: { ...nextItem },
      status: getStatus(),
      entries: getEntries(),
    };
  }

  function deleteEntry(id) {
    if (!activeKey || !Array.isArray(unlockedEntries)) {
      return { ok: false, error: '密码本已锁定，请先解锁' };
    }
    const targetId = String(id || '').trim();
    const before = unlockedEntries.length;
    unlockedEntries = unlockedEntries.filter((e) => e.id !== targetId);
    if (unlockedEntries.length === before) {
      return { ok: false, error: '未找到该条目' };
    }
    persistCurrentEntries();
    touchActivity();
    return {
      ok: true,
      status: getStatus(),
      entries: getEntries(),
    };
  }

  function changeMasterPassword(oldPassword, newPassword) {
    if (!activeKey || !Array.isArray(unlockedEntries)) {
      return { ok: false, error: '请先解锁密码本后再修改主密码' };
    }
    const nextPwd = String(newPassword || '');
    if (nextPwd.length < 6) {
      return { ok: false, error: '新主密码长度至少需要 6 位' };
    }
    const env = readEnvelope();
    if (!env) return { ok: false, error: '密码本文件不存在' };
    let verifyKey = null;
    try {
      const curSalt = Buffer.from(String(env.salt || ''), 'base64');
      verifyKey = deriveKey(String(oldPassword || ''), curSalt, Number(env.iter) || KDF_ITER);
      decryptWithKey(verifyKey, env);
    } catch (_) {
      return { ok: false, error: '当前主密码不正确' };
    } finally {
      if (verifyKey) {
        try { verifyKey.fill(0); } catch (_) {}
      }
    }

    backupEnvelope('before-passwd-change', env);
    const newSalt = crypto.randomBytes(SALT_LEN);
    const newKey = deriveKey(nextPwd, newSalt, KDF_ITER);
    if (activeKey) {
      try { activeKey.fill(0); } catch (_) {}
    }
    if (activeSalt) {
      try { activeSalt.fill(0); } catch (_) {}
    }
    activeKey = newKey;
    activeSalt = newSalt;
    activeIter = KDF_ITER;
    persistCurrentEntries();
    touchActivity();
    return { ok: true, status: getStatus() };
  }

  function setAutoLockMinutes(minutes) {
    const num = Math.round(Number(minutes));
    if (!VALID_AUTOLOCK.has(num)) {
      return { ok: false, error: '仅支持 1 / 5 / 15 / 30 分钟' };
    }
    autoLockMinutes = num;
    saveAutoLockPref(num);
    if (activeKey) scheduleAutoLock();
    return { ok: true, status: getStatus() };
  }

  function applyRemoteEnvelope(remoteEnvelope) {
    if (!isValidEnvelope(remoteEnvelope)) {
      return { ok: false, error: '远端密码本密文格式无效' };
    }
    const current = readEnvelope();
    if (current) {
      backupEnvelope('before-cloud-pull', current);
    }
    const clean = {
      schema: VAULT_SCHEMA,
      kdf: KDF_NAME,
      iter: Number(remoteEnvelope.iter) || KDF_ITER,
      alg: ALG_NAME,
      salt: String(remoteEnvelope.salt),
      iv: String(remoteEnvelope.iv),
      tag: String(remoteEnvelope.tag),
      data: String(remoteEnvelope.data),
      entryCount: Math.max(0, Number(remoteEnvelope.entryCount) || 0),
      updatedAt: String(remoteEnvelope.updatedAt || new Date().toISOString()),
    };
    writeAtomic(filePath, JSON.stringify(clean, null, 2) + '\n');
    // 远端更新后自动上锁，确保用户下次查看时用主密码重新解密最新密文
    lock('cloud-updated');
    return { ok: true, status: getStatus() };
  }

  function exportEncryptedFile(destPath) {
    const env = readEnvelope();
    if (!env) return { ok: false, error: '尚未创建密码本' };
    fs.writeFileSync(destPath, JSON.stringify(env, null, 2) + '\n', 'utf8');
    return { ok: true, path: destPath };
  }

  function importEncryptedFile(srcPath) {
    try {
      const parsed = JSON.parse(fs.readFileSync(srcPath, 'utf8'));
      if (!isValidEnvelope(parsed)) {
        return { ok: false, error: '所选文件不是有效的加密密码本（saint-password-vault/v1）' };
      }
      return applyRemoteEnvelope(parsed);
    } catch (err) {
      return { ok: false, error: (err && err.message) || '读取加密备份失败' };
    }
  }

  function stop() {
    lock('shutdown');
  }

  return {
    getFilePath: () => filePath,
    getStatus,
    initVault,
    unlock,
    lock,
    touchActivity,
    getEntries,
    upsertEntry,
    deleteEntry,
    changeMasterPassword,
    setAutoLockMinutes,
    generatePassword,
    readEnvelope,
    isValidEnvelope,
    applyRemoteEnvelope,
    exportEncryptedFile,
    importEncryptedFile,
    stop,
  };
}

module.exports = {
  VAULT_SCHEMA,
  KDF_NAME,
  KDF_ITER,
  ALG_NAME,
  VALID_CATEGORIES,
  isValidEnvelope,
  generatePassword,
  createPasswordVault,
};
