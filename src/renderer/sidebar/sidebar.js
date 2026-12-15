'use strict';

/**
 * 悬浮入口的渲染层：只有一个动作 —— 告诉主进程「把工作台叫出来」。
 * 状态（工作台开着没有）由主进程推回来，用来切换图标形态。
 */

const bridge = window.saintSidebar || null;
const dock = document.getElementById('dock');
const badge = document.getElementById('dock-badge');

dock.addEventListener('click', () => {
  if (bridge && bridge.openWorkbench) bridge.openWorkbench();
});

if (bridge && bridge.onState) {
  bridge.onState((payload) => {
    dock.classList.toggle('is-open', Boolean(payload && payload.open));
  });
}

if (bridge && bridge.onTheme) {
  bridge.onTheme((payload) => {
    document.body.dataset.theme = payload && payload.dark ? 'dark' : 'light';
  });
}

if (bridge && bridge.onBadge && badge) {
  bridge.onBadge((payload) => {
    const n = Number(payload && payload.count) || 0;
    badge.hidden = n <= 0;
    badge.textContent = n > 99 ? '99+' : String(n);
  });
}
