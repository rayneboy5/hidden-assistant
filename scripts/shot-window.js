'use strict';

/**
 * 单窗口截图（人工验收用）
 *
 * 为什么不用全屏截图：面板是白底，桌面也是白底，圆角轮廓根本看不出来。
 * 按 window 类型抓取时，窗口外的区域是透明的，圆角边缘一目了然。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron scripts/shot-window.js <标题关键字> <输出.png>
 */

const fs = require('fs');
const path = require('path');
const { app, desktopCapturer, screen } = require('electron');

app.disableHardwareAcceleration();

const args = process.argv.slice(2).filter((a) => !a.endsWith('electron.exe'));
const keyword = args[0] || 'DeepSeek';
const outPath = args[1] || path.join(__dirname, '..', '_shots', 'window.png');

app.whenReady().then(async () => {
  const display = screen.getPrimaryDisplay();
  const sources = await desktopCapturer.getSources({
    types: ['window'],
    thumbnailSize: { width: display.size.width, height: display.size.height },
  });

  const hit = sources.find((s) => s.name.includes(keyword) && !s.name.includes('Ball'));
  if (!hit) {
    console.log('未找到窗口，候选：', sources.map((s) => s.name).join(' | '));
    app.exit(1);
    return;
  }

  fs.writeFileSync(outPath, hit.thumbnail.toPNG());
  console.log(`saved ${outPath} from window "${hit.name}" ${JSON.stringify(hit.thumbnail.getSize())}`);
  app.exit(0);
});
