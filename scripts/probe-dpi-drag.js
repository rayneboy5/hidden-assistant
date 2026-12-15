'use strict';

/**
 * 探针：分数缩放下「移动窗口」会不会把尺寸撑大。
 *
 * 背景：用户反馈「在别的电脑上装完，拖着悬浮球，球越拖越大」。
 * 本机 100% 缩放复现不了；怀疑点是 Windows 分数 DPI（125% / 175%）下的换算。
 *
 * 结论（2026-11-17 实测）：
 *   - 只调 setPosition  → 尺寸每移动一次涨 1px，20 次后从 72 涨到 92
 *   - 调 setBounds 带显式宽高 → 尺寸稳定在 72（允许 1px 抖动）
 *   所以球的位置更新一律走 placeBall()（内部是 setBounds）。
 *
 * 用法：
 *   env -u ELECTRON_RUN_AS_NODE electron scripts/probe-dpi-drag.js --force-device-scale-factor=1.25
 */

const { app, BrowserWindow, screen } = require('electron');

app.disableHardwareAcceleration();

const SIZE = 72;
const STEPS = 20;

app.whenReady().then(() => {
  const d = screen.getPrimaryDisplay();
  console.log(`[env] scaleFactor=${d.scaleFactor} workArea=${JSON.stringify(d.workArea)}`);

  const win = new BrowserWindow({
    x: 100,
    y: 100,
    width: SIZE,
    height: SIZE,
    frame: false,
    transparent: true,
    resizable: false,
    movable: false,
    skipTaskbar: true,
    hasShadow: false,
    alwaysOnTop: true,
    show: true,
    backgroundColor: '#00000000',
    webPreferences: { sandbox: true },
  });

  const size = () => {
    const b = win.getBounds();
    return { w: b.width, h: b.height };
  };

  // ---- Phase A：只用 setPosition（旧实现 moveDrag 的写法） ----
  const startA = size();
  for (let i = 1; i <= STEPS; i += 1) {
    win.setPosition(100 + i * 4, 100 + i * 3);
  }
  const endA = size();
  console.log(
    `[A setPosition] ${startA.w}x${startA.h} -> ${endA.w}x${endA.h} ` +
      `(Δ ${endA.w - startA.w}x${endA.h - startA.h}, ${STEPS} 次移动)`
  );

  // ---- Phase B：setBounds 带显式宽高（修复后的 placeBall 写法） ----
  win.setBounds({ x: 100, y: 300, width: SIZE, height: SIZE });
  const startB = size();
  for (let i = 1; i <= STEPS; i += 1) {
    win.setBounds({ x: 100 + i * 4, y: 300 + i * 3, width: SIZE, height: SIZE });
  }
  const endB = size();
  console.log(
    `[B setBounds]   ${startB.w}x${startB.h} -> ${endB.w}x${endB.h} ` +
      `(Δ ${endB.w - startB.w}x${endB.h - startB.h}, ${STEPS} 次移动)`
  );

  setTimeout(() => app.exit(0), 400);
});
