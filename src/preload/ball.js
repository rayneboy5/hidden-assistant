'use strict';

/**
 * 球窗口 preload（T5 / T14）
 * 只暴露最小必要面：拖动三连、右键菜单、悬停上报、面板状态订阅。
 * 不暴露 require / ipcRenderer / process —— 渲染层拿不到 Node 能力。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('deepseekBall', {
  dragStart: () => ipcRenderer.send('ball:drag-start'),
  dragMove: (dx, dy) => ipcRenderer.send('ball:drag-move', { dx, dy }),
  dragEnd: (info) => ipcRenderer.send('ball:drag-end', info),
  contextMenu: () => ipcRenderer.send('ball:context-menu'),
  hover: (entering) => ipcRenderer.send('ball:hover', { entering: Boolean(entering) }),
  /** Ctrl+滚轮无级调大小：只传方向，具体尺寸由主进程夹取并持久化 */
  resize: (delta) => ipcRenderer.send('ball:resize', { delta: Math.sign(Number(delta) || 0) }),

  onPanelState: (callback) => {
    ipcRenderer.on('ball:panel-state', (_event, open) => callback(open));
  },
});
