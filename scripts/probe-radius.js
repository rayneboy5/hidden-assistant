'use strict';

/**
 * 视图圆角验证探针（一次性，仅开发期用）
 *
 * 要回答的问题：Electron 38 的 `View.setBorderRadius()` 能不能把
 * WebContentsView 裁成**抗锯齿**的圆角？如果能，就彻底不需要
 * setShape 的阶梯矩形（那是锯齿的来源）。
 *
 * 做法：透明窗口 + 纯品红子视图 + setBorderRadius，截屏后
 *   1) 采样角点：是否被裁掉（不是品红）
 *   2) 沿 45° 对角线采样：是否存在「非品红也非桌面」的过渡像素 —— 有就是抗锯齿
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron scripts/probe-radius.js
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, WebContentsView, desktopCapturer, screen } = require('electron');

const W = 320;
const H = 220;
const RADIUS = 20;

app.disableHardwareAcceleration();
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

  const hasApi = typeof view.setBorderRadius === 'function';
  console.log('setBorderRadius 存在 =', hasApi);
  if (hasApi) view.setBorderRadius(RADIUS);

  await view.webContents.loadURL(
    'data:text/html;charset=utf-8,' +
      encodeURIComponent('<body style="margin:0;height:100vh;background:#ff00ff"></body>')
  );

  win.show();
  // 等合成器把圆角裁切应用上去
  await new Promise((r) => setTimeout(r, 1200));

  const sources = await desktopCapturer.getSources({
    types: ['screen'],
    thumbnailSize: { width: display.size.width, height: display.size.height },
  });
  const full = sources[0].thumbnail;
  fs.writeFileSync(path.join(__dirname, '..', '_shots', 'probe-radius.png'), full.toPNG());

  const crop = full.crop({ x, y, width: W, height: H });
  const size = crop.getSize();
  const bmp = crop.toBitmap(); // BGRA + A

  const at = (px, py) => {
    const i = (py * size.width + px) * 4;
    return { b: bmp[i], g: bmp[i + 1], r: bmp[i + 2], a: bmp[i + 3] };
  };
  const isMagenta = (c) => c.r > 200 && c.b > 200 && c.g < 80;

  // 角落与「圆弧附近」都应该是桌面色
  const corner = at(1, 1);
  const arc = at(Math.round(RADIUS * 0.3), Math.round(RADIUS * 0.3));
  const inside = at(RADIUS, RADIUS);
  const center = at(Math.floor(W / 2), Math.floor(H / 2));

  console.log('corner(1,1)   =', JSON.stringify(corner), 'magenta=', isMagenta(corner));
  console.log('arc(0.3r)     =', JSON.stringify(arc), 'magenta=', isMagenta(arc));
  console.log('inside(r,r)   =', JSON.stringify(inside), 'magenta=', isMagenta(inside));
  console.log('center        =', JSON.stringify(center), 'magenta=', isMagenta(center));

  // 沿 45° 对角线找过渡像素：品红→桌面的中间色（既不太红也不太灰）= 抗锯齿证据
  let transition = 0;
  for (let d = 0; d < RADIUS * 1.6; d += 1) {
    const c = at(d, d);
    const notMagenta = !isMagenta(c);
    const notFlat = c.r > 90 && c.r < 240 && c.g > 40;
    if (notMagenta && notFlat) transition++;
  }
  console.log('45° 过渡像素数 =', transition);

  // 放大角落，人眼确认
  const corner40 = crop.crop({ x: 0, y: 0, width: 40, height: 40 });
  const big = corner40.resize({ width: 320, height: 320, quality: 'best' });
  fs.writeFileSync(path.join(__dirname, '..', '_shots', 'probe-radius-corner.png'), big.toPNG());

  console.log(
    'RADIUS_CLIP_WORKS =',
    !isMagenta(corner) && !isMagenta(arc) && isMagenta(center)
  );

  app.exit(0);
});
