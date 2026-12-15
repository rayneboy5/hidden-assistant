'use strict';

/**
 * 多 AI 站点探针（人工验收用）
 *
 * 两个目的：
 *   1) 工具条上的站点胶囊长什么样 —— 截壳层（原生视图不在这张图里）
 *   2) 三家网页在 Electron 这个壳里能不能正常打开 —— 截各自的 webContents
 *
 * 为什么分开截：WebContentsView 是原生子视图，窗口的 capturePage 只拍壳层 DOM，
 * 拍不到它；要看网页内容必须对 view.webContents 单独 capturePage。
 *
 * 用法：node scripts/run.js scripts/probe-sites.js
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, WebContentsView, ipcMain } = require('electron');

const { SITES } = require('../src/main/sites');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '_shots');
const W = 420;
const H = 680;
const BAR = 48;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();

// 页面 preload 会在 document-start 同步来取登录态备份；探针里没有保管器，给个空的
ipcMain.on('page:auth-vault', (event) => {
  event.returnValue = {};
});

function log(...args) {
  console.log('[probe-sites]', ...args);
}

/** 等页面进入 ready（did-finish-load 或超时），返回耗时与结果 */
function waitReady(wc, timeoutMs = 25000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (how) => {
      if (done) return;
      done = true;
      wc.removeListener('did-finish-load', onLoad);
      wc.removeListener('did-fail-load', onFail);
      resolve(how);
    };
    const onLoad = () => finish('load');
    const onFail = (_e, code, desc, url, isMain) => {
      if (!isMain || code === -3) return;
      finish(`fail:${code}:${desc}`);
    };
    wc.on('did-finish-load', onLoad);
    wc.on('did-fail-load', onFail);
    setTimeout(() => finish('timeout'), timeoutMs);
  });
}

async function shoot(wc, file) {
  try {
    const img = await wc.capturePage();
    fs.writeFileSync(path.join(OUT, file), img.toPNG());
    return true;
  } catch (err) {
    log('capture failed', file, String(err && err.message));
    return false;
  }
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });

  const win = new BrowserWindow({
    width: W,
    height: H,
    x: 60,
    y: 60,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload', 'panel.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  await win.loadFile(path.join(ROOT, 'src', 'renderer', 'panel', 'index.html'), {
    query: { mode: 'panel' },
  });
  await sleep(300);
  win.showInactive();

  const summary = [];

  for (const site of SITES) {
    const view = new WebContentsView({
      webPreferences: {
        partition: site.partition,
        preload: path.join(ROOT, 'src', 'preload', 'page.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });
    view.setBackgroundColor('#ffffff');
    view.setBounds({ x: 0, y: BAR, width: W, height: H - BAR });
    win.contentView.addChildView(view);

    view.webContents.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
    );

    const t0 = Date.now();
    view.webContents.loadURL(site.home);
    const how = await waitReady(view.webContents);
    const cost = Date.now() - t0;

    // 等 SPA 挂载，否则截到的是空骨架
    await sleep(1800);

    let info = {};
    try {
      info = await view.webContents.executeJavaScript(
        `({
           title: document.title,
           url: location.href,
           text: (document.body ? document.body.innerText : '').replace(/\\s+/g, ' ').slice(0, 120),
         })`,
        true
      );
    } catch (err) {
      info = { error: String(err && err.message) };
    }

    // 壳层切到这家，截工具条上的胶囊
    win.webContents.send('panel:site', {
      id: site.id,
      label: site.label,
      short: site.short,
      accent: site.accent,
      sites: SITES.map((s) => ({ id: s.id, label: s.label, short: s.short, accent: s.accent })),
    });
    await sleep(260);

    const shellOk = await shoot(win.webContents, `site-${site.id}-bar.png`);
    const pageOk = await shoot(view.webContents, `site-${site.id}-page.png`);

    summary.push({
      id: site.id,
      home: site.home,
      how,
      cost,
      shellOk,
      pageOk,
      ...info,
    });
    log(site.id, how, `${cost}ms`, JSON.stringify(info).slice(0, 200));

    try {
      win.contentView.removeChildView(view);
      view.webContents.close({ waitForBeforeUnload: false });
    } catch (_) {}
  }

  fs.writeFileSync(path.join(OUT, 'sites-summary.json'), JSON.stringify(summary, null, 2), 'utf8');
  log('done -> _shots/sites-summary.json');
  app.exit(0);
});
