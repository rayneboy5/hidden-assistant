'use strict';

/**
 * 主进程入口（T1 / T8 / T9 / T15）
 *
 * 边界：应用生命周期、单实例、IPC 装配、自测分支。
 * 窗口尺寸与样式细节一律在 windows.js，本文件不出现像素值。
 */

const path = require('path');
const {
  app,
  ipcMain,
  globalShortcut,
  Menu,
  screen,
  Notification,
  BrowserWindow,
  shell,
} = require('electron');

const {
  loadState,
  saveState,
  resolveBall,
  resolveMain,
  defaultState,
  BALL_SIZE,
  BALL_SIZE_OPTIONS,
  TAB_STYLES,
  SELECT_BALL_SIZE_OPTIONS,
  SELECT_BALL_STYLES,
  CORNER_OPTIONS,
  MAIN_DEFAULT,
  normalizeBallStyle,
  normalizeCorner,
} = require('./state');
const { createWindows } = require('./windows');
const { createWorkbench } = require('./workbench');
const { SITES, DEFAULT_SITE, getSite, normalizeSite } = require('./sites');
const { createScreenFlip } = require('./screen-flip');
const { createTray } = require('./tray');
const { createClipboardWatcher } = require('./clipboard');
const { createSelectionWatcher } = require('./selection');
const { createStealthStock } = require('./stealth-stock');
const { createAuthKeeper } = require('./auth');
const { buildTranslatePrompt, normalizeRadialActions } = require('./selection-geometry');
const { radialSubmenu } = require('./radial-menu');
const autolaunch = require('./autolaunch');
const { runSelfTest } = require('./selftest');
const { createEmbeddedApps, registerScheme: registerEmbeddedAppScheme } = require('./embedded-apps');
const { createFaceModels } = require('./face-models');

/**
 * 开关既支持命令行参数，也支持环境变量。
 *
 * 为什么：打包后的 exe 会把形如 `--xxx` 的未知参数交给 Chromium 解析，
 * 直接被判 `bad option: --selftest` 而无法启动（源码目录下用 `electron .` 则正常）。
 * 环境变量不受这层解析影响，是打包版唯一可靠的入口。
 */
const hasFlag = (flag, envName) =>
  process.argv.includes(flag) || process.env[envName] === '1';

const IS_SELFTEST = hasFlag('--selftest', 'DEEPSEEK_SELFTEST');
const IS_DEMO = hasFlag('--demo', 'DEEPSEEK_DEMO');
const IS_MAIN_DEMO = hasFlag('--main', 'DEEPSEEK_MAIN');
/** 仅供截图验收：展开对话面板并打开工作台，用来确认悬浮入口的位置 */
const WORKBENCH_DEMO = hasFlag('--workbench-demo', 'SAINT_WORKBENCH_DEMO');
/** --edge=right / --edge=top …：仅用于截图验收贴边小标 */
const EDGE_DEMO =
  (process.argv.find((a) => a.startsWith('--edge=')) || '').split('=')[1] ||
  process.env.DEEPSEEK_EDGE ||
  null;
const ACCELERATOR = 'CommandOrControl+Shift+D';

// 自测 / 演示用独立 userData，绝不污染用户真实的位置与登录态
if (IS_SELFTEST || IS_DEMO) {
  app.setPath('userData', path.join(app.getPath('temp'), 'deepseek-floatball-selftest'));
}

// 内置应用的 saint-app:// 协议只能在 ready 之前声明权限
registerEmbeddedAppScheme();

const bootAt = Date.now();

let wm = null;
let wb = null;
let embeddedApps = null;
let faceModels = null;
let trayRef = null;
let clipWatcher = null;
let selectionRef = null;
let stockRef = null;
let authKeeper = null;
let lastPasteResult = null;
let state = defaultState();
let statePath = '';
let shortcutOk = false;

/* ---------------- 状态 ---------------- */

function persist(patch) {
  state = { ...state, ...patch };
  saveState(statePath, state);
}

function persistBall(pos) {
  persist({ ball: pos });
}

function persistMainBounds(bounds) {
  if (!bounds) return;
  persist({
    main: {
      x: bounds.x,
      y: bounds.y,
      width: bounds.width,
      height: bounds.height,
    },
  });
}

/* ---------------- 退出 ---------------- */

/**
 * 退出前必须先把 localStorage / Cookie 刷到磁盘。
 *
 * 原来直接 `app.exit()`：它等于「立刻掐进程」，Chromium 攒在内存里的写盘队列全丢。
 * DeepSeek 的登录凭据就存在这个分区的 localStorage 里，不刷盘 → 每次开机都要重新登录。
 * 这里给 flush 最多 1.2s：写盘通常几十毫秒，超过就说明卡了，不能把退出也卡死。
 */
async function flushBeforeQuit() {
  if (!wm) return;
  try {
    await Promise.race([
      wm.flushSession(),
      new Promise((resolve) => setTimeout(resolve, 1200)),
    ]);
  } catch (_) {
    /* 刷盘失败也不能阻止退出 */
  }
}

async function quitApp(code = 0) {
  try {
    globalShortcut.unregisterAll();
  } catch (_) {
    /* 忽略 */
  }
  if (authKeeper) authKeeper.stop();
  await flushBeforeQuit();
  if (trayRef && trayRef.tray && !trayRef.tray.isDestroyed()) trayRef.tray.destroy();
  if (stockRef) stockRef.destroy();
  if (embeddedApps) embeddedApps.destroy();
  if (wb) wb.destroy();
  if (wm) wm.destroy();
  if (selectionRef) selectionRef.destroy();
  // app.exit 不触发 close 事件，避免「关闭 = 收起」的拦截逻辑挡住退出
  app.exit(code);
}

/* ---------------- 托盘动作 ---------------- */

function toggleBallVisibility() {
  if (!wm) return;
  const ball = wm.getBallWindow();
  if (!ball || ball.isDestroyed()) return;

  // 极简模式下屏幕上是「没有球」的状态，这个菜单项的实际含义就是「退出极简，把球放出来」
  if (wm.isMinimalMode()) {
    applyMinimalMode(false);
    wm.showBall();
    return;
  }

  // 注意「隐藏」有三种来源：用户主动隐藏、贴边收进屏幕外、面板展开时临时收起。
  // 用 isBallHidden 统一判断，否则面板开着时点托盘会以为球已经在显示。
  if (wm.isBallHidden()) {
    // 收在屏幕外时先还原，再显示
    wm.restoreBall(false);
    wm.showBall();
  } else {
    wm.hidePanel();
    wm.hideMain();
    wm.hideBall();
  }
}

function resetBallPosition() {
  if (!wm) return;
  const workArea = screen.getPrimaryDisplay().workArea;
  const pos = resolveBall({ ball: null }, workArea, wm.getBallSize());
  wm.setBallPosition(pos);
  persistBall(pos);
}

function applyBallSize(size) {
  if (!wm) return;
  const actual = wm.setBallSize(size);
  persist({ ballSize: actual });
  const pos = wm.getBallPosition();
  persistBall(pos);
}

function applyAutoHide(enabled) {
  if (!wm) return true;
  const actual = wm.setAutoHide(enabled);
  persist({ autoHide: actual });
  return actual;
}

/** 贴边小标风格：立即生效 + 持久化 */
function applyTabStyle(style) {
  if (!wm) return style;
  const actual = wm.setTabStyle(style);
  persist({ tabStyle: actual });
  return actual;
}

/** Ctrl+滚轮微调：主进程负责夹取范围，渲染层只报方向 */
function nudgeBallSize(direction) {
  if (!wm) return;
  const step = direction > 0 ? 4 : -4;
  applyBallSize(wm.getBallSize() + step);
}

/* ---------------- 剪贴板 ---------------- */

/** 所有外壳窗口（面板 + 主窗口）。注意不是 WebContentsView 里的网页。 */
function shellTargets() {
  if (!wm) return [];
  return [wm.getPanelWindow(), wm.getMainWindow()]
    .filter((win) => win && !win.isDestroyed())
    .map((win) => win.webContents);
}

function pushClipboardState(payload) {
  for (const wc of shellTargets()) wc.send('panel:clipboard', payload);
}

function pushPasteResult(payload) {
  lastPasteResult = { ...payload, at: Date.now() };
  for (const wc of shellTargets()) wc.send('panel:paste-result', payload);
}

function syncSelectionHook() {
  if (IS_SELFTEST || !selectionRef) return;
  const need =
    state.selectionMenu !== false ||
    state.cornerReveal !== false ||
    Boolean(stockRef && stockRef.isCheatEnabled());
  if (need && !selectionRef.isRunning()) selectionRef.start();
  else if (!need && selectionRef.isRunning()) selectionRef.stop();
}

/** 选中文字圆球的开关：立即生效 + 持久化 */
function applySelectionMenu(enabled) {
  const actual = enabled !== false;
  persist({ selectionMenu: actual });
  if (selectionRef) selectionRef.setEnabled(actual);
  syncSelectionHook();
  return actual;
}

/** 环形菜单某个方向改成什么动作，立即生效 + 持久化 */
function applyRadialAction(direction, action) {
  const next = normalizeRadialActions({
    ...state.radialActions,
    [direction]: action,
  });
  persist({ radialActions: next });
  state.radialActions = next;
  return next;
}

/** 选区圆球直径：立即生效 + 持久化 */
function applySelectBallSize(size) {
  const actual = selectionRef ? selectionRef.setBallSize(size) : Number(size) || 10;
  persist({ selectionBallSize: actual });
  return actual;
}

/** 选区圆球外观：立即生效 + 持久化 */
function applySelectBallStyle(style) {
  const next = normalizeBallStyle(style);
  const actual = selectionRef ? selectionRef.setBallStyle(next) : next;
  persist({ selectionBallStyle: actual });
  state.selectionBallStyle = actual;
  return actual;
}

/** 从哪个角拖出对话：立即生效（正在拖的手势作废）+ 持久化 */
function applyRevealCorner(corner) {
  const next = normalizeCorner(corner);
  const actual = wm ? wm.setRevealCorner(next) : next;
  persist({ revealCorner: actual });
  state.revealCorner = actual;
  return actual;
}

/** 桌面悬浮球已在 v2.1.0 彻底移除 */
function applyMinimalMode() {
  if (!wm) return true;
  wm.setMinimalMode(true);
  persist({ minimalMode: true });
  return true;
}

/** 边角拖出手势开关 */
function applyCornerReveal(enabled) {
  const actual = enabled !== false;
  persist({ cornerReveal: actual });
  syncSelectionHook();
  return actual;
}

function getPrefs() {
  return {
    minimalMode: wm ? wm.isMinimalMode() : state.minimalMode !== false,
    cornerReveal: state.cornerReveal !== false,
    revealCorner: wm ? wm.getRevealCorner() : state.revealCorner,
    selectionMenu: state.selectionMenu !== false,
    panelOnTop: wm ? wm.getPanelOnTop() : state.panelOnTop !== false,
    primarySite: state.primarySite,
    activeSite: wm ? wm.getSiteId() : state.activeSite,
    autoLaunch: autolaunch.isEnabled(),
    sites: SITES.map((s) => ({ id: s.id, label: s.label })),
    corners: CORNER_OPTIONS,
  };
}

function setPref(payload) {
  const { key, value } = payload || {};
  if (key === 'minimalMode') applyMinimalMode(Boolean(value));
  else if (key === 'cornerReveal') applyCornerReveal(Boolean(value));
  else if (key === 'revealCorner') applyRevealCorner(value);
  else if (key === 'selectionMenu') applySelectionMenu(Boolean(value));
  else if (key === 'panelOnTop' && wm) {
    const actual = wm.setPanelOnTop(Boolean(value));
    persist({ panelOnTop: actual });
  } else if (key === 'primarySite') applyPrimarySite(value);
  else if (key === 'activeSite') applyActiveSite(value);
  else if (key === 'autoLaunch') autolaunch.setEnabled(Boolean(value));
  return { ok: true, prefs: getPrefs() };
}

/* ---------------- 多 AI 站点（FR-21） ---------------- */

/**
 * 面板里点一下站点胶囊：立刻切过去，并记住「上次用的是谁」。
 * 刻意不动 primarySite —— 临时找豆包问一句，不该把主力也一起改掉。
 */
function applyActiveSite(siteId) {
  if (!wm) return state.activeSite;
  const actual = wm.switchSite(siteId);
  if (actual !== state.activeSite) persist({ activeSite: actual });
  state.activeSite = actual;
  return actual;
}

/**
 * 设主力 AI：同时切过去。
 * 只改配置不切的话，用户点完菜单看不到任何变化，会怀疑没生效。
 */
function applyPrimarySite(siteId) {
  const next = normalizeSite(siteId);
  persist({ primarySite: next });
  state.primarySite = next;
  applyActiveSite(next);
  return next;
}

/** 等当前站点渲染到可交互（切站点后立刻注入文字会落到 about:blank 上） */
async function waitForPageReady(timeoutMs = 15000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (wm && wm.getPageStatus() === 'ready') return true;
    await sleep(200);
  }
  return false;
}

/** 选区动作之前，先把面板拉到主力 AI 上 */
async function ensurePrimarySite() {
  if (!wm) return false;
  if (wm.getSiteId() === state.primarySite) return true;
  applyActiveSite(state.primarySite);
  return waitForPageReady();
}

/* ---------------- 屏幕上下翻转（FR-22） ---------------- */

let screenFlip = null;

function notify(title, body) {
  try {
    if (Notification.isSupported()) {
      new Notification({ title, body, silent: true }).show();
    }
  } catch (_) {
    /* 没通知权限就算了，托盘 tooltip 也会写 */
  }
}

/**
 * 一键上下翻转。
 *
 * 为什么不写注册表（见 screen-flip.js）：只影响本次会话，
 * 哪怕用户翻完直接拔电源，重启后桌面也是正的。
 */
async function toggleScreenFlip() {
  if (!screenFlip) return false;
  const res = await screenFlip.toggle();
  if (!res.ok) {
    notify('屏幕翻转失败', res.error || '显示驱动拒绝了这次修改');
    return screenFlip.isFlipped();
  }
  const flipped = screenFlip.isFlipped();
  if (flipped) {
    notify('屏幕已上下翻转', '按 Ctrl+Alt+↑ 或托盘菜单「恢复屏幕正立」立刻转回');
  }
  return flipped;
}

async function restoreScreen() {
  if (!screenFlip) return false;
  const res = await screenFlip.restore();
  return Boolean(res && res.ok);
}

const radialMenuTemplate = () =>
  radialSubmenu(
    () => state.radialActions,
    (dir, action) => applyRadialAction(dir, action)
  );

/** 光标所在显示器的完整边界（含任务栏）。热区判定要用它，工作区会把任务栏挖掉 */
function currentDisplayBounds() {
  try {
    return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds;
  } catch (_) {
    return screen.getPrimaryDisplay().bounds;
  }
}

/** 菜单不能盖在自己的窗口上选文字：那些区域交给面板原有逻辑 */
function isOurWindow(point) {
  if (!wm) return false;
  return [
    wm.getBallWindow(),
    wm.getPanelWindow(),
    wm.getMainWindow(),
    wb && wb.getWindow(),
    wb && wb.getSidebar(),
    stockRef && stockRef.getPanelWindow(),
    stockRef && stockRef.getMiniWindow(),
    ...(embeddedApps ? embeddedApps.getWindows() : []),
  ]
    .filter((win) => win && !win.isDestroyed() && win.isVisible())
    .some((win) => {
      const r = win.getBounds();
      return (
        point.x >= r.x && point.x <= r.x + r.width &&
        point.y >= r.y && point.y <= r.y + r.height
      );
    });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 页面刚打开时输入框可能还没挂上，重试几拍而不是直接报失败 */
async function pasteWithRetry(text) {
  for (let i = 0; i < 6; i++) {
    const res = await wm.pasteIntoPage(text);
    if (res && res.ok) return res;
    if (!res || res.error !== 'NO_INPUT' || i === 5) return res;
    await sleep(250);
  }
  return { ok: false, error: 'NO_INPUT' };
}

/** 「AI 对话」：展开小面板，把选中的文字填进输入框 */
async function selectionToChat(text) {
  if (!wm || !text) return;
  wm.showPanel();
  // 主力可能不是当前那家：先切过去再填，否则字会落在上一家的输入框里
  await ensurePrimarySite();
  await sleep(180);
  const res = await pasteWithRetry(text);
  pushPasteResult({
    ok: Boolean(res && res.ok),
    error: res && res.error,
    length: text.length,
    signIn: await wm.isOnSignInPage(),
  });
}

/**
 * 「AI 翻译」：把翻译指令填进输入框，**不自动发送**。
 *
 * 为什么不发：自动发送等于用脚本替用户点「发送」，频率稍高就会被站点
 * 判定成自动化行为（有封号风险，用户明确要求改成手动）。
 * 现在的行为和「AI 对话」一致：只填字，回车由人来按。
 */
async function selectionToTranslate(text) {
  if (!wm || !text) return;
  wm.showPanel();
  await ensurePrimarySite();
  await sleep(180);

  const prompt = buildTranslatePrompt(text);
  const pasted = await pasteWithRetry(prompt);
  pushPasteResult({
    ok: Boolean(pasted && pasted.ok),
    error: pasted && pasted.error,
    length: text.length,
    translated: true,
    autoSend: false,
    signIn: await wm.isOnSignInPage(),
  });
}

/* ---------------- IPC ---------------- */

function registerIpc() {
  ipcMain.on('ball:drag-start', () => wm && wm.beginDrag());

  ipcMain.on('ball:drag-move', (_event, payload) => {
    if (!wm || !payload) return;
    wm.moveDrag(Number(payload.dx) || 0, Number(payload.dy) || 0);
  });

  ipcMain.on('ball:drag-end', (_event, payload) => {
    if (!wm) return;
    wm.endDrag(Boolean(payload && payload.moved));
  });

  // 鼠标离开球：贴边状态下延迟收进屏幕外
  ipcMain.on('ball:hover', (_event, payload) => {
    if (!wm) return;
    if (payload && payload.entering) {
      wm.restoreBall(false);
    } else {
      wm.scheduleEdgeHide();
    }
  });

  ipcMain.on('ball:resize', (_event, payload) => {
    if (!payload) return;
    const dir = Number(payload.delta) || 0;
    if (dir !== 0) nudgeBallSize(dir);
  });

  // 网页主题变化 → 壳层额头、视图底色、主窗口系统按钮一起切
  ipcMain.on('page:theme', (_event, dark) => {
    if (wm) wm.setTheme(Boolean(dark));
  });

  ipcMain.on('ball:context-menu', () => {
    const ball = wm && wm.getBallWindow();
    if (!ball) return;

    Menu.buildFromTemplate([
      { label: '打开 Saint 的工作台', click: () => (wb ? wb.toggle() : null) },
      { type: 'separator' },
      { label: '打开主窗口', click: () => wm.showMain() },
      { label: '打开 / 收起对话面板', click: () => wm.togglePanel() },
      { type: 'separator' },
      {
        label: '悬浮球大小',
        submenu: [
          ...BALL_SIZE_OPTIONS.map((opt) => ({
            label: `${opt.label}（${opt.size}px）`,
            type: 'radio',
            checked: wm.getBallSize() === opt.size,
            click: () => applyBallSize(opt.size),
          })),
          { type: 'separator' },
          { label: '更小一点（球上 Ctrl+滚轮）', click: () => nudgeBallSize(-1) },
          { label: '更大一点（球上 Ctrl+滚轮）', click: () => nudgeBallSize(1) },
        ],
      },
      {
        label: '贴边小标风格',
        submenu: TAB_STYLES.map((opt) => ({
          label: opt.label,
          type: 'radio',
          checked: wm.getTabStyle() === opt.value,
          click: () => applyTabStyle(opt.value),
        })),
      },
      {
        label: '贴边自动收起',
        type: 'checkbox',
        checked: wm.getAutoHide(),
        click: (item) => {
          item.checked = applyAutoHide(item.checked);
        },
      },
      {
        label: '小窗口置顶',
        type: 'checkbox',
        checked: wm.getPanelOnTop(),
        click: (item) => {
          item.checked = wm.setPanelOnTop(item.checked);
          persist({ panelOnTop: item.checked });
        },
      },
      {
        label: '选中文字弹出圆球',
        type: 'checkbox',
        checked: state.selectionMenu !== false,
        click: (item) => {
          item.checked = applySelectionMenu(item.checked);
        },
      },
      {
        label: '选区圆球大小',
        submenu: SELECT_BALL_SIZE_OPTIONS.map((opt) => ({
          label: `${opt.label}（${opt.size}px）`,
          type: 'radio',
          checked: (selectionRef ? selectionRef.getBallSize() : state.selectionBallSize) === opt.size,
          click: () => applySelectBallSize(opt.size),
        })),
      },
      radialMenuTemplate(),
      {
        label: '选区圆球外观',
        submenu: SELECT_BALL_STYLES.map((opt) => ({
          label: opt.label,
          type: 'radio',
          checked:
            (selectionRef ? selectionRef.getBallStyle() : state.selectionBallStyle) === opt.value,
          click: () => applySelectBallStyle(opt.value),
        })),
      },
      {
        label: '极简模式（完全隐藏悬浮球）',
        type: 'checkbox',
        checked: wm.isMinimalMode(),
        click: (item) => {
          item.checked = applyMinimalMode(item.checked);
        },
      },
      {
        label: '边角拖出对话',
        type: 'checkbox',
        checked: state.cornerReveal !== false,
        click: (item) => {
          item.checked = applyCornerReveal(item.checked);
        },
      },
      {
        label: '从哪个角拖出',
        submenu: CORNER_OPTIONS.map((opt) => ({
          label: opt.label,
          type: 'radio',
          checked: wm.getRevealCorner() === opt.value,
          click: () => applyRevealCorner(opt.value),
        })),
      },
      { type: 'separator' },
      { label: '重置位置', click: resetBallPosition },
      { label: '隐藏悬浮球', click: toggleBallVisibility },
      { type: 'separator' },
      { label: '退出', click: quitApp },
    ]).popup({ window: ball });
  });

  ipcMain.on('panel:reload', () => {
    const view = wm && wm.getPanelView();
    if (view) {
      view.setVisible(true);
      view.webContents.reload();
    }
  });

  ipcMain.on('panel:retry', () => {
    const view = wm && wm.getPanelView();
    if (view) {
      view.setVisible(true);
      view.webContents.loadURL(wm.getSiteHome());
    }
  });

  // 面板工具条的站点胶囊：切到哪家就停在哪家，下次开机直接回到这里
  ipcMain.on('panel:switch-site', (_event, payload) => {
    if (!wm) return;
    const id = payload && payload.id;
    applyActiveSite(id);
  });

  /**
   * 站点胶囊 → 系统菜单。
   *
   * 自绘下拉不行：原生 WebContentsView 永远压在壳层 DOM 之上，
   * 菜单张到工具条下面就会被网页盖掉一半。系统菜单是独立窗口，没有这个层级问题。
   */
  ipcMain.on('panel:pick-site', (event) => {
    if (!wm) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    const active = wm.getSiteId();
    const primary = state.primarySite;
    const primaryLabel = (getSite(primary) || {}).label || 'DeepSeek';

    const template = [
      ...SITES.map((s) => ({
        label: s.label,
        type: 'radio',
        checked: active === s.id,
        click: () => applyActiveSite(s.id),
      })),
      { type: 'separator' },
      ...SITES.filter((s) => s.id !== primary).map((s) => ({
        label: `设「${s.label}」为主力`,
        click: () => applyPrimarySite(s.id),
      })),
      { type: 'separator' },
      { label: `当前主力：${primaryLabel}`, enabled: false },
    ];

    Menu.buildFromTemplate(template).popup(win ? { window: win } : undefined);
  });

  ipcMain.on('panel:open-main', () => wm && wm.showMain());

  // 置顶开关：按发送方判断是哪个窗口，两个窗口各记各的
  ipcMain.on('panel:toggle-pin', (event) => {
    if (!wm) return;
    const main = wm.getMainWindow();
    if (main && !main.isDestroyed() && event.sender === main.webContents) {
      persist({ mainOnTop: wm.toggleMainOnTop() });
    } else {
      persist({ panelOnTop: wm.togglePanelOnTop() });
    }
  });

  /* 面板拖拽缩放：手柄在网页层（原生视图压在壳层之上，壳层收不到那片鼠标事件），
     这里只按屏幕坐标增量算新矩形并 setBounds。 */
  ipcMain.on('panel:resize-start', (_event, payload) => {
    if (wm) wm.beginPanelResize(payload);
  });

  ipcMain.on('panel:resize-move', (_event, payload) => {
    if (wm) wm.movePanelResize(payload);
  });

  ipcMain.on('panel:resize-end', () => {
    if (wm) wm.endPanelResize();
  });

  ipcMain.on('panel:hide', () => {
    if (!wm) return;
    if (wm.isMainVisible()) wm.hideMain();
    else wm.hidePanel();
  });

  /* 边缘小标：点一下把球和对话一起唤回 */
  ipcMain.on('edge:click', () => wm && wm.restoreBall(true));

  ipcMain.on('panel:paste-clipboard', async () => {
    if (!wm || !clipWatcher) return;

    const taken = clipWatcher.take();
    if (!taken.ok) {
      pushPasteResult({ ok: false, error: 'CLIPBOARD_EMPTY', image: Boolean(taken.image) });
      return;
    }

    const res = await wm.pasteIntoPage(taken.text);
    pushPasteResult({
      ok: Boolean(res && res.ok),
      error: res && res.error,
      target: res && res.target,
      mode: res && res.mode,
      length: taken.text.length,
      truncated: taken.truncated,
      signIn: await wm.isOnSignInPage(),
    });
  });
}

/* ---------------- 启动 ---------------- */

async function boot() {
  statePath = path.join(app.getPath('userData'), 'state.json');
  state = loadState(statePath);

  /**
   * 登录态保管必须在建网页视图之前就位：
   * 页面 preload 会在 document-start 同步来取备份（sendSync），
   * 那时代理还没注册的话，取到的是 undefined —— 等于没修。
   */
  authKeeper = createAuthKeeper({
    // 目前只有 DeepSeek 需要逐键备份（凭据全在 localStorage，且会被页面自己清掉）。
    // 豆包 / 千问靠 Cookie + 分区持久化，见 sites.js 的 authKeys 注释。
    site: DEFAULT_SITE,
    getWebContents: () => {
      const view = wm && wm.getPanelView();
      return view && !view.webContents.isDestroyed() ? view.webContents : null;
    },
    // 自测用独立文件：绝不能拿假凭据去覆盖用户真正的登录态备份
    file: IS_SELFTEST
      ? path.join(app.getPath('temp'), 'deepseek-floatball-selftest', 'auth-vault.json')
      : undefined,
    logger: (...args) => console.log('[auth]', ...args),
  });
  ipcMain.on('page:auth-vault', (event) => {
    // 只有「当前视图就是 DeepSeek」时才给凭据。
    // 切到豆包后如果照旧返回 DS 的 token，会把它写进豆包的 localStorage ——
    // 既污染对方站点，也把自己凭据搬到了不该在的地方。
    const view = wm && wm.getPanelView();
    const mine =
      view && !view.webContents.isDestroyed() && view.webContents === event.sender;
    if (!mine || !wm || wm.getSiteId() !== DEFAULT_SITE || !authKeeper) {
      event.returnValue = {};
      return;
    }
    event.returnValue = authKeeper.snapshotForPage();
  });

  const workArea = screen.getPrimaryDisplay().workArea;
  const ballSize = state.ballSize || BALL_SIZE;
  const initial = resolveBall(state, workArea, ballSize);

  wm = createWindows({
    onBallPositionChange: persistBall,
    onMainBoundsChange: persistMainBounds,
    onBallSizeChange: (size) => persist({ ballSize: size }),
    onPanelChange: ({ size, pos }) => persist({ panelSize: size, panelPos: pos }),
    // 网页每次加载完都重开一个「启动窗口」：这段时间内才允许把 token 放回去。
    // 只有 DeepSeek 那家需要，别家的加载不该动它的计时器。
    onPageLoaded: (siteId) => {
      if (siteId === DEFAULT_SITE && authKeeper) authKeeper.noteLoaded();
    },
    /** 上次停在哪家就开哪家；旧状态文件里没有这个字段，会回落到 DeepSeek */
    site: state.activeSite,
    mainBounds: resolveMain(state, workArea, MAIN_DEFAULT),
    panelSize: state.panelSize,
    panelPos: state.panelPos,
    // 只在对话可见时读剪贴板：收起后立刻停，这是隐私边界不是性能优化
    onVisibilityChange: (open) => {
      if (!clipWatcher) return;
      if (open) clipWatcher.start();
      else clipWatcher.stop();
    },
    onThemeChange: (dark) => {
      if (wb) wb.setTheme(dark);
    },
  });

  clipWatcher = createClipboardWatcher({ onState: pushClipboardState });

  // v2.1.0 起已彻底移除桌面悬浮球：不再创建球窗口，边角直接拉出工作台
  wm.setMinimalMode(true);
  // 从哪个角拖出：建窗口前灌进去，第一次拖就是用户选的那个角
  wm.setRevealCorner(state.revealCorner);
  // 置顶开关必须在建窗口之前灌进去，否则面板会先以默认值出现在最上层
  wm.setPanelOnTop(state.panelOnTop !== false);
  wm.setMainOnTop(state.mainOnTop === true);
  wm.createPanel();

  // 内置应用（质量工程工作站 / 语境流利学）：协议要在工作台加载前接好，iframe 的第一次请求才有人接
  embeddedApps = createEmbeddedApps({
    appsRoot: path.join(__dirname, '..', '..', 'apps'),
    rendererRoot: path.join(__dirname, '..', 'renderer'),
    iconPath: path.join(__dirname, '..', '..', 'assets', 'icon.png'),
    getWorkbenchContents: () => {
      const win = wb && wb.getWindow();
      return win && !win.isDestroyed() ? win.webContents : null;
    },
  });
  embeddedApps.registerProtocol();
  embeddedApps.registerIpc();

  // 人脸识别离线模型协议（saint-face://models/...），按需下载并缓存至 userData
  faceModels = createFaceModels({ userDataDir: app.getPath('userData') });
  faceModels.registerProtocol();

  // 工作台：面板左侧的悬浮入口 + 无边框工作台窗口（坐标由主进程算，入口跟着面板走）
  wb = createWorkbench({
    // 允许用环境变量换端口：跑第二个实例做联调时，别跟日常那个抢 17321
    reminderPort: Number(process.env.SAINT_REMINDER_PORT) || 17321,
    rendererRoot: path.join(__dirname, '..', 'renderer'),
    preloadRoot: path.join(__dirname, '..', 'preload'),
    getAppVersion: () => app.getVersion(),
    projectRoot: path.join(__dirname, '..', '..'),
    /**
     * 开发时知识库扫工作区；打包后源码在 asar 里，扫不到东西，
     * 改用「文档/Saint工作台」，用户把笔记放那儿就能搜。
     */
    kbRoot: app.isPackaged
      ? path.join(app.getPath('documents'), 'Saint工作台')
      : path.join(__dirname, '..', '..', '..'),
    packaged: app.isPackaged,
    userDataDir: app.getPath('userData'),
    onOpenChat: () => {
      if (wm) wm.togglePanel();
    },
    onOpenProject: () => {
      shell.openPath(path.join(__dirname, '..', '..')).catch(() => {});
    },
    getPrefs,
    setPref,
    embeddedApps,
    faceModels,
  });
  wb.registerIpc();
  wm.onPanelRectChange((snapshot) => {
    if (wb) wb.sync(snapshot);
  });

  authKeeper.start();
  wm.setAutoHide(state.autoHide !== false);
  wm.setTabStyle(state.tabStyle);

  registerIpc();

  // 惰性执行：不在开机时就拉起 PowerShell 编译 C# 探屏，避免拖慢启动或触发杀软告警
  screenFlip = createScreenFlip({ logger: (...args) => console.log('[flip]', ...args) });

  stockRef = createStealthStock({
    userDataDir: app.getPath('userData'),
    rendererRoot: path.join(__dirname, '..', 'renderer'),
    preloadRoot: path.join(__dirname, '..', 'preload'),
    onCheatToggle: syncSelectionHook,
  });
  stockRef.registerIpc();

  selectionRef = createSelectionWatcher({
    onChat: selectionToChat,
    onTranslate: selectionToTranslate,
    isOurWindow,
    isEnabled: () => state.selectionMenu !== false,
    getRadialActions: () => state.radialActions,
    getWorkArea: () => {
      try {
        return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      } catch (_) {
        return screen.getPrimaryDisplay().workArea;
      }
    },
    ballSize: state.selectionBallSize,
    ballStyle: state.selectionBallStyle,
    getCorner: () => state.revealCorner,
    /* 热区按「含任务栏的屏幕边界」算 —— 任务栏那一角也能触发 */
    getCornerBounds: () => currentDisplayBounds(),
    /* 边角拖出工作台：只有在手势开关打开、且工作台没开着的时候才接管这一下按下 */
    isCornerEnabled: () => state.cornerReveal !== false,
    onCornerStart: () => (wb ? wb.beginCornerReveal() : false),
    onCornerMove: (progress) => {
      if (wb) wb.setCornerRevealProgress(progress);
    },
    onCornerEnd: (open) => {
      if (wb) wb.endCornerReveal(open);
    },
    onKeyDown: (e, keys) => {
      if (stockRef) stockRef.handleKeyDown(e, keys);
    },
    logger: (...args) => console.log('[select]', ...args),
  });
  // 自测不挂全局钩子：它会拦住测试脚本自己的鼠标，影响其他用例
  if (
    !IS_SELFTEST &&
    (state.selectionMenu !== false ||
      state.cornerReveal !== false ||
      (stockRef && stockRef.isCheatEnabled()))
  ) {
    selectionRef.start();
  }

  trayRef = createTray({
    openWorkbench: () => (wb ? wb.toggle() : null),
    openMain: () => wm.showMain(),
    toggleBall: toggleBallVisibility,
    togglePanel: () => wm.togglePanel(),
    resetPosition: resetBallPosition,
    setBallSize: applyBallSize,
    getBallSize: () => wm.getBallSize(),
    setAutoHide: applyAutoHide,
    getAutoHide: () => wm.getAutoHide(),
    setTabStyle: applyTabStyle,
    getTabStyle: () => wm.getTabStyle(),
    setPanelOnTop: (on) => {
      const actual = wm.setPanelOnTop(on);
      persist({ panelOnTop: actual });
      return actual;
    },
    getPanelOnTop: () => wm.getPanelOnTop(),
    setSelectionMenu: applySelectionMenu,
    getSelectionMenu: () => state.selectionMenu !== false,
    getRadialActions: () => state.radialActions,
    setRadialAction: applyRadialAction,
    radialMenu: radialMenuTemplate,
    setSelectBallSize: applySelectBallSize,
    getSelectBallSize: () => (selectionRef ? selectionRef.getBallSize() : state.selectionBallSize),
    setSelectBallStyle: applySelectBallStyle,
    getSelectBallStyle: () =>
      selectionRef ? selectionRef.getBallStyle() : state.selectionBallStyle,
    setMinimalMode: applyMinimalMode,
    getMinimalMode: () => wm.isMinimalMode(),
    setCornerReveal: applyCornerReveal,
    getCornerReveal: () => state.cornerReveal !== false,
    setRevealCorner: applyRevealCorner,
    getRevealCorner: () => wm.getRevealCorner(),
    /* 多 AI 站点：托盘里切「当前用哪家」与「谁是主力」 */
    getSites: () => SITES,
    setActiveSite: applyActiveSite,
    getActiveSite: () => (wm ? wm.getSiteId() : state.activeSite),
    setPrimarySite: applyPrimarySite,
    getPrimarySite: () => state.primarySite,
    /* 屏幕上下翻转 */
    toggleScreenFlip,
    restoreScreen,
    isScreenFlipped: () => Boolean(screenFlip && screenFlip.isFlipped()),
    quit: quitApp,
  });

  shortcutOk = globalShortcut.register(ACCELERATOR, () => {
    if (wb) wb.toggle();
    else if (wm) wm.togglePanel();
  });

  /**
   * 翻屏幕的快捷键成对存在：↓ 翻过去、↑ 转回来。
   * 注册失败不算故障 —— 显卡驱动经常占着 Ctrl+Alt+方向键，托盘菜单里同样能点。
   */
  try {
    globalShortcut.register('CommandOrControl+Alt+Down', () => {
      toggleScreenFlip();
    });
    globalShortcut.register('CommandOrControl+Alt+Up', () => {
      restoreScreen();
    });
  } catch (_) {
    /* 被占用就只留菜单入口 */
  }

  if (IS_SELFTEST) {
    let code = 1;
    try {
      code = await runSelfTest({
        app,
        wm,
        trayRef,
        shortcutOk,
        bootAt,
        statePath,
        accelerator: ACCELERATOR,
        clipWatcher,
        selectionRef,
        authKeeper,
        screenFlip,
        getLastPasteResult: () => (lastPasteResult ? { ...lastPasteResult } : null),
        state,
      });
    } catch (err) {
      // 自测自身崩了也要留下证据并退出，否则表现为「窗口开着、永远不结束」
      console.error('[selftest] 未捕获异常:', err);
      try {
        const fs = require('fs');
        fs.appendFileSync(
          path.join(app.getPath('userData'), 'selftest-progress.log'),
          `CRASH ${err && err.stack ? err.stack : err}\n`,
          'utf8'
        );
      } catch (_) {}
      code = 1;
    }
    quitApp(code);
    return;
  }

  if (IS_DEMO) {
    // 仅供截图验收：启动后自动展开面板并保持
    setTimeout(() => {
      if (wm) wm.showPanel();
    }, 800);
  }

  if (IS_MAIN_DEMO) {
    // 仅供截图验收：启动后直接打开主窗口
    setTimeout(() => {
      if (wm) wm.showMain();
    }, 800);
  }

  if (WORKBENCH_DEMO) {
    // 仅供截图验收：先开对话面板（入口会跟着出来），再开工作台
    setTimeout(() => {
      if (wm) wm.showPanel();
      setTimeout(async () => {
        if (!wb) return;
        const panelWin = wm.getPanelWindow();
        const sideWin = wb.getSidebar();
        console.log('[workbench-demo] panel=', panelWin && panelWin.getBounds());
        console.log('[workbench-demo] sidebar=', sideWin && sideWin.getBounds(), 'visible=', sideWin && sideWin.isVisible());

        // 走真实的点击链路：渲染层 → preload → IPC → 主进程开窗
        if (sideWin) {
          try {
            await sideWin.webContents.executeJavaScript('document.getElementById("dock").click();');
          } catch (err) {
            console.log('[workbench-demo] click failed', err && err.message);
          }
        }

        await new Promise((resolve) => setTimeout(resolve, 900));
        const workbenchWin = wb.getWindow();
        console.log('[workbench-demo] opened-by-click=', Boolean(workbenchWin && workbenchWin.isVisible()));
        console.log('[workbench-demo] workbench-bounds=', workbenchWin && workbenchWin.getBounds());

        if (workbenchWin && workbenchWin.isVisible()) {
          try {
            // 等一帧真正画完再截，否则拿到的是空 buffer
            await new Promise((resolve) => setTimeout(resolve, 600));
            const shot = await workbenchWin.webContents.capturePage();
            const png = shot.toPNG();
            require('fs').writeFileSync(
              path.join(app.getPath('userData'), 'workbench-shot.png'),
              png
            );
            console.log('[workbench-demo] shot bytes=', png.length, 'size=', shot.getSize());
          } catch (err) {
            console.log('[workbench-demo] capture failed', err && err.message);
          }

          // 三块新功能各截一张：质量数据 / 项目详情 / 知识库
          const shotDir = app.getPath('userData');
          const fsMod = require('fs');
          const sample = process.env.SAINT_MES_SAMPLE || '';
          const grab = async (name) => {
            const img = await workbenchWin.webContents.capturePage();
            const data = img.toPNG();
            fsMod.writeFileSync(path.join(shotDir, name), data);
            console.log('[workbench-demo] shot', name, data.length);
          };

          try {
            if (sample && fsMod.existsSync(sample)) {
              const imported = await workbenchWin.webContents.executeJavaScript(
                `window.saintWorkbench.mesFile(${JSON.stringify(sample)}).then((r) => {
                   if (r && r.ok) { renderMesReport(r); switchView('data'); }
                   return r && r.ok ? r.stats.total : (r && r.error) || 'no-result';
                 })`
              );
              console.log('[workbench-demo] mes-import=', imported);
            }
            await new Promise((resolve) => setTimeout(resolve, 700));
            await grab('shot-data.png');

            await workbenchWin.webContents.executeJavaScript(`switchView('project-detail')`);
            await new Promise((resolve) => setTimeout(resolve, 1400));
            await grab('shot-detail.png');

            await workbenchWin.webContents.executeJavaScript(
              `switchView('kb'); document.getElementById('kb-input').value = '工作台'; searchKb('工作台');`
            );
            await new Promise((resolve) => setTimeout(resolve, 1600));
            await grab('shot-kb.png');

            /* 提醒板块：走真实 HTTP 端口投递，验证「接收端 → 落库 → 规则 → 页面」整条链路 */
            const today = new Date();
            const day = (offset) => {
              const d = new Date(today.getTime() + offset * 86400000);
              return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
            };
            const post = (body) =>
              new Promise((resolve) => {
                const payload = JSON.stringify(body);
                const req = require('http').request(
                  {
                    host: '127.0.0.1',
                    port: Number(process.env.SAINT_REMINDER_PORT) || 17321,
                    path: '/reminder',
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                      'Content-Length': Buffer.byteLength(payload),
                    },
                  },
                  (res) => {
                    let text = '';
                    res.on('data', (chunk) => (text += chunk));
                    res.on('end', () => resolve(text));
                  }
                );
                req.on('error', (err) => resolve(`ERR ${err.message}`));
                req.write(payload);
                req.end();
              });

            const qrapPush = await post({
              source: 'QRAP',
              items: [
                {
                  id: 'Q-1001',
                  title: 'A柱护板划伤未结案',
                  detail: '客户投诉批次 B2601，已挂起 9 天，涉及 32 件',
                  severity: '高',
                  owner: '张三',
                  due: day(-3),
                  createdAt: day(-9),
                  status: '处理中',
                },
                {
                  id: 'Q-1002',
                  title: '门板总成尺寸超差',
                  detail: '二号线连续 3 件超差，已隔离待判定',
                  owner: '李四',
                  due: day(5),
                  createdAt: day(-1),
                  status: 'open',
                },
                {
                  id: 'Q-1003',
                  title: 'B柱护板卡扣松脱',
                  detail: '终检发现 2 件，需评估批次范围',
                  owner: '王五',
                  due: day(2),
                  createdAt: day(-6),
                  status: '处理中',
                },
              ],
            });
            console.log('[workbench-demo] reminder-push-qrap=', qrapPush);

            const plmPush = await post({
              source: 'PLM',
              items: [
                {
                  id: 'ECN-2026-88',
                  title: '变更单 ECN-2026-88 待我审批',
                  detail: 'B柱护板材料由 PP-T20 改为 PP-T30，等待质量确认',
                  due: day(1),
                  status: '待审批',
                  url: 'https://example.com/ecn/88',
                },
              ],
            });
            console.log('[workbench-demo] reminder-push-plm=', plmPush);

            await new Promise((resolve) => setTimeout(resolve, 1200));
            await workbenchWin.webContents.executeJavaScript(`switchView('reminder')`);
            await new Promise((resolve) => setTimeout(resolve, 900));
            await grab('shot-reminder.png');

            const remCounts = await workbenchWin.webContents.executeJavaScript(
              `JSON.stringify(document.querySelectorAll('#rem-list .rem-item').length)`
            );
            console.log('[workbench-demo] reminder-rows=', remCounts);
          } catch (err) {
            console.log('[workbench-demo] extra shots failed', err && err.message);
          }
        }

        // 面板收起后侧栏必须跟着消失，否则会有一块胶囊孤零零留在桌面上
        if (wm) wm.hidePanel();
        await new Promise((resolve) => setTimeout(resolve, 500));
        console.log('[workbench-demo] sidebar-after-panel-hide=', sideWin && sideWin.isVisible());
      }, 900);
    }, 900);
  }

  if (EDGE_DEMO) {
    // 仅供截图验收：把球推到指定边缘并收进屏幕外
    setTimeout(() => {
      if (!wm) return;
      const wa = screen.getPrimaryDisplay().workArea;
      const s = wm.getBallSize();
      const midY = wa.y + Math.round(wa.height * 0.35);
      const midX = wa.x + Math.round(wa.width * 0.42);
      if (EDGE_DEMO === 'right') wm.setBallPosition({ x: wa.x + wa.width - s, y: midY });
      if (EDGE_DEMO === 'left') wm.setBallPosition({ x: wa.x, y: midY });
      if (EDGE_DEMO === 'top') wm.setBallPosition({ x: midX, y: wa.y });
      wm.hideToEdge(EDGE_DEMO);
    }, 900);
  }
}

/* ---------------- 生命周期 ---------------- */

if (!app.requestSingleInstanceLock()) {
  // 已有实例在跑：本次启动直接退出，由已有实例负责唤出（AC-22）
  app.quit();
} else {
  app.on('second-instance', () => {
    if (wb) {
      wb.show();
      return;
    }
    if (wm) wm.showPanel();
  });

  app.whenReady().then(boot);

  // 托盘常驻：所有窗口关闭也不退出进程（FR-4.3）
  app.on('window-all-closed', () => {
    if (IS_SELFTEST) app.quit();
  });

  app.on('will-quit', () => {
    globalShortcut.unregisterAll();
    // 系统关机 / 任务管理器结束走的是 quit 而不是我们的退出菜单，
    // 这里再触发一次刷盘：来不及 await，但 flush 本身就是「立刻写」，发了就有效果
    if (wm) {
      try {
        wm.flushSession();
      } catch (_) {}
    }
    if (authKeeper) authKeeper.stop();
  });
}
