'use strict';

/**
 * T2 验收：state.js
 * 覆盖 AC-23（位置持久化误差 ≤5px）、AC-24（坏文件不崩）
 */

const fs = require('fs');
const path = require('path');
const { test, summary } = require('./harness');
const state = require('../src/main/state');

const TMP_DIR = path.join(__dirname, '..', '.tmp-test');
const FILE = path.join(TMP_DIR, 'state.json');

function clean() {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败不影响断言 */
  }
}

clean();
console.log('\n[state.test]');

test('AC-23 写入 (100,100) 后读回，坐标一致', () => {
  state.saveState(FILE, { version: 1, ball: { x: 100, y: 100 } });
  const loaded = state.loadState(FILE);
  if (!loaded.ball) throw new Error('ball 字段丢失');
  if (Math.abs(loaded.ball.x - 100) > 5) throw new Error(`x 偏差过大: ${loaded.ball.x}`);
  if (Math.abs(loaded.ball.y - 100) > 5) throw new Error(`y 偏差过大: ${loaded.ball.y}`);
});

test('AC-24 文件为坏 JSON 时回退默认值且不抛异常', () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(FILE, '{坏JSON', 'utf8');
  const loaded = state.loadState(FILE);
  if (loaded.ball !== null) throw new Error('坏文件应回退到 ball=null');
  if (loaded.version !== state.STATE_VERSION) {
    throw new Error(`version 应为 ${state.STATE_VERSION}，实际 ${loaded.version}`);
  }
});

test('文件不存在时返回默认值', () => {
  const loaded = state.loadState(path.join(TMP_DIR, 'nope.json'));
  if (loaded.ball !== null) throw new Error('不存在时 ball 应为 null');
});

test('字段缺失时补默认值（只有 x 没有 y → 整体丢弃）', () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ ball: { x: 50 } }), 'utf8');
  const loaded = state.loadState(FILE);
  if (loaded.ball !== null) throw new Error('缺 y 时应视为无效坐标');
});

test('脏数据（字符串坐标）被规范化丢弃', () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(FILE, JSON.stringify({ ball: { x: 'abc', y: {} } }), 'utf8');
  const loaded = state.loadState(FILE);
  if (loaded.ball !== null) throw new Error('非数字坐标应被丢弃');
});

test('保存目录不存在时自动创建', () => {
  const deep = path.join(TMP_DIR, 'a', 'b', 'state.json');
  const ok = state.saveState(deep, { version: 1, ball: { x: 1, y: 2 } });
  if (!ok) throw new Error('saveState 返回 false');
  if (!fs.existsSync(deep)) throw new Error('文件未创建');
});

test('resolveBall 优先使用已保存坐标', () => {
  const pos = state.resolveBall({ ball: { x: 300, y: 400 } }, { x: 0, y: 0, width: 1920, height: 1080 });
  if (pos.x !== 300 || pos.y !== 400) throw new Error(`期望 300,400 实际 ${pos.x},${pos.y}`);
});

test('resolveBall 无保存值时落在工作区右下角', () => {
  const pos = state.resolveBall({ ball: null }, { x: 0, y: 0, width: 1920, height: 1080 }, 72);
  const expectX = 1920 - 72 - 24;
  const expectY = 1080 - 72 - 24;
  if (pos.x !== expectX || pos.y !== expectY) {
    throw new Error(`期望 ${expectX},${expectY} 实际 ${pos.x},${pos.y}`);
  }
});

/* ---------- v2 新增字段 ---------- */

test('v1 旧文件可读入并升级：保留坐标、补齐新字段', () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(
    FILE,
    JSON.stringify({ version: 1, ball: { x: 12, y: 34 } }),
    'utf8'
  );
  const loaded = state.loadState(FILE);
  // 比常量而不是字面量：每次升版（v2 加球尺寸、v3 加小标风格）都要手工改数字太脆
  if (loaded.version !== state.STATE_VERSION) {
    throw new Error(`version 应为 ${state.STATE_VERSION}，实际 ${loaded.version}`);
  }
  if (!loaded.ball || loaded.ball.x !== 12) throw new Error('坐标丢失');
  if (loaded.ballSize !== 72) throw new Error(`ballSize=${loaded.ballSize}`);
  if (loaded.autoHide !== true) throw new Error('autoHide 默认应为 true');
  if (loaded.tabStyle !== state.TAB_STYLE_DEFAULT) {
    throw new Error(`tabStyle=${loaded.tabStyle}`);
  }
});

test('AC-49 球尺寸越界时被夹到合法区间', () => {
  const tiny = state.normalize({ ballSize: 5 });
  const huge = state.normalize({ ballSize: 9999 });
  if (tiny.ballSize !== state.BALL_SIZE_MIN) throw new Error(`下界 ${tiny.ballSize}`);
  if (huge.ballSize !== state.BALL_SIZE_MAX) throw new Error(`上界 ${huge.ballSize}`);
});

test('AC-49 脏 ballSize（字符串/NaN）回退默认值', () => {
  if (state.normalize({ ballSize: 'big' }).ballSize !== 72) throw new Error('字符串未被回退');
  if (state.normalize({ ballSize: null }).ballSize !== 72) throw new Error('null 未被回退');
});

test('AC-49 autoHide 只能是布尔，其它类型回退 true', () => {
  if (state.normalize({ autoHide: false }).autoHide !== false) throw new Error('false 被覆盖');
  if (state.normalize({ autoHide: 'no' }).autoHide !== true) throw new Error('非布尔未回退');
});

test('AC-41 主窗口矩形读回一致', () => {
  const raw = { main: { x: 100, y: 80, width: 1100, height: 700 } };
  const loaded = state.normalize(raw);
  if (!loaded.main) throw new Error('main 丢失');
  if (loaded.main.width !== 1100 || loaded.main.height !== 700) throw new Error('尺寸不符');
});

test('AC-41 过小的主窗口矩形被丢弃（不会恢复成一个没法用的窗口）', () => {
  const loaded = state.normalize({ main: { x: 0, y: 0, width: 100, height: 80 } });
  if (loaded.main !== null) throw new Error('应丢弃');
});

test('AC-41 resolveMain 无保存值时居中', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1140 };
  const r = state.resolveMain({ main: null }, wa, { width: 1120, height: 760 });
  const expectX = Math.round((1920 - 1120) / 2);
  if (r.x !== expectX) throw new Error(`x=${r.x}, 期望 ${expectX}`);
});

test('AC-41 resolveMain 保存值跑到屏幕外时回退居中', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1140 };
  const r = state.resolveMain(
    { main: { x: 5000, y: 5000, width: 1120, height: 760 } },
    wa,
    { width: 1120, height: 760 }
  );
  if (r.x >= wa.width) throw new Error(`仍在屏幕外: ${r.x}`);
});

test('AC-41 resolveMain 保存值合法时原样沿用', () => {
  const wa = { x: 0, y: 0, width: 1920, height: 1140 };
  const r = state.resolveMain(
    { main: { x: 200, y: 150, width: 1000, height: 640 } },
    wa,
    { width: 1120, height: 760 }
  );
  if (r.x !== 200 || r.y !== 150 || r.width !== 1000 || r.height !== 640) {
    throw new Error(`被改动: ${JSON.stringify(r)}`);
  }
});

test('AC-59 面板尺寸与置顶开关有默认值，旧状态文件也能补上', () => {
  const fresh = state.normalize({});
  if (fresh.panelSize.width !== 420 || fresh.panelSize.height !== 680) {
    throw new Error(`默认面板尺寸异常: ${JSON.stringify(fresh.panelSize)}`);
  }
  if (fresh.panelOnTop !== true) throw new Error('面板默认应置顶');
  if (fresh.mainOnTop !== false) throw new Error('主窗口默认不置顶');
  if (fresh.panelPos !== null) throw new Error('默认应跟着球走（panelPos 为 null）');
});

test('AC-59 面板尺寸脏数据回退默认，合法的原样保留', () => {
  const bad = state.normalize({ panelSize: { width: 12, height: 99999 } });
  if (bad.panelSize.width !== 420 || bad.panelSize.height !== 680) {
    throw new Error(`脏数据未回退: ${JSON.stringify(bad.panelSize)}`);
  }

  const ok = state.normalize({ panelSize: { width: 520, height: 780 } });
  if (ok.panelSize.width !== 520 || ok.panelSize.height !== 780) {
    throw new Error(`合法尺寸被改动: ${JSON.stringify(ok.panelSize)}`);
  }
});

test('AC-59 面板位置：非法值丢弃，合法值保存', () => {
  const bad = state.normalize({ panelPos: { x: 'nope', y: null } });
  if (bad.panelPos !== null) throw new Error('非法位置应丢弃');

  const ok = state.normalize({ panelPos: { x: 120, y: 240 } });
  if (!ok.panelPos || ok.panelPos.x !== 120 || ok.panelPos.y !== 240) {
    throw new Error(`位置未保存: ${JSON.stringify(ok.panelPos)}`);
  }
});

clean();
summary();
