'use strict';

/**
 * 登录态保管（FR-20）
 *
 * 现象：重启电脑后 DeepSeek 一定要求重新登录。
 * 实测定位：DeepSeek 网页既不用 Cookie 也不走 Chromium 的登录数据库，
 * 登录凭据全在 localStorage —— `userToken`（另加 settingsJwt / 设备号 smidV2）。
 * 扒它的 leveldb 能看到同一条 `userToken` 被写过两次：
 * 先是一个真实 token，后面又被写成 `{"value":null,...}`。
 *
 * 谁写的 null：页面自己。开机自启时网络还没起来，页面加载完就发了校验请求，
 * 请求失败 → 它认为登录已失效 → 把 token 清掉。于是每次「重启 → 掉登录 → 重扫二维码」。
 *
 * 所以修法分两层：
 *   1) 兜底：把 token 抄一份到自己的库里，页面下次启动前（preload，页面脚本之前）写回去；
 *   2) 治本：开机没网就别加载页面（见 windows.js 的 waitForNetwork），页面没跑就不会误清。
 *
 * 边界：只在「启动后的一小段窗口内」把 token 放回去，而且放回的次数有上限。
 * 用户在页面里主动点退出登录（或 token 真过期）时，绝不能把人硬拉回来 ——
 * 过了启动窗口还是 null，就把备份删掉，认这个登录态已经结束。
 */

const fs = require('fs');
const path = require('path');
const { app, safeStorage } = require('electron');
const { getSite, DEFAULT_SITE } = require('./sites');

/**
 * 需要备份的键（DeepSeek）。
 *
 * 前两个是身份凭据，后三个是设备指纹，缺了会被当成新设备。
 * 其他站点看 sites.js 的 authKeys：豆包 / 千问的登录态主要落在 Cookie 上，
 * 由 Electron 分区持久化负责，这里不逐键抄写。
 */
const AUTH_KEYS = ['userToken', 'settingsJwt', 'smidV2', 'hif_leim_cached', '__appKit_userInfo'];

/** 启动后多久之内算「开机加载」，可以尝试把 token 放回去 */
const BOOT_WINDOW_MS = 45000;
/** 一次运行里最多放回几次：超过就说明 token 确实失效了，别再跟页面较劲 */
const MAX_RESTORES = 3;
/** 备份多久算过期（凭据不会真的存这么久，过期就别再用了） */
const VAULT_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** 巡检间隔 */
const WATCH_MS = 8000;

/**
 * 读页面凭据。
 *
 * ⚠️ 必须区分「没有 token」和「还没法读」：
 * 翻页/重载的瞬间文档是空的，读出来自然什么都没有。如果把它当成「用户退出登录」，
 * 就会在外层把备份删掉 —— 而这次重载本身并不会丢登录态（localStorage 是跨重载的），
 * 于是表现为「备份悄悄没了，下次开机才发现又掉登录」。
 * 所以文档没就绪就直接返回空串，调用方跳过这一轮。
 */
const READ_SCRIPT_HEAD = `(() => {
  try {
    if (document.readyState === 'loading') return '';
    const host = String(location.hostname || '').toLowerCase();
    if (!__HOSTS__.some((d) => host === d || host.endsWith('.' + d))) return '';
    const out = {};
    for (const k of __KEYS__) {
      const v = localStorage.getItem(k);
      if (v) out[k] = v;
    }
    return JSON.stringify(out);
  } catch (e) {
    return '';
  }
})()`;

/** 按站点生成本地凭据读取脚本（域名、键名都来自 sites.js） */
function buildReadScript(site, keys) {
  return READ_SCRIPT_HEAD.replace('__HOSTS__', JSON.stringify(site.hosts || []))
    .replace('__KEYS__', JSON.stringify(keys));
}

/**
 * 页面存的凭据长这样：`{"value":"<token>","__version":"0"}`。
 * 退出登录后它会写成 `{"value":null,...}` —— 那也「有值」（非空字符串），
 * 不校验就会把「已退出」当成「已登录」抄进备份，下次开机再拿它去顶替空值。
 */
function usableToken(raw) {
  if (!raw || typeof raw !== 'string') return false;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && 'value' in parsed) {
      return typeof parsed.value === 'string' && parsed.value.length >= 16;
    }
  } catch (_) {
    /* 不是 JSON 就当裸 token 看 */
  }
  return raw.length >= 16;
}

function createAuthKeeper(opts = {}) {
  const site = getSite(opts.site) || getSite(DEFAULT_SITE);
  /** 本站点要抄写的键。豆包 / 千问为空 —— 它们靠 Cookie，不在这里兜底 */
  const keys = Array.isArray(site.authKeys) ? site.authKeys.slice() : [];
  /** 身份主键：判断「这份备份还算不算登录态」看它 */
  const tokenKey = keys[0] || 'userToken';
  const vaultEnabled = keys.length > 0;

  const getWebContents = opts.getWebContents || (() => null);
  const logger = opts.logger || (() => {});
  // 兼容升级：DeepSeek 沿用原来的文件名，别让老用户升完版本把自己的备份丢了
  const defaultFile =
    site.id === DEFAULT_SITE
      ? path.join(app.getPath('userData'), 'auth-vault.json')
      : path.join(app.getPath('userData'), `auth-vault-${site.id}.json`);
  const file = opts.file || defaultFile;

  /** { savedAt, values: { key: raw } } */
  let vault = null;
  let loaded = false;
  let timer = null;
  let restores = 0;
  let bootedAt = 0;
  let busy = false;
  let destroyed = false;

  function canEncrypt() {
    try {
      return Boolean(
        safeStorage &&
          typeof safeStorage.isEncryptionAvailable === 'function' &&
          safeStorage.isEncryptionAvailable()
      );
    } catch (_) {
      return false;
    }
  }

  function load() {
    if (loaded) return vault;
    loaded = true;
    try {
      const raw = fs.readFileSync(file, 'utf8');
      let parsed = JSON.parse(raw);
      if (parsed && parsed.encrypted === true && typeof parsed.data === 'string') {
        if (!canEncrypt()) return vault;
        const plain = safeStorage.decryptString(Buffer.from(parsed.data, 'base64'));
        parsed = JSON.parse(plain);
      }
      if (parsed && parsed.values && typeof parsed.values === 'object') {
        const age = Date.now() - (Number(parsed.savedAt) || 0);
        if (age >= 0 && age < VAULT_TTL_MS && usableToken(parsed.values[tokenKey])) {
          vault = { savedAt: Number(parsed.savedAt) || 0, values: parsed.values };
        }
      }
    } catch (_) {
      /* 没有备份 / 文件坏了都当没有 */
    }
    return vault;
  }

  function persist() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const json = JSON.stringify(vault);
      const body = canEncrypt()
        ? JSON.stringify({ encrypted: true, data: safeStorage.encryptString(json).toString('base64') })
        : json;
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, file);
    } catch (err) {
      logger('auth vault write failed', String(err && err.message));
    }
  }

  /** 备份里还缺哪些键（只补缺的，绝不覆盖页面上刚写的新值） */
  function pendingKeys() {
    if (!vaultEnabled) return [];
    const v = load();
    if (!v) return [];
    return keys.filter((k) => v.values[k]);
  }

  /** preload 在 document-start 同步取用：拿不到就返回空对象 */
  function snapshotForPage() {
    if (!vaultEnabled) return {};
    const v = load();
    if (!v || !usableToken(v.values[tokenKey])) return {};
    return { ...v.values };
  }

  function saveFromPage(values) {
    if (!vaultEnabled) return false;
    if (!values || !usableToken(values[tokenKey])) return false;
    const prev = load();
    const same =
      prev &&
      keys.every((k) => (prev.values[k] || '') === (values[k] || ''));
    if (same) return false;
    vault = { savedAt: Date.now(), values: { ...values } };
    loaded = true;
    persist();
    logger('auth vault saved', String(values[tokenKey]).length, 'chars');
    return true;
  }

  function drop(reason) {
    if (!vault) return;
    vault = null;
    loaded = true;
    try {
      fs.unlinkSync(file);
    } catch (_) {}
    logger('auth vault dropped:', reason);
  }

  async function readPage() {
    const wc = getWebContents();
    if (!wc || wc.isDestroyed()) return null;
    try {
      const raw = await wc.executeJavaScript(buildReadScript(site, keys), true);
      // 空串 = 文档还没就绪 / 不在 DeepSeek 域上：这一轮什么都不算
      if (!raw) return null;
      return JSON.parse(raw);
    } catch (_) {
      return null;
    }
  }

  async function tick() {
    if (destroyed || busy) return;
    if (!vaultEnabled) return; // 豆包 / 千问：没有要抄的键，别白跑
    busy = true;
    try {
      const values = await readPage();
      if (!values) return; // 页面还没就绪 / 正在跳转

      if (values[tokenKey]) {
        saveFromPage(values);
        return;
      }

      // 页面里没有凭据了。启动窗口内是我们兜底的地方，之后就是在跟用户较劲
      const inBoot = bootedAt && Date.now() - bootedAt < BOOT_WINDOW_MS;
      if (!inBoot) {
        drop('logged out after boot window');
        return;
      }
      if (restores >= MAX_RESTORES) {
        drop('token keeps getting cleared');
        return;
      }

      const v = load();
      if (!v) return;

      const missing = keys.filter((k) => v.values[k]);
      if (!missing.length) return;

      const wc = getWebContents();
      if (!wc || wc.isDestroyed()) return;
      restores += 1;
      logger('auth restore #' + restores, missing.join(','));
      const script = missing
        .map((k) => `localStorage.setItem(${JSON.stringify(k)}, ${JSON.stringify(v.values[k])});`)
        .join('\n');
      try {
        await wc.executeJavaScript(script, true);
        wc.reload();
      } catch (err) {
        logger('auth restore failed', String(err && err.message));
      }
    } finally {
      busy = false;
    }
  }

  /** 页面每次加载完都重新开一个启动窗口 */
  function noteLoaded() {
    bootedAt = Date.now();
    tick();
  }

  function start() {
    if (timer) return;
    if (!vaultEnabled) return; // 空转站点不挂定时器
    // 主进程刚起来时页面可能还没建好，先立刻试一次，之后匀速巡检
    timer = setInterval(tick, WATCH_MS);
    if (timer.unref) timer.unref();
    setTimeout(tick, 3000);
  }

  function stop() {
    destroyed = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  return {
    start,
    stop,
    noteLoaded,
    tick,
    snapshotForPage,
    /** 本站点是哪个 AI、有没有待备份的键 */
    site: () => site.id,
    isEnabled: () => vaultEnabled,
    /** 自测用 */
    getVault: () => (load() ? { ...vault } : null),
    getRestoreCount: () => restores,
    pendingKeys,
    filePath: () => file,
    saveForTest: (values) => saveFromPage(values),
    dropForTest: () => {
      drop('selftest cleanup');
      return true;
    },
  };
}

module.exports = { createAuthKeeper, AUTH_KEYS, BOOT_WINDOW_MS, MAX_RESTORES };
