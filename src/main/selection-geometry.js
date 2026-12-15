'use strict';

/**
 * 选区浮动菜单的纯逻辑（不依赖 Electron / DOM，便于单测）
 */

/** 多击选词、或拖动超过阈值，才算一次「用户真的在选文字」 */
function selectionGesture(start, end, clicks, minDrag = 10) {
  if (!start || !end) return false;
  if (Number(clicks) >= 2) return true;
  return (
    Math.abs(end.x - start.x) >= minDrag || Math.abs(end.y - start.y) >= minDrag
  );
}

/**
 * 菜单落在选区左下角，但不能跑出工作区。
 * 贴边时翻到另一侧 / 上方，保证按钮永远点得到。
 */
function menuPosition(anchorX, anchorY, workArea, w, h, gap = 6, edge = 8) {
  const area = workArea || { x: 0, y: 0, width: 1920, height: 1080 };
  let x = Math.round(anchorX);
  let y = Math.round(anchorY + gap);

  if (x + w > area.x + area.width - edge) {
    x = area.x + area.width - w - edge;
  }
  if (x < area.x + edge) x = area.x + edge;

  if (y + h > area.y + area.height - edge) {
    // 下方放不下就翻到选区上方
    y = Math.round(anchorY - gap - h - 2 * gap);
  }
  if (y < area.y + edge) y = area.y + edge;

  return { x, y };
}

/** 去掉零宽字符和首尾空白；内容本身不改写，避免翻译/对话丢原意 */
function cleanSelectedText(text, maxLen = 20000) {
  if (typeof text !== 'string') return '';
  return text
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, '')
    .replace(/^\uFEFF/, '')
    .trim()
    .slice(0, maxLen);
}

/** 自动判断方向：中文为主翻英文，否则翻中文 */
function isMostlyChinese(text) {
  const sample = String(text || '').slice(0, 400);
  const cjk = (sample.match(/[\u3400-\u9fff]/g) || []).length;
  const latin = (sample.match(/[A-Za-z]/g) || []).length;
  return cjk > 0 && cjk >= latin;
}

function buildTranslatePrompt(text, toChinese) {
  const target = toChinese === undefined ? !isMostlyChinese(text) : Boolean(toChinese);
  const direction = target
    ? '请翻译成中文。如果原文已经是中文，请改译成英文。'
    : '请翻译成英文。如果原文已经是英文，请改译成中文。';
  return `${direction}只输出译文，不要解释、不要加引号、不要保留原文。\n\n${text}`;
}

/** 同一段字、同一个位置，短时间内不重复弹菜单 */
function sameSelection(a, b, now = Date.now(), windowMs = 900, dist = 28) {
  if (!a || !b) return false;
  if (a.text !== b.text) return false;
  if (now - a.at > windowMs) return false;
  return Math.abs(a.x - b.x) <= dist && Math.abs(a.y - b.y) <= dist;
}

/* ---------------- 选区圆球 · 环形菜单 ---------------- */

const RADIAL_DIRECTIONS = ['up', 'right', 'down', 'left'];
const DIRECTION_LABELS = { up: '上', right: '右', down: '下', left: '左' };
const ACTION_LABELS = {
  // v1.5 起主力 AI 可以是豆包/千问，标签不能再写死 DS
  chat: 'AI 查询',
  translate: 'AI 翻译',
  copy: '复制',
  paste: '粘贴',
  delete: '删除',
  none: '无',
};
/**
 * 环形菜单扇区里的短标签。
 *
 * 扇区是窄环，放「DS 翻译」这种 5 个字宽会顶出窗口边缘（实测 96px 环被裁掉一半），
 * 所以环里一律用两个字；菜单项仍用 ACTION_LABELS 的完整说法。
 */
const ACTION_SHORT_LABELS = {
  chat: '查询',
  translate: '翻译',
  copy: '复制',
  paste: '粘贴',
  delete: '删除',
  none: '无',
};
/** 用户指定的默认布局：左翻译 / 上复制 / 下粘贴 / 右删除 */
const DEFAULT_RADIAL_ACTIONS = {
  up: 'copy',
  right: 'delete',
  down: 'paste',
  left: 'translate',
};
const RADIAL_ACTION_IDS = Object.keys(ACTION_LABELS);

function normalizeRadialActions(raw) {
  const out = { ...DEFAULT_RADIAL_ACTIONS };
  if (!raw || typeof raw !== 'object') return out;
  for (const dir of RADIAL_DIRECTIONS) {
    const value = raw[dir];
    if (typeof value === 'string' && RADIAL_ACTION_IDS.includes(value)) out[dir] = value;
  }
  return out;
}

/** 以球心为原点， dx / dy 是屏幕坐标下的位移；死区内不选中任何方向 */
function directionFromDelta(dx, dy, deadZone = 8) {
  const ax = Math.abs(dx);
  const ay = Math.abs(dy);
  if (Math.max(ax, ay) < deadZone) return null;
  return ax >= ay ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'up' : 'down');
}

function actionForDirection(actions, dir) {
  if (!dir) return 'none';
  const value = actions && actions[dir];
  if (typeof value === 'string' && RADIAL_ACTION_IDS.includes(value)) return value;
  return DEFAULT_RADIAL_ACTIONS[dir] || 'none';
}

/* ---------------- 选区圆球 · 直径与环形菜单尺寸 ---------------- */

/**
 * 圆球直径。
 *
 * 用户的要求是「一个汉字的四分之一」：正文字号 16px 的汉字，四分之一直径只有 4px，
 * 实测在 100% / 125% 缩放下几乎看不见、也点不准（手感再好，人手也压不住 4px）。
 * 取 10px：约半个字宽（面积约三分之一），是「还看得出立体与银边」的最小尺寸；
 * 再小就得牺牲 3D 质感，所以下限留在 8px 作为「极小」档。
 */
const BALL_SIZE_DEFAULT = 10;
const BALL_SIZE_MIN = 8;
const BALL_SIZE_MAX = 40;
/** 球体四周的透明留白：描边、高光、落影都要地方，也是热区的余量 */
const BALL_PAD = 12;

const BALL_SIZE_OPTIONS = [
  { label: '极小', size: 8 },
  { label: '小（默认）', size: 10 },
  { label: '中', size: 14 },
  { label: '大', size: 20 },
  { label: '特大', size: 28 },
];

/**
 * 环形菜单直径。
 *
 * 「跟着球大小走」不能真的等比例：12px 的球等比例出来只有 40 多像素，
 * 四个两个字的中文标签根本放不下。所以按 5 倍跟随，同时卡一个 96px 的下限
 * （这个尺寸下扇区环宽 22px、标签 9px 字号，仍然清晰可读）。
 */
const RADIAL_FACTOR = 5;
const RADIAL_SIZE_MIN = 96;
const RADIAL_SIZE_MAX = 260;

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

function normalizeBallSize(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return BALL_SIZE_DEFAULT;
  return Math.round(clampNumber(n, BALL_SIZE_MIN, BALL_SIZE_MAX));
}

/** 球窗口边长 = 视觉直径 + 四周留白（窗口是透明的，且整窗鼠标穿透） */
function ballWindowSize(diameter, pad = BALL_PAD) {
  return Math.max(24, normalizeBallSize(diameter) + pad);
}

function radialSizeFor(diameter) {
  const d = normalizeBallSize(diameter);
  return Math.round(clampNumber(d * RADIAL_FACTOR, RADIAL_SIZE_MIN, RADIAL_SIZE_MAX));
}

/**
 * 圆球窗口该摆在哪：贴选区左下角，但落下去的是「球体」而不是「窗口」——
 * 窗口比球体大一圈留白，直接按窗口左上角对齐会让球偏出半个留白。
 */
function ballWindowRect(anchorX, anchorY, workArea, diameter, pad = BALL_PAD, gap = 4) {
  const size = ballWindowSize(diameter, pad);
  const half = pad / 2;
  const pos = menuPosition(anchorX - half, anchorY + gap - half, workArea, size, size, 0);
  return { x: pos.x, y: pos.y, width: size, height: size };
}

/* ---------------- 边角拖出对话 ---------------- */

/**
 * 四个可选的触发角落。
 *
 * 热区按**屏幕边界**（display.bounds，含任务栏）算，不是工作区：
 * 用户要的是「从任务栏最左下角往外拉」，而工作区已经把任务栏挖掉了，
 * 按工作区算出来的是「桌面左下角、贴着任务栏上沿那条线」，手感差一截。
 */
const CORNERS = ['bottom-left', 'bottom-right', 'top-left', 'top-right'];
const CORNER_LABELS = {
  'bottom-left': '左下角（任务栏）',
  'bottom-right': '右下角（任务栏）',
  'top-left': '左上角',
  'top-right': '右上角',
};
const CORNER_DEFAULT = 'top-right';
const CORNER_OPTIONS = CORNERS.map((value) => ({ label: CORNER_LABELS[value], value }));

/** 热区边长 */
const CORNER_ZONE = 48;
/** 拖这么远算「完全拉出」 */
const REVEAL_DISTANCE = 220;

function normalizeCorner(value) {
  return CORNERS.includes(value) ? value : CORNER_DEFAULT;
}

/**
 * 从角落指向屏幕内侧的单位向量。
 * 左下角是「往右、往上」，右上角是「往左、往下」——四个角各一套符号。
 */
function cornerInward(corner) {
  const c = normalizeCorner(corner);
  return {
    x: c.endsWith('left') ? 1 : -1,
    y: c.startsWith('bottom') ? -1 : 1,
  };
}

function screenCorner(bounds, corner) {
  const b = bounds || { x: 0, y: 0, width: 1920, height: 1080 };
  const c = normalizeCorner(corner);
  return {
    x: c.endsWith('left') ? b.x : b.x + b.width,
    y: c.startsWith('bottom') ? b.y + b.height : b.y,
  };
}

/** 热区：从屏幕角往里 CORNER_ZONE 的正方形（屏幕坐标，允许覆盖任务栏） */
function cornerZone(bounds, corner = CORNER_DEFAULT, size = CORNER_ZONE) {
  const b = bounds || { x: 0, y: 0, width: 1920, height: 1080 };
  const c = normalizeCorner(corner);
  return {
    x: c.endsWith('left') ? b.x : b.x + b.width - size,
    y: c.startsWith('bottom') ? b.y + b.height - size : b.y,
    width: size,
    height: size,
  };
}

function inCornerZone(point, bounds, corner = CORNER_DEFAULT, size = CORNER_ZONE) {
  if (!point) return false;
  const z = cornerZone(bounds, corner, size);
  return (
    point.x >= z.x && point.x <= z.x + z.width && point.y >= z.y && point.y <= z.y + z.height
  );
}

/**
 * 拖拽进度 0~1：两个「往屏幕内侧」的方向里取较大的那个。
 * 从左下角往外拉时就是「向右」「向上」，斜着拉也应该顺畅计满。
 */
function cornerProgress(dx, dy, corner = CORNER_DEFAULT, distance = REVEAL_DISTANCE) {
  const span = Number(distance) > 8 ? Number(distance) : REVEAL_DISTANCE;
  const inward = cornerInward(corner);
  const ix = inward.x * (Number(dx) || 0);
  const iy = inward.y * (Number(dy) || 0);
  // 明显朝屏幕外侧回退时不计进度
  if (ix < -8 || iy < -8) return 0;
  const px = Math.max(0, ix);
  const py = Math.max(0, iy);
  const major = Math.max(px, py);
  const minor = Math.min(px, py);
  if (major <= 0) return 0;
  // 拖出一定距离后若几乎纯水平/纯垂直（如拖标签页或滚动条），不触发
  if (major >= 36 && minor < major * 0.15) return 0;
  const projected = (px + py) / Math.SQRT2;
  return Math.min(1, projected / span);
}

/** 面板最终落点：贴在所选角落，纵向按工作区（不压任务栏） */
function revealTargetRect(workArea, corner, width, height, margin = 12) {
  const wa = workArea || { x: 0, y: 0, width: 1920, height: 1080 };
  const c = normalizeCorner(corner);
  return {
    x: c.endsWith('left') ? wa.x + margin : wa.x + wa.width - width - margin,
    y: c.startsWith('bottom') ? wa.y + wa.height - height - margin : wa.y + margin,
    width,
    height,
  };
}

/** 圆点展开的圆心（窗口内坐标）：就在面板最靠近屏幕角落的那个角上 */
function revealOrigin(rect, corner) {
  const c = normalizeCorner(corner);
  return {
    x: c.endsWith('left') ? 0 : rect.width,
    y: c.startsWith('bottom') ? rect.height : 0,
  };
}

/** 圆点要长到多大才能盖住整个面板：到对角的距离 */
function revealRadius(rect, corner) {
  const o = revealOrigin(rect, corner);
  const farX = o.x === 0 ? rect.width : 0;
  const farY = o.y === 0 ? rect.height : 0;
  return Math.hypot(farX - o.x, farY - o.y);
}

/* ---------------- 选区圆球 · 外观风格 ---------------- */

/**
 * 球体风格。三档「实心球」+ 两档「环 / 点」：
 *
 * - bead  黑银小球：默认，3D 黑球 + 银色描边
 * - halo  银灰中空环：用户要的那款「看起来更高级」——中间是空的，只剩一圈金属
 * - glass 玻璃蓝：半透明冷色，适合深色壁纸
 * - amber 琥珀金：暖色，配浅色壁纸不刺眼
 * - mono  极简白点：纯白细边，最不抢眼
 */
const BALL_STYLES = [
  { value: 'bead', label: '黑银小球（默认）' },
  { value: 'halo', label: '银灰中空环' },
  { value: 'glass', label: '玻璃蓝' },
  { value: 'amber', label: '琥珀金' },
  { value: 'mono', label: '极简白点' },
];
const BALL_STYLE_DEFAULT = 'bead';
const BALL_STYLE_VALUES = BALL_STYLES.map((s) => s.value);

function normalizeBallStyle(value) {
  return BALL_STYLE_VALUES.includes(value) ? value : BALL_STYLE_DEFAULT;
}

function clamp01(value) {
  const n = Number(value);
  if (!Number.isFinite(n)) return 0;
  return Math.min(1, Math.max(0, n));
}

/** 拖拽跟随用手感更柔的 smoothstep，松手收尾用 easeOutCubic */
function smoothStep(t) {
  const x = clamp01(t);
  return x * x * (3 - 2 * x);
}

function easeOutCubic(t) {
  const x = clamp01(t);
  return 1 - Math.pow(1 - x, 3);
}

module.exports = {
  selectionGesture,
  menuPosition,
  cleanSelectedText,
  isMostlyChinese,
  buildTranslatePrompt,
  sameSelection,
  RADIAL_DIRECTIONS,
  DIRECTION_LABELS,
  ACTION_LABELS,
  ACTION_SHORT_LABELS,
  RADIAL_ACTION_IDS,
  DEFAULT_RADIAL_ACTIONS,
  normalizeRadialActions,
  directionFromDelta,
  actionForDirection,
  BALL_SIZE_DEFAULT,
  BALL_SIZE_MIN,
  BALL_SIZE_MAX,
  BALL_SIZE_OPTIONS,
  BALL_PAD,
  RADIAL_FACTOR,
  RADIAL_SIZE_MIN,
  RADIAL_SIZE_MAX,
  CORNER_ZONE,
  REVEAL_DISTANCE,
  CORNERS,
  CORNER_LABELS,
  CORNER_DEFAULT,
  CORNER_OPTIONS,
  normalizeCorner,
  cornerInward,
  screenCorner,
  cornerZone,
  inCornerZone,
  cornerProgress,
  revealTargetRect,
  revealOrigin,
  revealRadius,
  BALL_STYLES,
  BALL_STYLE_DEFAULT,
  BALL_STYLE_VALUES,
  normalizeBallStyle,
  normalizeBallSize,
  ballWindowSize,
  radialSizeFor,
  ballWindowRect,
  smoothStep,
  easeOutCubic,
};
