'use strict';

/**
 * 悬浮入口的 preload：一个动作 + 一个状态订阅。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('saintSidebar', {
  openWorkbench: () => ipcRenderer.send('sidebar:open-workbench'),

  /** 工作台是否已经打开：{ open } */
  onState: (callback) => {
    ipcRenderer.on('sidebar:state', (_event, payload) => callback(payload || { open: false }));
  },

  /** 网页主题联动：{ dark } */
  onTheme: (callback) => {
    ipcRenderer.on('sidebar:theme', (_event, payload) => callback(payload || { dark: false }));
  },

  /** 待处理提醒角标：{ count } */
  onBadge: (callback) => {
    ipcRenderer.on('sidebar:badge', (_event, payload) => callback(payload || { count: 0 }));
  },
});
