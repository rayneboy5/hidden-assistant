'use strict';

/**
 * 形状裁剪验证探针（一次性，仅开发期用）
 *
 * 要回答的问题：win.setShape() 生成的圆角区域，能不能真的把
 * WebContentsView 这种原生子视图一起裁掉？
 *
 * 做法：开一个透明窗口，里面塞一个纯品红（magenta）的子视图，
 * 把窗口裁成圆角，截屏后采样左上角像素——
 *   - 角落仍是品红 → 裁剪无效，方案作废
 *   - 角落是桌面 → 裁剪生效
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, WebContentsView, desktopCapturer, screen } = require('electron');
const { roundedRectRects } = require('../src/main/shape');

const OUT = path.join(__dirname, '..', '_shots', 'probe-shape.png');
const W = 320;
const H = 220;
const RADIUS = 16;

app.whenReady().then(async () => {
  const display = screen.getPrimaryDisplay();
  const wa = display.workArea;
  const x = Math.round(wa.x + wa.width / 2 - W / 2);
  const y = Math.round(wa.y + wa.height / 2 - H / 2);

  const win = new BrowserWindow({
    x,
    y,
    width: W,
    height: H,
    frame: false,
    transparent: true,
    hasShadow: false,
    resizable: false,
    skipTaskbar: true,
    backgroundColor: '#00000000',
  });

  const view = new WebContentsView({ webPreferences: { sandbox: true } });
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 0, width: W, height: H });
  await view.webContents.loadURL(
    'data:text/html;charset=utf-8,' +
      encodeURIComponent('<body style="margin:0;height:100vh;background:#ff00ff"></body>')
  );

  const rects = roundedRectRects(W, H, RADIUS);
  win.setShape(rects);
  console.log('shape rects:', rects.length, 'first:', JSON.stringify(rects[0]));

  win.show();
  await new Promise((r) => setTimeout(r, 900));

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: display.size.width, height: display.size.height },
  });
  const full = sources[0].thumbnail;
  fs.writeFileSync(OUT, full.toPNG());

  const crop = full.crop({ x, y, width: W, height: H });
  const size = crop.getSize();
  const bmp = crop.toBitmap(); // BGRA

  const at = (px, py) => {
    const i = (py * size.width + px) * 4;
    return { b: bmp[i], g: bmp[i + 1], r: bmp[i + 2], a: bmp[i + 3] };
  };
  const isMagenta = (c) => c.r > 200 && c.b > 200 && c.g < 80;

  const corner = at(1, 1);
  const nearCorner = at(Math.round(RADIUS * 0.3), Math.round(RADIUS * 0.3));
  const center = at(Math.floor(W / 2), Math.floor(H / 2));

  console.log('corner  (1,1)      =', JSON.stringify(corner), 'magenta=', isMagenta(corner));
  console.log('corner  (r*0.3)    =', JSON.stringify(nearCorner), 'magenta=', isMagenta(nearCorner));
  console.log('center             =', JSON.stringify(center), 'magenta=', isMagenta(center));
  console.log('SHAPE_CLIP_WORKS  =', !isMagenta(corner) && !isMagenta(nearCorner) && isMagenta(center));

  app.exit(0);
});
