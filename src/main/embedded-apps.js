'use strict';

/**
 * 内置应用（质量工程工作站 / 语境流利学）的 Electron 侧
 *
 *  1. saint-app:// 协议：把 apps/<id>/ 下的文件交给页面，越界一律 400。
 *  2. 宿主守卫：工作台窗口和独立窗口里，应用 iframe 只能在 saint-app:// 内跳转；
 *     window.open 一律拦下 —— 内置应用的地址改开独立窗口，http(s) 交给系统浏览器。
 *  3. 独立窗口：每个应用最多一个，关窗时把最后停留的页面还给工作台。
 *
 * 应用页面在 iframe 里，与 file:// 的工作台不同源，拿不到 preload 暴露的 saintWorkbench，
 * 也就碰不到本机文件、密码本这些桥接能力。
 *
 * 隔离边界是存储（localStorage / IndexedDB 按 origin 分）。Electron 的自定义协议不走 CORS，
 * 处理函数也看不到请求方，所以应用之间 fetch 得到对方的静态文件 —— 都是随应用带来的网页资源，不含用户数据。
 * 协议只注册在默认会话上，AI 网站所在的 persist: 分区里根本没有 saint-app://。
 */

const fs = require('fs');
const path = require('path');
const { pathToFileURL } = require('url');
const { BrowserWindow, ipcMain, net, protocol, screen, shell, webFrameMain } = require('electron');
const catalog = require('./embedded-apps-catalog');

/** 独立窗口的默认尺寸：英语是手机版式，窄而高；质量工作站是桌面报表，越大越好 */
const WINDOW_SIZE = {
  quality: { width: 1320, height: 880, minWidth: 900, minHeight: 600 },
  english: { width: 480, height: 880, minWidth: 360, minHeight: 560 },
};

const isHttpUrl = (url) => /^https?:\/\//i.test(String(url || ''));

let schemeRegistered = false;

/**
 * 声明 saint-app:// 的权限。必须在 app ready 之前、整个进程只调一次。
 * standard：按 host 分 origin（两个应用的存储互相隔离），相对路径照常解析；
 * secure：算安全上下文，麦克风、剪贴板这类 API 才肯开放；
 * supportFetchAPI / corsEnabled：英语应用用 fetch 读题库 JSON；stream：音频边下边播。
 */
function registerScheme() {
  if (schemeRegistered) return;
  schemeRegistered = true;
  protocol.registerSchemesAsPrivileged([
    {
      scheme: catalog.SCHEME,
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true },
    },
    {
      scheme: 'saint-face',
      privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true },
    },
  ]);
}

function createEmbeddedApps(options) {
  const opts = options || {};
  const appsRoot = opts.appsRoot;
  const rendererRoot = opts.rendererRoot;
  const iconPath = opts.iconPath;
  const getWorkbenchContents = opts.getWorkbenchContents || (() => null);
  const openExternal = opts.openExternal || ((url) => shell.openExternal(url).catch(() => {}));

  /** appId → 独立窗口 */
  const windows = new Map();
  /** appId → 最后停留的页面（已去掉查询串），内嵌与独立窗口共用 */
  const lastUrls = new Map();
  let appsCache = null;

  function apps() {
    if (!appsCache) appsCache = catalog.listApps(appsRoot);
    return appsCache;
  }

  function appInfo(appId) {
    const id = String(appId || '').toLowerCase();
    return apps().find((item) => item.id === id) || null;
  }

  /* ---------------- 协议 ---------------- */

  async function handleRequest(request) {
    const hit = catalog.resolveAppFile(appsRoot, request.url);
    if (!hit.ok) {
      return new Response(hit.status === 404 ? 'Not Found' : 'Bad Request', {
        status: hit.status,
        headers: { 'content-type': 'text/plain; charset=utf-8' },
      });
    }
    const range = catalog.parseRange(request.headers.get('range'), hit.size);
    if (range) return rangeResponse(hit, range);
    return net.fetch(pathToFileURL(hit.file).toString());
  }

  /**
   * Range 自己答：net.fetch(file://) 虽然只回请求的那一段，状态码却是 200、也没有 Content-Range，
   * 播放器会把这一段当成整个文件，拖进度条读到的是错位的数据。
   */
  async function rangeResponse(hit, range) {
    if (range.unsatisfiable) {
      return new Response(null, { status: 416, headers: { 'content-range': `bytes */${hit.size}` } });
    }
    const length = range.end - range.start + 1;
    const buffer = Buffer.alloc(length);
    const handle = await fs.promises.open(hit.file, 'r');
    try {
      await handle.read(buffer, 0, length, range.start);
    } finally {
      await handle.close();
    }
    return new Response(buffer, {
      status: 206,
      headers: {
        'content-type': catalog.contentTypeFor(hit.file),
        'content-length': String(length),
        'content-range': `bytes ${range.start}-${range.end}/${hit.size}`,
        'accept-ranges': 'bytes',
      },
    });
  }

  function registerProtocol() {
    if (protocol.isProtocolHandled(catalog.SCHEME)) return;
    protocol.handle(catalog.SCHEME, handleRequest);
  }

  /* ---------------- 宿主守卫 ---------------- */

  function notifyWorkbench(channel, payload) {
    const wc = getWorkbenchContents();
    if (!wc || wc.isDestroyed()) return;
    try {
      wc.send(channel, payload);
    } catch (_) {}
  }

  function routeOpen(url) {
    const info = catalog.parseAppUrl(url);
    if (info) {
      // 不在 window.open 的处理函数里直接建窗口，等这一轮事件结束
      setImmediate(() => openWindow(info.app.id, url));
    } else if (isHttpUrl(url)) {
      openExternal(url);
    }
  }

  /**
   * 宿主页（工作台 / 独立窗口外壳）通用守卫。
   * onAppNavigate 收到 { appId, url, label }：应用 iframe 每换一页报一次。
   */
  function guardHost(wc, onAppNavigate) {
    wc.setWindowOpenHandler(({ url }) => {
      routeOpen(url);
      return { action: 'deny' };
    });

    wc.on('will-frame-navigate', (details) => {
      const url = details.url;
      if (details.isMainFrame) {
        // 宿主页自己不该被导走（拖进来的文件、页面里的外链……），外链改走系统浏览器
        details.preventDefault();
        if (isHttpUrl(url)) openExternal(url);
        return;
      }
      if (catalog.isAllowedFrameUrl(url)) return;
      details.preventDefault();
      // 只有应用页本身往外跳（点了外链）才交给系统浏览器；
      // 应用里再嵌的外部 iframe 直接拦掉，否则一打开那一页就会自己弹出浏览器
      const frame = details.frame;
      const isAppPage = Boolean(frame && frame.parent && !frame.parent.parent);
      if (isAppPage && isHttpUrl(url)) openExternal(url);
    });

    wc.on('did-frame-navigate', (_event, url, _code, _status, isMainFrame, processId, routingId) => {
      if (isMainFrame) return;
      let frame = null;
      try {
        frame = webFrameMain.fromId(processId, routingId);
      } catch (_) {
        frame = null;
      }
      // 只认宿主页的直接子框架：应用页面里自己再嵌的 iframe 不算「应用换了页」
      if (!frame || !frame.parent || frame.parent.parent) return;
      const stable = catalog.stableAppUrl(url);
      if (!stable) return;
      const info = catalog.parseAppUrl(stable);
      const app = appInfo(info.app.id);
      lastUrls.set(info.app.id, stable);
      onAppNavigate({
        appId: info.app.id,
        url: stable,
        label: catalog.labelForUrl(stable, app ? app.modules : []),
      });
    });
  }

  function attachWorkbench(wc) {
    guardHost(wc, (nav) => {
      if (!wc.isDestroyed()) wc.send('workbench:apps-nav', { ...nav, where: 'inline' });
    });
  }

  /* ---------------- 独立窗口 ---------------- */

  function fitToScreen(size) {
    let area;
    try {
      area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    } catch (_) {
      area = screen.getPrimaryDisplay().workArea;
    }
    const width = Math.max(size.minWidth, Math.min(size.width, area.width - 40));
    const height = Math.max(size.minHeight, Math.min(size.height, area.height - 40));
    return {
      width,
      height,
      x: Math.round(area.x + Math.max(0, (area.width - width) / 2)),
      y: Math.round(area.y + Math.max(0, (area.height - height) / 2)),
    };
  }

  function openWindow(appId, url) {
    const app = appInfo(appId);
    if (!app) return { ok: false, error: '没有这个内置应用' };
    if (!app.installed) return { ok: false, error: '这个应用还没同步进工作台（npm run sync:apps）' };

    const existing = windows.get(app.id);
    if (existing && !existing.isDestroyed()) {
      if (existing.isMinimized()) existing.restore();
      existing.show();
      existing.focus();
      return { ok: true, reused: true, url: lastUrls.get(app.id) || app.entryUrl };
    }

    const target = catalog.stableAppUrl(url, app.id) || lastUrls.get(app.id) || app.entryUrl;
    const size = WINDOW_SIZE[app.id] || WINDOW_SIZE.quality;
    const win = new BrowserWindow({
      ...fitToScreen(size),
      minWidth: size.minWidth,
      minHeight: size.minHeight,
      show: false,
      title: app.fullName,
      backgroundColor: '#f4f5f7',
      icon: iconPath,
      // 菜单栏藏起来，但保留默认快捷键（Ctrl+R 刷新、Ctrl+= 放大）
      autoHideMenuBar: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    windows.set(app.id, win);
    lastUrls.set(app.id, target);

    guardHost(win.webContents, (nav) => {
      if (!win.isDestroyed()) win.setTitle(nav.label ? `${app.name} · ${nav.label}` : app.fullName);
      notifyWorkbench('workbench:apps-nav', { ...nav, where: 'window' });
    });
    // 标题按模块名在上面设；外壳页自己的 <title> 不该把它盖掉
    win.on('page-title-updated', (event) => event.preventDefault());
    win.once('ready-to-show', () => {
      if (!win.isDestroyed()) win.show();
    });
    win.on('closed', () => {
      if (windows.get(app.id) === win) windows.delete(app.id);
      notifyWorkbench('workbench:apps-window', { appId: app.id, open: false, url: lastUrls.get(app.id) || '' });
    });

    win.loadFile(path.join(rendererRoot, 'app-host', 'index.html'), {
      query: { app: app.id, src: target },
    });
    notifyWorkbench('workbench:apps-window', { appId: app.id, open: true, url: target });
    return { ok: true, url: target };
  }

  /** wasOpen 为 false 时不会再有 closed 通知，渲染层得自己把应用放回工作台 */
  function closeWindow(appId) {
    const id = String(appId || '').toLowerCase();
    const win = windows.get(id);
    const wasOpen = Boolean(win && !win.isDestroyed());
    if (wasOpen) win.close();
    return { ok: true, wasOpen, url: lastUrls.get(id) || '' };
  }

  function isWindowOpen(appId) {
    const win = windows.get(appId);
    return Boolean(win && !win.isDestroyed());
  }

  function getWindows() {
    return [...windows.values()].filter((win) => win && !win.isDestroyed());
  }

  /* ---------------- IPC ---------------- */

  function registerIpc() {
    ipcMain.handle('workbench:apps-list', () => {
      // 每次都重读清单：npm run sync:apps 之后不重启也能看到新版本号
      appsCache = null;
      return {
        ok: true,
        apps: apps().map((app) => ({
          ...app,
          windowOpen: isWindowOpen(app.id),
          lastUrl: lastUrls.get(app.id) || '',
        })),
      };
    });

    ipcMain.handle('workbench:apps-open-window', (_event, payload) => {
      const p = payload || {};
      return openWindow(p.appId, p.url);
    });

    ipcMain.handle('workbench:apps-close-window', (_event, payload) => closeWindow((payload || {}).appId));

    // 只开清单里记下的来源目录，不接受渲染层传来的路径
    ipcMain.handle('workbench:apps-open-source', async (_event, payload) => {
      const app = appInfo((payload || {}).appId);
      if (!app) return { ok: false, error: '没有这个内置应用' };
      const target = app.source && fs.existsSync(app.source) ? app.source : path.join(appsRoot, app.id);
      const error = await shell.openPath(target);
      return error ? { ok: false, error } : { ok: true, path: target };
    });
  }

  function destroy() {
    for (const win of getWindows()) win.destroy();
    windows.clear();
  }

  return {
    registerProtocol,
    registerIpc,
    attachWorkbench,
    openWindow,
    closeWindow,
    getWindows,
    destroy,
  };
}

module.exports = { registerScheme, createEmbeddedApps };
