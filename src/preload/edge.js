'use strict';

/**
 * 边缘小标 preload（T13）
 * 只暴露「点一下」和一个朝向订阅，没有其它能力。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('deepseekEdge', {
  click: () => ipcRenderer.send('edge:click'),
  onOrient: (callback) => {
    ipcRenderer.on('edge:orient', (_event, payload) => callback(payload));
  },
  /** 小标隐藏时只推风格，不重发朝向 */
  onStyle: (callback) => {
    ipcRenderer.on('edge:style', (_event, style) => callback(style));
  },
});
