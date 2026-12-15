'use strict';

/**
 * T3 验收：geometry.js
 * 覆盖 AC-5（吸附）、AC-6（不丢出屏幕）、AC-10（面板左右避让）
 */

const { test, summary } = require('./harness');
const geo = require('../src/main/geometry');

const SCREEN = { x: 0, y: 0, width: 1920, height: 1040 };
const PANEL = { width: 420, height: 680 };
const SIZE = 72;

function ballAt(x, y) {
  return { x, y, width: SIZE, height: SIZE };
}

console.log('\n[geometry.test]');

test('AC-10 球在右半屏 → 面板出现在左侧且不重叠', () => {
  const ball = ballAt(1400, 500);
  const pos = geo.panelPosition(ball, SCREEN, PANEL);
  if (pos.x + PANEL.width > ball.x) {
    throw new Error(`面板右边缘 ${pos.x + PANEL.width} 越过球左边缘 ${ball.x}`);
  }
});

test('AC-10 球在左半屏 → 面板出现在右侧', () => {
  const ball = ballAt(80, 500);
  const pos = geo.panelPosition(ball, SCREEN, PANEL);
  if (pos.x < ball.x + ball.width) {
    throw new Error(`面板左边缘 ${pos.x} 盖住了球右边缘 ${ball.x + ball.width}`);
  }
});

test('面板纵向始终夹在工作区内（球贴顶）', () => {
  const pos = geo.panelPosition(ballAt(1400, 0), SCREEN, PANEL);
  if (pos.y < SCREEN.y) throw new Error(`面板顶部越界: ${pos.y}`);
});

test('面板纵向始终夹在工作区内（球贴底）', () => {
  const pos = geo.panelPosition(ballAt(1400, 1040 - SIZE), SCREEN, PANEL);
  if (pos.y + PANEL.height > SCREEN.y + SCREEN.height) {
    throw new Error(`面板底部越界: ${pos.y + PANEL.height}`);
  }
});

test('AC-6 球被拖出右边界 → 至少一半仍在屏内', () => {
  const clamped = geo.clampBallToWorkArea(ballAt(5000, 500), SCREEN);
  const visibleWidth = SCREEN.x + SCREEN.width - clamped.x;
  if (visibleWidth < SIZE / 2) {
    throw new Error(`屏内可见宽度仅 ${visibleWidth}px`);
  }
});

test('AC-6 球被拖出左边界 → 至少一半仍在屏内', () => {
  const clamped = geo.clampBallToWorkArea(ballAt(-5000, 500), SCREEN);
  if (clamped.x + SIZE < 0 + SIZE / 2) {
    throw new Error(`屏内可见宽度不足，x=${clamped.x}`);
  }
});

test('AC-6 球被拖出上下边界同样被夹回', () => {
  const top = geo.clampBallToWorkArea(ballAt(500, -5000), SCREEN);
  const bottom = geo.clampBallToWorkArea(ballAt(500, 5000), SCREEN);
  if (top.y + SIZE < SIZE / 2) throw new Error('顶部夹取失败');
  if (SCREEN.height - bottom.y < SIZE / 2) throw new Error('底部夹取失败');
});

test('AC-5 距左边缘 10px → 吸附后距边缘 ≤ 24px', () => {
  const snapped = geo.snapToEdge(ballAt(10, 500), SCREEN);
  if (snapped.x > 24) throw new Error(`吸附后距左边 ${snapped.x}px，超出阈值`);
});

test('AC-5 距右边缘 10px → 吸附后距边缘 ≤ 24px', () => {
  const x = SCREEN.width - SIZE - 10;
  const snapped = geo.snapToEdge(ballAt(x, 500), SCREEN);
  const distance = SCREEN.width - (snapped.x + SIZE);
  if (distance > 24) throw new Error(`吸附后距右边 ${distance}px，超出阈值`);
});

test('AC-5 距下边缘 10px → 吸附到底部', () => {
  const y = SCREEN.height - SIZE - 10;
  const snapped = geo.snapToEdge(ballAt(900, y), SCREEN);
  const distance = SCREEN.height - (snapped.y + SIZE);
  if (distance > 24) throw new Error(`吸附后距底部 ${distance}px`);
});

test('球在屏幕中央时不做任何吸附', () => {
  const ball = ballAt(900, 500);
  const snapped = geo.snapToEdge(ball, SCREEN);
  if (snapped.x !== ball.x || snapped.y !== ball.y) {
    throw new Error(`不应吸附，实际 ${snapped.x},${snapped.y}`);
  }
});

test('工作区有偏移（任务栏在左）时面板仍不越界', () => {
  const offsetScreen = { x: 80, y: 0, width: 1840, height: 1040 };
  const pos = geo.panelPosition(ballAt(100, 500), offsetScreen, PANEL);
  if (pos.x < offsetScreen.x) throw new Error(`面板左越界: ${pos.x}`);
});

summary();
