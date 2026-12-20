'use strict';

/**
 * 云同步安全凭据与配置仓库（%APPDATA%/deepseek-floatball/cloud-vault.json）。
 *
 * 边界与安全：
 *   - 敏感凭据（Supabase Anon Key、Session Token、WebDAV 密码、端到端加密口令）
 *     优先经由 Electron safeStorage（Windows DPAPI）加密保存，绝不明文写入代码或日志。
 *   - getPublicState() 仅暴露脱敏布尔值（hasAnonKey / hasPassword / hasPassphrase），
 *     渲染层永远拿不到明文密钥。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const E2EE_MARKER = 2;
const E2EE_KDF = 'pbkdf2-sha256';
const E2EE_ITER = 100000;
const E2EE_ALG = 'aes-256-gcm';

function safeStorageApi() {
  try {
    const { safeStorage } = require('electron');
    if (safeStorage && typeof safeStorage.isEncryptionAvailable === 'function') {
      return safeStorage;
    }
  } catch (_) {}
  return null;
}

function protectSecret(plainText) {
  const val = String(plainText || '');
  if (!val) return '';
  const ss = safeStorageApi();
  if (ss && ss.isEncryptionAvailable()) {
    try {
      const buf = ss.encryptString(val);
      return `dpapi:${buf.toString('base64')}`;
    } catch (_) {}
  }
  return `b64:${Buffer.from(val, 'utf8').toString('base64')}`;
}

function unprotectSecret(encoded) {
  const raw = String(encoded || '');
  if (!raw) return '';
  if (raw.startsWith('dpapi:')) {
    const ss = safeStorageApi();
    if (!ss || !ss.isEncryptionAvailable()) return '';
    try {
      const buf = Buffer.from(raw.slice(6), 'base64');
      return ss.decryptString(buf);
    } catch (_) {
      return '';
    }
  }
  if (raw.startsWith('b64:')) {
    try {
      return Buffer.from(raw.slice(4), 'base64').toString('utf8');
    } catch (_) {
      return '';
    }
  }
  return raw;
}

function defaultVault() {
  return {
    version: 1,
    mode: 'offline', // 'offline' | 'online'
    supabase: {
      url: '',
      anonKeyEnc: '',
    },
    session: {
      user: null, // { id, email, name }
      expiresAt: 0,
      accessTokenEnc: '',
      refreshTokenEnc: '',
    },
    webdav: {
      enabled: false,
      provider: 'jianguoyun', // 'jianguoyun' | 'baidu_webdav' | 'quark_webdav' | 'custom_webdav'
      url: 'https://dav.jianguoyun.com/dav/',
      username: '',
      passwordEnc: '',
      remoteDir: '/隐藏式个人助手',
    },
    e2eeEnabled: false,
    e2eePassphraseEnc: '',
    scopes: {
      kanban: true,
      workbenchState: true,
      kb: false, // 默认关闭：保护可能含公司内部文档的知识库目录
      vault: true, // 默认开启：仅同步主密码 AES-256-GCM 密文信封（零知识）
    },
    autoSync: {
      onStartup: true,
      onChange: true,
      intervalMin: 10,
    },
    lastSync: {
      at: '',
      ok: true,
      summary: '尚未同步',
      details: [],
    },
  };
}

function normalizeVault(raw) {
  const base = defaultVault();
  const src = raw && typeof raw === 'object' ? raw : {};
  const sb = src.supabase && typeof src.supabase === 'object' ? src.supabase : {};
  const sess = src.session && typeof src.session === 'object' ? src.session : {};
  const dav = src.webdav && typeof src.webdav === 'object' ? src.webdav : {};
  const scopes = src.scopes && typeof src.scopes === 'object' ? src.scopes : {};
  const auto = src.autoSync && typeof src.autoSync === 'object' ? src.autoSync : {};
  const last = src.lastSync && typeof src.lastSync === 'object' ? src.lastSync : {};

  const validProviders = new Set(['jianguoyun', 'baidu_webdav', 'quark_webdav', 'custom_webdav']);
  const provider = validProviders.has(String(dav.provider || ''))
    ? String(dav.provider)
    : base.webdav.provider;

  const user =
    sess.user && typeof sess.user === 'object' && sess.user.id
      ? {
          id: String(sess.user.id),
          email: String(sess.user.email || ''),
          name: String(sess.user.name || ''),
        }
      : null;

  return {
    version: 1,
    mode: src.mode === 'online' ? 'online' : 'offline',
    supabase: {
      url: String(sb.url || '').trim().replace(/\/+$/, ''),
      anonKeyEnc: String(sb.anonKeyEnc || ''),
    },
    session: {
      user,
      expiresAt: Number(sess.expiresAt) || 0,
      accessTokenEnc: String(sess.accessTokenEnc || ''),
      refreshTokenEnc: String(sess.refreshTokenEnc || ''),
    },
    webdav: {
      enabled: Boolean(dav.enabled),
      provider,
      url: String(dav.url || base.webdav.url).trim(),
      username: String(dav.username || '').trim(),
      passwordEnc: String(dav.passwordEnc || ''),
      remoteDir: String(dav.remoteDir || base.webdav.remoteDir).trim() || '/隐藏式个人助手',
    },
    e2eeEnabled: Boolean(src.e2eeEnabled),
    e2eePassphraseEnc: String(src.e2eePassphraseEnc || ''),
    scopes: {
      kanban: scopes.kanban !== false,
      workbenchState: scopes.workbenchState !== false,
      kb: Boolean(scopes.kb),
      vault: scopes.vault !== false,
    },
    autoSync: {
      onStartup: auto.onStartup !== false,
      onChange: auto.onChange !== false,
      intervalMin: Math.max(0, Math.min(120, Number(auto.intervalMin ?? base.autoSync.intervalMin) || 0)),
    },
    lastSync: {
      at: String(last.at || ''),
      ok: last.ok !== false,
      summary: String(last.summary || '尚未同步'),
      details: Array.isArray(last.details) ? last.details.slice(0, 30) : [],
    },
  };
}

/**
 * 端到端加密：aes-256-gcm + PBKDF2-SHA256 密钥派生（与移动端 Web Crypto API 完全互通）。
 * @param {Buffer|string} plainInput
 * @param {string} passphrase
 * @returns {Buffer}
 */
function encryptData(plainInput, passphrase) {
  const pass = String(passphrase || '');
  if (!pass) {
    throw new Error('已开启端到端加密，但未设置加密口令');
  }
  const plainBuf = Buffer.isBuffer(plainInput) ? plainInput : Buffer.from(String(plainInput), 'utf8');
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const key = crypto.pbkdf2Sync(pass, salt, E2EE_ITER, 32, 'sha256');
  const cipher = crypto.createCipheriv(E2EE_ALG, key, iv);
  const encrypted = Buffer.concat([cipher.update(plainBuf), cipher.final()]);
  const tag = cipher.getAuthTag();

  return Buffer.from(
    JSON.stringify({
      __e2ee: E2EE_MARKER,
      alg: E2EE_ALG,
      kdf: E2EE_KDF,
      iter: E2EE_ITER,
      salt: salt.toString('base64'),
      iv: iv.toString('base64'),
      tag: tag.toString('base64'),
      data: encrypted.toString('base64'),
    }),
    'utf8'
  );
}

/**
 * 端到端解密：同时兼容 v2（PBKDF2-SHA256）与 v1（scrypt），非加密封包原样返回 Buffer。
 * @param {Buffer} rawBuf
 * @param {string} passphrase
 * @returns {Buffer}
 */
function decryptData(rawBuf, passphrase) {
  const buf = Buffer.isBuffer(rawBuf) ? rawBuf : Buffer.from(String(rawBuf || ''), 'utf8');
  const trimmed = buf.toString('utf8').trim();
  if (!trimmed.startsWith('{') || !trimmed.includes('"__e2ee"')) {
    return buf;
  }
  let envelope;
  try {
    envelope = JSON.parse(trimmed);
  } catch (_) {
    return buf;
  }
  if (!envelope || (envelope.__e2ee !== 1 && envelope.__e2ee !== 2) || envelope.alg !== E2EE_ALG) {
    return buf;
  }

  const pass = String(passphrase || '');
  if (!pass) {
    throw new Error('端到端加密口令未设置或不正确，无法解密云端数据');
  }

  try {
    const salt = Buffer.from(envelope.salt, 'base64');
    const iv = Buffer.from(envelope.iv, 'base64');
    const tag = Buffer.from(envelope.tag, 'base64');
    const data = Buffer.from(envelope.data, 'base64');
    const key =
      envelope.__e2ee === 2 || envelope.kdf === E2EE_KDF
        ? crypto.pbkdf2Sync(pass, salt, Number(envelope.iter) || E2EE_ITER, 32, 'sha256')
        : crypto.scryptSync(pass, salt, 32);
    const decipher = crypto.createDecipheriv(E2EE_ALG, key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(data), decipher.final()]);
  } catch (_) {
    throw new Error('端到端加密口令未设置或不正确，无法解密云端数据');
  }
}

function createCloudVault(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || process.cwd();
  const filePath = path.join(userDataDir, 'cloud-vault.json');

  let vault = loadFromDisk();

  function loadFromDisk() {
    try {
      if (!fs.existsSync(filePath)) return defaultVault();
      const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      return normalizeVault(raw);
    } catch (_) {
      return defaultVault();
    }
  }

  function saveToDisk() {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp`;
    const text = JSON.stringify(vault, null, 2) + '\n';
    fs.writeFileSync(tmp, text, 'utf8');
    try {
      fs.renameSync(tmp, filePath);
    } catch (_) {
      fs.writeFileSync(filePath, text, 'utf8');
      try {
        if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
      } catch (_) {}
    }
  }

  function update(mutator) {
    if (typeof mutator === 'function') {
      mutator(vault);
    }
    vault = normalizeVault(vault);
    saveToDisk();
    return getPublicState();
  }

  function getSecrets() {
    return {
      supabaseAnonKey: unprotectSecret(vault.supabase.anonKeyEnc),
      accessToken: unprotectSecret(vault.session.accessTokenEnc),
      refreshToken: unprotectSecret(vault.session.refreshTokenEnc),
      webdavPassword: unprotectSecret(vault.webdav.passwordEnc),
      e2eePassphrase: unprotectSecret(vault.e2eePassphraseEnc),
    };
  }

  function getPublicState() {
    const ss = safeStorageApi();
    const dpapiAvailable = Boolean(ss && ss.isEncryptionAvailable());
    const secrets = getSecrets();
    return {
      dpapi: dpapiAvailable,
      mode: vault.mode,
      supabase: {
        url: vault.supabase.url,
        hasAnonKey: Boolean(secrets.supabaseAnonKey),
      },
      session: {
        loggedIn: Boolean(vault.session.user && secrets.accessToken),
        user: vault.session.user,
        expiresAt: vault.session.expiresAt,
      },
      webdav: {
        enabled: vault.webdav.enabled,
        provider: vault.webdav.provider,
        url: vault.webdav.url,
        username: vault.webdav.username,
        hasPassword: Boolean(secrets.webdavPassword),
        remoteDir: vault.webdav.remoteDir,
      },
      e2eeEnabled: vault.e2eeEnabled,
      hasPassphrase: Boolean(secrets.e2eePassphrase),
      scopes: { ...vault.scopes },
      autoSync: { ...vault.autoSync },
      lastSync: { ...vault.lastSync },
    };
  }

  function getRawCopy() {
    return JSON.parse(JSON.stringify(vault));
  }

  return {
    getFilePath: () => filePath,
    getPublicState,
    getSecrets,
    getRawCopy,
    update,
    protectSecret,
  };
}

module.exports = {
  createCloudVault,
  encryptData,
  decryptData,
  protectSecret,
  unprotectSecret,
};
