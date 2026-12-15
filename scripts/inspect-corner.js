'use strict';

/**
 * 角点像素 ASCII 图（一次性验收工具）
 * 用法：electron scripts/inspect-corner.js <png> <x> <y> <size> [r,g,b 目标判定色]
 *
 * 输出把目标色映射成 '#'、其他映射成 '.'，用来肉眼判断圆角是不是阶梯状、有没有露尖角。
 */

const { app, nativeImage } = require('electron');

const args = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('electron.exe'));

app.whenReady().then(() => {
  const [src, x, y, size] = args;
  const px = Math.max(0, Number(x) || 0);
  const py = Math.max(0, Number(y) || 0);
  const n = Math.max(4, Number(size) || 24);

  const img = nativeImage.createFromPath(src);
  const crop = img.crop({ x: px, y: py, width: n, height: n });
  const bmp = crop.toBitmap();
  const w = crop.getSize().width;

  const target = { r: 255, g: 0, b: 255 };
  const isTarget = (i) =>
    Math.abs(bmp[i + 2] - target.r) < 40 &&
    Math.abs(bmp[i + 1] - target.g) < 40 &&
    Math.abs(bmp[i] - target.b) < 40;

  const lines = [];
  for (let row = 0; row < n; row += 1) {
    let line = '';
    for (let col = 0; col < n; col += 1) {
      line += isTarget((row * w + col) * 4) ? '#' : '.';
    }
    lines.push(line);
  }
  console.log(lines.join('\n'));
  app.exit(0);
});
