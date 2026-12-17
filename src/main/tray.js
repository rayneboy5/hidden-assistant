'use strict';

/**
 * 系统托盘（T8 / T10 / T14）
 * 边界：只构建图标与菜单，把动作转发给上层，不直接改窗口状态。
 *
 * 菜单每次右键时重建：自启勾选态、球尺寸、贴边开关都必须实时反映当前值，
 * 静态 setContextMenu 会让勾选态停留在启动那一刻（design.md ADR-8）。
 */

const path = require('path');
const { Tray, Menu, nativeImage } = require('electron');
const autolaunch = require('./autolaunch');
const { SELECT_BALL_SIZE_OPTIONS, SELECT_BALL_STYLES, CORNER_OPTIONS, CORNER_DEFAULT } = require('./state');

const ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon.png');

const MENU_LABELS = {
  openWorkbench: '打开个人工作台',
  togglePanel: '打开悬浮 AI 对话',
  openMain: '打开 AI 独立主窗口',
  panelOnTop: '小窗口置顶',
  selectionMenu: '选中文字弹出圆球',
  selectBallSize: '选区圆球大小',
  selectBallStyle: '选区圆球外观',
  cornerReveal: '边角拖出工作台',
  revealCorner: '从哪个角拖出',
  sites: 'AI 站点',
  primarySite: '主力 AI（选中文字时用它）',
  flipScreen: '屏幕上下翻转（Ctrl+Alt+↓）',
  restoreScreen: '恢复屏幕正立（Ctrl+Alt+↑）',
  autoLaunch: autolaunch.LOGIN_LABEL,
  quit: '退出',
};

function createTray(handlers) {
  let icon = nativeImage.createFromPath(ICON_PATH);

  if (icon.isEmpty()) {
    // 图标缺失时给一个空占位，避免 Tray 构造抛异常导致整个应用起不来
    icon = nativeImage.createEmpty();
  }

  const tray = new Tray(icon);
  tray.setToolTip('隐藏式个人助手');

  const currentPanelOnTop = () => (handlers.getPanelOnTop ? handlers.getPanelOnTop() : true);
  const currentSelectionMenu = () =>
    handlers.getSelectionMenu ? handlers.getSelectionMenu() !== false : true;
  const currentSelectBallSize = () =>
    handlers.getSelectBallSize ? handlers.getSelectBallSize() : 10;
  const currentCornerReveal = () =>
    handlers.getCornerReveal ? handlers.getCornerReveal() !== false : true;
  const currentSelectBallStyle = () =>
    handlers.getSelectBallStyle ? handlers.getSelectBallStyle() : 'bead';
  const currentRevealCorner = () =>
    handlers.getRevealCorner ? handlers.getRevealCorner() : CORNER_DEFAULT;
  const siteList = () => (handlers.getSites ? handlers.getSites() : []);
  const currentSite = () =>
    handlers.getActiveSite ? handlers.getActiveSite() : (siteList()[0] || {}).id;
  const currentPrimary = () =>
    handlers.getPrimarySite ? handlers.getPrimarySite() : (siteList()[0] || {}).id;
  const currentFlipped = () =>
    handlers.isScreenFlipped ? handlers.isScreenFlipped() === true : false;

  /** 每次调用都重新读状态，保证勾选态与事实一致 */
  const buildMenu = () =>
    Menu.buildFromTemplate([
      {
        label: MENU_LABELS.openWorkbench,
        click: () => handlers.openWorkbench && handlers.openWorkbench(),
      },
      { label: MENU_LABELS.togglePanel, click: () => handlers.togglePanel && handlers.togglePanel() },
      { label: MENU_LABELS.openMain, click: () => handlers.openMain && handlers.openMain() },
      { type: 'separator' },
      {
        label: MENU_LABELS.sites,
        submenu: siteList().map((s) => ({
          label: s.label,
          type: 'radio',
          checked: currentSite() === s.id,
          click: () => handlers.setActiveSite && handlers.setActiveSite(s.id),
        })),
      },
      {
        label: MENU_LABELS.primarySite,
        submenu: siteList().map((s) => ({
          label: s.label,
          type: 'radio',
          checked: currentPrimary() === s.id,
          click: () => handlers.setPrimarySite && handlers.setPrimarySite(s.id),
        })),
      },
      { type: 'separator' },
      {
        label: MENU_LABELS.panelOnTop,
        type: 'checkbox',
        checked: currentPanelOnTop(),
        click: (item) => {
          const actual = handlers.setPanelOnTop ? handlers.setPanelOnTop(item.checked) : item.checked;
          item.checked = actual !== false;
        },
      },
      { type: 'separator' },
      {
        label: MENU_LABELS.selectionMenu,
        type: 'checkbox',
        checked: currentSelectionMenu(),
        click: (item) => {
          const actual = handlers.setSelectionMenu
            ? handlers.setSelectionMenu(item.checked)
            : item.checked;
          item.checked = actual !== false;
        },
      },
      {
        label: MENU_LABELS.selectBallSize,
        submenu: SELECT_BALL_SIZE_OPTIONS.map((opt) => ({
          label: `${opt.label}（${opt.size}px）`,
          type: 'radio',
          checked: currentSelectBallSize() === opt.size,
          click: () => handlers.setSelectBallSize && handlers.setSelectBallSize(opt.size),
        })),
      },
      ...(handlers.radialMenu ? [handlers.radialMenu()] : []),
      {
        label: MENU_LABELS.selectBallStyle,
        submenu: SELECT_BALL_STYLES.map((opt) => ({
          label: opt.label,
          type: 'radio',
          checked: currentSelectBallStyle() === opt.value,
          click: () => handlers.setSelectBallStyle && handlers.setSelectBallStyle(opt.value),
        })),
      },
      { type: 'separator' },
      {
        label: MENU_LABELS.cornerReveal,
        type: 'checkbox',
        checked: currentCornerReveal(),
        click: (item) => {
          const actual = handlers.setCornerReveal
            ? handlers.setCornerReveal(item.checked)
            : item.checked;
          item.checked = actual !== false;
        },
      },
      {
        label: MENU_LABELS.revealCorner,
        submenu: CORNER_OPTIONS.map((opt) => ({
          label: opt.label,
          type: 'radio',
          checked: currentRevealCorner() === opt.value,
          click: () => handlers.setRevealCorner && handlers.setRevealCorner(opt.value),
        })),
      },
      { type: 'separator' },
      {
        label: MENU_LABELS.flipScreen,
        type: 'checkbox',
        checked: currentFlipped(),
        click: () => {
          // 勾选态由下一次右键重建时从实际状态读，这里不强行改 item.checked：
          // 翻转是异步的，菜单这会儿已经关掉了
          if (handlers.toggleScreenFlip) handlers.toggleScreenFlip();
        },
      },
      {
        label: MENU_LABELS.restoreScreen,
        click: () => handlers.restoreScreen && handlers.restoreScreen(),
      },
      { type: 'separator' },
      {
        label: MENU_LABELS.autoLaunch,
        type: 'checkbox',
        checked: autolaunch.isEnabled(),
        click: (item) => {
          const actual = autolaunch.setEnabled(item.checked);
          // 写注册表失败时把勾选态改回真实值，不让用户误以为设置成功
          item.checked = actual;
          if (handlers.onAutoLaunchChange) handlers.onAutoLaunchChange(actual);
        },
      },
      { type: 'separator' },
      { label: MENU_LABELS.quit, click: () => handlers.quit() },
    ]);

  // 左键单击托盘 = 切换个人工作台
  tray.on('click', () => (handlers.openWorkbench ? handlers.openWorkbench() : handlers.togglePanel()));

  // 右键时现构建菜单再弹出，保证勾选态是「此刻」的。
  // 注意：不能同时用 setContextMenu，否则系统会自己再弹一次，出现两个菜单。
  tray.on('right-click', () => {
    tray.popUpContextMenu(buildMenu());
  });

  return {
    tray,
    labels: MENU_LABELS,
    buildMenu,
    /** 供自测读取当前菜单结构 */
    getMenu: () => buildMenu(),
  };
}

module.exports = { createTray, MENU_LABELS, ICON_PATH };
