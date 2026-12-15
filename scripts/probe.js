'use strict';

/**
 * 一次性探针（人工验收用）
 * 输出屏幕参数，并把已截好的桌面 PNG 的右下角裁出来放大，便于确认悬浮球是否真的在。
 */

const fs = require('fs');
const path = require('path');
const { app, screen, nativeImage } = require('electron');

app.disableHardwareAcceleration();

app.whenReady().then(() => {
  const display = screen.getPrimaryDisplay();
  console.log(
    JSON.stringify(
      {
        size: display.size,
        workArea: display.workArea,
        scaleFactor: display.scaleFactor,
      },
      null,
      2
    )
  );

  const src = path.join(__dirname, '..', '_shots', 'ball-on-desktop.png');
  if (!fs.existsSync(src)) {
    console.log('screenshot not found');
    app.exit(1);
    return;
  }

  const img = nativeImage.createFromPath(src);
  const size = img.getSize();
  console.log(`screenshot: ${size.width}x${size.height}`);

  // 右下角 280×280 区域
  const w = Math.min(280, size.width);
  const h = Math.min(280, size.height);
  const crop = img.crop({ x: size.width - w, y: size.height - h, width: w, height: h });
  const out = path.join(__dirname, '..', '_shots', 'corner.png');
  fs.writeFileSync(out, crop.toPNG());
  console.log(`crop saved: ${out}`);

  app.exit(0);
});
