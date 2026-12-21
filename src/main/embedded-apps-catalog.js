'use strict';

/**
 * 内置应用目录 —— 纯函数，不依赖 Electron，test/embedded-apps.test.js 直接覆盖。
 *
 * 两个原本独立的网页应用复制进 apps/<id>/（npm run sync:apps），
 * 由主进程注册的 saint-app:// 协议提供给工作台：
 *   quality —— 质量工程全栈工作站（多页静态 HTML，数据在 localStorage）
 *   english —— 语境流利学 FluentPath（Vite 构建产物，数据在 IndexedDB）
 *
 * 一个应用一个 host（saint-app://quality/、saint-app://english/）：
 * 浏览器按 origin 隔离存储，两个应用之间、应用与工作台自己的 localStorage 之间互不可见。
 * 所以 id 一旦上线就不能改 —— 改了等于换了 origin，用户在里面攒的数据全部「消失」。
 */

const fs = require('fs');
const path = require('path');

const SCHEME = 'saint-app';
const MANIFEST_FILE = 'manifest.json';
const MANIFEST_SCHEMA = 'saint-embedded-apps/v1';

const EMBEDDED_APPS = [
  {
    id: 'quality',
    name: '质量工程工作站',
    fullName: 'Saint 质量工程全栈工作站',
    entry: 'index.html',
    entryLabel: '总控门户',
    source: {
      dir: 'D:\\AI项目\\为了周额度不浪费做的一些事情',
      env: 'SAINT_APP_SRC_QUALITY',
      webDir: '',
      // 只带网页本体：批处理、Python 脚本、样例表格与 docx 手册不进工作台（也过不了 Gitee 门禁）
      include: ['index.html', 'modules', 'assets'],
      exclude: [],
      version: { kind: 'title', file: 'index.html' },
    },
  },
  {
    id: 'english',
    name: '语境流利学',
    fullName: '语境流利学 FluentPath',
    entry: 'index.html',
    entryLabel: '',
    source: {
      dir: 'D:\\AI项目\\外语学习机',
      env: 'SAINT_APP_SRC_ENGLISH',
      webDir: 'app/dist',
      include: null,
      // 离线缓存脚本只适合手机 PWA；放进工作台会把旧版本钉在缓存里，同步了也看不到新内容
      exclude: ['sw.js'],
      // dist 比这些源码旧，说明改完没重新 npm run build
      buildInputs: ['app/src', 'app/public', 'app/index.html'],
      version: { kind: 'release', dir: 'release' },
    },
  },
];

function getApp(id) {
  const key = String(id || '').toLowerCase();
  return EMBEDDED_APPS.find((item) => item.id === key) || null;
}

function appBaseUrl(id) {
  return `${SCHEME}://${id}/`;
}

/** 单个路径段是否安全：不能是 . / ..，不能藏斜杠、反斜杠、盘符冒号或 NUL */
function isSafeSegment(seg) {
  return Boolean(seg) && seg !== '.' && seg !== '..' && !/[\\/:\0]/.test(seg);
}

/** 相对路径拆段；任何能逃出应用目录的写法返回 null */
function splitRelPath(relPath) {
  const segments = String(relPath || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((seg) => seg !== '' && seg !== '.');
  return segments.every(isSafeSegment) ? segments : null;
}

function appUrl(id, relPath) {
  const app = getApp(id);
  if (!app) return '';
  const segments = splitRelPath(relPath);
  if (!segments) return '';
  return appBaseUrl(app.id) + segments.map(encodeURIComponent).join('/');
}

function entryUrl(id) {
  const app = getApp(id);
  return app ? appUrl(app.id, app.entry) : '';
}

/**
 * 解析 saint-app:// 地址 → { app, segments, relPath, search, hash }。
 *
 * 逐段解码再逐段检查：URL 解析器只会消掉字面的 `..` 与 `%2e%2e`，
 * `a%2F..%2F..%2Fx`、`..%5Cx` 这类编码斜杠会原样留在一段里，解码后才露出上级目录。
 * 不是本协议、未知应用、带端口或账号的地址一律返回 null。
 */
function parseAppUrl(url) {
  let parsed;
  try {
    parsed = new URL(String(url || ''));
  } catch (_) {
    return null;
  }
  if (parsed.protocol !== `${SCHEME}:`) return null;
  if (parsed.port || parsed.username || parsed.password) return null;
  const app = getApp(parsed.hostname);
  if (!app) return null;

  const segments = [];
  for (const raw of parsed.pathname.split('/')) {
    if (!raw) continue;
    let seg;
    try {
      seg = decodeURIComponent(raw);
    } catch (_) {
      return null;
    }
    if (seg === '.') continue;
    if (!isSafeSegment(seg)) return null;
    segments.push(seg);
  }
  return { app, segments, relPath: segments.join('/'), search: parsed.search, hash: parsed.hash };
}

function safeStat(fsx, file) {
  try {
    return fsx.statSync(file);
  } catch (_) {
    return null;
  }
}

/** 地址 → 应用目录里的文件。目录取其中的 index.html；越界 400，不存在 404 */
function resolveAppFile(appsRoot, url, fsImpl) {
  const fsx = fsImpl || fs;
  const info = parseAppUrl(url);
  if (!info) return { ok: false, status: 400, error: 'bad-url' };

  const root = path.resolve(appsRoot, info.app.id);
  let file = path.resolve(root, ...info.segments);
  if (file !== root && !file.startsWith(root + path.sep)) {
    return { ok: false, status: 400, error: 'outside-root' };
  }
  let stat = safeStat(fsx, file);
  if (stat && stat.isDirectory()) {
    file = path.join(file, 'index.html');
    stat = safeStat(fsx, file);
  }
  if (!stat || !stat.isFile()) return { ok: false, status: 404, error: 'not-found' };
  return { ok: true, appId: info.app.id, file, size: stat.size };
}

/**
 * 解析单段 Range 请求头（音频拖进度条靠它）。
 *   { start, end }        → 返回 206 这一段（end 含）
 *   { unsatisfiable: true } → 416
 *   null                  → 不认识的写法（多段、坏格式）：忽略，整份返回 200
 */
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/i.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    const suffix = Number(m[2]);
    if (!suffix) return { unsatisfiable: true };
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(m[1]);
    if (m[2] !== '' && Number(m[2]) < start) return null;
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (!Number.isSafeInteger(start) || start >= size) return { unsatisfiable: true };
  return { start, end };
}

const CONTENT_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.htm': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.pdf': 'application/pdf',
};

/** 分段响应要自己写 Content-Type；整份响应交给 net.fetch(file://) 自己判断 */
function contentTypeFor(file) {
  return CONTENT_TYPES[path.extname(String(file || '')).toLowerCase()] || 'application/octet-stream';
}

/**
 * 只保留「哪个页面」：去掉查询串和锚点。
 * 恢复上次页面、交给独立窗口时都用它 —— `02_8d_workbench.html?from=mes` 这种一次性参数
 * 原样带过去，会在每次打开时把 MES 数据重新导一遍。
 * 传 appId 时，不属于该应用的地址返回空串。
 */
function stableAppUrl(url, appId) {
  const info = parseAppUrl(url);
  if (!info) return '';
  if (appId && info.app.id !== String(appId).toLowerCase()) return '';
  return appBaseUrl(info.app.id) + info.segments.map(encodeURIComponent).join('/');
}

/** 应用 iframe 里允许跳到哪：本协议的已知应用，外加浏览器内部的几种地址（下载用的 blob 等） */
function isAllowedFrameUrl(url) {
  const value = String(url || '');
  if (/^(about:(blank|srcdoc)|blob:|data:)/i.test(value)) return true;
  return Boolean(parseAppUrl(value));
}

/** 地址 → 给人看的位置：质量工作站报模块名，入口页报 entryLabel，其他退回文件名 */
function labelForUrl(url, modules) {
  const info = parseAppUrl(url);
  if (!info) return '';
  const rel = info.relPath || info.app.entry;
  if (rel === info.app.entry) return info.app.entryLabel || '';
  const hit = (modules || []).find((item) => item && item.file === rel);
  if (hit) return String(hit.title || '');
  const base = info.segments[info.segments.length - 1] || '';
  return base.replace(/\.html?$/i, '');
}

/**
 * 从质量工作站 assets/common.js 的 SUITE_CATALOG 摘出模块清单。
 * 只认 id / group / title / sub / file 这几个单引号字段；格式变了就少几条或返回空数组，
 * 由同步脚本对照 modules/ 目录报警，不会悄悄带着残缺清单上线。
 */
function extractSuiteModules(jsText) {
  const text = String(jsText || '');
  const start = text.indexOf('SUITE_CATALOG');
  if (start < 0) return [];
  const end = text.indexOf('];', start);
  const block = text.slice(start, end > start ? end : undefined);
  const re = /\{\s*id:\s*'([^']*)',\s*group:\s*'([^']*)',\s*title:\s*'([^']*)',\s*sub:\s*'([^']*)',\s*file:\s*'([^']*)'/g;
  const out = [];
  let m;
  while ((m = re.exec(block))) {
    const file = m[5].replace(/\\/g, '/');
    if (!splitRelPath(file)) continue;
    out.push({ id: m[1], group: m[2], title: m[3], sub: m[4], file });
  }
  return out;
}

/** 「Saint 质量工程全栈指挥舱 v3.0 · …」→ '3.0' */
function versionFromTitle(html) {
  const title = /<title>([^<]*)<\/title>/i.exec(String(html || ''));
  const hit = title && /\bv(\d+(?:\.\d+){1,2})\b/i.exec(title[1]);
  return hit ? hit[1] : '';
}

function compareVersions(a, b) {
  const pa = String(a || '').split('.').map((n) => Number(n) || 0);
  const pb = String(b || '').split('.').map((n) => Number(n) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff) return diff > 0 ? 1 : -1;
  }
  return 0;
}

/** 发布目录里的安装包名 → 最高版本号（FluentPath-v1.0.1.apk → '1.0.1'） */
function versionFromReleaseNames(names) {
  let best = '';
  for (const name of names || []) {
    const hit = /-v(\d+\.\d+\.\d+)\.apk$/i.exec(String(name));
    if (hit && (!best || compareVersions(hit[1], best) > 0)) best = hit[1];
  }
  return best;
}

function readManifest(appsRoot, fsImpl) {
  const fsx = fsImpl || fs;
  try {
    const data = JSON.parse(fsx.readFileSync(path.join(appsRoot, MANIFEST_FILE), 'utf8'));
    if (!data || data.schema !== MANIFEST_SCHEMA || !data.apps || typeof data.apps !== 'object') return null;
    return data;
  } catch (_) {
    return null;
  }
}

/** 给渲染层的清单：静态目录 + 同步时记下的版本、模块、来源目录 */
function listApps(appsRoot, fsImpl) {
  const fsx = fsImpl || fs;
  const manifest = readManifest(appsRoot, fsx);
  return EMBEDDED_APPS.map((app) => {
    const meta = (manifest && manifest.apps[app.id]) || {};
    const entryStat = safeStat(fsx, path.join(appsRoot, app.id, app.entry));
    return {
      id: app.id,
      name: app.name,
      fullName: app.fullName,
      baseUrl: appBaseUrl(app.id),
      entry: app.entry,
      entryUrl: entryUrl(app.id),
      entryLabel: app.entryLabel || '',
      installed: Boolean(entryStat && entryStat.isFile()),
      version: String(meta.version || ''),
      syncedAt: String(meta.syncedAt || ''),
      source: String(meta.source || ''),
      files: Number(meta.files) || 0,
      bytes: Number(meta.bytes) || 0,
      modules: Array.isArray(meta.modules) ? meta.modules : [],
      stats: meta.stats && typeof meta.stats === 'object' ? meta.stats : {},
    };
  });
}

module.exports = {
  SCHEME,
  MANIFEST_FILE,
  MANIFEST_SCHEMA,
  EMBEDDED_APPS,
  getApp,
  appBaseUrl,
  appUrl,
  entryUrl,
  splitRelPath,
  parseAppUrl,
  resolveAppFile,
  parseRange,
  contentTypeFor,
  stableAppUrl,
  isAllowedFrameUrl,
  labelForUrl,
  extractSuiteModules,
  versionFromTitle,
  versionFromReleaseNames,
  compareVersions,
  readManifest,
  listApps,
};
