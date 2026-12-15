'use strict';

/**
 * 纯展示层：主进程用全局钩子判定点击/拖拽，这里只负责把状态画出来。
 *
 * 两种尺寸都由主进程推来：
 *   ballSize   球体直径（默认 12px）
 *   radialSize 环形菜单直径（随球体放大，但有「放得下四个标签」的下限）
 * 环形的所有半径、字号、描边都从这两个数算，所以改球大小的时候整套视觉一起缩放。
 */

const DIRS = {
  up: { from: -135, to: -45, mid: -90 },
  right: { from: -45, to: 45, mid: 0 },
  down: { from: 45, to: 135, mid: 90 },
  left: { from: 135, to: 225, mid: 180 },
};
const FALLBACK_LABELS = {
  chat: '查询', translate: '翻译', copy: '复制',
  paste: '粘贴', delete: '删除', none: '无',
};
/** 扇区之间留的缝：没有缝就是一块饼，有了缝才像四块金属板 */
const GAP_DEG = 3.2;

const svg = document.getElementById('ring');
const labelsEl = document.getElementById('labels');

let ringSize = 0;
let ballSize = 0;
let center = { x: 0, y: 0 };
let highlight = null;
let radialOn = false;

const sectors = {};
const bevels = {};
const captions = {};

const fmt = (n) => Math.round(n * 100) / 100;

/** SVG 元素没有 hidden 这个 IDL 属性，只能老老实实改 attribute（CSS 才认） */
function toggleHidden(el, hidden) {
  if (hidden) el.setAttribute('hidden', '');
  else el.removeAttribute('hidden');
}

function polar(radius, degree) {
  const a = (degree * Math.PI) / 180;
  return [center.x + radius * Math.cos(a), center.y + radius * Math.sin(a)];
}

function sectorPath(rIn, rOut, from, to) {
  const [x0, y0] = polar(rOut, from);
  const [x1, y1] = polar(rOut, to);
  const [x2, y2] = polar(rIn, to);
  const [x3, y3] = polar(rIn, from);
  return (
    `M ${fmt(x0)} ${fmt(y0)} ` +
    `A ${fmt(rOut)} ${fmt(rOut)} 0 0 1 ${fmt(x1)} ${fmt(y1)} ` +
    `L ${fmt(x2)} ${fmt(y2)} ` +
    `A ${fmt(rIn)} ${fmt(rIn)} 0 0 0 ${fmt(x3)} ${fmt(y3)} Z`
  );
}

function arcPath(radius, from, to) {
  const [x0, y0] = polar(radius, from);
  const [x1, y1] = polar(radius, to);
  return `M ${fmt(x0)} ${fmt(y0)} A ${fmt(radius)} ${fmt(radius)} 0 0 1 ${fmt(x1)} ${fmt(y1)}`;
}

const DEFS = `
<defs>
  <radialGradient id="gPlate" cx="50%" cy="8%" r="88%">
    <stop offset="0%" stop-color="#4a505a"/>
    <stop offset="42%" stop-color="#252930"/>
    <stop offset="100%" stop-color="#0a0c10"/>
  </radialGradient>
  <radialGradient id="gPlateOn" cx="50%" cy="10%" r="92%">
    <stop offset="0%" stop-color="#e6ecf5"/>
    <stop offset="34%" stop-color="#9aa5b4"/>
    <stop offset="100%" stop-color="#2d3341"/>
  </radialGradient>
  <linearGradient id="gSilver" x1="0" y1="0" x2="0.35" y2="1">
    <stop offset="0%" stop-color="#ffffff"/>
    <stop offset="32%" stop-color="#bcc6d4"/>
    <stop offset="68%" stop-color="#78828f"/>
    <stop offset="100%" stop-color="#eaf1f8"/>
  </linearGradient>
  <radialGradient id="gHub" cx="34%" cy="26%" r="82%">
    <stop offset="0%" stop-color="#9ea6b1"/>
    <stop offset="30%" stop-color="#2a2e35"/>
    <stop offset="100%" stop-color="#000000"/>
  </radialGradient>
  <filter id="fRingShadow" x="-40%" y="-40%" width="180%" height="180%">
    <feDropShadow dx="0" dy="1.1" stdDeviation="1.5" flood-color="#000000" flood-opacity="0.32"/>
  </filter>
</defs>`;

/**
 * 环形几何：外缘留 4.8% 给投影，内圈就是「球窝」——
 * 四块板从球窝一直铺到外缘，看起来才是「围着球的四个按钮」，
 * 而不是「一个大黑盖外面套个细圈」。
 */
function ringGeometry(size) {
  const rOut = size * 0.452;
  const rIn = Math.max(ballSize / 2 + 5, size * 0.16);
  return { rOut, rIn, labelR: (rIn + rOut) / 2 };
}

/**
 * 形变参数：环形从「球的大小」长到「环的大小」，球本身拉伸到球窝尺寸后淡出。
 * 两个比值都在这里算，CSS 只负责按它们插值。
 */
function setMorphVars(size) {
  const { rIn } = ringGeometry(size);
  const root = document.documentElement.style;
  root.setProperty('--ring-from', String(Math.max(0.12, ballSize / size)));
  root.setProperty('--hub-scale', String(Math.max(1.4, (rIn * 2) / Math.max(1, ballSize))));
}

/** 展开/收起的一次性动画：靠 class 触发，动画结束后摘掉，避免影响后续状态切换 */
let morphTimer = null;
function playMorph(opening) {
  const body = document.body;
  body.classList.remove('opening', 'closing');
  // 强制回流，否则连续开关时同一个 class 不会重启动画
  void body.offsetWidth;
  body.classList.add(opening ? 'opening' : 'closing');
  if (morphTimer) clearTimeout(morphTimer);
  morphTimer = setTimeout(() => {
    body.classList.remove('opening', 'closing');
    morphTimer = null;
  }, opening ? 240 : 170);
}

/** 按尺寸重建环形（几何、字号、倒角位置都跟着变） */
function buildRing(size) {
  const cx = center.x;
  const cy = center.y;
  const { rOut, rIn } = ringGeometry(size);

  ringSize = size;
  svg.setAttribute('viewBox', `0 0 ${size} ${size}`);
  svg.setAttribute('width', String(size));
  svg.setAttribute('height', String(size));
  svg.style.width = `${size}px`;
  svg.style.height = `${size}px`;

  let plates = '';
  for (const dir of Object.keys(DIRS)) {
    const d = DIRS[dir];
    const from = d.from + GAP_DEG;
    const to = d.to - GAP_DEG;
    plates += `<path class="sector" data-dir="${dir}" d="${sectorPath(rIn, rOut, from, to)}"/>`;
    plates += `<path class="bevel" data-dir="${dir}" d="${arcPath(rOut - 1.3, from + 2, to - 2)}"/>`;
  }

  svg.innerHTML =
    DEFS +
    `<g filter="url(#fRingShadow)">${plates}</g>` +
    `<circle class="hub" cx="${fmt(cx)}" cy="${fmt(cy)}" r="${fmt(rIn)}"/>`;

  for (const dir of Object.keys(DIRS)) {
    sectors[dir] = svg.querySelector(`.sector[data-dir="${dir}"]`);
    bevels[dir] = svg.querySelector(`.bevel[data-dir="${dir}"]`);
  }
}

function buildLabels(size) {
  const radius = ringGeometry(size).labelR;
  const font = Math.max(9, Math.round(size * 0.098));
  labelsEl.innerHTML = '';
  for (const dir of Object.keys(DIRS)) {
    const el = document.createElement('div');
    el.className = 'sector-label';
    el.dataset.dir = dir;
    const [x, y] = polar(radius, DIRS[dir].mid);
    el.style.left = `${fmt(x)}px`;
    el.style.top = `${fmt(y)}px`;
    el.style.fontSize = `${font}px`;
    labelsEl.appendChild(el);
    captions[dir] = el;
  }
}

function applyBallSize(size) {
  ballSize = size;
  // 12px 的球用 1.2px 银边；球越大边越厚，否则看着像塑料
  const rim = size <= 10 ? 1 : size <= 20 ? 1.4 : 2;
  const root = document.documentElement.style;
  root.setProperty('--ball', `${size}px`);
  root.setProperty('--rim', `${rim}px`);
}

function paintCaptions(names, actions) {
  for (const dir of Object.keys(DIRS)) {
    const el = captions[dir];
    if (!el) continue;
    const id = actions[dir] || 'none';
    el.textContent = names[id] || FALLBACK_LABELS[id] || '无';
    el.title = id;
    const active = radialOn && highlight === dir;
    el.classList.toggle('active', active);
    el.classList.toggle('idle', radialOn && !active && id === 'none');
  }
}

function paintSectors() {
  for (const dir of Object.keys(DIRS)) {
    const path = sectors[dir];
    const bevel = bevels[dir];
    if (!path) continue;
    path.classList.toggle('active', radialOn && highlight === dir);
    if (bevel) bevel.style.opacity = radialOn && highlight === dir ? '1' : '0.75';
  }
}

function paint(state) {
  const s = state || {};

  const nextBall = Number(s.ballSize) || 10;
  if (nextBall !== ballSize) applyBallSize(nextBall);

  const nextRadial = Number(s.radialSize) || 0;
  const wasRadial = radialOn;
  radialOn = Boolean(s.radial);
  highlight = s.highlight || null;

  // 外观风格：主进程是唯一事实来源，这里只落 data-style
  const style = s.style || 'bead';
  if (document.body.dataset.style !== style) document.body.dataset.style = style;

  toggleHidden(svg, !radialOn);
  toggleHidden(labelsEl, !radialOn);

  const fallback = (nextBall + 12) / 2;
  const cx = s.center && Number.isFinite(s.center.x) ? s.center.x : fallback;
  const cy = s.center && Number.isFinite(s.center.y) ? s.center.y : fallback;
  const moved = center.x !== cx || center.y !== cy;
  center = { x: cx, y: cy };
  const root = document.documentElement.style;
  root.setProperty('--cx', `${fmt(cx)}px`);
  root.setProperty('--cy', `${fmt(cy)}px`);

  if (radialOn) {
    const size = nextRadial || ringSize || 96;
    if (size !== ringSize || moved) {
      buildRing(size);
      buildLabels(size);
      setMorphVars(size);
    }
    // 刚展开：球自己胀成球窝，环从球的尺度放大到位（用户要的「放大拉伸」）
    if (!wasRadial) playMorph(true);
    paintSectors();
    paintCaptions(s.labels || FALLBACK_LABELS, s.actions || {});
  } else if (wasRadial) {
    playMorph(false);
  }
}

applyBallSize(10);
paint({ ballSize: 10, center: { x: 11, y: 11 } });

if (window.dsBall && typeof window.dsBall.onState === 'function') {
  window.dsBall.onState(paint);
}
