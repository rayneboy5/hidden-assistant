'use strict';

/**
 * 贴边隐藏几何（T13）—— 纯函数，不 require('electron')
 *
 * 承担三件事：
 *  1. 球贴在哪条边（左上角同时满足时按距离更近的一条）
 *  2. 球收进屏幕外时的坐标
 *  3. 边缘文字小标的位置与朝向（上/下边缘横排，左右边缘竖排）
 */

/** 判定「贴着边」的容差：吸附后距边缘只剩 SNAP_MARGIN(8)，留点余量 */
const EDGE_TOLERANCE = 20;
/**
 * 收进屏幕外后仍保留的像素数。
 * 取 0：完全移出。留 2px 的话球会压在文字小标上（小标只有 24px 厚），
 * 视觉上像小标边缘缺了一块。
 */
const EDGE_PEEK = 0;
/**
 * 唤回后离边缘的距离。
 * 必须大于 EDGE_TOLERANCE：否则「点小标唤回 → 鼠标一离开球 → 又被判定贴边收起来」，
 * 用户会看到球刚出来就缩回去。这是收敛条件，不是审美取值。
 */
const RESTORE_MARGIN = 26;
/** 文字小标尺寸：长边沿屏幕边缘，短边垂直屏幕边缘 */
const TAB_LONG = 96;
const TAB_THICK = 24;

/**
 * 球当前贴在哪条边。
 * @param {{x:number,y:number,width:number,height:number}} ball
 * @param {{x:number,y:number,width:number,height:number}} workArea
 * @param {number} tolerance
 * @returns {'left'|'right'|'top'|'bottom'|null}
 */
function detectEdge(ball, workArea, tolerance = EDGE_TOLERANCE) {
  const dist = {
    left: ball.x - workArea.x,
    right: workArea.x + workArea.width - (ball.x + ball.width),
    top: ball.y - workArea.y,
    bottom: workArea.y + workArea.height - (ball.y + ball.height),
  };

  let best = null;
  let bestDist = Infinity;
  for (const edge of ['left', 'right', 'top', 'bottom']) {
    if (dist[edge] <= tolerance && dist[edge] < bestDist) {
      best = edge;
      bestDist = dist[edge];
    }
  }
  return best;
}

/**
 * 收进屏幕外时的窗口坐标：沿该边向外推，只留 EDGE_PEEK 像素。
 */
function hiddenPosition(edge, ball, workArea, peek = EDGE_PEEK) {
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;

  switch (edge) {
    case 'left':
      return { x: workArea.x - ball.width + peek, y: Math.round(ball.y) };
    case 'right':
      return { x: right - peek, y: Math.round(ball.y) };
    case 'top':
      return { x: Math.round(ball.x), y: workArea.y - ball.height + peek };
    case 'bottom':
      return { x: Math.round(ball.x), y: bottom - peek };
    default:
      return { x: Math.round(ball.x), y: Math.round(ball.y) };
  }
}

/**
 * 从贴边状态恢复到屏幕内的位置（离开边缘够远，不会立刻又被判定贴边）。
 */
function restoredPosition(edge, ball, workArea, margin = RESTORE_MARGIN) {
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;

  switch (edge) {
    case 'left':
      return { x: workArea.x + margin, y: Math.round(ball.y) };
    case 'right':
      return { x: right - ball.width - margin, y: Math.round(ball.y) };
    case 'top':
      return { x: Math.round(ball.x), y: workArea.y + margin };
    case 'bottom':
      return { x: Math.round(ball.x), y: bottom - ball.height - margin };
    default:
      return { x: Math.round(ball.x), y: Math.round(ball.y) };
  }
}

/**
 * 文字小标的窗口矩形与朝向。
 * 上/下边缘横排（文字沿水平方向读），左右边缘竖排。
 *
 * @returns {{x:number,y:number,width:number,height:number,orientation:'h'|'v',rotation:number,edge:string}}
 */
function tabBounds(edge, ball, workArea, size = { long: TAB_LONG, thick: TAB_THICK }) {
  const long = Math.max(40, Math.round(size.long));
  const thick = Math.max(16, Math.round(size.thick));
  const right = workArea.x + workArea.width;
  const bottom = workArea.y + workArea.height;

  const centerX = ball.x + ball.width / 2;
  const centerY = ball.y + ball.height / 2;

  const clamp = (value, min, max) => Math.min(Math.max(value, min), max);

  if (edge === 'left' || edge === 'right') {
    const x = edge === 'left' ? workArea.x : right - thick;
    const y = clamp(
      Math.round(centerY - long / 2),
      workArea.y,
      Math.max(workArea.y, bottom - long)
    );
    return {
      x,
      y,
      width: thick,
      height: long,
      orientation: 'v',
      // 左边缘：文字从下往上读（-90）；右边缘：从上往下读（+90）
      rotation: edge === 'left' ? -90 : 90,
      edge,
    };
  }

  const y = edge === 'top' ? workArea.y : bottom - thick;
  const x = clamp(
    Math.round(centerX - long / 2),
    workArea.x,
    Math.max(workArea.x, right - long)
  );
  return {
    x,
    y,
    width: long,
    height: thick,
    orientation: 'h',
    rotation: 0,
    edge,
  };
}

module.exports = {
  EDGE_TOLERANCE,
  EDGE_PEEK,
  RESTORE_MARGIN,
  TAB_LONG,
  TAB_THICK,
  detectEdge,
  hiddenPosition,
  restoredPosition,
  tabBounds,
};
