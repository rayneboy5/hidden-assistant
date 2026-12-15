'use strict';

/**
 * 全局选区浮动菜单的纯逻辑验收（T24 / AC-63 ~ AC-67）
 * 不依赖 Electron，直接在 Node 里跑。
 */

const { test, summary } = require('./harness');
const sel = require('../src/main/selection-geometry');

console.log('\n[selection.test]');

const AREA = { x: 0, y: 0, width: 1920, height: 1040 };
const MENU = { w: 188, h: 44 };

test('AC-63 单击不弹菜单，拖选超过阈值才弹', () => {
  const a = { x: 200, y: 300 };
  if (sel.selectionGesture(a, { x: 204, y: 302 }, 1, 10)) {
    throw new Error('几像素的抖动不应被当成选文字');
  }
  if (!sel.selectionGesture(a, { x: 215, y: 300 }, 1, 10)) {
    throw new Error('拖动 15px 应识别为选区手势');
  }
  if (!sel.selectionGesture(a, { x: 200, y: 288 }, 1, 10)) {
    throw new Error('竖向拖选也应识别');
  }
});

test('AC-63 双击 / 多击选词无需拖动也能弹菜单', () => {
  const a = { x: 200, y: 300 };
  if (!sel.selectionGesture(a, { x: 200, y: 300 }, 2, 10)) {
    throw new Error('双击选词被漏掉了');
  }
  if (!sel.selectionGesture(a, { x: 200, y: 300 }, 3, 10)) {
    throw new Error('三击选段被漏掉了');
  }
});

test('AC-64 菜单默认落在选区左下角', () => {
  const pos = sel.menuPosition(100, 300, AREA, MENU.w, MENU.h);
  if (pos.x !== 100) throw new Error(`x 应为选区左端 100，实际 ${pos.x}`);
  if (pos.y !== 306) throw new Error(`y 应在选区下方，实际 ${pos.y}`);
});

test('AC-64 贴近右边界时菜单被夹回工作区', () => {
  const pos = sel.menuPosition(1850, 300, AREA, MENU.w, MENU.h);
  if (pos.x + MENU.w > AREA.width - 8) {
    throw new Error(`菜单右缘越界: ${pos.x + MENU.w}`);
  }
  if (pos.x !== 1724) throw new Error(`夹取结果异常: ${pos.x}`);
});

test('AC-64 贴近下边界时菜单翻到选区上方', () => {
  const pos = sel.menuPosition(100, 1020, AREA, MENU.w, MENU.h);
  if (pos.y >= 1020) throw new Error(`下方放不下时没有上翻: y=${pos.y}`);
  if (pos.y + MENU.h > AREA.height - 8) {
    throw new Error(`上翻后仍越界: ${pos.y + MENU.h}`);
  }
});

test('AC-65 选中文字去除空白、BOM 与控制字符', () => {
  const cleaned = sel.cleanSelectedText('\uFEFF  你好\u0000世界  \n', 100);
  if (cleaned !== '你好世界') throw new Error(`清理结果异常: ${JSON.stringify(cleaned)}`);
  if (sel.cleanSelectedText(null) !== '') throw new Error('非字符串应返回空串');
  if (sel.cleanSelectedText('abcdef', 3) !== 'abc') throw new Error('长度上限未生效');
});

test('AC-66 翻译指令自动判断方向并保留原文', () => {
  const cn = sel.buildTranslatePrompt('你好世界');
  if (!cn.includes('翻译成英文')) throw new Error(`中文应译成英文: ${cn}`);
  if (!cn.includes('你好世界')) throw new Error('原文没有带进指令');

  const en = sel.buildTranslatePrompt('Hello world');
  if (!en.includes('翻译成中文')) throw new Error(`英文应译成中文: ${en}`);
  if (!en.includes('只输出译文')) throw new Error('缺少「只输出译文」约束');

  const forced = sel.buildTranslatePrompt('Bonjour', true);
  if (!forced.includes('翻译成中文')) throw new Error('显式方向没有生效');
});

test('AC-67 同一段字在同一位置短时间内不重复弹菜单', () => {
  const a = { text: '同一段', x: 100, y: 200, at: 1000 };
  const b = { text: '同一段', x: 110, y: 210, at: 1100 };
  if (!sel.sameSelection(a, b, 1100)) throw new Error('重复选区没有去重');

  if (sel.sameSelection(a, b, 2500)) throw new Error('超过时间窗不应算重复');
  if (sel.sameSelection(a, { ...b, text: '另一段' }, 1100)) {
    throw new Error('文本不同不应算重复');
  }
  if (sel.sameSelection(a, { ...b, x: 200 }, 1100)) {
    throw new Error('位置差太远不应算重复');
  }
});

test('AC-71 环形菜单按位移主轴判定上下左右', () => {
  if (sel.directionFromDelta(-40, 6) !== 'left') throw new Error('左方向判错');
  if (sel.directionFromDelta(40, -6) !== 'right') throw new Error('右方向判错');
  if (sel.directionFromDelta(5, -40) !== 'up') throw new Error('上方向判错');
  if (sel.directionFromDelta(-5, 40) !== 'down') throw new Error('下方向判错');
  if (sel.directionFromDelta(38, 30) !== 'right') throw new Error('斜向应按长轴判定');
  if (sel.directionFromDelta(4, 5) !== null) throw new Error('死区内不应选中方向');
});

test('AC-72 四方向默认动作与用户要求一致', () => {
  const a = sel.normalizeRadialActions(null);
  if (a.left !== 'translate') throw new Error('向左应是翻译');
  if (a.up !== 'copy') throw new Error('向上应是复制');
  if (a.down !== 'paste') throw new Error('向下应是粘贴');
  if (a.right !== 'delete') throw new Error('向右应是删除');
});

test('AC-72 自定义方向被保留，非法动作回退默认', () => {
  const a = sel.normalizeRadialActions({ left: 'chat', up: 'bogus', right: 'none' });
  if (a.left !== 'chat') throw new Error('合法自定义未保留');
  if (a.up !== 'copy') throw new Error('非法值未回退默认');
  if (a.right !== 'none') throw new Error('none 应被接受');
  if (a.down !== 'paste') throw new Error('未提供的方向应补默认值');
});

test('AC-73 方向经自定义映射解析成动作', () => {
  const actions = sel.normalizeRadialActions({ left: 'chat', up: 'none' });
  if (sel.actionForDirection(actions, 'left') !== 'chat') throw new Error('映射未生效');
  if (sel.actionForDirection(actions, 'up') !== 'none') throw new Error('none 未生效');
  if (sel.actionForDirection(actions, null) !== 'none') throw new Error('空方向应保守为无动作');
});

test('AC-77 圆球直径：默认 10px，窗口比球体大一圈留白，非法值回默认', () => {
  if (sel.normalizeBallSize(undefined) !== sel.BALL_SIZE_DEFAULT) throw new Error('默认直径应为 ' + sel.BALL_SIZE_DEFAULT);
  if (sel.normalizeBallSize(999) !== sel.BALL_SIZE_MAX) throw new Error('超上限应夹到最大值');
  if (sel.normalizeBallSize(1) !== sel.BALL_SIZE_MIN) throw new Error('超下限应夹到最小值');
  if (sel.normalizeBallSize('abc') !== sel.BALL_SIZE_DEFAULT) throw new Error('非数字应回默认');

  const win = sel.ballWindowSize(12);
  if (win !== 12 + sel.BALL_PAD) throw new Error(`窗口边长应为直径+留白，实际 ${win}`);
  if (sel.ballWindowSize(8) <= 8) throw new Error('窗口必须比球体大，否则投影与描边会被裁');
});

test('AC-77 环形菜单随球放大，但有可读下限', () => {
  if (sel.radialSizeFor(12) !== sel.RADIAL_SIZE_MIN) {
    throw new Error(`小球的环形应落到下限 ${sel.RADIAL_SIZE_MIN}，实际 ${sel.radialSizeFor(12)}`);
  }
  const mid = sel.radialSizeFor(20);
  const big = sel.radialSizeFor(28);
  if (!(big > mid)) throw new Error(`环形应随直径单调变大: 20px->${mid}, 28px->${big}`);
  if (sel.radialSizeFor(40) > sel.RADIAL_SIZE_MAX) throw new Error('环形不能无上限地涨');
});

test('AC-77 圆球落在选区左下角，落的是球体而不是窗口', () => {
  const rect = sel.ballWindowRect(300, 400, AREA, 12);
  const half = sel.BALL_PAD / 2;
  const ballLeft = rect.x + half;
  const ballTop = rect.y + half;
  if (Math.abs(ballLeft - 300) > 1) throw new Error(`球体左缘应贴 300，实际 ${ballLeft}`);
  if (ballTop < 400) throw new Error(`球体应在选区下方，实际 ${ballTop}`);
  if (rect.width !== sel.ballWindowSize(12)) throw new Error('窗口尺寸不对');
});

test('AC-78 左下角热区只认工作区左下那 64px', () => {
  const zone = sel.cornerZone(AREA);
  if (zone.x !== AREA.x) throw new Error('热区应贴左缘');
  if (zone.y + zone.height !== AREA.y + AREA.height) throw new Error('热区应贴下缘');

  if (!sel.inCornerZone({ x: 8, y: 1000 }, AREA)) throw new Error('左下角内应命中');
  if (sel.inCornerZone({ x: 200, y: 1000 }, AREA)) throw new Error('离左缘太远不应命中');
  if (sel.inCornerZone({ x: 8, y: 400 }, AREA)) throw new Error('离下缘太远不应命中');
  if (sel.inCornerZone(null, AREA)) throw new Error('空坐标不应命中');
});

test('AC-78 拖拽进度：向右/向上都能拉满，反向为 0，超距夹在 1', () => {
  if (sel.cornerProgress(0, 0) !== 0) throw new Error('没动应为 0');
  if (Math.abs(sel.cornerProgress(110, 0) - 0.5) > 0.01) throw new Error('向右一半距离应约 0.5');
  if (Math.abs(sel.cornerProgress(0, -110) - 0.5) > 0.01) throw new Error('向上也算拉出');
  if (sel.cornerProgress(-60, 60) !== 0) throw new Error('往屏幕里拖应为 0');
  if (sel.cornerProgress(9999, 0) !== 1) throw new Error('超距应夹到 1');
  // 斜着拉取两个正方向的较大者，不该叠加：160 对角 = 160/220
  if (Math.abs(sel.cornerProgress(160, -160) - 160 / sel.REVEAL_DISTANCE) > 0.01) {
    throw new Error('角向拖拽不应把两个方向叠加');
  }
});

test('AC-78 缓动函数端点正确、单调不减', () => {
  if (sel.smoothStep(0) !== 0 || sel.smoothStep(1) !== 1) throw new Error('smoothStep 端点不对');
  if (sel.easeOutCubic(0) !== 0 || sel.easeOutCubic(1) !== 1) throw new Error('easeOutCubic 端点不对');
  let prev = -1;
  for (let i = 0; i <= 10; i++) {
    const v = sel.easeOutCubic(i / 10);
    if (v < prev) throw new Error('缓动必须单调不减');
    prev = v;
  }
  if (sel.easeOutCubic(0.5) <= 0.5) throw new Error('easeOut 应快起慢收');
});

test('AC-80 四个角各有一套热区、方向与落点', () => {
  const SCREEN = { x: 0, y: 0, width: 1920, height: 1080 }; // 含任务栏
  const panel = { width: 420, height: 680 };

  for (const corner of sel.CORNER_OPTIONS.map((o) => o.value)) {
    const zone = sel.cornerZone(SCREEN, corner);
    const left = corner.endsWith('left');
    const bottom = corner.startsWith('bottom');

    // 热区必须贴着该角所在的两条边
    if (left && zone.x !== SCREEN.x) throw new Error(`${corner} 热区应贴左缘`);
    if (!left && zone.x + zone.width !== SCREEN.x + SCREEN.width) {
      throw new Error(`${corner} 热区应贴右缘`);
    }
    if (bottom && zone.y + zone.height !== SCREEN.y + SCREEN.height) {
      throw new Error(`${corner} 热区应贴下缘（这一点覆盖任务栏）`);
    }
    if (!bottom && zone.y !== SCREEN.y) throw new Error(`${corner} 热区应贴上缘`);

    // 角落本身要在热区里，屏幕中心在任何角都不该命中
    const p = { x: left ? 4 : SCREEN.width - 4, y: bottom ? SCREEN.height - 4 : 4 };
    if (!sel.inCornerZone(p, SCREEN, corner)) throw new Error(`${corner} 角落应命中`);
    if (sel.inCornerZone({ x: 960, y: 540 }, SCREEN, corner)) {
      throw new Error(`${corner} 屏幕中心不该命中`);
    }

    // 往屏幕里拉才算数：符号按角落翻转
    const dx = left ? 110 : -110;
    const dy = bottom ? -110 : 110;
    if (Math.abs(sel.cornerProgress(dx, dy, corner) - 0.5) > 0.01) {
      throw new Error(`${corner} 往屏幕内拖一半应约 0.5`);
    }
    if (sel.cornerProgress(-dx, -dy, corner) !== 0) {
      throw new Error(`${corner} 往屏幕外拖应为 0`);
    }

    // 面板贴在该角，圆心落在最靠近屏幕角的那个角上
    const rect = sel.revealTargetRect(SCREEN, corner, panel.width, panel.height, 10);
    if (left && rect.x !== 10) throw new Error(`${corner} 面板应贴左`);
    if (!left && rect.x + rect.width !== SCREEN.width - 10) {
      throw new Error(`${corner} 面板应贴右`);
    }
    if (bottom && rect.y + rect.height !== SCREEN.height - 10) {
      throw new Error(`${corner} 面板应贴下`);
    }
    if (!bottom && rect.y !== 10) throw new Error(`${corner} 面板应贴上`);

    const origin = sel.revealOrigin(rect, corner);
    if (origin.x !== (left ? 0 : panel.width)) throw new Error(`${corner} 圆心横向位置不对`);
    if (origin.y !== (bottom ? panel.height : 0)) throw new Error(`${corner} 圆心纵向位置不对`);

    // 半径必须够盖满整个面板，否则展开后会露边
    const r = sel.revealRadius(rect, corner);
    if (r < Math.hypot(panel.width, panel.height) - 0.5) {
      throw new Error(`${corner} 半径不足以盖满面板: ${r}`);
    }
  }

  // 非法角落回落到默认角，不能返回 undefined 把热区判成空
  if (sel.normalizeCorner('middle') !== sel.CORNER_DEFAULT) {
    throw new Error('非法角落应回落到默认角');
  }
});

test('AC-81 选区球外观：五档可选，非法值回默认', () => {
  const values = sel.BALL_STYLE_VALUES;
  if (values.length < 5) throw new Error(`外观档位太少: ${values.join(',')}`);
  for (const need of ['bead', 'halo', 'glass', 'amber', 'mono']) {
    if (!values.includes(need)) throw new Error(`缺少外观档位 ${need}`);
  }
  if (sel.normalizeBallStyle('halo') !== 'halo') throw new Error('合法值应原样返回');
  if (sel.normalizeBallStyle('rainbow') !== sel.BALL_STYLE_DEFAULT) {
    throw new Error('非法外观应回默认');
  }
  if (sel.normalizeBallStyle(undefined) !== sel.BALL_STYLE_DEFAULT) {
    throw new Error('缺省外观应回默认');
  }
  // 每一档都要有中文标签，托盘菜单直接用它
  for (const item of sel.BALL_STYLES) {
    if (!item.label || item.label.length < 2) throw new Error(`${item.value} 缺少标签`);
  }
});

summary();
