'use strict';

/**
 * 隐秘股票面板 preload
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('stealthStock', {
  getState: () => ipcRenderer.invoke('stock:state'),
  search: (query) => ipcRenderer.invoke('stock:search', query),
  add: (payload) => ipcRenderer.invoke('stock:add', payload),
  remove: (symbol) => ipcRenderer.invoke('stock:remove', symbol),
  select: (symbol) => ipcRenderer.invoke('stock:select', symbol),
  refresh: () => ipcRenderer.invoke('stock:refresh'),
  shrink: () => ipcRenderer.send('stock:shrink'),
  hide: () => ipcRenderer.send('stock:hide'),
  updateConfig: (patch) => ipcRenderer.invoke('stock:config', patch),
  onState: (callback) => {
    ipcRenderer.on('stock:state-update', (_event, payload) => callback(payload));
  },
});
