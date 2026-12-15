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
const { BALL_SIZE_OPTIONS, TAB_STYLES, SELECT_BALL_SIZE_OPTIONS } = require('./state');
const { SELECT_BALL_STYLES, CORNER_OPTIONS, CORNER_DEFAULT } = require('./state');

const ICON_PATH = path.join(__dirname, '..', '..', 'assets', 'icon.png');

const MENU_LABELS = {
  openWorkbench: '打开 Saint 的工作台',
  openMain: '打开主窗口',
  togglePanel: '打开对话面板',
  toggleBall: '显示悬浮球',
  ballSize: '悬浮球大小',
  tabStyle: '贴边小标风格',
  autoHide: '贴边自动收起',
  panelOnTop: '小窗口置顶',
  selectionMenu: '选中文字弹出圆球',
  selectBallSize: '选区圆球大小',
  selectBallStyle: '选区圆球外观',
  minimalMode: '极简模式（完全隐藏悬浮球）',
  cornerReveal: '边角拖出对话',
  revealCorner: '从哪个角拖出',
  sites: 'AI 站点',
  primarySite: '主力 AI（选中文字时用它）',
  flipScreen: '屏幕上下翻转（Ctrl+Alt+↓）',
  restoreScreen: '恢复屏幕正立（Ctrl+Alt+↑）',
  autoLaunch: autolaunch.LOGIN_LABEL,
  resetPosition: '重置位置',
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

  const currentSize = () => (handlers.getBallSize ? handlers.getBallSize() : 72);
  const currentTabStyle = () => (handlers.getTabStyle ? handlers.getTabStyle() : 'solid');
  const currentAutoHide = () => (handlers.getAutoHide ? handlers.getAutoHide() : true);
  const currentPanelOnTop = () => (handlers.getPanelOnTop ? handlers.getPanelOnTop() : true);
  const currentSelectionMenu = () =>
    handlers.getSelectionMenu ? handlers.getSelectionMenu() !== false : true;
  const currentSelectBallSize = () =>
    handlers.getSelectBallSize ? handlers.getSelectBallSize() : 10;
  const currentMinimalMode = () =>
    handlers.getMinimalMode ? handlers.getMinimalMode() === true : false;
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
      { type: 'separator' },
      { label: MENU_LABELS.openMain, click: () => handlers.openMain && handlers.openMain() },
      { label: MENU_LABELS.togglePanel, click: () => handlers.togglePanel() },
      { label: MENU_LABELS.toggleBall, click: () => handlers.toggleBall() },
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
        label: MENU_LABELS.ballSize,
        submenu: [
          ...BALL_SIZE_OPTIONS.map((opt) => ({
            label: `${opt.label}（${opt.size}px）`,
            type: 'radio',
            checked: currentSize() === opt.size,
            click: () => handlers.setBallSize && handlers.setBallSize(opt.size),
          })),
          { type: 'separator' },
          {
            label: '更小一点（球上 Ctrl+滚轮）',
            click: () => handlers.setBallSize && handlers.setBallSize(currentSize() - 4),
          },
          {
            label: '更大一点（球上 Ctrl+滚轮）',
            click: () => handlers.setBallSize && handlers.setBallSize(currentSize() + 4),
          },
        ],
      },
      {
        label: MENU_LABELS.tabStyle,
        submenu: TAB_STYLES.map((opt) => ({
          label: opt.label,
          type: 'radio',
          checked: currentTabStyle() === opt.value,
          click: () => handlers.setTabStyle && handlers.setTabStyle(opt.value),
        })),
      },
      {
        label: MENU_LABELS.autoHide,
        type: 'checkbox',
        checked: currentAutoHide(),
        click: (item) => {
          const actual = handlers.setAutoHide ? handlers.setAutoHide(item.checked) : item.checked;
          item.checked = actual !== false;
        },
      },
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
        label: MENU_LABELS.minimalMode,
        type: 'checkbox',
        checked: currentMinimalMode(),
        click: (item) => {
          const actual = handlers.setMinimalMode
            ? handlers.setMinimalMode(item.checked)
            : item.checked;
          item.checked = actual === true;
        },
      },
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
      { label: MENU_LABELS.resetPosition, click: () => handlers.resetPosition() },
      { type: 'separator' },
      { label: MENU_LABELS.quit, click: () => handlers.quit() },
    ]);

  // 左键单击托盘 = 切换面板，符合大多数人的直觉
  tray.on('click', () => handlers.togglePanel());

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
