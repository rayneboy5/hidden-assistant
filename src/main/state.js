'use strict';

/**
 * 状态持久化（T2 / T14）
 *
 * 约束（来自 design.md 3.6）：
 *  - 文件路径可注入，便于脱离 Electron 单测
 *  - 任何读取异常都不得抛出，必须回退默认值（AC-24）
 *  - 写入用「临时文件 + rename」，避免留下半个 JSON
 *
 * v2 新增：球尺寸、贴边自动收起、主窗口位置与尺寸。v1 文件可直接读入并升级。
 *
 * 本模块不 require('electron')。
 */

const fs = require('fs');
const path = require('path');
const {
  DEFAULT_RADIAL_ACTIONS,
  normalizeRadialActions,
  // 选区圆球的档位与悬浮球的 BALL_SIZE_OPTIONS 同名，这里显式改名避免撞车
  BALL_SIZE_DEFAULT: SELECT_BALL_SIZE_DEFAULT,
  BALL_SIZE_MIN: SELECT_BALL_SIZE_MIN,
  BALL_SIZE_MAX: SELECT_BALL_SIZE_MAX,
  BALL_SIZE_OPTIONS: SELECT_BALL_SIZE_OPTIONS,
  BALL_STYLES: SELECT_BALL_STYLES,
  BALL_STYLE_DEFAULT: SELECT_BALL_STYLE_DEFAULT,
  BALL_STYLE_VALUES: SELECT_BALL_STYLE_VALUES,
  normalizeBallStyle,
  normalizeCorner,
  CORNER_OPTIONS,
  CORNER_DEFAULT,
  normalizeBallSize,
} = require('./selection-geometry');
const { DEFAULT_SITE, normalizeSite } = require('./sites');

const STATE_VERSION = 6;
const BALL_SIZE = 72;

/**
 * 贴边小标的四种风格。
 *
 * - solid       ：默认深蓝底 + 淡蓝字，悬停变品牌蓝（原样保留）
 * - plain       ：完全透明，只有字母本身；平时低调，悬停才浮出品牌色胶囊
 * - glass-light ：浅色毛玻璃，适配浅色桌面/浅色壁纸
 * - glass-dark  ：深色毛玻璃，适配深色壁纸
 *
 * 毛玻璃用「半透明 + 内侧高光 + 细描边」模拟：Windows 上真实的 backdrop-filter
 * 只能模糊窗口内部内容，看不到桌面，硬做反而更脏。
 */
const TAB_STYLES = [
  { label: '品牌蓝（默认）', value: 'solid' },
  { label: '纯净字母（透明底）', value: 'plain' },
  { label: '浅色毛玻璃', value: 'glass-light' },
  { label: '深色毛玻璃', value: 'glass-dark' },
];

const TAB_STYLE_DEFAULT = 'solid';

const TAB_STYLE_VALUES = TAB_STYLES.map((s) => s.value);

/**
 * 球的几档尺寸（窗口边长；视觉球体比它小 10px 的柔光留白）。
 *
 * 档位优先覆盖「小」这一端：原先把最小档定在 56，实际球体约 46px，
 * 在高分屏上依然显得占地方。现在最小做到 36（球体约 26px），
 * 同时保留 Ctrl+滚轮无级微调（见 windows.js setBallSize）。
 */
const BALL_SIZE_OPTIONS = [
  { label: '迷你', size: 36 },
  { label: '小', size: 48 },
  { label: '中', size: 60 },
  { label: '大', size: 72 },
  { label: '特大', size: 88 },
  { label: '超大', size: 104 },
];

const BALL_SIZE_MIN = 32;
const BALL_SIZE_MAX = 128;

const MAIN_DEFAULT = { width: 1120, height: 760 };
const MAIN_MIN = { width: 760, height: 520 };

/**
 * 小对话面板（悬浮球旁那个）的尺寸约束。
 *
 * 用户可以拖边改大小（见 windows.js beginPanelResize）：这里给的是夹取边界，
 * 太窄会把 DeepSeek 的排版挤成一列，太宽就没必要再用小面板了。
 */
const PANEL_DEFAULT = { width: 420, height: 680 };
const PANEL_MIN = { width: 320, height: 420 };
/** 面板距工作区边缘的最小留白（与 geometry.PANEL_SAFE_Y 保持一致） */
const PANEL_SAFE = 8;

/** 默认状态：球在主屏工作区右下角内缩 24px（具体坐标在 resolveBall 中结合屏幕算） */
function defaultState() {
  return {
    version: STATE_VERSION,
    ball: null,
    ballSize: BALL_SIZE,
    autoHide: true,
    tabStyle: TAB_STYLE_DEFAULT,
    main: null,
    /** 小面板的尺寸；位置单独存，null 表示「跟着球走」 */
    panelSize: { ...PANEL_DEFAULT },
    panelPos: null,
    /** 置顶开关：小面板默认置顶（它本来就是随手唤出的浮窗），主窗口默认不置顶 */
    panelOnTop: true,
    mainOnTop: false,
    /** 选中文字自动弹「DS 对话 / DS 翻译」菜单 */
    selectionMenu: true,
    /** 选区圆球拖拽后，四个方向各自执行的动作（可自定义） */
    radialActions: { ...DEFAULT_RADIAL_ACTIONS },
    /** 选区圆球的视觉直径（px）—— 默认 12，约四分之三个字高 */
    selectionBallSize: SELECT_BALL_SIZE_DEFAULT,
    /** 选区圆球的外观（黑银球 / 银灰中空环 / 玻璃蓝 / 琥珀金 / 极简白点） */
    selectionBallStyle: SELECT_BALL_STYLE_DEFAULT,
    /**
     * 极简模式：悬浮球完全隐藏。
     * 对话改由「鼠标从屏幕某个角往外拖」拉出来，屏幕上不留任何常驻元素。
     */
    minimalMode: true,
    /** 角落拖出对话的手势开关（极简模式下这是唯一的入口） */
    cornerReveal: true,
    /** 从哪个角拖出：bottom-left / bottom-right / top-left / top-right */
    revealCorner: CORNER_DEFAULT,
    /**
     * 上次停在哪个 AI（FR-21）。
     * 和 primarySite 分开：临时切到豆包问一句，不该把「主力」也一起改掉；
     * 但下次开机应该回到上次用的那家，而不是硬拉回主力。
     */
    activeSite: DEFAULT_SITE,
    /** 主力 AI：启动首选、选中文字后「AI 查询 / AI 翻译」默认投向的那一家 */
    primarySite: DEFAULT_SITE,
  };
}

function toInt(value, fallback) {
  // Number(null) === 0、Number('') === 0，这类「看起来像数字的空值」必须挡掉，
  // 否则 null 会被当成 0 再被夹到下限，悄悄变成另一个合法值。
  if (value === null || value === undefined || value === '') return fallback;
  const n = Number(value);
  return Number.isFinite(n) ? Math.round(n) : fallback;
}

function clampNumber(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/** 校验并补全字段，把脏数据收敛成合法结构 */
function normalize(raw) {
  if (!raw || typeof raw !== 'object') return defaultState();

  const state = defaultState();

  if (raw.ball && typeof raw.ball === 'object') {
    const x = Number(raw.ball.x);
    const y = Number(raw.ball.y);
    if (Number.isFinite(x) && Number.isFinite(y)) {
      state.ball = { x: Math.round(x), y: Math.round(y) };
    }
  }

  state.ballSize = clampNumber(toInt(raw.ballSize, BALL_SIZE), BALL_SIZE_MIN, BALL_SIZE_MAX);

  // 未写过 autoHide 的旧文件按开启处理：这是产品默认值，不是「改动用户设置」
  state.autoHide = typeof raw.autoHide === 'boolean' ? raw.autoHide : true;

  // 未知风格回退默认，不让脏数据把一个不存在的 class 塞进渲染层
  state.tabStyle =
    typeof raw.tabStyle === 'string' && TAB_STYLE_VALUES.includes(raw.tabStyle)
      ? raw.tabStyle
      : TAB_STYLE_DEFAULT;

  const m = raw.main;
  if (m && typeof m === 'object') {
    const width = toInt(m.width, 0);
    const height = toInt(m.height, 0);
    const x = toInt(m.x, NaN);
    const y = toInt(m.y, NaN);
    if (
      Number.isFinite(x) &&
      Number.isFinite(y) &&
      width >= MAIN_MIN.width &&
      height >= MAIN_MIN.height &&
      width < 8000 &&
      height < 8000
    ) {
      state.main = { x, y, width, height };
    }
  }

  // 小面板尺寸：脏数据一律回退默认，别把窗口撑成一条缝或占满屏幕
  const ps = raw.panelSize;
  if (ps && typeof ps === 'object') {
    let width = toInt(ps.width, PANEL_DEFAULT.width);
    let height = toInt(ps.height, PANEL_DEFAULT.height);
    if (width < PANEL_MIN.width || width > 4000) width = PANEL_DEFAULT.width;
    if (height < PANEL_MIN.height || height > 4000) height = PANEL_DEFAULT.height;
    state.panelSize = { width, height };
  }

  const pp = raw.panelPos;
  if (pp && typeof pp === 'object') {
    const x = toInt(pp.x, NaN);
    const y = toInt(pp.y, NaN);
    if (Number.isFinite(x) && Number.isFinite(y) && Math.abs(x) < 20000 && Math.abs(y) < 20000) {
      state.panelPos = { x, y };
    }
  }

  state.panelOnTop = typeof raw.panelOnTop === 'boolean' ? raw.panelOnTop : true;
  state.mainOnTop = typeof raw.mainOnTop === 'boolean' ? raw.mainOnTop : false;
  state.selectionMenu = typeof raw.selectionMenu === 'boolean' ? raw.selectionMenu : true;
  state.radialActions = normalizeRadialActions(raw.radialActions);
  state.selectionBallSize = normalizeBallSize(
    raw.selectionBallSize === undefined ? SELECT_BALL_SIZE_DEFAULT : raw.selectionBallSize
  );
  state.selectionBallStyle = normalizeBallStyle(raw.selectionBallStyle);
  state.minimalMode = typeof raw.minimalMode === 'boolean' ? raw.minimalMode : true;
  state.cornerReveal = typeof raw.cornerReveal === 'boolean' ? raw.cornerReveal : true;
  state.revealCorner = normalizeCorner(raw.revealCorner);

  // v6：多 AI。旧文件没有这两个字段 —— 回退 deepseek，等于升级后行为不变
  state.activeSite = normalizeSite(raw.activeSite);
  state.primarySite = normalizeSite(raw.primarySite);

  return state;
}

/**
 * 读取状态。永不抛异常。
 * @param {string} filePath
 */
function loadState(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8');
    return normalize(JSON.parse(text));
  } catch (err) {
    // 文件不存在 / JSON 坏掉 / 权限不足 —— 一律回退
    return defaultState();
  }
}

/**
 * 写入状态。失败时返回 false，不抛异常（写不了不该让应用崩）。
 */
function saveState(filePath, state) {
  try {
    const dir = path.dirname(filePath);
    fs.mkdirSync(dir, { recursive: true });

    const payload = JSON.stringify(normalize(state), null, 2);
    const tmp = `${filePath}.${process.pid}.tmp`;

    fs.writeFileSync(tmp, payload, 'utf8');
    fs.renameSync(tmp, filePath); // 同目录 rename 是原子操作
    return true;
  } catch (err) {
    return false;
  }
}

/**
 * 计算球的初始坐标：优先用已保存的位置，否则落在工作区右下角。
 */
function resolveBall(state, workArea, size = BALL_SIZE) {
  const saved = state && state.ball;
  if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) {
    return { x: saved.x, y: saved.y };
  }
  return {
    x: Math.round(workArea.x + workArea.width - size - 24),
    y: Math.round(workArea.y + workArea.height - size - 24),
  };
}

/** 主窗口矩形是否还「看得到」：至少要有一块像样的区域在工作区内 */
function isRectVisible(rect, workArea, minVisible = 120) {
  const left = Math.max(rect.x, workArea.x);
  const top = Math.max(rect.y, workArea.y);
  const right = Math.min(rect.x + rect.width, workArea.x + workArea.width);
  const bottom = Math.min(rect.y + rect.height, workArea.y + workArea.height);
  return right - left >= minVisible && bottom - top >= minVisible;
}

/**
 * 主窗口初始矩形：有保存值且仍在屏幕内就沿用，否则居中默认尺寸。
 * 屏幕分辨率/缩放变了之后，保存的坐标很可能已经跑到屏幕外，这一步必须有。
 */
function resolveMain(state, workArea, fallback = MAIN_DEFAULT) {
  const saved = state && state.main;
  if (saved && isRectVisible(saved, workArea)) {
    const width = clampNumber(saved.width, MAIN_MIN.width, workArea.width);
    const height = clampNumber(saved.height, MAIN_MIN.height, workArea.height);
    const x = clampNumber(saved.x, workArea.x, workArea.x + workArea.width - width);
    const y = clampNumber(saved.y, workArea.y, workArea.y + workArea.height - height);
    return { x: Math.round(x), y: Math.round(y), width, height };
  }

  const width = Math.min(fallback.width, workArea.width - 40);
  const height = Math.min(fallback.height, workArea.height - 40);
  return {
    x: Math.round(workArea.x + (workArea.width - width) / 2),
    y: Math.round(workArea.y + (workArea.height - height) / 2),
    width,
    height,
  };
}

module.exports = {
  STATE_VERSION,
  BALL_SIZE,
  BALL_SIZE_MIN,
  BALL_SIZE_MAX,
  BALL_SIZE_OPTIONS,
  TAB_STYLES,
  TAB_STYLE_DEFAULT,
  TAB_STYLE_VALUES,
  MAIN_DEFAULT,
  MAIN_MIN,
  PANEL_DEFAULT,
  PANEL_MIN,
  PANEL_SAFE,
  DEFAULT_RADIAL_ACTIONS,
  /* 选区圆球直径档位（与悬浮球大小不是一回事，单独导出避免混淆） */
  SELECT_BALL_SIZE_OPTIONS,
  SELECT_BALL_SIZE_MIN,
  SELECT_BALL_SIZE_MAX,
  SELECT_BALL_SIZE_DEFAULT,
  /* 选区圆球外观与「从哪个角拖出」，同样给出可选清单供菜单使用 */
  SELECT_BALL_STYLES,
  SELECT_BALL_STYLE_DEFAULT,
  SELECT_BALL_STYLE_VALUES,
  normalizeBallStyle,
  CORNER_OPTIONS,
  CORNER_DEFAULT,
  normalizeCorner,
  defaultState,
  normalize,
  loadState,
  saveState,
  resolveBall,
  resolveMain,
  isRectVisible,
};
