'use strict';

/**
 * 角落拖出动画探针（人工验收用）
 *
 * 开一个和线上同尺寸的面板壳层窗口，按 0 / .18 / .45 / .75 / 1 五档进度推
 * `panel:reveal`，逐档截图。要看的只有一件事：形状是不是「从角上的圆点胀开」，
 * 而不是整块面板被平移出来。
 *
 * 用法：node scripts/run.js scripts/probe-reveal.js
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow } = require('electron');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, '_shots');
const W = 420;
const H = 680;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: W,
    height: H,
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
  await sleep(400);

  // 左下角展开：圆心在窗口左下角
  const origin = { x: 0, y: H };
  const maxRadius = Math.hypot(W, H);
  const steps = [
    { p: 0, name: 'reveal-00.png' },
    { p: 0.06, name: 'reveal-06.png' },
    { p: 0.18, name: 'reveal-18.png' },
    { p: 0.42, name: 'reveal-42.png' },
    { p: 0.75, name: 'reveal-75.png' },
    { p: 1, name: 'reveal-100.png' },
  ];

  fs.mkdirSync(OUT, { recursive: true });
  // 预热一帧：隐藏窗口的第一次 capturePage 会拿到「上屏前」的旧帧（踩过）
  await win.webContents.capturePage();

  for (const step of steps) {
    win.webContents.send('panel:reveal', {
      active: true,
      progress: step.p,
      origin,
      maxRadius,
      corner: 'bottom-left',
    });
    await sleep(260);
    const img = await win.webContents.capturePage();
    fs.writeFileSync(path.join(OUT, step.name), img.toPNG());
    console.log(step.name, 'p=' + step.p);
  }

  // 结尾：动画结束，裁切撤掉
  win.webContents.send('panel:reveal', { active: false, progress: 1 });
  await sleep(200);
  const done = await win.webContents.capturePage();
  fs.writeFileSync(path.join(OUT, 'reveal-done.png'), done.toPNG());
  console.log('reveal-done.png');

  app.exit(0);
});
