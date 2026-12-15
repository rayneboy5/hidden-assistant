'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('dsBall', {
  onState: (callback) =>
    ipcRenderer.on('selectball:state', (_event, state) => callback(state)),
});
