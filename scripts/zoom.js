'use strict';

/**
 * 裁图 + 放大（人工验收用）
 * 用法：electron scripts/zoom.js <src.png> <x> <y> <w> <h> <scale> <out.png>
 */

const fs = require('fs');
const path = require('path');
const { app, nativeImage } = require('electron');

app.disableHardwareAcceleration();

const args = process.argv.slice(2).filter((a) => !a.startsWith('--') && !a.endsWith('electron.exe'));

app.whenReady().then(() => {
  const [src, x, y, w, h, scale, out] = args;
  if (!src || !out) {
    console.error('usage: zoom.js <src> <x> <y> <w> <h> <scale> <out>');
    app.exit(1);
    return;
  }

  const img = nativeImage.createFromPath(src);
  const crop = img.crop({
    x: Math.max(0, Number(x) || 0),
    y: Math.max(0, Number(y) || 0),
    width: Number(w) || 100,
    height: Number(h) || 100,
  });
  const size = crop.getSize();
  const factor = Number(scale) || 3;
  const zoomed = crop.resize({
    width: size.width * factor,
    height: size.height * factor,
    quality: 'best',
  });

  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(out, zoomed.toPNG());
  console.log(`saved ${out} (${size.width}x${size.height} -> x${factor})`);
  app.exit(0);
});
