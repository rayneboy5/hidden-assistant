'use strict';

/**
 * T12 验收：shape.js —— 圆角窗口形状
 * 覆盖 AC-40 的核心：形状必须真的把四个角削掉，且不误伤中间区域。
 */

const { test, summary } = require('./harness');
const { roundedRectRects, isPointInShape } = require('../src/main/shape');

const W = 420;
const H = 680;
const R = 14;
const rects = roundedRectRects(W, H, R);

console.log('\n[shape.test]');

test('AC-40 四个角都在形状之外（直角被削掉）', () => {
  const corners = [
    [0, 0],
    [W - 1, 0],
    [0, H - 1],
    [W - 1, H - 1],
  ];
  for (const [x, y] of corners) {
    if (isPointInShape(rects, x, y)) throw new Error(`角点 (${x},${y}) 未被裁掉`);
  }
});

test('AC-40 圆心以内（如 8,8）属于形状——圆角不能削得过头', () => {
  // 半径 14 时，(9,9) 距圆心 (14,14) 约 7.07，落在圆内
  if (!isPointInShape(rects, 9, 9)) throw new Error('圆角内沿被误裁');
});

test('AC-40 中心与四边中点保留', () => {
  const points = [
    [Math.floor(W / 2), Math.floor(H / 2)],
    [Math.floor(W / 2), 0],
    [Math.floor(W / 2), H - 1],
    [0, Math.floor(H / 2)],
    [W - 1, Math.floor(H / 2)],
  ];
  for (const [x, y] of points) {
    if (!isPointInShape(rects, x, y)) throw new Error(`(${x},${y}) 被误裁`);
  }
});

test('AC-40 形状左右对称（同一行左右内缩相同）', () => {
  for (const rect of rects) {
    const leftGap = rect.x;
    const rightGap = W - (rect.x + rect.width);
    if (leftGap !== rightGap) throw new Error(`y=${rect.y} 左右不对称: ${leftGap} vs ${rightGap}`);
  }
});

test('AC-40 矩形不越出窗口边界', () => {
  for (const rect of rects) {
    if (rect.x < 0 || rect.y < 0) throw new Error('负坐标');
    if (rect.x + rect.width > W) throw new Error('右越界');
    if (rect.y + rect.height > H) throw new Error('下越界');
    if (rect.width <= 0 || rect.height <= 0) throw new Error('空矩形');
  }
});

test('AC-40 阶梯矩形纵向连续覆盖，不留空洞', () => {
  let cursor = 0;
  for (const rect of rects) {
    if (rect.y !== cursor) throw new Error(`y=${rect.y} 与上一段结束位置 ${cursor} 不连续`);
    cursor = rect.y + rect.height;
  }
  if (cursor !== H) throw new Error(`覆盖到 ${cursor}，应为 ${H}`);
});

test('半径 0 时退化为整块矩形', () => {
  const plain = roundedRectRects(100, 50, 0);
  if (plain.length !== 1) throw new Error(`应有 1 个矩形，实际 ${plain.length}`);
  if (plain[0].width !== 100 || plain[0].height !== 50) throw new Error('矩形尺寸不对');
});

test('半径超过半短边时自动收敛，不产生负宽度', () => {
  const tiny = roundedRectRects(40, 20, 100);
  for (const rect of tiny) {
    if (rect.width <= 0) throw new Error('出现负宽度');
  }
});

test('矩形数量可控（半径 14 时不超过 40 段，避免 setShape 开销）', () => {
  if (rects.length > 40) throw new Error(`段数 ${rects.length} 偏多`);
});

summary();
