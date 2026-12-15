'use strict';

/**
 * 圆角窗口形状（T12）—— 纯函数，不 require('electron')
 *
 * 为什么需要它：
 *   WebContentsView 是原生子视图，不支持 border-radius。过去靠「视图内缩 8px、
 *   壳层画圆角」来遮，结果是外圈一条黑边 + 视图的直角在圆角内侧露出来。
 *   正确做法是把「窗口本身」裁成圆角（win.setShape），原生子视图会一起被裁掉。
 *
 * setShape 只接受矩形数组，所以圆角必须用阶梯矩形逼近。
 */

/**
 * 生成圆角矩形的阶梯矩形集合，供 BrowserWindow.setShape 使用。
 *
 * @param {number} width  窗口宽（px）
 * @param {number} height 窗口高（px）
 * @param {number} radius 圆角半径；超过半短边时自动收敛
 * @param {number} step   阶梯高度（px）。1 最平滑，但矩形数量最多
 * @returns {{x:number,y:number,width:number,height:number}[]}
 */
function roundedRectRects(width, height, radius, step = 1) {
  const w = Math.max(1, Math.round(width));
  const h = Math.max(1, Math.round(height));
  const maxR = Math.floor(Math.min(w, h) / 2);
  const r = Math.max(0, Math.min(Math.round(radius) || 0, maxR));
  const band = Math.max(1, Math.round(step) || 1);

  if (r === 0) return [{ x: 0, y: 0, width: w, height: h }];

  /** 该扫描行的左右内缩量：圆角区按圆弧算，中段为 0 */
  const insetAt = (y) => {
    if (y >= r && y <= h - r) return 0;
    const cy = y < r ? r : h - r;
    const dy = Math.abs(y - cy); // 0..r
    const dx = Math.sqrt(Math.max(0, r * r - dy * dy));
    return Math.round(r - dx);
  };

  const rects = [];
  let runStart = 0;
  let runInset = -1;

  for (let y = 0; y < h; y += band) {
    const yEnd = Math.min(h, y + band);
    // 用这一带最靠内的那一行算内缩：宁可多裁一点，也不要画出圆角外的像素
    const inset = insetAt(yEnd - 1);

    if (runInset === -1) {
      runStart = y;
      runInset = inset;
      continue;
    }

    if (inset !== runInset) {
      rects.push({ x: runInset, y: runStart, width: w - runInset * 2, height: y - runStart });
      runStart = y;
      runInset = inset;
    }
  }
  rects.push({ x: runInset, y: runStart, width: w - runInset * 2, height: h - runStart });

  return rects.filter((rect) => rect.width > 0 && rect.height > 0);
}

/** 判定点是否落在形状内（自测与调试图用） */
function isPointInShape(rects, x, y) {
  return rects.some(
    (rect) =>
      x >= rect.x &&
      x < rect.x + rect.width &&
      y >= rect.y &&
      y < rect.y + rect.height
  );
}

module.exports = { roundedRectRects, isPointInShape };
