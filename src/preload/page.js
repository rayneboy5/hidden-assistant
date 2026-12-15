'use strict';

/**
 * 网页主题探针 + 小面板缩放手柄（挂在 WebContentsView 上的 preload）
 *
 * 主题探针：让壳层的工具条知道「网页现在是深色还是浅色」。
 * 浅色网页 + 深色额头会像贴了块黑胶带，所以额头必须跟着网页走。
 *
 * 缩放手柄：透明窗口在 Windows 上拿不到系统缩放（Electron 会把 resizable 强行置 false，
 * 实测见 scripts/probe-resize.js），而原生 WebContentsView 又压在壳层 DOM 之上、
 * 壳层收不到它范围内的鼠标事件。于是手柄只能落在网页这一层：注入几条 6px 的透明覆盖带，
 * 只负责「报告指针屏幕坐标」，真正的 setBounds 在主进程（windows.beginPanelResize）。
 *
 * 边界：主题探针仍然只读；缩放手柄只追加一个自建的覆盖层，不读、不改 DeepSeek 的任何节点。
 * 仅在作为「小面板」宿主时启用；移交到主窗口（有系统边框）时会被主进程关掉。
 */

const { ipcRenderer } = require('electron');

/* ---------------- 登录态：页面脚本跑之前先把凭据放回去 ---------------- */

/**
 * 为什么必须在 preload 里做，而且必须赶在页面脚本之前：
 * DeepSeek 的登录凭据全在 localStorage（userToken / settingsJwt），
 * 它自己的启动逻辑一旦发现「没有 token」就会把登录态判成已退出，
 * 之后再写回去也已经晚了（页面已经渲染成登录页，且会再写一次 null）。
 *
 * preload 与页面在同一个 origin 上，localStorage 是同一份存储，
 * 所以这里写进去，页面脚本第一行就能读到。
 *
 * 只在「当前没有、备份里有」时补 —— 页面刚登录写的新值绝不被覆盖。
 */
function restoreAuthFromVault() {
  try {
    const host = String(location.hostname || '');
    if (!/(^|\.)deepseek\.com$/i.test(host)) return;
    const values = ipcRenderer.sendSync('page:auth-vault') || {};
    const keys = Object.keys(values);
    if (!keys.length) return;
    for (const k of keys) {
      try {
        if (!localStorage.getItem(k)) localStorage.setItem(k, values[k]);
      } catch (_) {
        /* 单个键写失败不影响其他键 */
      }
    }
  } catch (_) {
    /* 拿不到备份就按未登录处理，页面照常显示登录页 */
  }
}

restoreAuthFromVault();

let last = null;

/** 取实际可见的背景色：body 透明时逐级往上找 */
function effectiveBg() {
  const chain = [document.body, document.documentElement];
  for (const el of chain) {
    if (!el) continue;
    const bg = getComputedStyle(el).backgroundColor || '';
    const m = bg.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?\)/i);
    if (!m) continue;
    const alpha = m[4] === undefined ? 1 : Number(m[4]);
    if (alpha < 0.5) continue; // 全透明的层不算数
    return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]) };
  }
  return null;
}

/** 相对亮度（sRGB 近似，够用且便宜） */
function luminance({ r, g, b }) {
  const f = (v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * f(r) + 0.7152 * f(g) + 0.0722 * f(b);
}

function report() {
  const bg = effectiveBg();
  if (!bg) return;
  const dark = luminance(bg) < 0.5;
  if (dark === last) return;
  last = dark;
  try {
    ipcRenderer.send('page:theme', dark);
  } catch (_) {
    /* 窗口正在销毁时忽略 */
  }
}

function start() {
  report();

  // 主题切换通常表现为 html/body 的 class 或 style 变化
  try {
    const mo = new MutationObserver(() => report());
    const opts = { attributes: true, attributeFilter: ['class', 'style', 'data-theme'] };
    if (document.documentElement) mo.observe(document.documentElement, opts);
    if (document.body) mo.observe(document.body, opts);
  } catch (_) {}

  // 兜底轮询：有些主题切换只改 CSS 变量，不触发属性变更
  setInterval(report, 800);

  document.addEventListener('DOMContentLoaded', report, { once: true });
  window.addEventListener('load', report, { once: true });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', start, { once: true });
} else {
  start();
}

/* ---------------- 小面板缩放手柄 ---------------- */

const BAND = 6; // 边缘手感宽度
const CORNER = 14; // 底角方块边长
const Z = 2147483647;

const STRIPS = [
  { edge: 'left', css: { top: '0', left: '0', bottom: '0', width: `${BAND}px`, cursor: 'ew-resize' } },
  { edge: 'right', css: { top: '0', right: '0', bottom: '0', width: `${BAND}px`, cursor: 'ew-resize' } },
  { edge: 'bottom', css: { left: '0', right: '0', bottom: '0', height: `${BAND}px`, cursor: 'ns-resize' } },
  {
    edge: 'bottom-left',
    css: { left: '0', bottom: '0', width: `${CORNER}px`, height: `${CORNER}px`, cursor: 'nesw-resize' },
  },
  {
    edge: 'bottom-right',
    css: { right: '0', bottom: '0', width: `${CORNER}px`, height: `${CORNER}px`, cursor: 'nwse-resize' },
  },
];

let layer = null;
let resizeEnabled = false;
/** 正在拖动的手柄 */
let drag = null;
let rafPending = 0;

function buildLayer() {
  const box = document.createElement('div');
  box.id = 'wb-resize-layer';
  const s = box.style;
  s.position = 'fixed';
  s.left = '0';
  s.top = '0';
  s.right = '0';
  s.bottom = '0';
  s.margin = '0';
  s.padding = '0';
  s.border = '0';
  s.background = 'transparent';
  // 整层不吃事件，只有下面几条带子吃，否则网页就点不动了
  s.pointerEvents = 'none';
  s.zIndex = String(Z);
  s.display = 'none';

  for (const item of STRIPS) {
    const strip = document.createElement('div');
    const cs = strip.style;
    cs.position = 'fixed';
    cs.pointerEvents = 'auto';
    cs.background = 'transparent';
    cs.margin = '0';
    cs.padding = '0';
    cs.border = '0';
    cs.touchAction = 'none';
    Object.assign(cs, item.css);
    strip.addEventListener('pointerdown', (e) => startDrag(e, item.edge));
    box.appendChild(strip);
  }

  return box;
}

function ensureLayer() {
  // 挂在 documentElement 上：SPA 换根节点时不会连带把覆盖层删掉
  const host = document.documentElement;
  if (!host) return null;
  if (!layer || !layer.isConnected) {
    layer = layer || buildLayer();
    host.appendChild(layer);
  }
  return layer;
}

function applyLayerState() {
  const el = ensureLayer();
  if (!el) return;
  el.style.display = resizeEnabled ? 'block' : 'none';
}

function startDrag(event, edge) {
  if (!resizeEnabled || event.button !== 0) return;
  // 手柄上的按下绝不能传给页面：否则会触发选词/拖拽网页内容
  event.preventDefault();
  event.stopPropagation();

  drag = { edge, target: event.currentTarget, pointerId: event.pointerId };
  try {
    event.currentTarget.setPointerCapture(event.pointerId);
  } catch (_) {}

  // 只报告「哪个手柄被按下」：指针坐标一律由主进程读系统光标，
  // 网页层报 screenX/screenY 会在窗口缩放时成片漂移（实测 dy 从 -7 漂到 +27）。
  ipcRenderer.send('panel:resize-start', { edge });
}

function onPointerMove() {
  if (!drag) return;
  // 每帧最多发一次：setBounds 会重排网页，发太密反而卡。
  // 不带坐标 —— 主进程自己读光标，比渲染层同步过来的值准。
  if (rafPending) return;
  rafPending = requestAnimationFrame(() => {
    rafPending = 0;
    ipcRenderer.send('panel:resize-move');
  });
}

function endDrag() {
  if (!drag) return;
  const { target, pointerId } = drag;
  drag = null;
  if (rafPending) {
    cancelAnimationFrame(rafPending);
    rafPending = 0;
  }
  try {
    if (target && target.releasePointerCapture) target.releasePointerCapture(pointerId);
  } catch (_) {}
  ipcRenderer.send('panel:resize-end');
}

window.addEventListener('pointermove', onPointerMove, true);
window.addEventListener('pointerup', endDrag, true);
window.addEventListener('pointercancel', endDrag, true);
window.addEventListener('blur', endDrag);

ipcRenderer.on('page:resize-layer', (_event, payload) => {
  resizeEnabled = Boolean(payload && payload.enabled);
  if (!resizeEnabled) endDrag();
  applyLayerState();
});

// 放在文件末尾：上面用的是 const，提前调用会踩到 TDZ
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', applyLayerState, { once: true });
} else {
  applyLayerState();
}
