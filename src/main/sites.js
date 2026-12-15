'use strict';

/**
 * AI 站点表（FR-21）
 *
 * 三家网页版 AI 的入口、域名白名单、独立存储分区与品牌色。
 * 加一家 = 加一条配置，window/index 两层都不需要改判断逻辑。
 *
 * 三条硬约束，改动前先看清楚：
 *
 * 1) `partition` 一旦上线就不能改。
 *    Chromium 的 localStorage / Cookie 全部挂在分区目录下，改名字等于换了一个浏览器 ——
 *    用户已经登录过的站点会集体掉线。deepseek 的 `persist:deepseek` 是 v1.0 就写进
 *    安装包的，只能沿用，不能「顺手统一成 persist:ai-deepseek」。
 *
 * 2) `hosts` 是「允许留在面板内的域」，`loginHosts` 是「登录跳转必经的域」。
 *    前者判断站内跳转，后者只为了别把登录页甩到系统浏览器 —— 阿里系的登录
 *    会跳到 passport.aliyun.com / login.taobao.com，不在白名单里就永远登不进去。
 *
 * 3) `authKeys` 非空的站点才会启用 localStorage 备份（见 auth.js）。
 *    豆包 / 千问的登录态主要落在 Cookie 上，由 Electron 的分区持久化 +
 *    退出前 flushSession 负责，不需要也不太适合逐键抄写。
 */

const SITES = [
  {
    id: 'deepseek',
    label: 'DeepSeek',
    short: 'DS',
    home: 'https://chat.deepseek.com/',
    /** 只用来探活（HEAD 一次），不必是最终页面 */
    probeUrl: 'https://chat.deepseek.com/',
    partition: 'persist:deepseek',
    hosts: ['deepseek.com'],
    loginHosts: [],
    accent: '#4d6bfe',
    /** 登录凭据全在 localStorage，需要备份兜底 */
    authKeys: ['userToken', 'settingsJwt', 'smidV2', 'hif_leim_cached', '__appKit_userInfo'],
  },
  {
    id: 'doubao',
    label: '豆包',
    short: '豆',
    home: 'https://www.doubao.com/chat/',
    probeUrl: 'https://www.doubao.com/chat/',
    partition: 'persist:doubao',
    hosts: ['doubao.com'],
    loginHosts: ['doubao.com', 'volces.com'],
    accent: '#2f6bff',
    authKeys: [],
  },
  {
    id: 'qianwen',
    label: '千问',
    short: '千',
    home: 'https://www.qianwen.com/',
    probeUrl: 'https://www.qianwen.com/',
    partition: 'persist:qianwen',
    /** 千问主站 + 阿里系登录域：登录必须留在面板内，否则 Cookie 写不进这个分区 */
    hosts: ['qianwen.com'],
    loginHosts: [
      'qianwen.com',
      'aliyun.com',
      'taobao.com',
      'alipay.com',
      'alibaba.com',
      'aliyuncs.com',
    ],
    accent: '#6b5cff',
    authKeys: [],
  },
];

const SITE_IDS = SITES.map((s) => s.id);
const DEFAULT_SITE = 'deepseek';

/** 按 id 取站点；未知 id 返回 null（调用方决定回退） */
function getSite(id) {
  if (!id) return null;
  return SITES.find((s) => s.id === id) || null;
}

/** 把任意脏值收敛成合法站点 id */
function normalizeSite(id) {
  return getSite(id) ? id : DEFAULT_SITE;
}

/** hostname 是否属于某个域（含子域） */
function hostMatches(hostname, domain) {
  const h = String(hostname || '').toLowerCase();
  const d = String(domain || '').toLowerCase();
  if (!h || !d) return false;
  return h === d || h.endsWith('.' + d);
}

/** 站内导航是否允许留在面板里（含登录跳转域） */
function isHostAllowed(site, hostname) {
  if (!site) return false;
  const all = [...(site.hosts || []), ...(site.loginHosts || [])];
  return all.some((d) => hostMatches(hostname, d));
}

/** 是否主站域（不含登录跳转域）：判断「当前是不是在目标站点上」 */
function isPrimaryHost(site, hostname) {
  if (!site) return false;
  return (site.hosts || []).some((d) => hostMatches(hostname, d));
}

module.exports = {
  SITES,
  SITE_IDS,
  DEFAULT_SITE,
  getSite,
  normalizeSite,
  hostMatches,
  isHostAllowed,
  isPrimaryHost,
};
