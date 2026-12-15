'use strict';

/**
 * 选区球视觉探针（人工验收用）
 *
 * 用**一个** 140×140 的透明窗口轮流喂状态再截图。
 * 早先给每个状态开一个窗口，结果窗口互相遮挡（全在 40,40），
 * 被遮住的窗口会被 Chromium 节流动画 —— 拍出来的环形是冻在首帧的空图。
 *
 * 形变过程（球 → 环）不靠「等一段时间再拍」，那样拍不准：
 * 直接把动画 pause 并把 currentTime 定到目标毫秒，一帧一帧看。
 *
 * 用法：node scripts/run.js scripts/probe-selectball.js
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '_shots');
const BOX = 140;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const ACTIONS = { up: 'copy', right: 'delete', down: 'paste', left: 'translate' };
const LABELS = {
  chat: '查询', translate: '翻译', copy: '复制',
  paste: '粘贴', delete: '删除', none: '无',
};

app.disableHardwareAcceleration();

function state(cfg) {
  return {
    radial: Boolean(cfg.radial),
    highlight: cfg.highlight || null,
    center: { x: BOX / 2, y: BOX / 2 },
    ballSize: cfg.ballSize,
    radialSize: cfg.radialSize || 96,
    style: cfg.style || 'bead',
    actions: ACTIONS,
    labels: LABELS,
  };
}

async function save(win, name) {
  const img = await win.webContents.capturePage();
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, name), img.toPNG());
  console.log(' ', name);
}

/** 先回到「只有球」，再展开；展开后把动画定格在第 ms 毫秒 */
async function morphAt(win, cfg, ms, name) {
  win.webContents.send('selectball:state', state({ ...cfg, radial: false }));
  await sleep(260);
  win.webContents.send('selectball:state', state({ ...cfg, radial: true }));
  await sleep(30);
  await win.webContents.executeJavaScript(
    `(() => {
       const anims = document.getAnimations();
       for (const a of anims) {
         try { a.pause(); a.currentTime = ${ms}; } catch (e) {}
       }
       return anims.length;
     })()`,
    true
  );
  await sleep(120);
  await save(win, name);
}

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: BOX,
    height: BOX,
    show: true,
    x: 60,
    y: 60,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    hasShadow: false,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(ROOT, 'src', 'preload', 'selectball.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  await win.loadFile(path.join(ROOT, 'src', 'renderer', 'selectball', 'index.html'));
  await sleep(400);

  console.log('外观：');
  for (const style of ['bead', 'halo', 'glass', 'amber', 'mono']) {
    win.webContents.send('selectball:state', state({ ballSize: 32, style }));
    await sleep(180);
    await save(win, `style-${style}.png`);
  }

  console.log('环形：');
  for (const cfg of [
    { name: 'ring-96.png', ballSize: 12, radialSize: 96, radial: true, highlight: 'left' },
    { name: 'ring-140.png', ballSize: 28, radialSize: 140, radial: true, highlight: 'up' },
    { name: 'ring-halo.png', ballSize: 20, radialSize: 140, radial: true, highlight: 'down', style: 'halo' },
  ]) {
    win.webContents.send('selectball:state', state(cfg));
    await sleep(320);
    await save(win, cfg.name);
  }

  console.log('形变（球 → 环）：');
  const morphCfg = { ballSize: 20, radialSize: 140, radial: true, highlight: 'up' };
  await morphAt(win, morphCfg, 40, 'morph-040.png');
  await morphAt(win, morphCfg, 110, 'morph-110.png');
  await morphAt(win, morphCfg, 180, 'morph-180.png');
  await morphAt(win, morphCfg, 220, 'morph-220.png');

  app.exit(0);
});
