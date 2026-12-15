'use strict';

/**
 * 迷你悬浮球 preload
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stealthMini', {
  dragStart: () => ipcRenderer.send('stock-mini:drag-start'),
  dragMove: () => ipcRenderer.send('stock-mini:drag-move'),
  dragEnd: (moved) => ipcRenderer.send('stock-mini:drag-end', { moved: Boolean(moved) }),
  expand: () => ipcRenderer.send('stock-mini:expand'),
  cycle: (delta) => ipcRenderer.send('stock-mini:cycle', { delta: Number(delta) || 1 }),
  contextMenu: () => ipcRenderer.send('stock-mini:context-menu'),
  onState: (callback) => {
    ipcRenderer.on('stock-mini:state', (_event, payload) => callback(payload));
  },
});
