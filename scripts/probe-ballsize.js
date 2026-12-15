'use strict';

/**
 * 球窗口尺寸探针
 *
 * 现象：state.ballSize = 36，但外部读到的球窗口是 64。
 * 需要分清是「我们传错了」「系统夹了」还是「DPI 换算」。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron scripts/probe-ballsize.js
 */

const path = require('path');
const { app, BrowserWindow, screen } = require('electron');

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  const d = screen.getPrimaryDisplay();
  console.log('scaleFactor =', d.scaleFactor, 'size =', JSON.stringify(d.size), 'workArea =', JSON.stringify(d.workArea));

  for (const size of [36, 48, 72]) {
    const w = new BrowserWindow({
      x: 80,
      y: 80,
      width: size,
      height: size,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      title: 'probe-ball',
      backgroundColor: '#00000000',
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spelling: false,
      },
    });
    w.setAlwaysOnTop(true, 'floating');
    w.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    await w.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'ball', 'index.html'));
    w.showInactive();
    await new Promise((r) => setTimeout(r, 400));

    const b = w.getBounds();
    console.log(`请求 ${size} → getBounds ${b.width}×${b.height}（偏差 ${b.width - size}）`);
    w.destroy();
  }

  app.exit(0);
});
