'use strict';

/**
 * 隐秘股票窗口 + 迷你桌面浮窗
 *
 * 三块能力：
 *   1. 全局作弊码唤出/瞬藏（默认输入 gupiao，复用 selection.js 里的 uiohook 单例）
 *   2. 隐秘选股面板（skipTaskbar + 无边框 + 默认防截屏保护 setContentProtection）
 *   3. 极致微型悬浮球（76×24px，接近任务栏日期数字尺寸，红涨绿跌，任意拖放）
 */

const fs = require('fs');
const path = require('path');
const { BrowserWindow, ipcMain, Menu, screen } = require('electron');
const stockApi = require('./stock-api');

const PANEL_W = 360;
const PANEL_H = 490;
const MINI_W = 76;
const MINI_H = 24;
const POLL_MS = 5000;
const CHEAT_TIMEOUT_MS = 2200;
const DEFAULT_CHEAT = 'gupiao';
const DEFAULT_WATCHLIST = [{ symbol: 'sh000001', name: '上证指数' }];

function normalizeCheatCode(val) {
  const clean = String(val || '')
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '');
  if (clean.length < 3 || clean.length > 16) return DEFAULT_CHEAT;
  return clean;
}

function defaultConfig() {
  return {
    cheatCode: DEFAULT_CHEAT,
    cheatEnabled: true,
    contentProtection: true,
    transparentPill: false,
    activeSymbol: DEFAULT_WATCHLIST[0].symbol,
    miniPos: null,
    watchlist: DEFAULT_WATCHLIST.map((item) => ({ ...item })),
  };
}

function createStealthStock(options = {}) {
  const userDataDir = options.userDataDir || process.cwd();
  const rendererRoot = options.rendererRoot || path.join(__dirname, '..', 'renderer');
  const preloadRoot = options.preloadRoot || path.join(__dirname, '..', 'preload');
  const onCheatToggle = typeof options.onCheatToggle === 'function' ? options.onCheatToggle : () => {};

  const configPath = path.join(userDataDir, 'stealth-stock.json');

  let config = loadConfig();
  let panelWin = null;
  let miniWin = null;
  let quotes = {};
  let pollTimer = null;
  let pollingBusy = false;
  let lastError = '';
  let lastUpdatedAt = 0;

  let keyBuffer = '';
  let lastKeyAt = 0;
  let keyMap = null;

  let miniDragOrigin = null;
  let miniSizeGuardAt = 0;
  let destroyed = false;

  /* ---------------- 持久化 ---------------- */

  function normalizeWatchlist(list) {
    if (!Array.isArray(list)) return DEFAULT_WATCHLIST.map((x) => ({ ...x }));
    const out = [];
    const seen = new Set();
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      const symbol = stockApi.normalizeSymbol(item.symbol);
      if (!symbol || seen.has(symbol)) continue;
      seen.add(symbol);
      out.push({
        symbol,
        name: String(item.name || symbol.toUpperCase()).trim().slice(0, 40),
      });
    }
    return out;
  }

  function loadConfig() {
    const base = defaultConfig();
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return base;
      const watchlist = normalizeWatchlist(parsed.watchlist);
      const activeRaw = stockApi.normalizeSymbol(parsed.activeSymbol);
      const activeSymbol =
        watchlist.some((w) => w.symbol === activeRaw)
          ? activeRaw
          : (watchlist[0] && watchlist[0].symbol) || '';

      let miniPos = null;
      if (
        parsed.miniPos &&
        Number.isFinite(parsed.miniPos.x) &&
        Number.isFinite(parsed.miniPos.y)
      ) {
        miniPos = {
          x: Math.round(parsed.miniPos.x),
          y: Math.round(parsed.miniPos.y),
        };
      }

      return {
        cheatCode: normalizeCheatCode(parsed.cheatCode),
        cheatEnabled: parsed.cheatEnabled !== false,
        contentProtection: parsed.contentProtection !== false,
        transparentPill: Boolean(parsed.transparentPill),
        activeSymbol,
        miniPos,
        watchlist,
      };
    } catch (_) {
      return base;
    }
  }

  function saveConfig() {
    try {
      fs.mkdirSync(path.dirname(configPath), { recursive: true });
      const tmp = `${configPath}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(config, null, 2), 'utf8');
      fs.renameSync(tmp, configPath);
      return true;
    } catch (_) {
      return false;
    }
  }

  /* ---------------- 窗口保护与快照 ---------------- */

  function applyContentProtection(win) {
    if (!win || win.isDestroyed()) return;
    if (typeof win.setContentProtection === 'function') {
      try {
        win.setContentProtection(Boolean(config.contentProtection));
      } catch (_) {}
    }
  }

  function stateSnapshot() {
    return {
      cheatCode: config.cheatCode,
      cheatEnabled: config.cheatEnabled,
      contentProtection: config.contentProtection,
      transparentPill: config.transparentPill,
      activeSymbol: config.activeSymbol,
      watchlist: config.watchlist.map((item) => ({ ...item })),
      quotes: { ...quotes },
      lastError,
      lastUpdatedAt,
    };
  }

  function miniSnapshot() {
    const active =
      config.watchlist.find((w) => w.symbol === config.activeSymbol) ||
      config.watchlist[0] ||
      null;
    const q = active ? quotes[active.symbol] || null : null;
    return {
      symbol: active ? active.symbol : '',
      name: (q && q.name) || (active && active.name) || '暂无自选',
      price: q && Number.isFinite(q.price) ? q.price : null,
      change: q && Number.isFinite(q.change) ? q.change : 0,
      changePct: q && Number.isFinite(q.changePct) ? q.changePct : 0,
      trend: (q && q.trend) || 'flat',
      transparentPill: config.transparentPill,
      hasWatchlist: config.watchlist.length > 0,
    };
  }

  function pushState() {
    if (panelWin && !panelWin.isDestroyed()) {
      try {
        panelWin.webContents.send('stock:state-update', stateSnapshot());
      } catch (_) {}
    }
    pushMiniState();
  }

  function pushMiniState() {
    if (miniWin && !miniWin.isDestroyed()) {
      try {
        miniWin.webContents.send('stock-mini:state', miniSnapshot());
      } catch (_) {}
    }
  }

  /* ---------------- 主面板窗口 ---------------- */

  function createPanelWindow() {
    if (panelWin && !panelWin.isDestroyed()) return panelWin;

    panelWin = new BrowserWindow({
      width: PANEL_W,
      height: PANEL_H,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: false,
      alwaysOnTop: true,
      backgroundColor: '#00000000',
      title: 'S',
      webPreferences: {
        preload: path.join(preloadRoot, 'stock-panel.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    panelWin.setAlwaysOnTop(true, 'floating');
    applyContentProtection(panelWin);
    panelWin.loadFile(path.join(rendererRoot, 'stock-panel', 'index.html'));

    panelWin.webContents.on('did-finish-load', () => {
      pushState();
    });

    panelWin.on('close', (event) => {
      if (destroyed) return;
      event.preventDefault();
      hidePanel();
    });

    panelWin.on('closed', () => {
      panelWin = null;
      syncPolling();
    });

    return panelWin;
  }

  /* ---------------- 迷你悬浮球（日期数字大小） ---------------- */

  function clampMiniToDisplay(pos) {
    let display;
    try {
      display = screen.getDisplayNearestPoint({
        x: Math.round(pos.x + MINI_W / 2),
        y: Math.round(pos.y + MINI_H / 2),
      });
    } catch (_) {
      display = screen.getPrimaryDisplay();
    }
    const b = display.bounds;
    const x = Math.max(b.x, Math.min(Math.round(pos.x), b.x + b.width - MINI_W));
    const y = Math.max(b.y, Math.min(Math.round(pos.y), b.y + b.height - MINI_H));
    return { x, y };
  }

  function resolveMiniPosition() {
    if (config.miniPos) return clampMiniToDisplay(config.miniPos);
    const b = screen.getPrimaryDisplay().bounds;
    // 默认贴近右下角任务栏时间/日期区域左侧
    return clampMiniToDisplay({
      x: b.x + b.width - MINI_W - 140,
      y: b.y + b.height - MINI_H - 12,
    });
  }

  function placeMini(x, y) {
    if (!miniWin || miniWin.isDestroyed()) return;
    miniWin.setBounds({
      x: Math.round(x),
      y: Math.round(y),
      width: MINI_W,
      height: MINI_H,
    });
  }

  function createMiniWindow() {
    if (miniWin && !miniWin.isDestroyed()) return miniWin;

    const pos = resolveMiniPosition();
    miniWin = new BrowserWindow({
      x: pos.x,
      y: pos.y,
      width: MINI_W,
      height: MINI_H,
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
      backgroundColor: '#00000000',
      title: 'S',
      webPreferences: {
        preload: path.join(preloadRoot, 'stock-mini.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    // pop-up-menu 层级可置于 Windows 任务栏之上，允许放在日期数字旁边
    miniWin.setAlwaysOnTop(true, 'pop-up-menu');
    miniWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
    applyContentProtection(miniWin);
    miniWin.loadFile(path.join(rendererRoot, 'stock-mini', 'index.html'));

    miniWin.webContents.on('did-finish-load', () => {
      pushMiniState();
    });

    miniWin.on('resize', () => {
      if (!miniWin || miniWin.isDestroyed()) return;
      if (Date.now() < miniSizeGuardAt) return;
      const b = miniWin.getBounds();
      if (Math.abs(b.width - MINI_W) <= 2 && Math.abs(b.height - MINI_H) <= 2) return;
      miniSizeGuardAt = Date.now() + 120;
      placeMini(b.x, b.y);
    });

    miniWin.on('closed', () => {
      miniWin = null;
      syncPolling();
    });

    return miniWin;
  }

  /* ---------------- 显隐与行情轮询 ---------------- */

  function isPanelVisible() {
    return Boolean(panelWin && !panelWin.isDestroyed() && panelWin.isVisible());
  }

  function isMiniVisible() {
    return Boolean(miniWin && !miniWin.isDestroyed() && miniWin.isVisible());
  }

  function showPanel() {
    if (destroyed) return false;
    const win = createPanelWindow();
    if (isMiniVisible()) miniWin.hide();

    try {
      const wa = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
      const x = Math.round(wa.x + (wa.width - PANEL_W) / 2);
      const y = Math.round(wa.y + (wa.height - PANEL_H) / 2);
      win.setBounds({ x, y, width: PANEL_W, height: PANEL_H });
    } catch (_) {
      win.center();
    }

    applyContentProtection(win);
    win.setAlwaysOnTop(true, 'floating');
    win.show();
    win.focus();
    pushState();
    syncPolling();
    return true;
  }

  function hidePanel() {
    if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) {
      panelWin.hide();
    }
    syncPolling();
  }

  function showMini() {
    if (destroyed) return false;
    const win = createMiniWindow();
    hidePanel();
    const pos = resolveMiniPosition();
    placeMini(pos.x, pos.y);
    applyContentProtection(win);
    win.setAlwaysOnTop(true, 'pop-up-menu');
    win.showInactive();
    pushMiniState();
    syncPolling();
    return true;
  }

  function hideAll() {
    if (panelWin && !panelWin.isDestroyed() && panelWin.isVisible()) {
      panelWin.hide();
    }
    if (miniWin && !miniWin.isDestroyed() && miniWin.isVisible()) {
      miniWin.hide();
    }
    syncPolling();
  }

  async function refreshQuotes() {
    if (destroyed || pollingBusy) return quotes;
    const symbols = config.watchlist.map((w) => w.symbol);
    if (!symbols.length) {
      quotes = {};
      lastError = '';
      pushState();
      return quotes;
    }

    pollingBusy = true;
    try {
      const next = await stockApi.fetchQuotes(symbols);
      if (Object.keys(next).length > 0) {
        quotes = { ...quotes, ...next };
        lastError = '';
        lastUpdatedAt = Date.now();
        let nameChanged = false;
        for (const item of config.watchlist) {
          const q = next[item.symbol];
          if (q && q.name && item.name === item.symbol.toUpperCase()) {
            item.name = q.name;
            nameChanged = true;
          }
        }
        if (nameChanged) saveConfig();
      }
    } catch (err) {
      lastError = String((err && err.message) || '行情请求失败');
    } finally {
      pollingBusy = false;
      pushState();
    }
    return quotes;
  }

  function syncPolling() {
    const active = !destroyed && (isPanelVisible() || isMiniVisible());
    if (active) {
      refreshQuotes().catch(() => {});
      if (!pollTimer) {
        pollTimer = setInterval(() => {
          refreshQuotes().catch(() => {});
        }, POLL_MS);
      }
    } else if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
  }

  /* ---------------- 迷你球拖拽 ---------------- */

  function beginMiniDrag() {
    if (!miniWin || miniWin.isDestroyed()) return;
    miniDragOrigin = {
      cursor: screen.getCursorScreenPoint(),
      bounds: miniWin.getBounds(),
    };
  }

  function moveMiniDrag() {
    if (!miniWin || miniWin.isDestroyed() || !miniDragOrigin) return;
    const cur = screen.getCursorScreenPoint();
    const dx = cur.x - miniDragOrigin.cursor.x;
    const dy = cur.y - miniDragOrigin.cursor.y;
    placeMini(miniDragOrigin.bounds.x + dx, miniDragOrigin.bounds.y + dy);
  }

  function endMiniDrag(moved) {
    if (!miniWin || miniWin.isDestroyed()) {
      miniDragOrigin = null;
      return;
    }
    const origin = miniDragOrigin;
    miniDragOrigin = null;
    if (!moved && origin) {
      placeMini(origin.bounds.x, origin.bounds.y);
      return;
    }
    const b = miniWin.getBounds();
    const clamped = clampMiniToDisplay({ x: b.x, y: b.y });
    placeMini(clamped.x, clamped.y);
    config.miniPos = clamped;
    saveConfig();
  }

  /* ---------------- 全局作弊码检测 ---------------- */

  function ensureKeyMap(UiohookKey) {
    if (keyMap || !UiohookKey) return keyMap;
    keyMap = new Map();
    const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
    for (const ch of letters) {
      if (UiohookKey[ch] !== undefined) keyMap.set(UiohookKey[ch], ch.toLowerCase());
    }
    for (let i = 0; i <= 9; i += 1) {
      const k = String(i);
      if (UiohookKey[k] !== undefined) keyMap.set(UiohookKey[k], k);
      if (UiohookKey['Numpad' + k] !== undefined) keyMap.set(UiohookKey['Numpad' + k], k);
    }
    return keyMap;
  }

  function triggerByCheatCode() {
    if (isPanelVisible()) {
      hideAll();
      return;
    }
    showPanel();
  }

  function handleKeyDown(e, UiohookKey) {
    if (destroyed || !config.cheatEnabled || !e || !UiohookKey) return;
    if (e.ctrlKey || e.altKey || e.metaKey) return;
    // 在股票面板内输入搜股/改作弊码时，不截胡按键做作弊码切换
    if (panelWin && !panelWin.isDestroyed() && panelWin.isFocused()) return;

    const now = Date.now();
    if (now - lastKeyAt > CHEAT_TIMEOUT_MS) keyBuffer = '';
    lastKeyAt = now;

    if (e.keycode === UiohookKey.Backspace) {
      keyBuffer = keyBuffer.slice(0, -1);
      return;
    }

    const map = ensureKeyMap(UiohookKey);
    const ch = map && map.get(e.keycode);
    if (!ch) {
      // 忽略 Shift/CapsLock 等修饰键，其余非字母数字键清零缓冲避免跨词误匹配
      if (
        e.keycode !== UiohookKey.Shift &&
        e.keycode !== UiohookKey.ShiftRight &&
        e.keycode !== UiohookKey.CapsLock
      ) {
        keyBuffer = '';
      }
      return;
    }

    keyBuffer = (keyBuffer + ch).slice(-24);
    if (keyBuffer.endsWith(config.cheatCode)) {
      keyBuffer = '';
      triggerByCheatCode();
    }
  }

  /* ---------------- 动作与 IPC ---------------- */

  function selectStock(symbol) {
    const norm = stockApi.normalizeSymbol(symbol);
    if (!norm || !config.watchlist.some((w) => w.symbol === norm)) return false;
    config.activeSymbol = norm;
    saveConfig();
    pushState();
    return true;
  }

  function cycleStock(delta) {
    if (config.watchlist.length <= 1) return;
    const idx = config.watchlist.findIndex((w) => w.symbol === config.activeSymbol);
    const step = delta >= 0 ? 1 : -1;
    const nextIdx =
      idx < 0
        ? 0
        : (idx + step + config.watchlist.length) % config.watchlist.length;
    config.activeSymbol = config.watchlist[nextIdx].symbol;
    saveConfig();
    pushState();
  }

  function updateConfig(patch) {
    if (!patch || typeof patch !== 'object') return stateSnapshot();
    let cheatChanged = false;
    if (patch.cheatCode !== undefined) {
      config.cheatCode = normalizeCheatCode(patch.cheatCode);
    }
    if (typeof patch.cheatEnabled === 'boolean') {
      config.cheatEnabled = patch.cheatEnabled;
      cheatChanged = true;
    }
    if (typeof patch.contentProtection === 'boolean') {
      config.contentProtection = patch.contentProtection;
      applyContentProtection(panelWin);
      applyContentProtection(miniWin);
    }
    if (typeof patch.transparentPill === 'boolean') {
      config.transparentPill = patch.transparentPill;
    }
    saveConfig();
    pushState();
    if (cheatChanged) onCheatToggle();
    return stateSnapshot();
  }

  function showMiniContextMenu() {
    if (!miniWin || miniWin.isDestroyed()) return;
    const items = [
      { label: '展开自选列表', click: () => showPanel() },
      {
        label: '切换显示股票',
        submenu: config.watchlist.length
          ? config.watchlist.map((item) => ({
              label: `${item.name} (${item.symbol.toUpperCase()})`,
              type: 'radio',
              checked: item.symbol === config.activeSymbol,
              click: () => selectStock(item.symbol),
            }))
          : [{ label: '暂无自选股票', enabled: false }],
      },
      { type: 'separator' },
      {
        label: '纯数字透明样式',
        type: 'checkbox',
        checked: config.transparentPill,
        click: (menuItem) => updateConfig({ transparentPill: menuItem.checked }),
      },
      {
        label: '防截屏/录屏保护',
        type: 'checkbox',
        checked: config.contentProtection,
        click: (menuItem) => updateConfig({ contentProtection: menuItem.checked }),
      },
      { type: 'separator' },
      { label: `一键隐藏（输入 ${config.cheatCode} 唤出）`, click: () => hideAll() },
    ];
    Menu.buildFromTemplate(items).popup({ window: miniWin });
  }

  function registerIpc() {
    ipcMain.handle('stock:state', () => stateSnapshot());

    ipcMain.handle('stock:search', async (_event, query) => {
      try {
        return { ok: true, results: await stockApi.searchStocks(query) };
      } catch (err) {
        return { ok: false, results: [], error: String((err && err.message) || '搜索失败') };
      }
    });

    ipcMain.handle('stock:add', async (_event, payload) => {
      const raw = typeof payload === 'string' ? payload : payload && payload.symbol;
      const symbol = stockApi.normalizeSymbol(raw);
      if (!symbol) return { ok: false, error: '未识别的股票代码' };

      const name = String((payload && payload.name) || symbol.toUpperCase()).trim().slice(0, 40);
      if (!config.watchlist.some((w) => w.symbol === symbol)) {
        config.watchlist.unshift({ symbol, name });
      }
      config.activeSymbol = symbol;
      saveConfig();
      pushState();
      await refreshQuotes();
      return { ok: true, state: stateSnapshot() };
    });

    ipcMain.handle('stock:remove', (_event, symbol) => {
      const norm = stockApi.normalizeSymbol(symbol);
      config.watchlist = config.watchlist.filter((w) => w.symbol !== norm);
      if (config.activeSymbol === norm) {
        config.activeSymbol = (config.watchlist[0] && config.watchlist[0].symbol) || '';
      }
      saveConfig();
      pushState();
      return { ok: true, state: stateSnapshot() };
    });

    ipcMain.handle('stock:select', (_event, symbol) => {
      const ok = selectStock(symbol);
      return { ok, state: stateSnapshot() };
    });

    ipcMain.handle('stock:refresh', async () => {
      await refreshQuotes();
      return { ok: true, state: stateSnapshot() };
    });

    ipcMain.on('stock:shrink', () => showMini());
    ipcMain.on('stock:hide', () => hideAll());

    ipcMain.handle('stock:config', (_event, patch) => ({
      ok: true,
      state: updateConfig(patch),
    }));

    ipcMain.on('stock-mini:drag-start', () => beginMiniDrag());
    ipcMain.on('stock-mini:drag-move', () => moveMiniDrag());
    ipcMain.on('stock-mini:drag-end', (_event, payload) => {
      endMiniDrag(Boolean(payload && payload.moved));
    });
    ipcMain.on('stock-mini:expand', () => showPanel());
    ipcMain.on('stock-mini:cycle', (_event, payload) => {
      cycleStock(Number(payload && payload.delta) || 1);
    });
    ipcMain.on('stock-mini:context-menu', () => showMiniContextMenu());
  }

  function destroy() {
    destroyed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    for (const win of [panelWin, miniWin]) {
      if (win && !win.isDestroyed()) {
        win.removeAllListeners('close');
        win.destroy();
      }
    }
    panelWin = null;
    miniWin = null;
  }

  return {
    registerIpc,
    handleKeyDown,
    showPanel,
    showMini,
    hideAll,
    isCheatEnabled: () => config.cheatEnabled,
    getPanelWindow: () => panelWin,
    getMiniWindow: () => miniWin,
    destroy,
  };
}

module.exports = {
  createStealthStock,
  normalizeCheatCode,
  PANEL_W,
  PANEL_H,
  MINI_W,
  MINI_H,
};
