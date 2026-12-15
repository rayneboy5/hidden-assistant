'use strict';

/**
 * 通用裁图工具（人工验收用）
 * 用法：electron scripts/crop.js <src.png> <x> <y> <w> <h> <out.png>
 */

const fs = require('fs');
const path = require('path');
const { app, nativeImage } = require('electron');

app.disableHardwareAcceleration();

const args = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('electron.exe'));

app.whenReady().then(() => {
  const [src, x, y, w, h, out] = args;
  if (!src || !out) {
    console.error('usage: crop.js <src> <x> <y> <w> <h> <out>');
    app.exit(1);
    return;
  }

  const img = nativeImage.createFromPath(src);
  const size = img.getSize();
  console.log(`src ${size.width}x${size.height}`);

  const cx = Math.max(0, Number(x) || 0);
  const cy = Math.max(0, Number(y) || 0);
  const cw = Math.min(Number(w) || size.width, size.width - cx);
  const ch = Math.min(Number(h) || size.height, size.height - cy);

  const crop = img.crop({ x: cx, y: cy, width: cw, height: ch });
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, crop.toPNG());
  console.log(`saved ${out} (${cw}x${ch})`);
  app.exit(0);
});
