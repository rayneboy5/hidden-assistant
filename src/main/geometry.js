'use strict';

/**
 * 几何计算（T3）—— 全部为纯函数，不 require('electron')，可脱离 GUI 单测。
 *
 * 承担三件事：
 *  1. 面板该出现在球的左边还是右边（AC-10）
 *  2. 球靠近屏幕边缘时的吸附（AC-5）
 *  3. 球被拖出屏幕时的兜底（AC-6）
 */

/** 吸附判定阈值：距边缘小于该值即吸附 */
const SNAP_THRESHOLD = 24;
/** 吸附后与边缘保留的视觉呼吸感 */
const SNAP_MARGIN = 8;
/** 球与面板之间的间隙 */
const PANEL_GAP = 12;
/** 面板距工作区上下边缘的最小留白 */
const PANEL_SAFE_Y = 8;

const DEFAULTS = {
  SNAP_THRESHOLD,
  SNAP_MARGIN,
  PANEL_GAP,
  PANEL_SAFE_Y,
  PANEL_WIDTH: 420,
  PANEL_HEIGHT: 680,
};

function clamp(value, min, max) {
  if (max < min) return min;
  return Math.min(Math.max(value, min), max);
}

/**
 * 把球夹回可视区域：至少要有一半球体留在工作区内（AC-6）。
 * @param {{x:number,y:number,width:number,height:number}} ball
 * @param {{x:number,y:number,width:number,height:number}} workArea
 */
function clampBallToWorkArea(ball, workArea) {
  const halfW = ball.width / 2;
  const halfH = ball.height / 2;

  const minX = workArea.x - halfW;
  const maxX = workArea.x + workArea.width - halfW;
  const minY = workArea.y - halfH;
  const maxY = workArea.y + workArea.height - halfH;

  return {
    x: Math.round(clamp(ball.x, minX, maxX)),
    y: Math.round(clamp(ball.y, minY, maxY)),
  };
}

/**
 * 边缘吸附：松手时若距某条边小于阈值，贴过去（AC-5）。
 * 只做水平与垂直两种独立判定，四角同时满足时两个方向都吸。
 */
function snapToEdge(ball, workArea, threshold = SNAP_THRESHOLD) {
  let { x, y } = ball;

  const distLeft = x - workArea.x;
  const distRight = workArea.x + workArea.width - (x + ball.width);
  const distTop = y - workArea.y;
  const distBottom = workArea.y + workArea.height - (y + ball.height);

  if (distLeft < threshold) {
    x = workArea.x + SNAP_MARGIN;
  } else if (distRight < threshold) {
    x = workArea.x + workArea.width - ball.width - SNAP_MARGIN;
  }

  if (distTop < threshold) {
    y = workArea.y + SNAP_MARGIN;
  } else if (distBottom < threshold) {
    y = workArea.y + workArea.height - ball.height - SNAP_MARGIN;
  }

  return { x: Math.round(x), y: Math.round(y) };
}

/**
 * 面板定位（AC-10）：
 *   球心在屏幕右半 → 面板放左侧；否则放右侧。
 *   纵向以球心居中，并夹在工作区内。
 */
function panelPosition(ball, workArea, panel) {
  const ballCenterX = ball.x + ball.width / 2;
  const screenCenterX = workArea.x + workArea.width / 2;

  let x;
  if (ballCenterX > screenCenterX) {
    x = ball.x - panel.width - PANEL_GAP;
  } else {
    x = ball.x + ball.width + PANEL_GAP;
  }

  // 水平方向同样夹一下，避免贴边时面板跑出屏幕
  x = clamp(x, workArea.x + PANEL_SAFE_Y, workArea.x + workArea.width - panel.width - PANEL_SAFE_Y);

  const ballCenterY = ball.y + ball.height / 2;
  const maxY = workArea.y + workArea.height - panel.height - PANEL_SAFE_Y;
  const y = clamp(ballCenterY - panel.height / 2, workArea.y + PANEL_SAFE_Y, maxY);

  return { x: Math.round(x), y: Math.round(y) };
}

module.exports = {
  DEFAULTS,
  clamp,
  clampBallToWorkArea,
  snapToEdge,
  panelPosition,
};
