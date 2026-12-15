'use strict';

/**
 * 球窗口渲染层（T5 / T7）
 *
 * 只做两件事：把视觉画出来、把「点击 vs 拖动」判断准了报给主进程。
 * 不直接操作窗口，不放任何业务状态。
 *
 * 判定规则（来自 spec FR-2.1 / FR-2.3）：
 *   按下与抬起之间累计位移 < 5px  → 点击
 *   ≥ 5px                        → 拖动
 */

const api = window.deepseekBall;
const body = document.body;
const THRESHOLD = 5;

let drag = null; // { startX, startY, moved }
let rafId = 0;
let pending = null;

function beginDrag(e) {
  if (e.button !== 0) return;

  drag = { startX: e.screenX, startY: e.screenY, moved: false };
  body.classList.add('pressing');

  try {
    e.target.setPointerCapture(e.pointerId);
  } catch (_) {
    /* 某些合成事件没有可捕获的 pointerId，忽略 */
  }

  api.dragStart();
}

function moveDrag(e) {
  if (!drag) return;

  const dx = e.screenX - drag.startX;
  const dy = e.screenY - drag.startY;

  if (!drag.moved && Math.hypot(dx, dy) >= THRESHOLD) {
    drag.moved = true;
    body.classList.remove('pressing');
    body.classList.add('dragging');
  }

  if (!drag.moved) return;

  // rAF 节流：一帧最多发一次 IPC，避免拖动时 IPC 洪水
  pending = { dx, dy };
  if (rafId) return;

  rafId = requestAnimationFrame(() => {
    rafId = 0;
    if (pending) {
      api.dragMove(pending.dx, pending.dy);
      pending = null;
    }
  });
}

function endDrag(e) {
  if (!drag) return;

  const moved = drag.moved;
  const dx = e.screenX - drag.startX;
  const dy = e.screenY - drag.startY;

  drag = null;
  body.classList.remove('dragging', 'pressing');

  if (rafId) {
    cancelAnimationFrame(rafId);
    rafId = 0;
  }
  pending = null;

  api.dragEnd({ moved, dx, dy });
}

// 指针移出窗口后仍要能收到事件，所以监听挂在 document 上
document.addEventListener('pointerdown', beginDrag);
document.addEventListener('pointermove', moveDrag);
document.addEventListener('pointerup', endDrag);
document.addEventListener('pointercancel', endDrag);

// 阻止右键菜单与拖拽选中（透明窗口里容易触发奇怪的默认行为）
document.addEventListener('contextmenu', (e) => {
  e.preventDefault();
  api.contextMenu();
});
document.addEventListener('dragstart', (e) => e.preventDefault());

// 面板开合状态 → 球体视觉反馈
api.onPanelState((open) => {
  body.classList.toggle('panel-open', Boolean(open));
});

/* ---------- 贴边自动收起 ----------
   主进程不轮询鼠标位置，而是等这里报「指针离开窗口」。
   这样「鼠标一离开就收起来」的行为只由真实指针触发，自测可覆盖。 */

document.addEventListener('mouseleave', () => api.hover(false));
document.addEventListener('mouseenter', () => api.hover(true));

/* ---------- Ctrl + 滚轮调大小 ----------
   档位菜单只能给几档，用户想要「再小一点」时没有档位可选。
   这里做成无级微调：每次 ±4px，主进程负责夹到 32~128 并持久化。 */
document.addEventListener(
  'wheel',
  (e) => {
    if (!e.ctrlKey) return; // 不按 Ctrl 不做任何事，避免滚动球时误改
    e.preventDefault();
    api.resize(e.deltaY > 0 ? -1 : 1);
  },
  { passive: false }
);
