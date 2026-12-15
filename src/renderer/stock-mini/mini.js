'use strict';

const api = window.stealthMini || null;
const ticker = document.getElementById('ticker');
const priceEl = document.getElementById('price');

const THRESHOLD = 4;
let drag = null;
let rafId = 0;

function formatMiniPrice(val) {
  if (!Number.isFinite(val)) return '--';
  if (val >= 10000) return val.toFixed(0);
  if (val >= 1000) return val.toFixed(1);
  return val.toFixed(2);
}

function render(data) {
  if (!data) return;
  document.body.classList.toggle('is-transparent', Boolean(data.transparentPill));

  ticker.classList.remove('trend-up', 'trend-down', 'trend-flat');
  const trend = data.trend === 'up' ? 'up' : data.trend === 'down' ? 'down' : 'flat';
  ticker.classList.add(`trend-${trend}`);

  priceEl.textContent = data.hasWatchlist ? formatMiniPrice(data.price) : '--';

  if (data.hasWatchlist && Number.isFinite(data.price)) {
    const sign = data.changePct > 0 ? '+' : '';
    ticker.title = `${data.name} (${data.symbol.toUpperCase()}) ${data.price.toFixed(2)} ${sign}${data.changePct.toFixed(2)}%\n双击展开 · 滚轮切股 · 右键菜单`;
  } else {
    ticker.title = '暂无自选股票 · 双击展开添加';
  }
}

document.addEventListener('pointerdown', (e) => {
  if (e.button !== 0 || !api) return;
  drag = { sx: e.screenX, sy: e.screenY, moved: false };
  try {
    e.target.setPointerCapture(e.pointerId);
  } catch (_) {}
  api.dragStart();
});

document.addEventListener('pointermove', (e) => {
  if (!drag || !api) return;
  if (!drag.moved && Math.hypot(e.screenX - drag.sx, e.screenY - drag.sy) >= THRESHOLD) {
    drag.moved = true;
  }
  if (!drag.moved || rafId) return;
  rafId = requestAnimationFrame(() => {
    rafId = 0;
    if (drag) api.dragMove();
  });
});

function endDrag() {
  if (!drag || !api) return;
  const moved = drag.moved;
  drag = null;
  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  api.dragEnd(moved);
}

document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

ticker.addEventListener('dblclick', (e) => {
  e.preventDefault();
  if (api) api.expand();
});

document.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault();
    if (api) api.cycle(e.deltaY > 0 ? 1 : -1);
  },
  { passive: false }
);

document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  if (api) api.contextMenu();
});

if (api) api.onState(render);
