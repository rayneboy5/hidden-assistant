'use strict';

/**
 * 边缘小标渲染层（T13）
 *
 * 只做两件事：按主进程给的朝向摆正文字，点一下就请求还原悬浮球。
 * 朝向由主进程决定（上/下边缘横排，左右边缘竖排），这里不自己判断屏幕几何。
 */

const api = window.deepseekEdge;

const tab = document.getElementById('tab');
const word = tab.querySelector('.word');

const EDGE_CLASSES = ['edge-left', 'edge-right', 'edge-top', 'edge-bottom'];
const STYLE_CLASSES = [
  'style-solid',
  'style-plain',
  'style-glass-light',
  'style-glass-dark',
];

function applyStyle(style) {
  for (const cls of STYLE_CLASSES) document.body.classList.remove(cls);
  document.body.classList.add(`style-${style || 'solid'}`);
}

function applyOrientation(payload) {
  const edge = (payload && payload.edge) || 'right';
  const rotation = Number(payload && payload.rotation) || 0;

  for (const cls of EDGE_CLASSES) document.body.classList.remove(cls);
  document.body.classList.add(`edge-${edge}`);

  applyStyle((payload && payload.style) || 'solid');

  // 横排时 rotation = 0，不需变换；竖排时整体旋转 ±90°
  word.style.transform = rotation ? `rotate(${rotation}deg)` : 'none';

  tab.title =
    edge === 'left' || edge === 'right'
      ? '点击把 隐藏式个人助手 拉回来'
      : '点击展开 隐藏式个人助手';
}

tab.addEventListener('click', () => api && api.click());

// 右键也给一条退路：万一左键点在透明区没命中，用户还能右键唤回
tab.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (api) api.click();
});

// 仅开发期预览用：?style=plain&edge=right 可直接渲染成某种风格，
// 方便一次性对比四种外观（scripts/probe-tab-styles.js）。
// 必须在 ipc 订阅之前跑：预览窗口没挂 preload，没有 api。
const q = new URLSearchParams(location.search);
if (q.get('style')) {
  applyOrientation({
    edge: q.get('edge') || 'right',
    rotation: Number(q.get('rotation')) || 0,
    style: q.get('style'),
  });
}

if (api && api.onOrient) api.onOrient(applyOrientation);
if (api && api.onStyle) api.onStyle(applyStyle);
