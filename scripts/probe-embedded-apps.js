'use strict';

/**
 * 内置应用探针（质量工程工作站 / 语境流利学）
 *
 *   node scripts/run.js scripts/probe-embedded-apps.js
 *
 * 用临时 userData 起一个真的工作台窗口（不碰日常数据；提醒端口换成 17399，项目根指向空目录），逐项验：
 *   1. 侧栏进「质量工作站」：iframe 加载 saint-app://quality/，公共脚本在，存储与工作台隔离，碰不到桥
 *   2. 模块下拉跳转 → 面包屑跟着变；带查询串的页面只记去掉查询串的地址
 *   3. 安全：导不走工作台、外链交给系统浏览器、编码越界 400、读不了 file://、AI 网站的分区碰不到 saint-app://
 *   4. 英语：题库 JSON、音频清单、Range 请求、IndexedDB、麦克风权限策略；两个应用的存储互不相通
 *   5. 独立窗口：内嵌那份先撤掉；窗口里读得到内嵌时写的数据；收回后重新嵌入、读得到窗口里写的数据
 *   另外两个应用各点一次「导出备份」，确认下载能存成 JSON（换机搬数据靠它）
 *   6. 新文件配旧主进程（装完没重开）：提示重开，而不是「还没同步」
 * 截图写到 _shots/embedded-*.png，逐项结果写到 _shots/embedded-probe.json（PowerShell 有时不回显 stdout）。
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain, session } = require('electron');

const ROOT = path.join(__dirname, '..');
const SHOTS = path.join(ROOT, '_shots');
const TMP_PARENT = path.join(ROOT, '_tmp');
fs.mkdirSync(TMP_PARENT, { recursive: true });
const TMP = fs.mkdtempSync(path.join(TMP_PARENT, 'probe-embedded-'));
app.setPath('userData', path.join(TMP, 'userData'));
// 探针窗口抢不到前台、常被编辑器盖住：Windows 的遮挡检测会让它停画，截图就只剩旧帧或空帧
app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
app.commandLine.appendSwitch('disable-backgrounding-occluded-windows');

const { registerScheme, createEmbeddedApps } = require('../src/main/embedded-apps');
const { createWorkbench } = require('../src/main/workbench');
const projectScanner = require('../src/main/project-scanner');

// 和正式入口一样：协议权限必须在 ready 之前声明
registerScheme();

const results = [];
const externalOpened = [];
const downloads = [];
/** 只记录、不判对错的观察 */
const notes = {};

function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail: detail === undefined ? '' : detail });
  const text = detail === undefined ? '' : `  → ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
  console.log(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${text}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** 轮询到 fn 返回真值；超时返回最后一次的（假）值 */
async function waitFor(fn, timeout = 8000, step = 120) {
  const end = Date.now() + timeout;
  let last = null;
  while (Date.now() < end) {
    try {
      last = await fn();
      if (last) return last;
    } catch (_) {
      last = null;
    }
    await sleep(step);
  }
  return last;
}

const js = (wc, code) => wc.executeJavaScript(code, true);
const fjs = (frame, code) => frame.executeJavaScript(code, true);

/** 宿主页的直接子框架里，属于这个应用的那个 */
function appFrame(wc, appId) {
  if (!wc || wc.isDestroyed()) return null;
  return wc.mainFrame.frames.find((frame) => frame.url.startsWith(`saint-app://${appId}/`)) || null;
}

async function loadedAppFrame(wc, appId, urlPart) {
  return waitFor(async () => {
    const frame = appFrame(wc, appId);
    if (!frame || (urlPart && !frame.url.includes(urlPart))) return null;
    const state = await fjs(frame, 'document.readyState');
    return state === 'complete' ? frame : null;
  }, 15000);
}

/** 等某个文件名的下载完成，读出来当 JSON 解析 */
async function downloadedJson(pattern) {
  const item = await waitFor(() => downloads.find((d) => pattern.test(d.name)) || null, 8000);
  if (!item) return { ok: false, detail: 'timeout' };
  try {
    const data = JSON.parse(fs.readFileSync(item.file, 'utf8'));
    return { ok: item.state === 'completed', data, detail: { name: item.name, state: item.state } };
  } catch (err) {
    return { ok: false, detail: { name: item.name, state: item.state, error: err.message } };
  }
}

async function crumbIncludes(wc, text) {
  return waitFor(async () => {
    const crumb = await js(wc, "document.getElementById('crumb').textContent");
    return crumb.includes(text) ? crumb : '';
  }, 6000);
}

/**
 * 截图；给了 selector 就顺带数一数那块区域在截图里有几种颜色。
 * 应用 iframe 是跨源的独立进程，DOM 检查看不出它有没有真的画上屏 —— 一片纯色就是没画出来。
 */
async function shot(win, name, selector) {
  const wc = win.webContents;
  // 刚切完视图时第一次截到的可能是上一帧：先要一帧，等它画完再截
  wc.invalidate();
  await wc.capturePage();
  await sleep(400);
  const image = await wc.capturePage();
  const png = image.toPNG();
  fs.mkdirSync(SHOTS, { recursive: true });
  fs.writeFileSync(path.join(SHOTS, name), png);
  notes.shots = { ...notes.shots, [name]: png.length };
  if (!selector || image.isEmpty()) return 0;

  const rect = await js(
    wc,
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return null;
      const r = el.getBoundingClientRect();
      return { x: r.left, y: r.top, width: r.width, height: r.height, vw: innerWidth, vh: innerHeight };
    })()`
  );
  if (!rect || rect.width < 50 || rect.height < 50) return 0;
  const size = image.getSize();
  const bitmap = image.toBitmap();
  const sx = size.width / rect.vw;
  const sy = size.height / rect.vh;
  const colors = new Set();
  const GRID = 24;
  for (let i = 0; i < GRID; i += 1) {
    for (let j = 0; j < GRID; j += 1) {
      const x = Math.min(size.width - 1, Math.floor((rect.x + (rect.width * (i + 0.5)) / GRID) * sx));
      const y = Math.min(size.height - 1, Math.floor((rect.y + (rect.height * (j + 0.5)) / GRID) * sy));
      colors.add(bitmap.readUInt32LE((y * size.width + x) * 4));
    }
  }
  return colors.size;
}

const IDB_READ = `new Promise((resolve) => {
  const req = indexedDB.open('__probe_db', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('kv');
  req.onsuccess = () => {
    const db = req.result;
    const get = db.transaction('kv').objectStore('kv').get('marker');
    get.onsuccess = () => { db.close(); resolve(get.result || null); };
    get.onerror = () => resolve('get-error');
  };
  req.onerror = () => resolve('open-error');
})`;

const IDB_WRITE = (value) => `new Promise((resolve) => {
  const req = indexedDB.open('__probe_db', 1);
  req.onupgradeneeded = () => req.result.createObjectStore('kv');
  req.onsuccess = () => {
    const db = req.result;
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(${JSON.stringify(value)}, 'marker');
    tx.oncomplete = () => { db.close(); resolve('ok'); };
    tx.onerror = () => resolve('tx-error');
  };
  req.onerror = () => resolve('open-error');
})`;

app.on('window-all-closed', () => {
  /* 独立窗口关掉时不退出，由探针自己收尾 */
});

setTimeout(() => {
  console.log('  FAIL  探针超时（150s）');
  app.exit(2);
}, 150000);

app.whenReady().then(async () => {
  let embeddedApps = null;
  let wb = null;

  try {
    // 应用的「导出备份」走 <a download>：正式版弹另存为，这里接住存进临时目录
    session.defaultSession.on('will-download', (_event, item) => {
      const target = path.join(TMP, 'downloads', item.getFilename());
      fs.mkdirSync(path.dirname(target), { recursive: true });
      item.setSavePath(target);
      item.once('done', (_e, state) => downloads.push({ name: item.getFilename(), state, file: target }));
    });

    const projectsRoot = path.join(TMP, 'projects');
    const kbRoot = path.join(TMP, 'kb');
    fs.mkdirSync(projectsRoot, { recursive: true });
    fs.mkdirSync(kbRoot, { recursive: true });
    // 打开工作台会顺手扫项目根：指到空目录，别去扫真实的 D:\AI项目
    projectScanner.setProjectsRoot(app, projectsRoot);

    embeddedApps = createEmbeddedApps({
      appsRoot: path.join(ROOT, 'apps'),
      rendererRoot: path.join(ROOT, 'src', 'renderer'),
      iconPath: path.join(ROOT, 'assets', 'icon.png'),
      getWorkbenchContents: () => {
        const win = wb && wb.getWindow();
        return win && !win.isDestroyed() ? win.webContents : null;
      },
      // 不真开系统浏览器，只记下来
      openExternal: (url) => externalOpened.push(url),
    });
    embeddedApps.registerProtocol();
    embeddedApps.registerIpc();

    wb = createWorkbench({
      reminderPort: 17399,
      rendererRoot: path.join(ROOT, 'src', 'renderer'),
      preloadRoot: path.join(ROOT, 'src', 'preload'),
      getAppVersion: () => require('../package.json').version,
      projectRoot: ROOT,
      kbRoot,
      packaged: false,
      userDataDir: app.getPath('userData'),
      embeddedApps,
    });
    wb.registerIpc();
    wb.show();
    const win = wb.getWindow();
    const wc = win.webContents;

    const booted = await waitFor(
      () => js(wc, "document.readyState === 'complete' && Boolean(document.querySelector('[data-view=\"app-quality\"]'))"),
      15000
    );
    check('工作台加载完成', booted === true);
    const wbUrl = wc.getURL();

    /* ── 1. 首页入口 ── */
    const tiles = await js(wc, "document.querySelectorAll('.app-tile').length");
    check('首页有两个内置应用入口', tiles === 2, tiles);
    await sleep(500);
    await shot(win, 'embedded-home.png');

    /* ── 2. 质量工作站 ── */
    await js(wc, "document.querySelector('.rail-btn[data-view=\"app-quality\"]').click()");
    let qf = await loadedAppFrame(wc, 'quality');
    check('质量工作站 iframe 加载', Boolean(qf), qf ? qf.url : 'timeout');
    if (qf) {
      const info = await fjs(
        qf,
        `(() => ({
          origin: location.origin,
          title: document.title,
          common: typeof window.SaintCommon,
          bridge: typeof window.saintWorkbench,
          wbKey: localStorage.getItem('saint.workbench.v1'),
          parentDoc: (() => { try { return Boolean(window.parent.document); } catch (e) { return 'blocked'; } })(),
          secure: window.isSecureContext,
        }))()`
      );
      check('origin 是 saint-app://quality', info.origin === 'saint-app://quality', info.origin);
      check('门户标题带版本号', /v\d+\.\d+/.test(info.title), info.title);
      check('公共脚本 SaintCommon 已加载', info.common === 'object', info.common);
      check('应用页拿不到工作台的桥', info.bridge === 'undefined', info.bridge);
      check('应用页读不到工作台的 localStorage', info.wbKey === null, info.wbKey);
      check('应用页碰不到工作台的 DOM', info.parentDoc === 'blocked', info.parentDoc);
      check('应用页是安全上下文', info.secure === true, info.secure);
      await fjs(qf, "localStorage.setItem('__probe_quality', 'q-1'); 'ok'");
      const leaked = await js(wc, "localStorage.getItem('__probe_quality')");
      check('应用写的 localStorage 不出现在工作台', leaked === null, leaked);
    }

    const crumbPortal = await crumbIncludes(wc, '总控门户');
    check('面包屑显示当前页面', Boolean(crumbPortal), crumbPortal);
    await sleep(900);
    const qualityColors = await shot(win, 'embedded-quality.png', '.view--app[data-app="quality"] .app-frame');
    check('质量工作站真的画在工作台里（截图里不是一片空白）', qualityColors > 3, `${qualityColors} 种颜色`);

    const qPortal = appFrame(wc, 'quality');
    if (qPortal) {
      await fjs(qPortal, "document.getElementById('btn-export-all').click(); 'ok'");
      const qExport = await downloadedJson(/\.json$/i);
      check(
        '质量工作站「导出全部本地数据」能存成 JSON（搬数据用）',
        qExport.ok && Boolean(qExport.data && qExport.data.data),
        qExport.detail
      );
    }

    const optionCount = await js(wc, "Array.from(document.querySelectorAll('#app-quality-jump option')).filter((o) => o.value).length");
    check('模块下拉列出全部页面', optionCount >= 10, optionCount);
    await js(
      wc,
      `(() => {
        const select = document.getElementById('app-quality-jump');
        select.value = 'saint-app://quality/modules/01_mes_weekly.html';
        select.dispatchEvent(new Event('change'));
        return select.value;
      })()`
    );
    qf = await loadedAppFrame(wc, 'quality', '01_mes_weekly');
    check('下拉跳到 01 模块', Boolean(qf), qf ? qf.url : 'timeout');
    const crumbMes = await crumbIncludes(wc, 'MES');
    check('面包屑跟着换成模块名', Boolean(crumbMes), crumbMes);

    if (qf) await fjs(qf, "location.href = '02_8d_workbench.html?from=mes'; 'ok'");
    qf = await loadedAppFrame(wc, 'quality', '02_8d_workbench');
    check('应用内链接跳转（带查询串）', Boolean(qf), qf ? qf.url : 'timeout');
    const memoUrl = await waitFor(async () => {
      const url = await js(wc, "(JSON.parse(localStorage.getItem('saint.workbench.apps.v1') || '{}').quality || {}).url || ''");
      return url.includes('02_8d') ? url : '';
    }, 5000);
    check('记下的地址去掉了查询串', memoUrl === 'saint-app://quality/modules/02_8d_workbench.html', memoUrl);
    const jumpValue = await js(wc, "document.getElementById('app-quality-jump').value");
    check('模块下拉同步到当前页', String(jumpValue).endsWith('02_8d_workbench.html'), jumpValue);

    /* ── 3. 安全 ── */
    qf = appFrame(wc, 'quality');
    if (qf) {
      const topNav = await fjs(
        qf,
        "(() => { try { top.location.href = 'https://example.com/top'; return 'assigned'; } catch (e) { return 'threw:' + e.name; } })()"
      );
      await sleep(700);
      check('应用导不走工作台本身', wc.getURL() === wbUrl, { topNav, url: wc.getURL() });

      const winsBefore = BrowserWindow.getAllWindows().length;
      await fjs(qf, "window.open('https://example.com/popup', '_blank'); 'ok'");
      await sleep(700);
      check(
        'window.open 外链交给系统浏览器，不开 Electron 窗口',
        externalOpened.includes('https://example.com/popup') && BrowserWindow.getAllWindows().length === winsBefore,
        { opened: externalOpened, extraWindows: BrowserWindow.getAllWindows().length - winsBefore }
      );

      await fjs(qf, "location.href = 'https://example.com/nav'; 'ok'");
      await sleep(900);
      const stay = appFrame(wc, 'quality');
      const frameUrls = wc.mainFrame.frames.map((frame) => frame.url);
      check(
        '应用页跳外链：留在原页，改交系统浏览器',
        Boolean(stay) && stay.url.includes('02_8d_workbench') && externalOpened.includes('https://example.com/nav'),
        { frameUrls }
      );

      qf = await loadedAppFrame(wc, 'quality');
      if (qf) {
        const openedBefore = externalOpened.length;
        await fjs(
          qf,
          "(() => { const f = document.createElement('iframe'); f.id = '__probe_nested'; f.src = 'https://example.com/nested'; document.body.appendChild(f); return 'ok'; })()"
        );
        await sleep(1200);
        const nestedUrls = qf.frames.map((frame) => frame.url);
        check(
          '应用里再嵌的外部 iframe 被拦，也不弹浏览器',
          !nestedUrls.some((url) => url.includes('example.com')) && externalOpened.length === openedBefore,
          { nestedUrls, opened: externalOpened.slice(openedBefore) }
        );
        await fjs(qf, "(() => { const f = document.getElementById('__probe_nested'); if (f) f.remove(); return 'ok'; })()");
      }
    }

    qf = await loadedAppFrame(wc, 'quality');
    check('安全检查之后质量工作站仍在原页', Boolean(qf) && qf.url.includes('02_8d_workbench'), qf ? qf.url : null);
    if (qf) {
      const fetches = await fjs(
        qf,
        `(async () => {
          const probe = async (url) => { try { const r = await fetch(url); return r.status; } catch (e) { return 'error'; } };
          return {
            own: await probe('../assets/common.js'),
            encodedSlash: await probe('saint-app://quality/..%2F..%2Fpackage.json'),
            encodedSlashManifest: await probe('/..%2Fmanifest.json'),
            encodedBackslash: await probe('/..%5Cmanifest.json'),
            crossApp: await probe('saint-app://english/data/dataset_report.json'),
            fileUrl: await probe('file:///C:/Windows/win.ini'),
            missing: await probe('/nope.html'),
          };
        })()`
      );
      check('自己的文件能读', fetches.own === 200, fetches.own);
      check(
        '编码过的越界路径被拒（400）',
        fetches.encodedSlash === 400 && fetches.encodedSlashManifest === 400 && fetches.encodedBackslash === 400,
        fetches
      );
      check('读不了 file://', fetches.fileUrl === 'error', fetches.fileUrl);
      check('不存在的页面 404', fetches.missing === 404, fetches.missing);
      // Electron 自定义协议不走 CORS：跨应用能读到对方的静态文件，只记录不判；隔离看下面的存储检查
      notes.crossAppStaticFetch = fetches.crossApp;
    }

    /* AI 网站在 persist: 分区里；那些会话没有注册 saint-app://，连文件都读不到 */
    const isolated = new BrowserWindow({ show: false, webPreferences: { partition: 'probe-isolated', sandbox: true } });
    await isolated.loadURL('about:blank');
    const fromOtherPartition = await js(
      isolated.webContents,
      "fetch('saint-app://quality/index.html').then((r) => 'status:' + r.status).catch(() => 'error')"
    );
    check('其他分区（AI 网站）访问不到 saint-app://', fromOtherPartition === 'error', fromOtherPartition);
    isolated.destroy();

    /* ── 4. 英语 ── */
    await js(wc, "document.querySelector('.rail-btn[data-view=\"app-english\"]').click()");
    let ef = await loadedAppFrame(wc, 'english');
    check('英语 iframe 加载', Boolean(ef), ef ? ef.url : 'timeout');
    const qualityKept = Boolean(appFrame(wc, 'quality'));
    check('切走后质量工作站的 iframe 还活着（回来不重载）', qualityKept);
    if (ef) {
      const rendered = await waitFor(() => fjs(ef, "(document.getElementById('root') || document.body).children.length > 0"), 8000);
      check('英语界面渲染出来', rendered === true, rendered);
      const data = await fjs(
        ef,
        `(async () => {
          const out = {};
          try {
            const r = await fetch('./data/dataset_report.json');
            out.report = r.status;
            const j = await r.json();
            out.units = j.summary && j.summary.ieltsUnits;
          } catch (e) { out.report = 'error:' + e.message; }
          try {
            const r = await fetch('./audio/ielts/manifest.json');
            out.audioManifest = r.status;
            out.audioCount = ((await r.json()).availableIds || []).length;
          } catch (e) { out.audioManifest = 'error:' + e.message; }
          try {
            const r = await fetch('./data/ielts_100.json');
            out.ielts = r.status;
            out.ieltsBytes = (await r.arrayBuffer()).byteLength;
          } catch (e) { out.ielts = 'error:' + e.message; }
          const ranged = async (range) => {
            try {
              const r = await fetch('./audio/ielts/s001.mp3', { headers: { Range: range } });
              return {
                status: r.status,
                bytes: (await r.arrayBuffer()).byteLength,
                contentRange: r.headers.get('content-range'),
                type: r.headers.get('content-type'),
              };
            } catch (e) { return { status: 'error:' + e.message }; }
          };
          out.range = await ranged('bytes=0-99');
          out.rangeSuffix = await ranged('bytes=-10');
          out.rangeOut = await ranged('bytes=999999999-');
          out.quality = localStorage.getItem('__probe_quality');
          out.secure = window.isSecureContext;
          out.getUserMedia = Boolean(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
          try { out.micPolicy = document.featurePolicy ? document.featurePolicy.allowsFeature('microphone') : 'n/a'; } catch (e) { out.micPolicy = 'error'; }
          out.idb = await ${IDB_WRITE('inline-idb')};
          localStorage.setItem('__probe_marker', 'inline-123');
          return out;
        })()`
      );
      check('题库 JSON 能读', data.report === 200 && data.units > 0 && data.ielts === 200, data);
      check('音频清单能读', data.audioManifest === 200 && data.audioCount > 0, { status: data.audioManifest, count: data.audioCount });
      const r = data.range || {};
      check(
        '音频 Range 返回 206 + Content-Range（拖进度条）',
        r.status === 206 && r.bytes === 100 && /^bytes 0-99\/\d+$/.test(r.contentRange || '') && r.type === 'audio/mpeg',
        r
      );
      const rs = data.rangeSuffix || {};
      check('音频 Range 末尾 N 字节', rs.status === 206 && rs.bytes === 10, rs);
      check('越界 Range 返回 416', (data.rangeOut || {}).status === 416, data.rangeOut);
      check('英语读不到质量工作站的 localStorage', data.quality === null, data.quality);
      check('麦克风：安全上下文 + 权限策略放行', data.secure === true && data.getUserMedia && data.micPolicy !== false, {
        secure: data.secure,
        getUserMedia: data.getUserMedia,
        micPolicy: data.micPolicy,
      });
      check('IndexedDB 可写', data.idb === 'ok', data.idb);
      const qHidden = appFrame(wc, 'quality');
      if (qHidden) {
        const crossIdb = await fjs(qHidden, IDB_READ);
        check('质量工作站读不到英语写的 IndexedDB', crossIdb === null, crossIdb);
      }
      await sleep(1500);
      const englishColors = await shot(win, 'embedded-english.png', '.view--app[data-app="english"] .app-frame');
      check('英语界面真的画在工作台里', englishColors > 3, `${englishColors} 种颜色`);
    }

    /* ── 5. 独立窗口 ── */
    await js(wc, "document.querySelector('.view--app[data-app=\"english\"] [data-app-act=\"popout\"]').click()");
    const popWin = await waitFor(() => embeddedApps.getWindows()[0] || null, 8000);
    check('独立窗口打开', Boolean(popWin), popWin ? popWin.getTitle() : 'timeout');
    const inlineGone = await waitFor(() => !appFrame(wc, 'english'), 4000);
    check('工作台里那份先撤掉（同一时刻只活一份）', inlineGone === true);
    const notice = await js(wc, "Boolean(document.querySelector('.view--app[data-app=\"english\"] .app-notice'))");
    check('工作台显示「正在独立窗口里用」', notice === true);
    const dotOn = await js(wc, "document.querySelector('[data-app-dot=\"english\"]').classList.contains('is-on')");
    check('侧栏圆点亮起', dotOn === true);

    if (popWin) {
      const pf = await loadedAppFrame(popWin.webContents, 'english');
      check('独立窗口里应用加载', Boolean(pf), pf ? pf.url : 'timeout');
      if (pf) {
        const shared = await fjs(pf, `(async () => ({ marker: localStorage.getItem('__probe_marker'), idb: await ${IDB_READ} }))()`);
        check('独立窗口读得到内嵌时写的 localStorage（同一份存储）', shared.marker === 'inline-123', shared.marker);
        check('独立窗口读得到内嵌时写的 IndexedDB', shared.idb === 'inline-idb', shared.idb);
        await fjs(pf, "localStorage.setItem('__probe_marker', 'window-456'); 'ok'");
        await sleep(1500);
        const windowColors = await shot(popWin, 'embedded-english-window.png', '#app-frame');
        check('独立窗口里的界面真的画出来了', windowColors > 3, `${windowColors} 种颜色`);
      }

      await js(wc, "document.querySelector('.view--app[data-app=\"english\"] [data-app-act=\"dock\"]').click()");
      const closed = await waitFor(() => embeddedApps.getWindows().length === 0, 6000);
      check('收回：独立窗口关掉', closed === true);
      ef = await loadedAppFrame(wc, 'english');
      check('收回：重新嵌回工作台', Boolean(ef), ef ? ef.url : 'timeout');
      if (ef) {
        const back = await fjs(ef, "localStorage.getItem('__probe_marker')");
        check('收回后读得到窗口里写的数据', back === 'window-456', back);

        const clicked = await fjs(
          ef,
          `(async () => {
            const button = (text) => Array.from(document.querySelectorAll('button')).find((b) => b.textContent.trim() === text);
            // 刚嵌回来时 React 可能还没画出第一屏
            for (let i = 0; i < 80 && !button('我的'); i += 1) await new Promise((r) => setTimeout(r, 100));
            const tab = button('我的');
            if (!tab) return 'no-tab';
            tab.click();
            for (let i = 0; i < 40 && !button('导出进度备份'); i += 1) await new Promise((r) => setTimeout(r, 100));
            const exportBtn = button('导出进度备份');
            if (!exportBtn) return 'no-button';
            exportBtn.click();
            return 'clicked';
          })()`
        );
        const eExport = clicked === 'clicked' ? await downloadedJson(/^fluentpath-backup-.*\.json$/i) : { ok: false, detail: clicked };
        check('英语「我的 → 导出进度备份」能存成 JSON（搬数据用）', eExport.ok, eExport.detail);
      }
      const dotOff = await js(wc, "!document.querySelector('[data-app-dot=\"english\"]').classList.contains('is-on')");
      check('侧栏圆点熄灭', dotOff === true);
    }

    check('工作台页面始终没被导走', wc.getURL() === wbUrl, wc.getURL());

    /* ── 6. 装了新文件、主进程还是升级前的旧版：清单拿不到时提示重开，而不是「还没同步」 ── */
    ipcMain.removeHandler('workbench:apps-list');
    await new Promise((resolve) => {
      wc.once('did-finish-load', resolve);
      wc.reload();
    });
    await waitFor(() => js(wc, "Boolean(document.querySelector('.rail-btn[data-view=\"app-quality\"]'))"), 10000);
    await js(wc, "document.querySelector('.rail-btn[data-view=\"app-quality\"]').click()");
    const staleNotice = await waitFor(
      () => js(wc, "(document.querySelector('.view--app[data-app=\"quality\"] .app-notice') || {}).textContent || ''"),
      6000
    );
    check('主进程是旧版时提示重开（不误报「还没同步」）', String(staleNotice).includes('重开'), staleNotice);
  } catch (err) {
    check('探针本身没出异常', false, err && err.stack ? err.stack.split('\n').slice(0, 4).join(' | ') : String(err));
  } finally {
    const failed = results.filter((item) => !item.ok).length;
    const report = {
      at: new Date().toISOString(),
      passed: results.length - failed,
      failed,
      externalOpened,
      notes,
      userData: app.getPath('userData'),
      results,
    };
    try {
      fs.mkdirSync(SHOTS, { recursive: true });
      fs.writeFileSync(path.join(SHOTS, 'embedded-probe.json'), `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    } catch (_) {}
    console.log(`\n  ${report.passed} passed, ${failed} failed`);
    try {
      if (embeddedApps) embeddedApps.destroy();
    } catch (_) {}
    try {
      if (wb) wb.destroy();
    } catch (_) {}
    app.exit(failed ? 1 : 0);
  }
});
