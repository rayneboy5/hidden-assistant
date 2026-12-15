'use strict';

/**
 * 窗口管理（T5 / T6 / T7 / T12 / T13 / T15）
 *
 * 边界（design.md §1）：
 *   负责窗口创建、定位、吸附、贴边隐藏、显隐切换、视图移交。
 *   不读不写磁盘 —— 位置/尺寸变化通过回调交给上层持久化。
 *
 * 三个宿主窗口共用一个 DeepSeek 视图（WebContentsView 可以在窗口间移交），
 * 这样登录态、页面滚动位置、正在写的草稿都不会因为切换形态而丢。
 */

const path = require('path');
const { BrowserWindow, WebContentsView, screen, shell, net, session } = require('electron');

const geo = require('./geometry');
const edgeGeom = require('./edge');
const { roundedRectRects } = require('./shape');
const { buildInjectionExpression } = require('./injector');
const {
  smoothStep,
  easeOutCubic,
  normalizeCorner,
  cornerProgress,
  revealTargetRect,
  revealOrigin,
  revealRadius,
  CORNER_DEFAULT,
} = require('./selection-geometry');
const { PANEL_DEFAULT, PANEL_MIN, PANEL_SAFE } = require('./state');
const { SITES, DEFAULT_SITE, getSite, normalizeSite, isHostAllowed } = require('./sites');

const ROOT = path.join(__dirname, '..', '..');

const BALL_SIZE = 72;
/** 球窗口比视觉球体大出的柔光留白，CSS 里对应 calc(100% - 10px) */
const BALL_BLEED = 10;

/** 面板默认尺寸；实际尺寸由用户拖拽决定，见 beginPanelResize */
const PANEL_WIDTH = PANEL_DEFAULT.width;
const PANEL_HEIGHT = PANEL_DEFAULT.height;
const BAR_HEIGHT = 48;
/**
 * 面板窗口的圆角半径。
 *
 * 裁切方式见 applyPanelRadius：优先用 View.setBorderRadius（合成层裁剪，抗锯齿），
 * 只有在 API 缺失时才退回 win.setShape 的阶梯矩形（那种会有 1px 台阶，是锯齿的来源）。
 */
const CORNER_RADIUS = 16;

const MAIN_DEFAULT = { width: 1120, height: 760 };
const MAIN_MIN = { width: 760, height: 520 };

/** 贴边后停留多久收进屏幕外：太短会误伤「想把球放在边上」的手感 */
const EDGE_HIDE_DELAY = 620;

/** 角落拖出面板：露出的面板与工作区边缘留白 */
const REVEAL_MARGIN = 10;
/** 松手后的收尾动画时长（毫秒）——太长会「粘手」，太短看不出是展开的 */
const REVEAL_MS = 200;
const REVEAL_FRAME_MS = 16;

const ICON_PATH = path.join(ROOT, 'assets', 'icon.png');

/* ---------------- 开机没网就别加载网页 ---------------- */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 探一次网：能拿到 HTTP 响应就算在线（哪怕是 403 / 302）。
 *
 * 为什么不用 `net.isOnline()`：它只看网卡有没有连上，
 * 「连上了 Wi-Fi 但 DNS 还没通」这种开机常见状态它照样报 true。
 */
function probeOnline(url, timeoutMs = 3500) {
  return new Promise((resolve) => {
    let done = false;
    let req = null;
    const settle = (ok) => {
      if (done) return;
      done = true;
      try {
        if (req) req.abort();
      } catch (_) {}
      resolve(ok);
    };

    try {
      req = net.request({ method: 'HEAD', url: url, redirect: 'follow' });
    } catch (_) {
      resolve(true); // 连请求都建不出来，别把页面永远卡在「等待网络」
      return;
    }

    const timer = setTimeout(() => settle(false), timeoutMs);
    req.on('response', () => {
      clearTimeout(timer);
      settle(true);
    });
    req.on('error', () => {
      clearTimeout(timer);
      settle(false);
    });
    try {
      req.end();
    } catch (_) {
      clearTimeout(timer);
      settle(false);
    }
  });
}

/**
 * 等网络就绪再 loadURL。
 *
 * 这是「重启电脑后掉登录」的治本那一半：开机自启时网络还没起来，
 * 页面加载出来会发一次校验请求，失败 → DeepSeek 自己把 localStorage 里的
 * userToken 清成 null。页面根本没跑，就没这回事。
 * 最多等 10 分钟，超时照常加载（用户可能就想看看错误页）。
 */
async function loadWhenOnline(wc, site, onWaiting, attempts = 200) {
  for (let i = 0; i < attempts; i += 1) {
    if (!wc || wc.isDestroyed()) return false;
    if (await probeOnline(site.probeUrl || site.home)) {
      if (wc.isDestroyed()) return false;
      wc.loadURL(site.home);
      return true;
    }
    if (i === 0 && onWaiting) onWaiting();
    await sleep(3000);
  }
  if (!wc || wc.isDestroyed()) return false;
  wc.loadURL(site.home);
  return true;
}

function createWindows(options = {}) {
  const onBallPositionChange = options.onBallPositionChange || (() => {});
  const onVisibilityChange = options.onVisibilityChange || (() => {});
  const onMainBoundsChange = options.onMainBoundsChange || (() => {});
  const onBallSizeChange = options.onBallSizeChange || (() => {});
  /** 面板尺寸/位置变化（拖拽缩放、拖动工具条）→ 上层持久化 */
  const onPanelChange = options.onPanelChange || (() => {});
  /** 网页每次加载完成（含重载）→ 上层的登录态保管据此重开一个启动窗口 */
  const onPageLoaded = options.onPageLoaded || (() => {});
  const onThemeChange = options.onThemeChange || (() => {});

  let ballWindow = null;
  let panelWindow = null;
  let panelView = null;
  let mainWindow = null;
  let tabWindow = null;

  /** 退出中：此时窗口的 close 不再拦截，否则 destroy 会被自己的监听挡住 */
  let isQuitting = false;

  /** 视图当前挂在哪个窗口上：'panel' | 'main' */
  let viewHostWindow = null;

  let dragOrigin = null;
  let dragging = false;
  let dragStartCenter = null;
  let ballPos = { x: 0, y: 0 };
  let ballSize = BALL_SIZE;
  /** 球尺寸自纠正的静默期，避免 setBounds 触发 resize 又改回 setBounds 的死循环 */
  let ballSizeGuardAt = 0;
  let panelWasOpenBeforeDrag = false;
  let lastStatus = { status: 'loading', message: '' };

  /** 贴边隐藏：记录球收进了哪条边；null 表示球正常在屏幕内 */
  let hiddenEdge = null;
  /**
   * 上一次收进的是哪条边。
   *
   * 为什么和 hiddenEdge 分开：球被唤回后要位移 26px 离开边缘（否则立刻又被收走），
   * 此时 detectEdge() 已经认不出「贴边」了。但只要用户关掉面板，就该按原边再收回去——
   * 没有这个记忆，就表现为「收起过的球，打开对话再关掉就不自动贴边了」。
   */
  let lastEdge = null;
  let edgeHideTimer = null;
  let autoHide = true;

  /**
   * 极简模式：悬浮球彻底不出现（连贴边小标也没有），
   * 对话改由「鼠标从屏幕某个角往外拖」拉出来。
   */
  let minimalMode = false;
  /** 从哪个角拖出：bottom-left / bottom-right / top-left / top-right */
  let revealCorner = CORNER_DEFAULT;
  /** 角落拖出的动画状态：{ target, origin, maxR } 与当前进度 0~1 */
  let revealRects = null;
  let revealProgress = 0;
  let revealTimer = null;

  /** 网页当前是否深色主题（由页面 preload 上报），驱动额头配色 */
  let isDarkTheme = false;

  let tabLayout = null;
  /** 贴边小标风格，与 state.tabStyle 同步；合法值见 state.TAB_STYLES */
  let tabStyle = 'solid';
  const TAB_STYLE_VALUES = ['solid', 'plain', 'glass-light', 'glass-dark'];
  let mainBoundsTimer = null;
  /** 页面 load 事件可能一直挂着（长连接），用它兜底把「连接中…」收掉 */
  let readyFallbackTimer = null;

  /* ---------------- 面板尺寸 / 位置 / 置顶 ---------------- */

  /** 小面板当前尺寸（用户拖拽的结果），默认 420×680 */
  let panelSize = { ...PANEL_DEFAULT };
  /** 用户拖动工具条挪出来的位置；null = 跟着球走（每次展开重新贴着球定位） */
  let panelPos = null;
  if (options.panelSize && Number.isFinite(options.panelSize.width)) {
    panelSize = {
      width: Math.round(options.panelSize.width),
      height: Math.round(options.panelSize.height),
    };
  }
  if (options.panelPos && Number.isFinite(options.panelPos.x)) {
    panelPos = { x: Math.round(options.panelPos.x), y: Math.round(options.panelPos.y) };
  }
  /** 置顶开关：面板 / 主窗口各自独立 */
  let panelOnTop = true;
  let mainOnTop = false;
  /** 面板展开时球被临时收起（面板开着时球没有用处，还会挡住视线） */
  let ballSuppressed = false;
  /** 正在拖拽缩放：{ edge, screenX, screenY, bounds } */
  let resizeOrigin = null;
  let panelPersistTimer = null;
  /** 面板位置是不是用户亲手挪的（我们的 setBounds 也会触发 moved，得区分开） */
  let panelMovedByUser = false;
  /** 上一次由我们自己摆放面板的时刻：紧跟着的 moved 事件不能算用户的 */
  let panelApplyAt = 0;
  /**
   * 面板矩形变化的订阅者（工作台的悬浮入口用它跟随）。
   * null 表示没人订阅，此时所有 notify 都是空操作。
   */
  let panelRectListener = null;
  let panelRectTimer = null;

  /* ---------------- 工具 ---------------- */

  /**
   * 通知外部「面板现在在哪、还在不在」。
   * 只在面板可见时给矩形；不可见时给 null —— 订阅方据此收起跟随窗口。
   */
  function notifyPanelRect(visible, immediate = true) {
    if (!panelRectListener) return;
    const fire = () => {
      panelRectTimer = null;
      if (!panelRectListener) return;
      if (!visible || revealRects || !panelWindow || panelWindow.isDestroyed()) {
        panelRectListener(null);
        return;
      }
      panelRectListener({
        rect: panelWindow.getBounds(),
        onTop: panelOnTop,
      });
    };
    if (immediate) {
      if (panelRectTimer) clearTimeout(panelRectTimer);
      fire();
      return;
    }
    if (panelRectTimer) return;
    panelRectTimer = setTimeout(fire, 40);
  }

  function currentWorkArea() {
    const anchor = ballWindow && !ballWindow.isDestroyed() ? ballWindow : panelWindow;
    if (!anchor || anchor.isDestroyed()) return screen.getPrimaryDisplay().workArea;
    return screen.getDisplayMatching(anchor.getBounds()).workArea;
  }

  function cursorWorkArea() {
    try {
      return screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    } catch (_) {
      return currentWorkArea();
    }
  }

  function ballRect() {
    return { x: ballPos.x, y: ballPos.y, width: ballSize, height: ballSize };
  }

  /**
   * 移动球窗口：必须 setBounds 带上显式宽高，**不能用 setPosition**。
   *
   * 踩过的坑（v0.5 用户反馈「拖着球，球越拖越大」）：
   * Windows 分数缩放（125% / 175% 这类）下，窗口的 DIP 尺寸是从物理像素反算回来的。
   * `setPosition` 只改位置、尺寸沿用上一次的反算结果，每移动一次就把取整误差再吃一遍。
   * 实测 125% 下 72px 的球每移动一次高 +1px，拖一趟能涨到 100+；
   * 150% 反而不涨（108 是整数）—— 所以只有部分机器能复现。
   * 复现脚本：scripts/probe-dpi-drag.js
   *
   * 带上 width/height 后每次落到同一组物理像素上，误差不累积。
   */
  function placeBall(x, y) {
    if (!ballWindow || ballWindow.isDestroyed()) return;
    ballWindow.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: ballSize,
      height: ballSize,
    });
  }

  /* ---------------- 球窗口 ---------------- */

  function createBall(initialPos, size) {
    ballPos = { ...initialPos };
    if (Number.isFinite(size)) ballSize = Math.round(size);

    ballWindow = new BrowserWindow({
      x: ballPos.x,
      y: ballPos.y,
      width: ballSize,
      height: ballSize,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false, // 移动由我们自己算，禁用系统拖动避免冲突
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      show: false,
      title: '隐藏式个人助手',
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'ball.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spelling: false,
      },
    });

    // 'floating' 而不是 'screen-saver'：不覆盖全屏应用与游戏
    ballWindow.setAlwaysOnTop(true, 'floating');
    ballWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });

    ballWindow.loadFile(path.join(__dirname, '..', 'renderer', 'ball', 'index.html'));

    // showInactive：出现时不抢当前应用焦点
    ballWindow.once('ready-to-show', () => {
      if (ballWindow && !ballWindow.isDestroyed() && !minimalMode) ballWindow.showInactive();
    });

    // 透明窗口在某些 Windows 组合下会被系统隐藏，兜底再 show 一次
    ballWindow.webContents.on('did-finish-load', () => {
      if (ballWindow && !ballWindow.isDestroyed() && !ballWindow.isVisible() && !minimalMode) {
        ballWindow.showInactive();
      }
    });

    // 兜底：系统在「跨显示器 DPI 切换」时会自己重新换算窗口尺寸。
    // 只要尺寸跑偏超过容差就按回 ballSize —— 否则这点残差会随往返次数累积，
    // 用户看到的还是「拖着拖着就变大」。
    // 容差 2px：分数缩放下 setBounds 本身会带 1px 抖动，卡太死会自己触发自己。
    ballWindow.on('resize', () => {
      if (!ballWindow || ballWindow.isDestroyed()) return;
      if (Date.now() < ballSizeGuardAt) return;
      const b = ballWindow.getBounds();
      if (Math.abs(b.width - ballSize) <= 2 && Math.abs(b.height - ballSize) <= 2) return;
      ballSizeGuardAt = Date.now() + 120;
      ballWindow.setBounds({ x: b.x, y: b.y, width: ballSize, height: ballSize });
    });

    ballWindow.on('closed', () => {
      ballWindow = null;
    });

    return ballWindow;
  }

  /* ---------------- 面板窗口（悬浮球旁的小对话） ---------------- */

  function createPanel() {
    panelWindow = new BrowserWindow({
      width: panelSize.width,
      height: panelSize.height,
      minWidth: PANEL_MIN.width,
      minHeight: PANEL_MIN.height,
      show: false,
      frame: false,
      transparent: true,
      // 透明窗口在 Windows 上**拿不到系统缩放**（Electron 会把 resizable 强行置 false，
      // 实测见 scripts/probe-resize.js）。缩放手柄改由网页层的 DOM 覆盖条实现，
      // 真正的 setBounds 也在主进程做（beginPanelResize / movePanelResize）。
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: panelOnTop,
      title: '隐藏式个人助手',
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'panel.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spelling: false,
      },
    });

    panelWindow.setAlwaysOnTop(panelOnTop, 'floating');

    panelWindow.loadFile(path.join(__dirname, '..', 'renderer', 'panel', 'index.html'), {
      query: { mode: 'panel' },
    });

    // 壳加载完成时补推一次当前状态：视图的 did-finish-load 往往早于壳就绪，
    // 不补推的话覆盖层会永远停在「加载中」
    panelWindow.webContents.on('did-finish-load', () => {
      if (panelWindow && !panelWindow.isDestroyed()) {
        panelWindow.webContents.send('panel:status', lastStatus);
        panelWindow.webContents.send('panel:pin', { onTop: panelOnTop });
        // 壳层是后加载的：站点信息必须补推一次，否则工具条一直显示默认站点
        panelWindow.webContents.send('panel:site', sitePayload());
      }
    });

    // 关掉窗口 = 收起，不退出进程（FR-4.3）
    panelWindow.on('close', (event) => {
      if (!panelWindow || panelWindow.isDestroyed()) return;
      event.preventDefault();
      hidePanel();
    });

    // 尺寸变了，网页视图必须跟着贴合，否则右下会留下一条黑边
    panelWindow.on('resize', () => {
      layoutView();
      persistPanelBounds(false);
      notifyPanelRect(true, false);
    });

    // 拖工具条挪动了面板：记住位置，下次展开还在原处
    panelWindow.on('moved', () => {
      notifyPanelRect(true, false);
      // 我们自己 setBounds 也会触发 moved，150ms 内的都不算用户操作
      if (Date.now() - panelApplyAt < 150) return;
      persistPanelBounds(true);
    });

    panelWindow.on('closed', () => {
      if (viewHostWindow === panelWindow) viewHostWindow = null;
      panelWindow = null;
    });

    createPanelView(currentSiteId);
    hostView(panelWindow);
    return panelWindow;
  }

  /**
   * 面板矩形落盘（防抖）。
   *
   * 尺寸总是记；位置只在用户真的动过时记 —— 「贴着球算出来的位置」若被写进 panelPos，
   * 面板从此就不会再跟着球走了。
   */
  function persistPanelBounds(forcePos = false) {
    if (!panelWindow || panelWindow.isDestroyed()) return;
    if (forcePos) panelMovedByUser = true;
    if (panelPersistTimer) clearTimeout(panelPersistTimer);

    panelPersistTimer = setTimeout(() => {
      panelPersistTimer = null;
      if (!panelWindow || panelWindow.isDestroyed()) return;

      const b = panelWindow.getBounds();
      panelSize = { width: b.width, height: b.height };

      if (panelMovedByUser && panelWindow.isVisible()) {
        panelPos = { x: b.x, y: b.y };
      }
      panelMovedByUser = false;

      onPanelChange({
        size: { ...panelSize },
        pos: panelPos ? { ...panelPos } : null,
      });
    }, 320);
  }

  /**
   * 面板圆角。
   *
   * 首选 `View.setBorderRadius()`（Electron 38 起可用）：由合成层做**抗锯齿**裁剪，
   * 8 倍放大也看不到台阶（验证见 scripts/probe-radius.js）。
   * 退路才是 `win.setShape()` 的阶梯矩形 —— 它在 100% 缩放下每行落差 1~2px，
   * 就是用户说的「圆角不圆润、有明显锯齿」。
   *
   * 只给小面板用：主窗口有系统边框，圆角由系统画，这里设了反而会把视图四角削出缝。
   */
  function applyPanelRadius(win, view, radius = CORNER_RADIUS) {
    if (!win || win.isDestroyed()) return;

    if (view && typeof view.setBorderRadius === 'function') {
      try {
        view.setBorderRadius(radius);
        // 旧版本给窗口设过阶梯形状，这里清掉，否则两层叠加还是锯齿
        if (typeof win.setShape === 'function') win.setShape([]);
        return;
      } catch (_) {
        /* 落到下面的兜底 */
      }
    }

    if (typeof win.setShape !== 'function') return;
    try {
      const [w, h] = win.getSize();
      win.setShape(roundedRectRects(w, h, radius, 1));
    } catch (_) {
      /* 平台不支持时保持方形窗口，不影响功能 */
    }
  }

  /* ---------------- AI 网页视图 ---------------- */

  /** 当前停在哪个站点。切站点会改它（唯一事实来源，状态由上层持久化） */
  let currentSiteId = normalizeSite(options.site);
  const currentSite = () => getSite(currentSiteId) || getSite(DEFAULT_SITE);

  /**
   * 建一个站点的网页视图。
   *
   * 每次切站点都新建一个 WebContentsView，而不是同时养三家：
   * 三家网页各是一个渲染进程，全常驻必定越过 NFR-3 的 900MB 内存线。
   * 换视图不会丢登录态 —— 凭据在各自的 partition 目录里，跟视图生死无关。
   */
  function createPanelView(siteId) {
    const site = getSite(siteId) || getSite(DEFAULT_SITE);
    currentSiteId = site.id;

    const view = new WebContentsView({
      webPreferences: {
        partition: site.partition,
        preload: path.join(__dirname, '..', 'preload', 'page.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    view.setBackgroundColor('#ffffff');
    panelView = view;

    const { webContents } = view;

    // 伪装成普通 Chrome：默认 UA 带 Electron 字样，部分站点会据此降级或拦截
    webContents.setUserAgent(
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
    );

    // 外链走系统浏览器（AC-16）；本站域 + 登录跳转域留在面板内，
    // 否则登录页会被甩到系统浏览器，Cookie 写不进这个分区，等于永远登不上
    webContents.setWindowOpenHandler(({ url }) => {
      try {
        const target = new URL(url);
        if (isHostAllowed(site, target.hostname)) {
          // 站内弹窗改为当前视图内跳转，避免弹出脱离悬浮球的独立窗口
          webContents.loadURL(url);
        } else if (/^https?:/i.test(url)) {
          shell.openExternal(url);
        }
      } catch (_) {
        /* 非法 URL 直接忽略 */
      }
      return { action: 'deny' };
    });

    webContents.on('will-navigate', (event, url) => {
      try {
        const target = new URL(url);
        if (!isHostAllowed(site, target.hostname)) {
          event.preventDefault();
          shell.openExternal(url);
        }
      } catch (_) {
        event.preventDefault();
      }
    });

    // 焦点在网页里时，Esc 也要能收起面板（FR-2.5）
    webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        if (isMainVisible()) hideMain();
        else hidePanel();
      }
    });

    const pushStatus = (status, message) => {
      lastStatus = { status, message: message || '' };
      for (const win of [panelWindow, mainWindow]) {
        if (win && !win.isDestroyed()) win.webContents.send('panel:status', lastStatus);
      }
    };

    webContents.on('did-start-loading', () => {
      pushStatus('loading');
    });

    /**
     * 兜底：带长连接（SSE / 长轮询）的页面，`load` 事件可能一直挂着，
     * 于是工具条上的「连接中…」僵住不动 —— 页面明明早就能用了。
     * 结构就绪后再等 2.5s，只要还没转为 ready 就按 ready 处理；
     * 真正的失败走 did-fail-load，状态是 error，这里不会覆盖它。
     */
    webContents.on('dom-ready', () => {
      if (readyFallbackTimer) clearTimeout(readyFallbackTimer);
      readyFallbackTimer = setTimeout(() => {
        readyFallbackTimer = null;
        if (lastStatus.status === 'loading') pushStatus('ready');
      }, 2500);
    });

    webContents.on('did-finish-load', () => {
      if (readyFallbackTimer) {
        clearTimeout(readyFallbackTimer);
        readyFallbackTimer = null;
      }
      if (!webContents.isDestroyed()) view.setVisible(true);
      pushStatus('ready');
      // 页面重载后 preload 里的覆盖层是关着的，这里补推一次当前该不该显示
      setResizeLayer(Boolean(isPanelVisible() && viewHostWindow === panelWindow));
      try {
        onPageLoaded(site.id);
      } catch (_) {}
    });

    webContents.on('did-fail-load', (_event, errorCode, errorDescription, _url, isMainFrame) => {
      // -3 = ERR_ABORTED，通常是用户主动中断，不算错误
      if (!isMainFrame || errorCode === -3) return;
      if (!webContents.isDestroyed()) view.setVisible(false);
      pushStatus('error', `${errorDescription} (${errorCode})`);
    });

    webContents.on('render-process-gone', () => {
      pushStatus('error', '网页渲染进程异常退出，请重试');
    });

    loadWhenOnline(webContents, site, () => pushStatus('loading', '等待网络…')).catch(() => {});

    return view;
  }

  /** 站点信息推给壳层：工具条上的名称、圆点、下拉选项都靠它 */
  function sitePayload() {
    const site = currentSite();
    return {
      id: site.id,
      label: site.label,
      short: site.short,
      accent: site.accent,
      sites: SITES.map((s) => ({ id: s.id, label: s.label, short: s.short, accent: s.accent })),
    };
  }

  function pushSite() {
    const payload = sitePayload();
    for (const win of [panelWindow, mainWindow]) {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('panel:site', payload);
        } catch (_) {}
      }
    }
  }

  /**
   * 切换 AI 站点。
   *
   * 返回实际生效的站点 id（脏参数会回退到当前站点，不会把界面切空）。
   * 视图换掉后仍挂在原来的宿主窗口上，位置/尺寸不变，用户视线不用重新找。
   */
  function switchSite(siteId) {
    const site = getSite(siteId);
    if (!site) return currentSiteId;
    if (site.id === currentSiteId && panelView && !panelView.webContents.isDestroyed()) {
      return currentSiteId;
    }

    const host = viewHostWindow;
    const wasVisible = Boolean(panelView && panelView.getVisible && panelView.getVisible());

    if (readyFallbackTimer) {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = null;
    }

    if (panelView) {
      const old = panelView;
      panelView = null;
      try {
        if (host && !host.isDestroyed()) host.contentView.removeChildView(old);
      } catch (_) {
        /* 宿主已销毁时移除会抛，忽略 */
      }
      try {
        if (!old.webContents.isDestroyed()) old.webContents.close({ waitForBeforeUnload: false });
      } catch (_) {
        /* 关不掉就交给 GC，不影响切站点 */
      }
    }

    lastStatus = { status: 'loading', message: '' };
    createPanelView(site.id);

    if (host && !host.isDestroyed()) {
      viewHostWindow = null; // 旧视图已经摘掉，强制重新挂载
      hostView(host);
      if (wasVisible) {
        try {
          panelView.setVisible(true);
        } catch (_) {}
      }
    }

    pushSite();
    return currentSiteId;
  }

  /** 把视图交给某个宿主窗口。切形态时页面状态原样保留。 */
  function hostView(target) {
    if (!panelView || !target || target.isDestroyed()) return;
    if (viewHostWindow === target) {
      layoutView();
      return;
    }
    try {
      if (viewHostWindow && !viewHostWindow.isDestroyed()) {
        viewHostWindow.contentView.removeChildView(panelView);
      }
    } catch (_) {
      /* 宿主已销毁时移除会抛，忽略即可 */
    }
    target.contentView.addChildView(panelView);
    viewHostWindow = target;

    // 小面板要圆角（无边框窗口），主窗口不要（系统边框已经画了圆角）
    applyPanelRadius(target, panelView, target === panelWindow ? CORNER_RADIUS : 0);

    layoutView();
    // 只有小面板需要自绘的缩放手柄：主窗口有系统边框，再叠一层反而挡住拖动
    setResizeLayer(target === panelWindow);
  }

  /**
   * 通知网页层：「现在要不要显示那圈缩放手柄」。
   *
   * 视图是原生子视图，压在壳层 DOM 之上，壳层收不到它范围内的鼠标事件；
   * 而透明窗口又拿不到系统缩放（probe-resize.js 实测）。所以手柄只能做在网页层，
   * 由 preload 注入一条 6px 的透明覆盖带，主进程负责真正的 setBounds。
   */
  function setResizeLayer(enabled) {
    if (!panelView || panelView.webContents.isDestroyed()) return;
    try {
      panelView.webContents.send('page:resize-layer', { enabled: Boolean(enabled) });
    } catch (_) {
      /* 页面正在销毁时忽略 */
    }
  }

  /**
   * 视图尺寸必须与宿主完全贴合（x=0、宽=窗口宽），否则就会重新出现黑边。
   * 圆角由窗口形状负责，视图不再内缩。
   */
  function layoutView() {
    if (!panelView || !viewHostWindow || viewHostWindow.isDestroyed()) return;
    const [w, h] = viewHostWindow.getSize();
    panelView.setBounds({
      x: 0,
      y: BAR_HEIGHT,
      width: Math.max(1, w),
      height: Math.max(1, h - BAR_HEIGHT),
    });
  }

  /** 兼容旧调用点 */
  function layoutPanelView() {
    layoutView();
  }

  /* ---------------- 主窗口（类豆包） ---------------- */

  function createMainWindow(bounds) {
    // 没有可用坐标时只给尺寸，交给 Electron 居中
    const target =
      bounds && Number.isFinite(bounds.x) && Number.isFinite(bounds.y)
        ? bounds
        : { width: MAIN_DEFAULT.width, height: MAIN_DEFAULT.height };

    mainWindow = new BrowserWindow({
      x: target.x,
      y: target.y,
      width: target.width,
      height: target.height,
      minWidth: MAIN_MIN.width,
      minHeight: MAIN_MIN.height,
      show: false,
      // 不用 frame:false：保留系统边框才能拿到原生缩放、阴影与 Win11 圆角。
      // 标题栏隐藏后视觉上仍是自定义外观，右上角交给系统绘制窗口按钮。
      titleBarStyle: 'hidden',
      titleBarOverlay: {
        color: '#ffffff',
        symbolColor: '#1f2329',
        height: BAR_HEIGHT,
      },
      backgroundColor: '#ffffff',
      resizable: true,
      minimizable: true,
      maximizable: true,
      fullscreenable: false,
      skipTaskbar: false,
      title: '隐藏式个人助手',
      icon: ICON_PATH,
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'panel.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spelling: false,
      },
    });

    mainWindow.loadFile(path.join(__dirname, '..', 'renderer', 'panel', 'index.html'), {
      query: { mode: 'main' },
    });

    if (mainOnTop) mainWindow.setAlwaysOnTop(true, 'floating');

    mainWindow.webContents.on('did-finish-load', () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('panel:status', lastStatus);
        mainWindow.webContents.send('panel:mode', { mode: 'main', ballSize, autoHide });
        mainWindow.webContents.send('panel:pin', { onTop: mainOnTop });
        mainWindow.webContents.send('panel:site', sitePayload());
      }
    });

    // 关闭 = 收起（应用常驻托盘，不当场退出）
    mainWindow.on('close', (event) => {
      if (!mainWindow || mainWindow.isDestroyed()) return;
      if (isQuitting) return;
      event.preventDefault();
      hideMain();
    });

    const persistBounds = () => {
      if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMinimized()) return;
      if (mainBoundsTimer) clearTimeout(mainBoundsTimer);
      mainBoundsTimer = setTimeout(() => {
        mainBoundsTimer = null;
        if (!mainWindow || mainWindow.isDestroyed()) return;
        onMainBoundsChange(mainWindow.getBounds());
      }, 320);
    };

    mainWindow.on('resized', persistBounds);
    mainWindow.on('moved', persistBounds);

    // 容器尺寸变了，视图跟着贴合；否则会留下一条黑边
    mainWindow.on('resize', () => layoutView());

    mainWindow.on('closed', () => {
      if (viewHostWindow === mainWindow) viewHostWindow = panelWindow || null;
      mainWindow = null;
    });

    return mainWindow;
  }

  function isMainVisible() {
    return Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible());
  }

  function showMain() {
    if (!mainWindow || mainWindow.isDestroyed()) {
      createMainWindow(options.mainBounds || null);
    }

    if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
      panelWindow.hide();
      notifyPanelRect(false);
      setResizeLayer(false);
      // 对话交给主窗口了，球要放回来（主窗口开着时球是可见的，和改造前一致）
      unsuppressBall();
    }

    hostView(mainWindow);
    mainWindow.show();
    if (mainOnTop) mainWindow.setAlwaysOnTop(true, 'floating');
    mainWindow.focus();
    notifyVisibility(true);
    return true;
  }

  function hideMain() {
    if (!isMainVisible()) return false;
    mainWindow.hide();
    // 视图交还给悬浮球旁的小面板，否则点球就只能唤回主窗口
    if (panelWindow && !panelWindow.isDestroyed()) hostView(panelWindow);
    notifyVisibility(false);
    return true;
  }

  function toggleMain() {
    return isMainVisible() ? (hideMain(), false) : showMain();
  }

  /* ---------------- 边缘文字小标 ---------------- */

  function ensureTabWindow() {
    if (tabWindow && !tabWindow.isDestroyed()) return tabWindow;

    tabWindow = new BrowserWindow({
      width: edgeGeom.TAB_THICK,
      height: edgeGeom.TAB_LONG,
      x: -10000,
      y: -10000,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      focusable: true,
      backgroundColor: '#00000000',
      webPreferences: {
        preload: path.join(__dirname, '..', 'preload', 'edge.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
      },
    });

    tabWindow.setAlwaysOnTop(true, 'floating');
    tabWindow.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    tabWindow.loadFile(path.join(__dirname, '..', 'renderer', 'edge', 'tab.html'));

    tabWindow.webContents.on('did-finish-load', () => {
      if (tabLayout) {
        sendTabOrientation(tabLayout);
        if (tabWindow && !tabWindow.isDestroyed()) tabWindow.showInactive();
      }
    });

    tabWindow.on('closed', () => {
      tabWindow = null;
    });

    return tabWindow;
  }

  function sendTabOrientation(layout) {
    if (!tabWindow || tabWindow.isDestroyed()) return;
    tabWindow.webContents.send('edge:orient', {
      orientation: layout.orientation,
      rotation: layout.rotation,
      edge: layout.edge,
      style: tabStyle,
    });
  }

  /** 切换小标风格：立即推给已在显示的小标，不用等下一次贴边 */
  function setTabStyle(style) {
    if (TAB_STYLE_VALUES.includes(style)) tabStyle = style;
    if (tabWindow && !tabWindow.isDestroyed()) {
      if (tabLayout) {
        // 小标正显示着：连朝向一起重发，最省事
        sendTabOrientation(tabLayout);
      } else {
        // 小标当前隐藏（隐藏时 tabLayout 为 null）：只推风格，
        // 不能拿一个假朝向去覆盖，否则下次贴边前朝向就错了。
        tabWindow.webContents.send('edge:style', tabStyle);
      }
    }
    return tabStyle;
  }

  function getTabStyle() {
    return tabStyle;
  }

  function showTab(edge) {
    const win = ensureTabWindow();
    const layout = edgeGeom.tabBounds(edge, ballRect(), currentWorkArea());
    tabLayout = layout;
    win.setBounds({ x: layout.x, y: layout.y, width: layout.width, height: layout.height });
    sendTabOrientation(layout);
    win.showInactive();
    return layout;
  }

  function hideTab() {
    tabLayout = null;
    if (tabWindow && !tabWindow.isDestroyed() && tabWindow.isVisible()) tabWindow.hide();
  }

  /* ---------------- 贴边隐藏 ---------------- */

  function cancelEdgeHide() {
    if (edgeHideTimer) {
      clearTimeout(edgeHideTimer);
      edgeHideTimer = null;
    }
  }

  /**
   * 球贴边且鼠标离开后，延迟收进屏幕外。
   * 只由「鼠标离开球」触发：这样自测里没有真实指针，行为才是确定的。
   */
  function scheduleEdgeHide() {
    cancelEdgeHide();
    if (minimalMode) return;
    if (!autoHide || hiddenEdge || !ballWindow || ballWindow.isDestroyed()) return;
    if (dragging || isPanelVisible() || isMainVisible()) return;

    // 优先按「球此刻真的贴着哪条边」判断；认不出来时退回上一次收起的边。
    // 后者是必需的：球被唤回时主动退到离边 26px 处（> EDGE_TOLERANCE），
    // detectEdge 已经不认为它贴边，但用户关掉对话后依然期望它收回原处。
    const edge = edgeGeom.detectEdge(ballRect(), currentWorkArea()) || lastEdge;
    if (!edge) return;

    edgeHideTimer = setTimeout(() => {
      edgeHideTimer = null;
      if (dragging || isPanelVisible() || isMainVisible() || hiddenEdge) return;
      hideToEdge(edge);
    }, EDGE_HIDE_DELAY);
  }

  /** 把球滑到屏幕外，只留一丝；同时贴上文字小标 */
  function hideToEdge(edge) {
    if (!ballWindow || ballWindow.isDestroyed()) return false;
    const target = edge || edgeGeom.detectEdge(ballRect(), currentWorkArea());
    if (!target) return false;

    hiddenEdge = target;
    lastEdge = target; // 记住这条边，关掉面板后要按原边收回去
    const pos = edgeGeom.hiddenPosition(target, ballRect(), currentWorkArea());
    placeBall(pos.x, pos.y);
    showTab(target);
    return true;
  }

  /** 球从屏幕外滑回来；openPanel=true 时顺势展开对话 */
  function restoreBall(openPanel = false) {
    cancelEdgeHide();

    if (hiddenEdge && ballWindow && !ballWindow.isDestroyed()) {
      const edge = hiddenEdge;
      hiddenEdge = null;

      // 唤回后必须离开边缘一个大于容差的距离，否则鼠标一移开又被收回去
      const pos = edgeGeom.restoredPosition(edge, ballRect(), currentWorkArea());
      ballPos = pos;
      placeBall(pos.x, pos.y);
      // 紧接着要展开面板的话就不必先显示球了：showPanel 会立刻把它收起，
      // 中间那一下反而会闪一下。
      if (!openPanel) ballWindow.showInactive();
      onBallPositionChange({ ...pos });
    }
    hideTab();

    if (openPanel) showPanel();
    return true;
  }

  function getHiddenEdge() {
    return hiddenEdge;
  }

  function setAutoHide(enabled) {
    autoHide = Boolean(enabled);
    if (!autoHide) {
      cancelEdgeHide();
      if (hiddenEdge) restoreBall(false);
    }
    return autoHide;
  }

  /* ---------------- 面板显隐 ---------------- */

  function isPanelVisible() {
    return Boolean(panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible());
  }

  /**
   * 算出面板这次该出现在哪：用户亲手摆过就沿用它，否则贴着球重新定位。
   * 两种情况都要夹回工作区 —— 换显示器/改分辨率后老坐标常常已经出界。
   */
  function resolvePanelRect(workArea) {
    const maxW = Math.max(PANEL_MIN.width, workArea.width - PANEL_SAFE * 2);
    const maxH = Math.max(PANEL_MIN.height, workArea.height - PANEL_SAFE * 2);
    const width = Math.round(geo.clamp(panelSize.width, PANEL_MIN.width, maxW));
    const height = Math.round(geo.clamp(panelSize.height, PANEL_MIN.height, maxH));

    // 用户摆过的位置优先，只要它还有一部分落在工作区里（换分辨率也不该直接丢掉位置），
    // 就夹回来继续用；彻底出界（比如显示器被拔掉）才退回「贴着球」。
    const atLeastPartlyVisible =
      panelPos &&
      panelPos.x > workArea.x - width &&
      panelPos.x < workArea.x + workArea.width &&
      panelPos.y > workArea.y - height &&
      panelPos.y < workArea.y + workArea.height;

    if (atLeastPartlyVisible) {
      return {
        x: Math.round(geo.clamp(panelPos.x, workArea.x, Math.max(workArea.x, workArea.x + workArea.width - width))),
        y: Math.round(geo.clamp(panelPos.y, workArea.y, Math.max(workArea.y, workArea.y + workArea.height - height))),
        width,
        height,
      };
    }

    const pos = geo.panelPosition(ballRect(), workArea, { width, height });
    return { x: pos.x, y: pos.y, width, height };
  }

  /** 程序化摆面板：记下时刻，好把随之而来的 moved 事件和「用户拖动」区分开 */
  function applyPanelRect(rect) {
    if (!panelWindow || panelWindow.isDestroyed()) return;
    panelApplyAt = Date.now();
    panelMovedByUser = false;
    panelWindow.setBounds(rect);
  }

  /**
   * 忘掉用户给面板挑的位置，下次展开重新贴着球。
   * 用户亲手挪过球（或被「重置位置」复位）时调用 —— 面板就该跟着球走，
   * 不然球搬到了左上角、面板还留在右下角，看着像两个不相干的东西。
   */
  function reanchorPanel() {
    if (!panelPos) return;
    panelPos = null;
    onPanelChange({ size: { ...panelSize }, pos: null });
  }

  /* ---------------- 面板置顶 ---------------- */

  function setPanelOnTop(on) {
    panelOnTop = Boolean(on);
    if (panelWindow && !panelWindow.isDestroyed()) {
      if (panelOnTop) panelWindow.setAlwaysOnTop(true, 'floating');
      else panelWindow.setAlwaysOnTop(false);
      panelWindow.webContents.send('panel:pin', { onTop: panelOnTop });
      notifyPanelRect(true, false);
    }
    return panelOnTop;
  }

  function togglePanelOnTop() {
    return setPanelOnTop(!panelOnTop);
  }

  function setMainOnTop(on) {
    mainOnTop = Boolean(on);
    if (mainWindow && !mainWindow.isDestroyed()) {
      if (mainOnTop) mainWindow.setAlwaysOnTop(true, 'floating');
      else mainWindow.setAlwaysOnTop(false);
      mainWindow.webContents.send('panel:pin', { onTop: mainOnTop });
    }
    return mainOnTop;
  }

  function toggleMainOnTop() {
    return setMainOnTop(!mainOnTop);
  }

  function getPanelOnTop() {
    return panelOnTop;
  }

  function getMainOnTop() {
    return mainOnTop;
  }

  /* ---------------- 拖拽缩放（面板） ---------------- */

  const RESIZE_EDGES = ['left', 'right', 'bottom', 'bottom-left', 'bottom-right'];
  /** 拖拽中如果这么久没有新的移动消息，就认为那一次拖拽已经结束（防止卡住起点） */
  const RESIZE_STALE_MS = 1500;

  /**
   * 手柄按下：记住起点与当前矩形，后续只算增量。
   *
   * 指针位置**不用**网页层报来的 screenX/screenY —— 窗口一边缩放，渲染进程缓存窗口原点
   * 就会滞后，报上来的坐标会成片跳动（实测一次水平拖拽里 dy 从 -7 漂到 +27）。
   * 这里统一用主进程的 screen.getCursorScreenPoint()，每次都是绝对值，自校正。
   * payload.point 仅供自测传假坐标，真实路径永远读系统光标。
   */
  function beginPanelResize(payload) {
    if (!panelWindow || panelWindow.isDestroyed() || !payload) return false;
    const edge = String(payload.edge || '');
    if (!RESIZE_EDGES.includes(edge)) return false;

    const now = Date.now();
    // 窗口被 setBounds 重排时，网页层偶尔会补发一次 pointerdown。
    // 照单全收会把起点挪到当前鼠标处，尺寸瞬间跳一下 —— 直接忽略这种重复 start。
    if (resizeOrigin && now - (resizeOrigin.lastAt || 0) < RESIZE_STALE_MS) {
      return false;
    }

    resizeOrigin = {
      edge,
      origin: payload.point || screen.getCursorScreenPoint(),
      bounds: panelWindow.getBounds(),
      lastAt: now,
    };
    return true;
  }

  function movePanelResize(payload) {
    if (!resizeOrigin || !panelWindow || panelWindow.isDestroyed()) return false;

    const point = (payload && payload.point) || screen.getCursorScreenPoint();
    const dx = Math.round(point.x - resizeOrigin.origin.x);
    const dy = Math.round(point.y - resizeOrigin.origin.y);
    resizeOrigin.lastAt = Date.now();

    const start = resizeOrigin.bounds;
    const edge = resizeOrigin.edge;
    const workArea = currentWorkArea();

    const maxW = Math.max(PANEL_MIN.width, workArea.width - PANEL_SAFE * 2);
    const maxH = Math.max(PANEL_MIN.height, workArea.height - PANEL_SAFE * 2);

    let { x, width, height } = start;

    if (edge === 'left' || edge === 'bottom-left') {
      const right = start.x + start.width;
      // 左缘拖动时宽度反向变化，且左边界不能顶出工作区
      width = Math.min(geo.clamp(start.width - dx, PANEL_MIN.width, maxW), right - workArea.x);
      x = right - width;
    } else if (edge === 'right' || edge === 'bottom-right') {
      width = Math.min(
        geo.clamp(start.width + dx, PANEL_MIN.width, maxW),
        workArea.x + workArea.width - start.x
      );
    }

    if (edge.indexOf('bottom') === 0) {
      height = Math.min(
        geo.clamp(start.height + dy, PANEL_MIN.height, maxH),
        workArea.y + workArea.height - start.y
      );
    }

    // 宽高没变就别 setBounds：每帧都重排网页会让拖动看起来卡
    const current = panelWindow.getBounds();
    if (current.width === width && current.height === height && current.x === x) return true;

    panelWindow.setBounds({ x, y: start.y, width, height });
    return true;
  }

  function endPanelResize() {
    if (!resizeOrigin) return false;
    resizeOrigin = null;

    // 尺寸要立刻生效，不能等 320ms 的落盘防抖：
    // 拖完马上就展开/切换时，读到旧尺寸会把窗口又弹回原大小。
    if (panelWindow && !panelWindow.isDestroyed()) {
      const b = panelWindow.getBounds();
      panelSize = { width: b.width, height: b.height };
    }

    // 拖完立刻落盘（含位置：左缘缩放会改变 x）
    persistPanelBounds(true);
    return true;
  }

  /* ---------------- 面板显隐 ---------------- */

  /** 面板展开时把球收起来：这时候球没有用处，还挡在面板旁边 */
  function suppressBall() {
    if (!ballWindow || ballWindow.isDestroyed()) return false;
    cancelEdgeHide();
    hideTab();
    if (ballWindow.isVisible()) {
      ballSuppressed = true;
      ballWindow.hide();
    }
    return true;
  }

  /** 面板收起后把球放回来；用户之前自己隐藏了球（或极简模式）的话就不动 */
  function unsuppressBall() {
    if (!ballSuppressed) return false;
    ballSuppressed = false;
    if (minimalMode) return false;
    if (ballWindow && !ballWindow.isDestroyed() && !hiddenEdge) ballWindow.showInactive();
    return true;
  }

  function isBallHidden() {
    if (!ballWindow || ballWindow.isDestroyed()) return true;
    if (minimalMode || ballSuppressed || hiddenEdge) return true;
    return !ballWindow.isVisible();
  }

  function showBall() {
    if (!ballWindow || ballWindow.isDestroyed()) return false;
    ballSuppressed = false;
    ballWindow.showInactive();
    return true;
  }

  function hideBall() {
    if (!ballWindow || ballWindow.isDestroyed()) return false;
    hideTab();
    ballWindow.hide();
    return true;
  }

  function showPanel() {
    if (!panelWindow || panelWindow.isDestroyed()) return false;

    // 主窗口占着对话时，先把对话交还给小面板，避免「两个窗口抢一个视图」
    if (isMainVisible()) hideMain();
    if (hiddenEdge) restoreBall(false);

    cancelEdgeHide();
    // 正在从角落拖出来的话，直接收尾到常规展开，别让两个动画抢同一个窗口
    if (revealRects) {
      cancelRevealAnim();
      revealRects = null;
      revealProgress = 1;
      sendReveal({ active: false, progress: 1 });
      if (panelView) panelView.setVisible(true);
      try {
        panelWindow.setIgnoreMouseEvents(false);
      } catch (_) {}
    }

    const rect = resolvePanelRect(currentWorkArea());
    applyPanelRect(rect);
    hostView(panelWindow);
    layoutView();
    setResizeLayer(true);
    panelWindow.show();
    if (panelOnTop) panelWindow.setAlwaysOnTop(true, 'floating');
    panelWindow.focus();

    // 球这时候没用了，收起来（面板一关就放回去）
    suppressBall();

    notifyVisibility(true);
    notifyPanelRect(true);
    return true;
  }

  function hidePanel() {
    if (revealRects) {
      cancelRevealAnim();
      revealRects = null;
      revealProgress = 0;
      sendReveal({ active: false, progress: 0 });
      if (panelView) panelView.setVisible(true);
      try {
        if (panelWindow && !panelWindow.isDestroyed()) panelWindow.setIgnoreMouseEvents(false);
      } catch (_) {}
    }
    if (panelWindow && !panelWindow.isDestroyed() && panelWindow.isVisible()) {
      panelWindow.hide();
    }
    setResizeLayer(false);
    notifyVisibility(false);
    notifyPanelRect(false);

    // 面板关了，球要回到屏幕上：先放回来，再走一遍贴边判定，
    // 否则「从边缘唤回 → 开合对话」之后球会赖在屏幕上不收起。
    unsuppressBall();
    scheduleEdgeHide();
    return true;
  }

  function notifyVisibility(open) {
    if (ballWindow && !ballWindow.isDestroyed()) {
      ballWindow.webContents.send('ball:panel-state', open);
    }
    onVisibilityChange(open);
  }

  /** 纯状态切换，供点击与快捷键复用；可被 selftest 直接调用 */
  function togglePanel() {
    if (isMainVisible()) {
      hideMain();
      return false;
    }
    if (isPanelVisible()) {
      hidePanel();
      return false;
    }
    // 球收在屏幕外时，先让它回来再展开
    if (hiddenEdge) restoreBall(false);
    showPanel();
    return true;
  }

  /* ---------------- 边角拖出面板（圆点展开） ---------------- */

  function cancelRevealAnim() {
    if (revealTimer) {
      clearInterval(revealTimer);
      revealTimer = null;
    }
  }

  /** 面板最终落点：贴住所选角落（纵向按工作区，不压任务栏） */
  function revealLayout() {
    const wa = cursorWorkArea();
    const base = resolvePanelRect(wa);
    const target = revealTargetRect(wa, revealCorner, base.width, base.height, REVEAL_MARGIN);
    return {
      target,
      corner: revealCorner,
      origin: revealOrigin(target, revealCorner),
      maxR: revealRadius(target, revealCorner),
    };
  }

  /**
   * 通知壳层「现在展开到哪儿了」。
   *
   * 为什么不在主进程挪窗口：用户要的是「从一个圆点胀开」，不是被横着拉出来。
   * 窗口直接停在最终位置，动画交给网页层的 clip-path 圆；原生 WebContentsView
   * 没法被 DOM 裁切，所以展开期间先把它藏起来，只让壳层那张卡片从圆点里长出来。
   */
  function sendReveal(payload) {
    if (!panelWindow || panelWindow.isDestroyed()) return;
    try {
      panelWindow.webContents.send('panel:reveal', payload);
    } catch (_) {}
  }

  function pushRevealFrame(progress) {
    if (!revealRects) return;
    sendReveal({
      active: true,
      progress,
      origin: revealRects.origin,
      maxRadius: revealRects.maxR,
      corner: revealRects.corner,
    });
  }

  /**
   * 拖拽开始：窗口直接摆到落点，先只露出原点那个小圆。
   * 期间整窗鼠标穿透 —— 这一下按住的是任务栏/桌面，不能让我们把点击吃掉。
   */
  function beginCornerReveal() {
    if (!panelWindow || panelWindow.isDestroyed()) return false;
    // 已经开着就别再拉一次（避免把用户当前面板弹到角落）
    if (isPanelVisible() || isMainVisible()) return false;

    cancelEdgeHide();
    hideTab();
    // 球贴在边上收着的话先复位，否则它会停在屏幕外没人管；
    // 极简模式下不能调 restoreBall（它会把球 show 出来）
    if (hiddenEdge) {
      if (minimalMode) hiddenEdge = null;
      else restoreBall(false);
    }

    revealRects = revealLayout();
    revealProgress = 0;
    hostView(panelWindow);
    layoutView();
    setResizeLayer(false);
    if (panelView) panelView.setVisible(false);
    try {
      panelWindow.setIgnoreMouseEvents(true);
    } catch (_) {}
    applyPanelRect(revealRects.target);
    if (panelOnTop) panelWindow.setAlwaysOnTop(true, 'floating');
    pushRevealFrame(0);
    panelWindow.showInactive();
    return true;
  }

  /** 进度 0~1：半径按 smoothstep 映射，跟手但不生硬 */
  function applyRevealProgress(progress) {
    if (!revealRects || !panelWindow || panelWindow.isDestroyed()) return false;
    const p = Math.min(1, Math.max(0, Number(progress) || 0));
    revealProgress = p;
    pushRevealFrame(smoothStep(p));
    return true;
  }

  /** 拖拽中由主进程轮询调用 */
  function setCornerRevealProgress(progress) {
    if (!revealRects) return false;
    cancelRevealAnim();
    return applyRevealProgress(progress);
  }

  function animateReveal(to, done) {
    cancelRevealAnim();
    const from = revealProgress;
    const target = Math.min(1, Math.max(0, to));

    if (Math.abs(target - from) < 0.005) {
      applyRevealProgress(target);
      if (done) done();
      return;
    }

    const started = Date.now();
    revealTimer = setInterval(() => {
      const t = Math.min(1, (Date.now() - started) / REVEAL_MS);
      applyRevealProgress(from + (target - from) * easeOutCubic(t));
      if (t >= 1) {
        cancelRevealAnim();
        if (done) done();
      }
    }, REVEAL_FRAME_MS);
  }

  /** 松手：open=true 收尾到完全展开，否则缩回圆点并隐藏 */
  function endCornerReveal(open) {
    if (!revealRects) return false;
    animateReveal(open ? 1 : 0, () => {
      if (open) finishRevealOpen();
      else finishRevealClose();
    });
    return true;
  }

  function finishRevealOpen() {
    if (!revealRects || !panelWindow || panelWindow.isDestroyed()) return;
    // 先把圆铺满，再把裁切撤掉并放回网页视图 —— 顺序反了会闪一下矩形
    sendReveal({ active: false, progress: 1 });
    if (panelView) panelView.setVisible(true);
    try {
      panelWindow.setIgnoreMouseEvents(false);
    } catch (_) {}

    const { target } = revealRects;
    revealRects = null;
    revealProgress = 1;

    // 记住这次落地位置：下次用快捷键再打开时，面板出现在同一个地方
    panelSize = { width: target.width, height: target.height };
    panelPos = { x: target.x, y: target.y };
    onPanelChange({ size: { ...panelSize }, pos: { ...panelPos } });

    setResizeLayer(true);
    panelWindow.focus();
    suppressBall();
    notifyVisibility(true);
    notifyPanelRect(true);
  }

  function finishRevealClose() {
    revealRects = null;
    revealProgress = 0;
    sendReveal({ active: false, progress: 0 });
    if (panelView) panelView.setVisible(true);
    if (panelWindow && !panelWindow.isDestroyed()) {
      panelWindow.hide();
      try {
        panelWindow.setIgnoreMouseEvents(false);
      } catch (_) {}
    }
    setResizeLayer(false);
    notifyVisibility(false);
    notifyPanelRect(false);
  }

  function isRevealing() {
    return Boolean(revealRects);
  }

  /** 换触发角落：正在拖的话直接作废这次手势 */
  function setRevealCorner(corner) {
    const next = normalizeCorner(corner);
    if (next === revealCorner) return revealCorner;
    if (revealRects) {
      cancelRevealAnim();
      revealRects = null;
      revealProgress = 0;
      sendReveal({ active: false, progress: 0 });
      if (panelWindow && !panelWindow.isDestroyed()) {
        try {
          panelWindow.setIgnoreMouseEvents(false);
        } catch (_) {}
        panelWindow.hide();
      }
      if (panelView) panelView.setVisible(true);
      notifyVisibility(false);
      notifyPanelRect(false);
    }
    revealCorner = next;
    return revealCorner;
  }

  function getRevealCorner() {
    return revealCorner;
  }

  /* ---------------- 极简模式 ---------------- */

  /**
   * 极简模式：悬浮球完全隐藏（连贴边小标一起收起）。
   * 只看一个开关，不再和「面板展开临时收球」的 suppress 状态纠缠，
   * 否则关掉面板时球又会被 unsuppressBall 放回来。
   */
  function setMinimalMode(on) {
    minimalMode = Boolean(on);
    if (minimalMode) {
      cancelEdgeHide();
      hideTab();
      if (ballWindow && !ballWindow.isDestroyed() && ballWindow.isVisible()) ballWindow.hide();
    } else {
      // 之前收在边上的话，先复位（restoreBall 内部会 show），否则球会停在屏幕外
      if (hiddenEdge) restoreBall(false);
      if (
        ballWindow &&
        !ballWindow.isDestroyed() &&
        !ballSuppressed &&
        !isPanelVisible() &&
        !isMainVisible() &&
        !ballWindow.isVisible()
      ) {
        ballWindow.showInactive();
      }
    }
    return minimalMode;
  }

  function isMinimalMode() {
    return minimalMode;
  }

  /* ---------------- 球拖动 ---------------- */

  function beginDrag() {
    if (!ballWindow || ballWindow.isDestroyed()) return;

    cancelEdgeHide();
    dragging = true;

    panelWasOpenBeforeDrag = isPanelVisible();
    if (panelWasOpenBeforeDrag) hidePanel();

    dragOrigin = ballWindow.getBounds();
    dragStartCenter = { x: ballPos.x + ballSize / 2, y: ballPos.y + ballSize / 2 };
  }

  function moveDrag(dx, dy) {
    if (!ballWindow || ballWindow.isDestroyed() || !dragOrigin) return;

    // setBounds 而不是 setPosition：分数缩放下 setPosition 会让尺寸越拖越大
    placeBall(dragOrigin.x + dx, dragOrigin.y + dy);
  }

  /**
   * 结束拖动：未移动 → 视为点击；移动了 → 夹回 + 吸附 + 持久化。
   */
  function endDrag(moved) {
    dragging = false;
    if (!ballWindow || ballWindow.isDestroyed()) return { moved: false };

    dragOrigin = null;

    if (!moved) {
      dragStartCenter = null;
      // 主窗口开着时，点球 = 把主窗口叫到前面，不打断当前对话
      if (isMainVisible()) {
        mainWindow.focus();
        return { moved: false };
      }
      togglePanel();
      return { moved: false };
    }

    const workArea = currentWorkArea();
    const bounds = ballWindow.getBounds();

    // 若悬浮球正停在触发角附近，往屏幕中心方向一拉即可直接弹出对话面板并复位球
    if (dragStartCenter) {
      const startCenter = dragStartCenter;
      dragStartCenter = null;
      const endCenter = { x: bounds.x + ballSize / 2, y: bounds.y + ballSize / 2 };
      const dx = endCenter.x - startCenter.x;
      const dy = endCenter.y - startCenter.y;
      const dist = Math.hypot(dx, dy);
      const nearCornerX = revealCorner.endsWith('left')
        ? ballPos.x - workArea.x <= ballSize + 48
        : workArea.x + workArea.width - (ballPos.x + ballSize) <= ballSize + 48;
      const nearCornerY = revealCorner.startsWith('bottom')
        ? workArea.y + workArea.height - (ballPos.y + ballSize) <= ballSize + 48
        : ballPos.y - workArea.y <= ballSize + 48;
      if (
        nearCornerX &&
        nearCornerY &&
        dist >= 48 &&
        dist <= 280 &&
        cornerProgress(dx, dy, revealCorner, 110) >= 0.45
      ) {
        placeBall(ballPos.x, ballPos.y);
        panelWasOpenBeforeDrag = false;
        showPanel();
        return { moved: false, revealed: true };
      }
    }
    // 用户亲手挪过位置，之前「收在哪条边」的记忆就作废了；
    // 如果这次吸附到了新边缘，hideToEdge 会重新记下来。
    lastEdge = null;
    const clamped = geo.clampBallToWorkArea(
      { x: bounds.x, y: bounds.y, width: ballSize, height: ballSize },
      workArea
    );
    const snapped = geo.snapToEdge(
      { x: clamped.x, y: clamped.y, width: ballSize, height: ballSize },
      workArea
    );

    placeBall(snapped.x, snapped.y);
    ballPos = snapped;

    onBallPositionChange({ ...snapped });

    // 球换了地方，面板就别再赖在旧坐标上：下次展开重新贴着球
    reanchorPanel();

    // 拖动前面板是开的，拖完把它在新的位置重新打开
    if (panelWasOpenBeforeDrag) {
      panelWasOpenBeforeDrag = false;
      showPanel();
    }

    return { moved: true };
  }

  /* ---------------- 球尺寸 ---------------- */

  function setBallSize(size) {
    const next = Math.round(Number(size) || 0);
    if (!Number.isFinite(next) || next <= 0) return ballSize;
    if (next === ballSize) return ballSize;

    const centerX = ballPos.x + ballSize / 2;
    const centerY = ballPos.y + ballSize / 2;

    ballSize = next;

    const workArea = currentWorkArea();
    const wanted = {
      x: Math.round(centerX - next / 2),
      y: Math.round(centerY - next / 2),
    };
    // 换尺寸后必须整块留在工作区里，不能因为变大就跑到屏幕外
    ballPos = {
      x: Math.max(workArea.x, Math.min(wanted.x, workArea.x + workArea.width - next)),
      y: Math.max(workArea.y, Math.min(wanted.y, workArea.y + workArea.height - next)),
    };

    if (ballWindow && !ballWindow.isDestroyed()) {
      ballWindow.setBounds({ x: ballPos.x, y: ballPos.y, width: next, height: next });
    }

    if (hiddenEdge) {
      const pos = edgeGeom.hiddenPosition(hiddenEdge, ballRect(), workArea);
      placeBall(pos.x, pos.y);
      showTab(hiddenEdge);
    }

    if (isPanelVisible()) showPanel();

    onBallSizeChange(next);
    return ballSize;
  }

  /* ---------------- 剪贴板注入 ---------------- */

  /**
   * 把文本注入网页当前的输入框。
   * 注入脚本在页面上下文里跑，主进程只拿结果。
   */
  async function pasteIntoPage(text) {
    if (!panelView || panelView.webContents.isDestroyed()) {
      return { ok: false, error: 'NO_PANEL' };
    }
    const wc = panelView.webContents;

    try {
      wc.focus(); // execCommand 依赖页面焦点，不聚焦时 insertText 会静默失败
      const res = await wc.executeJavaScript(buildInjectionExpression(text), true);
      return res || { ok: false, error: 'EMPTY_RESULT' };
    } catch (err) {
      return { ok: false, error: 'EXEC_FAILED', message: String(err && err.message) };
    }
  }

  /** 当前是否停在登录页 —— 决定面板要不要提示「先登录」 */
  async function isOnSignInPage() {
    if (!panelView || panelView.webContents.isDestroyed()) return false;
    try {
      const url = panelView.webContents.getURL() || '';
      return /\/sign_in|\/login/i.test(url);
    } catch (_) {
      return false;
    }
  }

  /* ---------------- 生命周期 ---------------- */

  /* ---------------- 主题跟随 ---------------- */

  /**
   * 网页主题变了：壳层工具条、视图底色、主窗口的系统按钮配色一起切。
   * 由页面 preload 上报，不需要用户手动选深浅 —— 额头跟内容同色才叫「融为一体」。
   */
  function setTheme(dark) {
    const next = Boolean(dark);
    const changed = next !== isDarkTheme;
    isDarkTheme = next;

    const cardBg = next ? '#17171c' : '#ffffff';
    if (panelView && !panelView.webContents.isDestroyed()) {
      try {
        panelView.setBackgroundColor(cardBg);
      } catch (_) {}
    }

    for (const win of [panelWindow, mainWindow]) {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('shell:theme', next);
        } catch (_) {}
      }
    }

    // 主窗口那三个按钮是系统画的，颜色只能通过 titleBarOverlay 告知
    if (
      mainWindow &&
      !mainWindow.isDestroyed() &&
      typeof mainWindow.setTitleBarOverlay === 'function'
    ) {
      try {
        mainWindow.setTitleBarOverlay({
          color: next ? '#1c1c22' : '#ffffff',
          symbolColor: next ? '#e8e8ef' : '#1f2329',
          height: BAR_HEIGHT,
        });
      } catch (_) {}
    }

    try {
      onThemeChange(next);
    } catch (_) {}

    return changed;
  }

  /**
   * 把 Cookie 与 DOM 存储刷到磁盘。
   *
   * 为什么必须有：`app.exit()` 不会等 Chromium 的写盘队列，Windows 关机更是可能
   * 直接把进程掐掉；DeepSeek 的登录凭据就存在这个分区的 localStorage 里，
   * 没刷盘 = 每次开机都要重新登录。退出前显式 flush 一次。
   *
   * 遍历三家的分区而不是只刷当前那一个：切站点会换分区，
   * 「这次用千问、上次用豆包」时豆包的 Cookie 可能还卡在内存里没落盘，
   * 只刷当前分区等于让另外两家悄悄掉登录。
   */
  async function flushSession() {
    const sessions = new Set();

    if (panelView && panelView.webContents && !panelView.webContents.isDestroyed()) {
      try {
        sessions.add(panelView.webContents.session);
      } catch (_) {}
    }

    for (const site of SITES) {
      try {
        sessions.add(session.fromPartition(site.partition));
      } catch (_) {
        /* 分区建不出来就跳过，别让一个站点拖住退出 */
      }
    }

    try {
      sessions.add(session.defaultSession);
    } catch (_) {}

    if (!sessions.size) return false;

    try {
      await Promise.all(
        [...sessions].map((ses) =>
          Promise.all([
            Promise.resolve(ses.cookies.flushStore()),
            Promise.resolve(ses.flushStorageData()),
          ]).catch(() => null)
        )
      );
      return true;
    } catch (_) {
      return false;
    }
  }

  function destroy() {
    isQuitting = true;
    cancelEdgeHide();
    cancelRevealAnim();
    if (panelPersistTimer) {
      clearTimeout(panelPersistTimer);
      panelPersistTimer = null;
    }
    if (mainBoundsTimer) {
      clearTimeout(mainBoundsTimer);
      mainBoundsTimer = null;
    }
    if (readyFallbackTimer) {
      clearTimeout(readyFallbackTimer);
      readyFallbackTimer = null;
    }
    if (panelRectTimer) {
      clearTimeout(panelRectTimer);
      panelRectTimer = null;
    }
    panelRectListener = null;
    for (const win of [tabWindow, mainWindow, panelWindow, ballWindow]) {
      if (win && !win.isDestroyed()) {
        win.removeAllListeners('close');
        win.destroy();
      }
    }
    tabWindow = null;
    mainWindow = null;
    panelWindow = null;
    panelView = null;
    ballWindow = null;
    viewHostWindow = null;
  }

  return {
    createBall,
    createPanel,
    createPanelView,
    createMainWindow,
    /* 多 AI 站点（FR-21） */
    switchSite,
    getSiteId: () => currentSiteId,
    getSiteHome: () => currentSite().home,
    getSiteInfo: () => sitePayload(),
    layoutView,
    layoutPanelView,
    showPanel,
    hidePanel,
    togglePanel,
    isPanelVisible,
    isMainVisible,
    showMain,
    hideMain,
    toggleMain,
    beginDrag,
    moveDrag,
    endDrag,
    pasteIntoPage,
    isOnSignInPage,
    /** 网页当前状态（loading / ready / error）—— 自测里判断「什么时候测内存才有意义」 */
    getPageStatus: () => lastStatus.status,
    setBallSize,
    getBallSize: () => ballSize,
    setAutoHide,
    getAutoHide: () => autoHide,
    setTheme,
    getTheme: () => isDarkTheme,
    scheduleEdgeHide,
    hideToEdge,
    restoreBall,
    getHiddenEdge,
    getTabLayout: () => (tabLayout ? { ...tabLayout } : null),
    getTabWindow: () => tabWindow,
    setTabStyle,
    getTabStyle,
    /* 面板尺寸 / 位置 / 置顶 / 缩放 */
    getPanelSize: () => ({ ...panelSize }),
    getPanelPos: () => (panelPos ? { ...panelPos } : null),
    beginPanelResize,
    movePanelResize,
    endPanelResize,
    isPanelResizing: () => Boolean(resizeOrigin),
    setPanelOnTop,
    togglePanelOnTop,
    getPanelOnTop,
    /** 订阅面板矩形变化（工作台悬浮入口跟随面板用）；传 null 取消订阅 */
    onPanelRectChange: (cb) => {
      panelRectListener = typeof cb === 'function' ? cb : null;
      if (panelRectListener) notifyPanelRect(isPanelVisible());
    },
    setMainOnTop,
    toggleMainOnTop,
    getMainOnTop,
    /* 球的显隐（面板展开时会临时把球收起来） */
    isBallHidden,
    showBall,
    hideBall,
    isBallSuppressed: () => ballSuppressed,
    /* 极简模式：悬浮球完全隐藏，对话从所选角落拖出 */
    setMinimalMode,
    isMinimalMode,
    beginCornerReveal,
    setCornerRevealProgress,
    endCornerReveal,
    isRevealing,
    setRevealCorner,
    getRevealCorner,
    /** 把 Cookie / DOM 存储刷到磁盘：关机前不刷会丢登录态 */
    flushSession,
    getRevealState: () =>
      revealRects
        ? {
            progress: revealProgress,
            corner: revealRects.corner,
            target: { ...revealRects.target },
            origin: { ...revealRects.origin },
            maxRadius: revealRects.maxR,
            viewVisible: Boolean(panelView && panelView.getVisible && panelView.getVisible()),
          }
        : null,
    destroy,
    getBallWindow: () => ballWindow,
    getPanelWindow: () => panelWindow,
    getMainWindow: () => mainWindow,
    getPanelView: () => panelView,
    setBallPosition: (pos) => {
      ballPos = { ...pos };
      hiddenEdge = null;
      lastEdge = null;
      hideTab();
      reanchorPanel();
      placeBall(pos.x, pos.y);
    },
    getBallPosition: () => ({ ...ballPos }),
  };
}

module.exports = {
  createWindows,
  BALL_SIZE,
  BALL_BLEED,
  PANEL_WIDTH,
  PANEL_HEIGHT,
  PANEL_MIN,
  PANEL_SAFE,
  BAR_HEIGHT,
  MAIN_DEFAULT,
  MAIN_MIN,
};
