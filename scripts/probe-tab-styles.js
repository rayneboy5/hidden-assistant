'use strict';

/**
 * 四种贴边小标风格的对比图（人工验收用，一次性脚本）
 *
 * 做法：铺一块底板（浅色/深色各一张），把真实的 tab.html 用不同
 * ?style= 参数各开一个窗口叠上去 —— 用的是产品自己的 HTML/CSS，
 * 不是拿样式重画一份，所以看到的就是线上效果。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron scripts/probe-tab-styles.js
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, nativeImage } = require('electron');

app.disableHardwareAcceleration();

// 每组截图都会把窗口全部销毁；默认的 window-all-closed 会直接退进程，
// 导致第二组（深色）还没开始就结束了。
app.on('window-all-closed', () => {});

const STYLES = ['solid', 'plain', 'glass-light', 'glass-dark'];
const TAB_W = 96;
const TAB_H = 24;
const GAP = 28;
const PAD = 26;
const OUT = path.join(__dirname, '..', '_shots');

const SHELL = path.join(__dirname, '..', 'src', 'renderer', 'edge', 'tab.html');

async function buildSheet(bgColor, file, caption, textColor) {
  const width = PAD * 2 + STYLES.length * TAB_W + (STYLES.length - 1) * GAP;
  const height = PAD * 2 + TAB_H + 34;

  const stage = new BrowserWindow({
    width,
    height,
    frame: false,
    show: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: bgColor,
  });

  await stage.loadURL(
    'data:text/html;charset=utf-8,' +
      encodeURIComponent(
        `<body style="margin:0;height:100vh;background:${bgColor};color:${textColor};
           font:600 12px 'Segoe UI','Microsoft YaHei UI',sans-serif;display:flex;
           flex-direction:column;justify-content:center;overflow:hidden">
           <div style="padding-left:${PAD}px;margin-bottom:12px;opacity:.75">${caption}</div>
         </body>`
      )
  );
  stage.showInactive();

  const tabs = [];
  for (let i = 0; i < STYLES.length; i += 1) {
    const w = new BrowserWindow({
      width: TAB_W,
      height: TAB_H,
      frame: false,
      transparent: true,
      resizable: false,
      skipTaskbar: true,
      hasShadow: false,
      backgroundColor: '#00000000',
      webPreferences: { sandbox: true, contextIsolation: true },
    });
    await w.loadFile(SHELL, { query: { style: STYLES[i], edge: 'right', rotation: '0' } });
    tabs.push({ win: w, i });
  }

  // 摆位置：贴着底板上的固定坐标，避开标题行
  const b = stage.getBounds();
  for (const { win, i } of tabs) {
    win.setBounds({
      x: b.x + PAD + i * (TAB_W + GAP),
      y: b.y + PAD + 22,
      width: TAB_W,
      height: TAB_H,
    });
    win.showInactive();
  }

  await new Promise((r) => setTimeout(r, 900));

  // 用底板自己的截图 API 拿不到别的窗口，改用 desktopCapturer 抓整屏再裁
  const { desktopCapturer } = require('electron');
  const display = require('electron').screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: display.size.width, height: display.size.height },
  });
  const full = sources[0].thumbnail;

  const box = stage.getBounds();
  const img = full.crop({ x: box.x, y: box.y, width, height });
  fs.writeFileSync(path.join(OUT, file), img.toPNG());

  for (const { win } of tabs) if (!win.isDestroyed()) win.destroy();
  if (!stage.isDestroyed()) stage.destroy();

  console.log(`saved ${file} (${width}x${height})`);
}

app.whenReady().then(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  await buildSheet('#f4f5f7', 'v8-tabs-light.png', '浅色桌面', '#3a3f47');
  await new Promise((r) => setTimeout(r, 400));
  await buildSheet('#1b1d24', 'v8-tabs-dark.png', '深色桌面', '#c9cede');
  app.exit(0);
});
