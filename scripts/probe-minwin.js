'use strict';

/**
 * 最小窗口边长探针
 *
 * 现象：把 ballSize 设成 36，窗口实测仍是 64px。
 * 需要分清是「Windows 的最小跟踪尺寸」还是我们自己的代码夹的。
 *
 * 用法：env -u ELECTRON_RUN_AS_NODE electron scripts/probe-minwin.js
 */

const { app, BrowserWindow } = require('electron');

app.disableHardwareAcceleration();

app.whenReady().then(() => {
  const cases = [
    { label: '普通无边框', opts: { frame: false } },
    { label: '透明无边框', opts: { frame: false, transparent: true } },
    { label: '透明+不可移动不可缩放', opts: { frame: false, transparent: true, movable: false, resizable: false } },
  ];

  for (const c of cases) {
    for (const size of [24, 36, 48]) {
      const w = new BrowserWindow({
        ...c.opts,
        x: 60,
        y: 60,
        width: size,
        height: size,
        show: false,
        skipTaskbar: true,
        hasShadow: false,
      });
      const got = w.getBounds();
      const after = (() => {
        w.setBounds({ x: 60, y: 60, width: size, height: size });
        return w.getBounds();
      })();
      console.log(
        `${c.label.padEnd(18)} 请求 ${String(size).padStart(3)} → 创建后 ${got.width}×${got.height}，setBounds 后 ${after.width}×${after.height}`
      );
      w.destroy();
    }
  }

  app.exit(0);
});
