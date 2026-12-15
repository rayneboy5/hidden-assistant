'use strict';

/**
 * 全局鼠标手势（T24 / T25 / T26）
 *
 * 这里同时管两件事，因为它们共用同一个 uiohook 实例
 * （uiohook-napi 是进程级单例，启动两次会互相打架）：
 *
 *   1. 划词圆球：选中文字 → 选区左下角弹一颗小球，轻点=DS 查询，拖出环形菜单=四方向动作。
 *   2. 左下角拖出对话：鼠标从工作区左下角往外拉，把对话面板顺着拖拽方向拉出来。
 *
 * 为什么用「鼠标钩子 + 临时 Ctrl+C」而不是 UI Automation：
 *   UIA 依赖目标程序暴露 TextPattern，WPS / PDF / 部分浏览器都没有；
 *   Ctrl+C 是任何文本选区都支持的事实标准。取完立刻把剪贴板原样写回。
 *
 * 为什么点击/拖拽也走全局钩子，而不是球窗口自己的 DOM 事件：
 *   球窗口 focusable:false（否则抢焦点会让目标程序选区消失），
 *   而且窗口本身设为整窗鼠标穿透（setIgnoreMouseEvents），只负责「画」，不接事件。
 *   全局钩子能持续跟踪按下与松开；拖拽途中的位置则由主进程轮询光标读取
 *   （uiohook 的 mousemove 在本机按住左键时不投递）。
 *
 * 为什么 keyTap 要放在 setTimeout 里：
 *   uIOhook 回调跑在钩子线程上，在回调里同步 keyTap 会自我等待。
 */

const path = require('path');
const fs = require('fs');
const { app, clipboard, screen, BrowserWindow } = require('electron');
const {
  selectionGesture,
  cleanSelectedText,
  sameSelection,
  normalizeRadialActions,
  directionFromDelta,
  actionForDirection,
  ballWindowRect,
  ballWindowSize,
  normalizeBallSize,
  normalizeBallStyle,
  normalizeCorner,
  radialSizeFor,
  cornerInward,
  inCornerZone,
  cornerProgress,
  ACTION_SHORT_LABELS,
  BALL_SIZE_DEFAULT,
  BALL_STYLE_DEFAULT,
  CORNER_DEFAULT,
} = require('./selection-geometry');
const { stripHtml } = require('./html-text');

const DRAG_THRESHOLD = 9;
const TAP_MAX_MS = 700;
const DRAG_MIN = 10;
const CAPTURE_DELAY = 90;
const KEY_SETTLE = 130;
const MIN_TEXT = 1;
const MAX_TEXT = 20000;

/** 球拖拽轮询 30ms 足够；角落拉出要跟手，用 60fps */
const BALL_POLL_MS = 30;
const CORNER_POLL_MS = 16;
/** 松手时进度超过它就留在打开状态 */
const CORNER_OPEN_AT = 0.34;
/**
 * 从角落按下后至少挪这么远才真的开始拉。
 *
 * 热区现在覆盖任务栏左下角（也就是「开始」按钮那一带），
 * 不加这道门槛的话，点开始菜单会顺手把面板拽出来；
 * 挪过 6px 才算「拖」，单击就完全不打扰系统。
 */
const CORNER_START_PX = 10;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 打包版没有 stdout；排障时用 DEEPSEEK_SELECT_DEBUG=1 落一份钩子日志 */
function debugLog(logger, ...args) {
  logger(...args);
  if (process.env.DEEPSEEK_SELECT_DEBUG !== '1') return;
  try {
    const file = path.join(app.getPath('userData'), 'selection-hook.log');
    fs.appendFileSync(file, `${new Date().toISOString()} ${args.join(' ')}\n`, 'utf8');
  } catch (_) {}
}

function clamp(value, min, max) {
  return Math.min(Math.max(value, min), max);
}

/**
 * 统一使用 Electron DIP 坐标。
 * uiohook-napi 在 Windows 高分屏（125%/150%/175%）下上报的是物理像素（如 2559），
 * 而 Electron display.bounds / workArea / win.getBounds() 全是 DIP（如 1707），
 * 直接拿 e.x/e.y 判定右上角/右下角热区会永远落界外。
 */
function cursorPoint(e) {
  try {
    const p = screen.getCursorScreenPoint();
    if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) return p;
  } catch (_) {}
  if (e && Number.isFinite(e.x) && Number.isFinite(e.y)) {
    try {
      if (typeof screen.screenToDipPoint === 'function') {
        return screen.screenToDipPoint({ x: Math.round(e.x), y: Math.round(e.y) });
      }
    } catch (_) {}
    return { x: e.x, y: e.y };
  }
  return { x: 0, y: 0 };
}

function createSelectionWatcher(options) {
  const opts = options || {};
  const onChat = opts.onChat || (() => {});
  const onTranslate = opts.onTranslate || (() => {});
  const isOurWindow = opts.isOurWindow || (() => false);
  const isEnabled = opts.isEnabled || (() => true);
  const isCornerEnabled = opts.isCornerEnabled || (() => false);
  const onCornerStart = opts.onCornerStart || (() => false);
  const onCornerMove = opts.onCornerMove || (() => {});
  const onCornerEnd = opts.onCornerEnd || (() => {});
  const onKeyDown = typeof opts.onKeyDown === 'function' ? opts.onKeyDown : null;
  const logger = opts.logger || (() => {});

  let hook = null;
  let UiohookKey = null;
  let started = false;
  let ballWindow = null;
  let selectionDown = null;
  let ballDrag = null;
  let dragPollTimer = null;
  let cornerDrag = null;
  let cornerPollTimer = null;
  let radial = null;
  let radialHighlight = null;
  let ballCenter = null;
  let ballDiameter = normalizeBallSize(opts.ballSize || BALL_SIZE_DEFAULT);
  let ballStyle = normalizeBallStyle(opts.ballStyle || BALL_STYLE_DEFAULT);
  let last = null;
  let captureBusy = false;
  let destroyed = false;
  let lastAction = null;

  /* ---------------- 球窗口 ---------------- */

  function currentActions() {
    const custom = opts.getRadialActions && opts.getRadialActions();
    return normalizeRadialActions(custom);
  }

  function workArea() {
    if (opts.getWorkArea && opts.getWorkArea()) return opts.getWorkArea();
    return screen.getPrimaryDisplay().workArea;
  }

  /** 当前手势用哪个角（用户可在托盘里换） */
  function revealCorner() {
    return normalizeCorner(opts.getCorner ? opts.getCorner() : CORNER_DEFAULT);
  }

  /**
   * 热区按**含任务栏的屏幕边界**算，所以「任务栏左下角」也能触发；
   * 显式传 getCornerBounds 时以它为准（多显示器下可以传光标所在屏）。
   */
  function cornerBounds() {
    if (opts.getCornerBounds) {
      const b = opts.getCornerBounds();
      if (b) return b;
    }
    return screen.getPrimaryDisplay().bounds;
  }

  function windowSize() {
    return ballWindowSize(ballDiameter);
  }

  function postState() {
    if (!ballWindow || ballWindow.isDestroyed()) return;
    const center = radial
      ? radial.centerInWindow
      : { x: windowSize() / 2, y: windowSize() / 2 };
    try {
      ballWindow.webContents.send('selectball:state', {
        radial: Boolean(radial),
        highlight: radialHighlight,
        center,
        ballSize: ballDiameter,
        radialSize: radialSizeFor(ballDiameter),
        style: ballStyle,
        actions: currentActions(),
        labels: ACTION_SHORT_LABELS,
      });
    } catch (_) {}
  }

  function ensureBallWindow() {
    if (ballWindow && !ballWindow.isDestroyed()) return ballWindow;

    const size = windowSize();
    ballWindow = new BrowserWindow({
      width: size,
      height: size,
      show: false,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      focusable: false, // 抢焦点会让目标程序的选区立刻消失
      skipTaskbar: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      hasShadow: false,
      backgroundColor: '#00000000',
      title: '隐藏式个人助手 选区球',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'selectball.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    ballWindow.setAlwaysOnTop(true, 'floating');
    /**
     * 整窗鼠标穿透：球只有 12px，真实可点区域比窗口小得多，
     * 若让窗口吃鼠标，球周围那圈透明留白会挡住下面程序的点击。
     * 交互全部由全局钩子按「球心 + 半径」判定，窗口退化成纯画布。
     */
    try {
      ballWindow.setIgnoreMouseEvents(true);
    } catch (_) {}
    ballWindow.loadFile(path.join(__dirname, '..', 'renderer', 'selectball', 'index.html'));
    ballWindow.webContents.on('did-finish-load', postState);
    ballWindow.on('closed', () => {
      ballWindow = null;
    });

    return ballWindow;
  }

  function ballVisible() {
    return Boolean(ballWindow && !ballWindow.isDestroyed() && ballWindow.isVisible());
  }

  /** 命中判定按球体本身算（+4px 容错），不按窗口 —— 窗口比球大一圈留白 */
  function ballContains(x, y) {
    if (!ballVisible() || !ballCenter) return false;
    const r = windowSize() / 2;
    return Math.hypot(x - ballCenter.x, y - ballCenter.y) <= r + 4;
  }

  function stopDragPoll() {
    if (!dragPollTimer) return;
    clearInterval(dragPollTimer);
    dragPollTimer = null;
  }

  function stopCornerPoll() {
    if (!cornerPollTimer) return;
    clearInterval(cornerPollTimer);
    cornerPollTimer = null;
  }

  /**
   * uiohook 的 mousemove 在部分环境不投递（实测按住左键拖动时收不到），
   * 所以改成主进程主动轮询绝对光标坐标 —— 和 v0.5 拖尺寸踩过的坑同源：
   * 事件里的坐标会漂移，screen.getCursorScreenPoint() 才是真的。
   */
  function startDragPoll() {
    stopDragPoll();
    dragPollTimer = setInterval(() => {
      if (destroyed || !ballDrag || !ballCenter) {
        stopDragPoll();
        return;
      }
      const point = screen.getCursorScreenPoint();

      if (!radial && Math.hypot(point.x - ballDrag.sx, point.y - ballDrag.sy) >= DRAG_THRESHOLD) {
        enterRadial();
      }
      if (!radial) return;

      const dir = directionFromDelta(
        point.x - ballCenter.x,
        point.y - ballCenter.y,
        DRAG_THRESHOLD + 1
      );
      if (dir === radialHighlight) return;
      radialHighlight = dir;
      postState();
    }, BALL_POLL_MS);
  }

  function hide() {
    stopDragPoll();
    // 环形展开过的话先把窗口收回小球尺寸，否则下次 showAt 会被大窗口带偏
    if (radial && ballCenter && ballWindow && !ballWindow.isDestroyed()) {
      const size = windowSize();
      try {
        ballWindow.setBounds({
          x: Math.round(ballCenter.x - size / 2),
          y: Math.round(ballCenter.y - size / 2),
          width: size,
          height: size,
        });
      } catch (_) {}
    }
    radial = null;
    radialHighlight = null;
    ballDrag = null;
    postState();
    if (ballVisible()) ballWindow.hide();
  }

  function showAt(text, anchorX, anchorY) {
    const clean = cleanSelectedText(text, MAX_TEXT);
    if (clean.length < MIN_TEXT) return false;

    const win = ensureBallWindow();
    const size = windowSize();
    const rect = ballWindowRect(anchorX, anchorY, workArea(), ballDiameter);
    win.setBounds(rect);
    win.showInactive(); // 不要抢走目标程序的焦点，选区要留着
    ballCenter = { x: rect.x + size / 2, y: rect.y + size / 2 };
    radial = null;
    radialHighlight = null;
    ballDrag = null;
    last = { text: clean, x: anchorX, y: anchorY, at: Date.now() };
    postState();
    debugLog(logger, 'ball shown', clean.length, 'chars @', rect.x, rect.y, 'd=' + ballDiameter);
    return true;
  }

  /** 拖拽一开始就把窗口放大成环形热区；球心在屏幕上的位置保持不变 */
  function enterRadial() {
    if (!ballWindow || ballWindow.isDestroyed() || !ballCenter) return;
    const wa = workArea();
    const size = radialSizeFor(ballDiameter);
    const half = size / 2;
    const maxX = Math.max(wa.x + 4, wa.x + wa.width - size - 4);
    const maxY = Math.max(wa.y + 4, wa.y + wa.height - size - 4);
    const x = Math.round(clamp(ballCenter.x - half, wa.x + 4, maxX));
    const y = Math.round(clamp(ballCenter.y - half, wa.y + 4, maxY));
    radial = {
      rect: { x, y, width: size, height: size },
      centerInWindow: { x: ballCenter.x - x, y: ballCenter.y - y },
    };
    try {
      ballWindow.setBounds(radial.rect);
    } catch (_) {}
    postState();
    debugLog(logger, 'radial open', x, y, 'size=' + size);
  }

  /* ---------------- 角落拖出对话 ---------------- */

  function startCornerPoll() {
    stopCornerPoll();
    cornerPollTimer = setInterval(() => {
      if (destroyed || !cornerDrag) {
        stopCornerPoll();
        return;
      }
      const point = screen.getCursorScreenPoint();
      const corner = cornerDrag.corner;

      // 刚按下：先等一小段位移，避免「点一下关闭/开始按钮」也被算成拖拽
      if (cornerDrag.armed) {
        const dx = point.x - cornerDrag.sx;
        const dy = point.y - cornerDrag.sy;
        const moved = Math.hypot(dx, dy);
        if (moved < CORNER_START_PX) return;
        const inward = cornerInward(corner);
        const ix = inward.x * dx;
        const iy = inward.y * dy;
        if (ix < -8 || iy < -8) {
          stopCornerPoll();
          cornerDrag = null;
          return;
        }
        const px = Math.max(0, ix);
        const py = Math.max(0, iy);
        const major = Math.max(px, py);
        const minor = Math.min(px, py);
        if (major >= 36 && minor < major * 0.15) {
          stopCornerPoll();
          cornerDrag = null;
          return;
        }
        // 刚起步若几乎纯水平/纯垂直先观望，避免拖标签页/滚动条时闪一下圆点，
        // 也不至于把「起手略偏再拐向中心」的真实手势误杀。
        if (minor < 4 && major < 28) return;
        if (cornerProgress(dx, dy, corner) <= 0) return;

        cornerDrag.armed = false;
        const accepted = onCornerStart();
        if (accepted === false) {
          stopCornerPoll();
          cornerDrag = null;
          return;
        }
        cornerDrag.started = true;
      }

      const progress = cornerProgress(
        point.x - cornerDrag.sx,
        point.y - cornerDrag.sy,
        corner
      );
      if (Math.abs(progress - cornerDrag.progress) < 0.004) return;
      cornerDrag.progress = progress;
      if (process.env.DEEPSEEK_SELECT_DEBUG === '1') {
        debugLog(logger, 'corner move', progress.toFixed(2), point.x, point.y);
      }
      onCornerMove(progress);
    }, CORNER_POLL_MS);
  }

  /* ---------------- 剪贴板：取字 → 还原 ---------------- */

  function backupClipboard() {
    const backup = { text: '', html: '', image: null, buffers: [], formats: [] };
    try {
      backup.formats = clipboard.availableFormats() || [];
      backup.text = clipboard.readText() || '';
      backup.html = clipboard.readHTML() || '';
      const img = clipboard.readImage();
      backup.image = img && !img.isEmpty() ? img : null;
      for (const fmt of backup.formats) {
        if (fmt === 'text/plain' || fmt === 'text/html' || fmt === 'image/png') continue;
        try {
          const buf = clipboard.readBuffer(fmt);
          if (buf && buf.length) backup.buffers.push([fmt, buf]);
        } catch (_) {
          /* 延迟渲染的格式读不到就算了 */
        }
      }
    } catch (_) {}
    return backup;
  }

  function restoreClipboard(backup) {
    if (!backup) return;
    try {
      clipboard.clear();
      const data = {};
      if (backup.text) data.text = backup.text;
      if (backup.html) data.html = backup.html;
      if (backup.image) data.image = backup.image;
      if (Object.keys(data).length) clipboard.write(data);
      for (const [fmt, buf] of backup.buffers) {
        if (fmt === 'text/plain' || fmt === 'text/html' || fmt === 'image/png') continue;
        try {
          clipboard.writeBuffer(fmt, buf);
        } catch (_) {}
      }
    } catch (_) {}
  }

  async function captureSelection(anchorX, anchorY) {
    if (captureBusy || destroyed) return;
    captureBusy = true;
    const backup = backupClipboard();
    let text = '';

    try {
      if (!UiohookKey || !hook) throw new Error('uiohook 不可用');
      hook.keyTap(UiohookKey.C, [UiohookKey.Ctrl]);
      await sleep(KEY_SETTLE);
      text = clipboard.readText() || '';
      if (!text.trim()) {
        const html = clipboard.readHTML() || '';
        if (html) text = stripHtml(html);
      }
    } catch (err) {
      debugLog(logger, 'capture failed', String(err && err.message));
    } finally {
      restoreClipboard(backup);
      captureBusy = false;
    }

    const clean = cleanSelectedText(text, MAX_TEXT);
    if (clean.length < MIN_TEXT) return;

    const now = Date.now();
    if (sameSelection(last, { text: clean, x: anchorX, y: anchorY, at: now })) return;
    last = { text: clean, x: anchorX, y: anchorY, at: now };

    setImmediate(() => {
      if (!destroyed && isEnabled()) showAt(clean, anchorX, anchorY);
    });
  }

  /* ---------------- 动作分发 ---------------- */

  function performAction(action, text, direction) {
    lastAction = {
      type: action,
      direction: direction || null,
      text: text || '',
      at: Date.now(),
    };
    debugLog(logger, 'action', action, direction || '-', (text || '').length);
    hide();

    switch (action) {
      case 'chat':
        if (text) onChat(text);
        break;
      case 'translate':
        if (text) onTranslate(text);
        break;
      case 'copy':
        // 取字时已经把剪贴板还回去了；这里把选区文字写回去，用户可直接粘贴
        if (text) {
          try {
            clipboard.writeText(text);
          } catch (_) {}
        }
        break;
      case 'paste':
      case 'delete':
        // 这两个动作作用于「原程序里仍保持选中的文字」，必须把按键注入回去。
        // focusable:false 保证焦点还在原程序；延迟一拍避开钩子线程自我等待。
        if (!hook || !UiohookKey) break;
        setTimeout(() => {
          try {
            if (action === 'paste') hook.keyTap(UiohookKey.V, [UiohookKey.Ctrl]);
            else hook.keyTap(UiohookKey.Backspace);
          } catch (err) {
            debugLog(logger, 'keyTap failed', String(err && err.message));
          }
        }, 80);
        break;
      default:
        break;
    }
    return lastAction;
  }

  /* ---------------- 全局钩子 ---------------- */

  function onMouseDown(e) {
    if (destroyed || !started) return;
    if (e.button !== 1) return;
    const pt = cursorPoint(e);

    // 角落：先把面板拉出来。这一下不参与划词，也不参与收球。
    // 注意这里只是「待定」——真正确认要等光标挪够 CORNER_START_PX（见 startCornerPoll）
    if (isCornerEnabled() && !isOurWindow(pt) && inCornerZone(pt, cornerBounds(), revealCorner())) {
      hide();
      selectionDown = null;
      cornerDrag = {
        sx: pt.x,
        sy: pt.y,
        at: Date.now(),
        progress: 0,
        corner: revealCorner(),
        armed: true,
        started: false,
      };
      startCornerPoll();
      debugLog(logger, 'corner down', pt.x, pt.y, cornerDrag.corner);
      return;
    }

    // 按在球上：这是我们的手势，不要当成新一轮选区，也不要收起球
    if (ballContains(pt.x, pt.y)) {
      ballDrag = { sx: pt.x, sy: pt.y, at: Date.now() };
      startDragPoll();
      debugLog(logger, 'ball down', pt.x, pt.y);
      return;
    }

    hide();
    if (e.ctrlKey || e.altKey || e.metaKey) {
      selectionDown = null;
      return;
    }
    selectionDown = { x: pt.x, y: pt.y, clicks: e.clicks || 1, at: Date.now() };
  }

  function onMouseUp(e) {
    if (destroyed || !started) return;
    if (e.button !== 1) return;
    const pt = cursorPoint(e);

    if (cornerDrag) {
      stopCornerPoll();
      const start = cornerDrag;
      cornerDrag = null;
      // 只是点了一下、还没真的拖起来：不碰面板，也不报给上层
      if (!start.started) {
        debugLog(logger, 'corner tap ignored');
        return;
      }
      const progress = cornerProgress(
        pt.x - start.sx,
        pt.y - start.sy,
        start.corner
      );
      debugLog(logger, 'corner up', progress.toFixed(2), progress >= CORNER_OPEN_AT ? 'open' : 'cancel');
      onCornerEnd(progress >= CORNER_OPEN_AT, progress);
      return;
    }

    if (ballDrag) {
      stopDragPoll();
      const drag = ballDrag;
      ballDrag = null;
      // 用主进程读到的绝对光标，不用 uiohook 上报的（事件坐标在窗口缩放时会漂）
      const text = last && last.text;
      const distance = Math.hypot(pt.x - drag.sx, pt.y - drag.sy);
      const elapsed = Date.now() - drag.at;

      if (radial && ballCenter) {
        const dir =
          directionFromDelta(pt.x - ballCenter.x, pt.y - ballCenter.y, DRAG_THRESHOLD + 1) ||
          radialHighlight;
        performAction(actionForDirection(currentActions(), dir), text, dir);
      } else if (distance <= DRAG_THRESHOLD && elapsed <= TAP_MAX_MS) {
        // 轻点 = DS 查询
        performAction('chat', text, null);
      } else {
        hide();
      }
      return;
    }

    if (!selectionDown) return;
    const start = selectionDown;
    selectionDown = null;
    if (!isEnabled()) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    if (Date.now() - start.at > 3000) return;
    if (ballContains(pt.x, pt.y)) return;
    if (isOurWindow(pt)) return;
    if (!selectionGesture(start, pt, e.clicks || 1, DRAG_MIN)) return;

    const anchorX = Math.min(start.x, pt.x);
    const anchorY = Math.max(start.y, pt.y);
    debugLog(logger, 'gesture', anchorX, anchorY, 'clicks=' + (e.clicks || 1));
    setTimeout(() => {
      if (started && !destroyed && isEnabled()) captureSelection(anchorX, anchorY);
    }, CAPTURE_DELAY);
  }

  function onWheel() {
    if (ballVisible()) hide();
  }

  function handleKeyDown(e) {
    if (destroyed || !started || !onKeyDown) return;
    try {
      onKeyDown(e, UiohookKey);
    } catch (_) {}
  }

  /* ---------------- 对外 API ---------------- */

  function start() {
    if (started || destroyed) return false;
    try {
      const mod = require('uiohook-napi');
      hook = mod.uIOhook;
      UiohookKey = mod.UiohookKey;
      hook.on('mousedown', onMouseDown);
      hook.on('mouseup', onMouseUp);
      hook.on('wheel', onWheel);
      if (onKeyDown) hook.on('keydown', handleKeyDown);
      hook.start();
      started = true;
      debugLog(logger, 'global hook started');
      return true;
    } catch (err) {
      debugLog(logger, 'global hook unavailable:', String(err && err.message));
      hook = null;
      UiohookKey = null;
      return false;
    }
  }

  function stop() {
    if (!started || !hook) return;
    try {
      hook.removeListener('mousedown', onMouseDown);
      hook.removeListener('mouseup', onMouseUp);
      hook.removeListener('wheel', onWheel);
      hook.removeListener('keydown', handleKeyDown);
      hook.stop();
    } catch (_) {}
    started = false;
    stopCornerPoll();
    cornerDrag = null;
    hide();
  }

  function setEnabled(on) {
    if (!on) hide();
  }

  /** 改圆球直径：窗口与环形一起跟着变，球心不动 */
  function setBallSize(size) {
    const next = normalizeBallSize(size);
    if (next === ballDiameter) return ballDiameter;

    const center = ballCenter;
    ballDiameter = next;

    if (ballWindow && !ballWindow.isDestroyed() && ballVisible() && center) {
      if (radial) {
        // 环形开着的时候换尺寸：直接按新尺寸重排
        radial = null;
        radialHighlight = null;
        enterRadial();
      } else {
        const win = windowSize();
        const rect = {
          x: Math.round(center.x - win / 2),
          y: Math.round(center.y - win / 2),
          width: win,
          height: win,
        };
        try {
          ballWindow.setBounds(rect);
        } catch (_) {}
        ballCenter = { x: rect.x + win / 2, y: rect.y + win / 2 };
        postState();
      }
    }
    return ballDiameter;
  }

  /** 换外观：只改画法，窗口尺寸与命中判定都不受影响 */
  function setBallStyle(style) {
    const next = normalizeBallStyle(style);
    if (next === ballStyle) return ballStyle;
    ballStyle = next;
    postState();
    return ballStyle;
  }

  function destroy() {
    destroyed = true;
    stop();
    if (ballWindow && !ballWindow.isDestroyed()) ballWindow.destroy();
    ballWindow = null;
    last = null;
    lastAction = null;
    ballCenter = null;
  }

  return {
    start,
    stop,
    hide,
    destroy,
    setEnabled,
    setBallSize,
    setBallStyle,
    showAt,
    performAction,
    isRunning: () => started,
    getLastText: () => (last ? last.text : ''),
    getLastAction: () => (lastAction ? { ...lastAction } : null),
    getActions: currentActions,
    getBallSize: () => ballDiameter,
    getBallStyle: () => ballStyle,
    getCorner: revealCorner,
    getWindowSize: windowSize,
    getBallWindow: () => (ballWindow && !ballWindow.isDestroyed() ? ballWindow : null),
    // 下面几个别名让旧的自测继续可用
    getMenuWindow: () => (ballWindow && !ballWindow.isDestroyed() ? ballWindow : null),
    isMenuVisible: ballVisible,
    getMenuBounds: () => {
      if (!ballWindow || ballWindow.isDestroyed()) return null;
      return ballWindow.getBounds();
    },
    getRadialState: () => (radial ? { ...radial, highlight: radialHighlight } : null),
    getBallCenter: () => (ballCenter ? { ...ballCenter } : null),
    /** 测试用：不依赖真实鼠标，直接验证点击 / 某方向拖拽的动作分发 */
    simulateTap: () => performAction('chat', last && last.text, null),
    simulateDrag: (dir) =>
      performAction(actionForDirection(currentActions(), dir), last && last.text, dir),
    debugShowRadial: () => {
      if (!ballWindow || ballWindow.isDestroyed() || !ballCenter) return false;
      enterRadial();
      return true;
    },
  };
}

module.exports = {
  createSelectionWatcher,
  BALL_SIZE: BALL_SIZE_DEFAULT,
  DRAG_THRESHOLD,
  CORNER_OPEN_AT,
  ballWindowSize,
  radialSizeFor,
};
