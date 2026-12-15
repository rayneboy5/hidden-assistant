'use strict';

/**
 * T13 验收：edge.js —— 贴边隐藏与文字小标
 * 覆盖 AC-44 / AC-45 / AC-45 的纯函数部分。
 */

const { test, summary } = require('./harness');
const edge = require('../src/main/edge');

const WORK = { x: 0, y: 0, width: 1920, height: 1140 };
const SIZE = 72;

const ballAt = (x, y) => ({ x, y, width: SIZE, height: SIZE });

console.log('\n[edge.test]');

test('AC-44 球紧贴右边 → 识别为 right', () => {
  const e = edge.detectEdge(ballAt(1920 - SIZE - 8, 500), WORK);
  if (e !== 'right') throw new Error(`实际 ${e}`);
});

test('AC-44 球紧贴左/上/下边 → 分别识别', () => {
  if (edge.detectEdge(ballAt(8, 500), WORK) !== 'left') throw new Error('左边未识别');
  if (edge.detectEdge(ballAt(900, 8), WORK) !== 'top') throw new Error('上边未识别');
  if (edge.detectEdge(ballAt(900, 1140 - SIZE - 8), WORK) !== 'bottom') throw new Error('下边未识别');
});

test('AC-44 球在屏幕中间 → null（不触发自动收起）', () => {
  const e = edge.detectEdge(ballAt(900, 500), WORK);
  if (e !== null) throw new Error(`实际 ${e}`);
});

test('AC-44 左上角同时贴边 → 取距离更近的一条，不返回两条', () => {
  const e = edge.detectEdge(ballAt(2, 8), WORK);
  if (e !== 'left') throw new Error(`应取更近的 left，实际 ${e}`);
});

test('AC-44 收进屏幕外：右边缘完全移出屏幕', () => {
  const pos = edge.hiddenPosition('right', ballAt(1920 - SIZE - 8, 500), WORK);
  if (pos.x !== WORK.width - edge.EDGE_PEEK) throw new Error(`x=${pos.x}`);
});

test('AC-44 收进屏幕外：左边缘窗口整体在屏幕左侧', () => {
  const pos = edge.hiddenPosition('left', ballAt(8, 500), WORK);
  if (pos.x + SIZE > 0) throw new Error(`仍有 ${pos.x + SIZE}px 露在屏内`);
});

test('AC-44 还原位置离开边缘，不会立刻又被判定为贴边', () => {
  const restored = edge.restoredPosition('right', ballAt(1912, 500), WORK);
  const again = edge.detectEdge({ ...restored, width: SIZE, height: SIZE }, WORK);
  if (again === 'right') throw new Error('还原后仍被判为贴边，会来回抖动');
});

test('AC-45 左边缘小标：紧贴 x=0，竖向排布', () => {
  const t = edge.tabBounds('left', ballAt(-SIZE, 500), WORK);
  if (t.x !== 0) throw new Error(`x=${t.x}`);
  if (t.orientation !== 'v') throw new Error(`orientation=${t.orientation}`);
  if (t.width !== edge.TAB_THICK) throw new Error('厚度不对');
  if (t.rotation !== -90) throw new Error(`rotation=${t.rotation}`);
});

test('AC-45 右边缘小标：右缘紧贴屏幕右边', () => {
  const t = edge.tabBounds('right', ballAt(1912, 500), WORK);
  if (t.x + t.width !== WORK.width) throw new Error(`右缘 ${t.x + t.width}`);
  if (t.orientation !== 'v') throw new Error('应为竖向');
  if (t.rotation !== 90) throw new Error(`rotation=${t.rotation}`);
});

test('AC-45 上边缘小标：水平排布且紧贴上边', () => {
  const t = edge.tabBounds('top', ballAt(900, -SIZE), WORK);
  if (t.y !== 0) throw new Error(`y=${t.y}`);
  if (t.orientation !== 'h') throw new Error(`orientation=${t.orientation}`);
  if (t.rotation !== 0) throw new Error(`rotation=${t.rotation}`);
  if (t.width !== edge.TAB_LONG) throw new Error('长度不对');
});

test('AC-45 小标沿边缘居中于球心', () => {
  const ball = ballAt(900, -SIZE);
  const t = edge.tabBounds('top', ball, WORK);
  const ballCenter = ball.x + SIZE / 2;
  const tabCenter = t.x + t.width / 2;
  if (Math.abs(ballCenter - tabCenter) > 1) throw new Error(`偏离 ${tabCenter - ballCenter}px`);
});

test('AC-45 小标在角落时仍被夹在工作区内', () => {
  const t = edge.tabBounds('left', ballAt(-SIZE, 1130), WORK);
  if (t.y < WORK.y) throw new Error('上越界');
  if (t.y + t.height > WORK.height) throw new Error('下越界');
});

summary();
