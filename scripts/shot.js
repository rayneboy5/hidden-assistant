'use strict';

/**
 * 一次性桌面截图工具（仅用于人工验收，非应用组成部分）
 *
 * 用法：
 *   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/shot.js <输出路径>
 */

const fs = require('fs');
const path = require('path');
const { app, desktopCapturer, screen } = require('electron');

const outPath = process.argv[process.argv.length - 1];
const target = outPath && outPath.endsWith('.png')
  ? outPath
  : path.join(__dirname, '..', '_shots', 'desktop.png');

app.disableHardwareAcceleration();

app.whenReady().then(async () => {
  try {
    const display = screen.getPrimaryDisplay();
    const { width, height } = display.size;

    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width, height },
    });

    if (!sources.length) {
      console.error('no screen source');
      app.exit(1);
      return;
    }

    const png = sources[0].thumbnail.toPNG();
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, png);
    console.log(`saved ${target} (${png.length} bytes)`);
    app.exit(0);
  } catch (err) {
    console.error('capture failed:', err.message);
    app.exit(1);
  }
});
