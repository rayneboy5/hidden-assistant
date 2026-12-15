'use strict';

/**
 * 探针：无边框 + 透明窗口能否用系统边框缩放？
 *
 * 这是决定「面板拖动改大小」实现路线的关键实验：
 *   - 能：直接 resizable:true，拿系统缩放（光标形状、吸附、跟手都好）
 *   - 不能：只能在壳层 DOM 里自绘手柄，再把尺寸变化发给主进程
 *
 * 判定方式不是读 API（isResizable 只反映标志位），而是**真的用鼠标拖一下**：
 * 脚本持续把自身 bounds 写到 _shots/resize-probe.json，外部脚本按住右边框拖 100px，
 * 再看 width 有没有变。读标志位会骗人，真实拖拽不会。
 *
 * 用法：
 *   env -u ELECTRON_RUN_AS_NODE ./node_modules/electron/dist/electron.exe scripts/probe-resize.js
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, WebContentsView } = require('electron');

app.disableHardwareAcceleration();

const OUT = path.join(__dirname, '..', '_shots', 'resize-probe.json');

app.whenReady().then(() => {
  const win = new BrowserWindow({
    x: 220,
    y: 180,
    width: 420,
    height: 680,
    minWidth: 320,
    minHeight: 420,
    frame: false,
    transparent: true,
    resizable: true,
    show: false,
    backgroundColor: '#cc3355ff',
    webPreferences: { nodeIntegration: true, contextIsolation: false },
  });

  const view = new WebContentsView();
  view.setBackgroundColor('#ffffff');
  win.contentView.addChildView(view);
  view.setBounds({ x: 0, y: 48, width: 420, height: 632 });

  win.loadURL('data:text/html,<body style="margin:0;background:#eef">probe</body>');
  win.once('ready-to-show', () => win.show());

  const dump = () => {
    if (!win || win.isDestroyed()) return;
    const b = win.getBounds();
    const hwndBuf = win.getNativeWindowHandle();
    fs.writeFileSync(
      OUT,
      JSON.stringify(
        {
          hwnd: hwndBuf.readBigUInt64LE(0).toString(),
          resizable: win.isResizable(),
          minimumSize: win.getMinimumSize(),
          bounds: b,
        },
        null,
        2
      ),
      'utf8'
    );
  };

  dump();
  win.on('resize', dump);
  setInterval(dump, 400);
  setTimeout(() => app.quit(), 40000);

  // 让外部脚本知道窗口已经就绪
  console.log('READY');
});

app.on('window-all-closed', () => {});
