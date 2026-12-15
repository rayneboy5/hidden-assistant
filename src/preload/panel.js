'use strict';

/**
 * 外壳 preload（T6 / T15）
 * 面板与主窗口共用：只放行固定几条命令 + 状态订阅。渲染层无法触达网页内部。
 */

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('deepseekPanel', {
  reload: () => ipcRenderer.send('panel:reload'),
  hide: () => ipcRenderer.send('panel:hide'),
  retry: () => ipcRenderer.send('panel:retry'),
  pasteClipboard: () => ipcRenderer.send('panel:paste-clipboard'),
  openMain: () => ipcRenderer.send('panel:open-main'),
  /** 切换当前窗口（小面板 / 主窗口）的置顶状态，主进程按发送方判断是哪个窗口 */
  togglePin: () => ipcRenderer.send('panel:toggle-pin'),

  /** 弹出站点切换菜单（系统菜单，不受原生视图层级影响） */
  pickSite: () => ipcRenderer.send('panel:pick-site'),

  onStatus: (callback) => {
    ipcRenderer.on('panel:status', (_event, payload) => callback(payload));
  },

  onClipboard: (callback) => {
    ipcRenderer.on('panel:clipboard', (_event, payload) => callback(payload));
  },

  onPasteResult: (callback) => {
    ipcRenderer.on('panel:paste-result', (_event, payload) => callback(payload));
  },

  /** 网页主题（深/浅）→ 壳层配色 */
  onTheme: (callback) => {
    ipcRenderer.on('shell:theme', (_event, dark) => callback(Boolean(dark)));
  },

  /** 置顶状态（主进程是唯一事实来源） */
  onPin: (callback) => {
    ipcRenderer.on('panel:pin', (_event, payload) => callback(payload || { onTop: false }));
  },

  /** 角落拖出的圆点展开进度：{ active, progress, origin, maxRadius } */
  onReveal: (callback) => {
    ipcRenderer.on('panel:reveal', (_event, payload) => callback(payload || { active: false }));
  },

  /** 当前 AI 站点：{ id, label, short, accent, sites[] } */
  onSite: (callback) => {
    ipcRenderer.on('panel:site', (_event, payload) => callback(payload || null));
  },
});
