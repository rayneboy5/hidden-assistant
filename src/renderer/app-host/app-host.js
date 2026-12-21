'use strict';

/**
 * 内置应用的独立窗口外壳：整页只放一个 iframe。
 *
 * 不把 saint-app:// 直接当顶层页面加载，是因为 Chromium 按「顶层站点」给 iframe 分区存储：
 * 工作台里的应用 iframe 挂在 file:// 页面下，这里也必须挂在 file:// 页面下，
 * 两处读写的才是同一份 localStorage / IndexedDB —— 否则弹出来的窗口里进度全空。
 */

(function boot() {
  const params = new URLSearchParams(location.search);
  const appId = params.get('app') || '';
  const src = params.get('src') || '';
  const frame = document.getElementById('app-frame');

  const valid = /^[a-z][a-z0-9-]{0,31}$/.test(appId) && src.startsWith(`saint-app://${appId}/`);
  if (!valid) {
    frame.remove();
    document.getElementById('host-error').hidden = false;
    return;
  }
  frame.src = src;
  frame.focus();
})();
