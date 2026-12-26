'use strict';

/**
 * 工作台模块
 *
 * 两样东西：
 *  1. 悬浮入口（sidebar）：一个 54×108 的透明小窗，贴在对话面板的**左边**，
 *     面板开它就在、面板关它就藏，面板移动它跟着走。
 *  2. 工作台窗口（workbench）：点入口打开的无边框窗口，加载 renderer/workbench。
 *
 * 为什么入口必须是独立窗口：面板是 BrowserWindow，里面的 DOM 无法画出窗口边界，
 * 想「挂在面板外面」只能再开一个窗口，由主进程算坐标。
 */

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow, ipcMain, screen, shell, dialog, Notification, clipboard } = require('electron');
const dataApi = require('./data');
const reminderApi = require('./reminder');
const kanbanApi = require('./kanban');
const cloudSyncApi = require('./cloud-sync');
const passwordVaultApi = require('./password-vault');
const projectScanner = require('./project-scanner');
const projectGitSyncApi = require('./project-git-sync');

const SIDEBAR_W = 54;
const SIDEBAR_H = 108;
/** 入口与面板之间的缝 —— 面板圆角 16，留 10 看起来才像「贴着的」而不是「撞上的」 */
const SIDEBAR_GAP = 10;
/** 与面板顶部对齐时下移一点，视觉重心跟工具条同高 */
const SIDEBAR_TOP_OFFSET = 14;

const WORKBENCH_W = 1120;
const WORKBENCH_H = 760;
const WORKBENCH_MIN_W = 920;
const WORKBENCH_MIN_H = 620;

const IS_WIN = process.platform === 'win32';

function createWorkbench(options) {
  const opts = options || {};
  const rendererRoot = opts.rendererRoot;
  const preloadRoot = opts.preloadRoot;
  const getAppVersion = opts.getAppVersion || (() => '0.0.0');
  const onOpenChat = opts.onOpenChat || (() => {});
  const onOpenProject = opts.onOpenProject || (() => {});
  const projectRoot = opts.projectRoot || path.join(__dirname, '..', '..');
  /** 知识库扫的是工作区根，不是项目根 —— 笔记、记忆都在项目外面 */
  const kbRoot = opts.kbRoot || path.dirname(projectRoot);
  const userDataDir = opts.userDataDir || projectRoot;
  const packaged = Boolean(opts.packaged);

  // 打包版的知识库目录先建出来，否则用户点进「知识库」只看到一片空白
  if (packaged) {
    try {
      fs.mkdirSync(kbRoot, { recursive: true });
      const seed = path.join(kbRoot, '从这里开始.md');
      const hasDoc = fs
        .readdirSync(kbRoot)
        .some((name) => /\.(md|markdown|txt)$/i.test(name));
      if (!hasDoc && !fs.existsSync(seed)) {
        fs.writeFileSync(
          seed,
          [
            '# 从这里开始',
            '',
            '这个文件夹是「Saint 的工作台 → 知识库」的检索范围。',
            '把 Markdown 或 txt 笔记放进来，就能在工作台里按标题和正文搜到（子文件夹也会扫，最多 400 篇）。',
            '',
            '## 建议结构',
            '',
            '- `质量/` —— MES 缺陷分析、客户投诉、8D 报告',
            '- `项目/` —— 各项目的说明与交接文档',
            '- `随手记/` —— 临时笔记',
            '',
            '> 这篇说明可以删，删了不影响使用。',
          ].join('\n'),
          'utf8'
        );
      }
    } catch (_) {
      /* 建不了也不影响其他功能 */
    }
  }

  let sidebar = null;
  let win = null;
  let panelState = null;
  let placeTimer = null;
  let sidebarVisible = false;
  let isDarkTheme = false;
  let lastBadgeCount = 0;
  /** 首次打开时贴着面板摆一次；之后用户自己挪过就尊重他的位置 */
  let placedOnce = false;
  let revealingCorner = false;
  let lastAutoScanAt = 0;

  /* ---------------- 提醒 ----------------
   * 定时任务把数据推到本地接收端（HTTP 或收件箱文件），这里负责落库、
   * 跑规则、每天到点弹一次汇总。通知点击直接打开工作台。
   */
  const reminderStore = reminderApi.createStore({
    userDataDir,
    digestTime: opts.digestTime || 830,
    port: opts.reminderPort || 17321,
    onNotify: (payload) => {
      try {
        if (!Notification.isSupported()) return;
        const notice = new Notification({
          title: payload.title || '工作台提醒',
          body: payload.body || '',
          silent: false,
        });
        notice.on('click', () => show());
        notice.show();
      } catch (_) {
        /* 系统关掉了通知权限就不弹，界面里照样能看到 */
      }
    },
    onOpen: () => show(),
  });

  const kanbanStore = kanbanApi.createKanbanStore({ userDataDir });
  let vaultClipboardTimer = null;
  const passwordVault = passwordVaultApi.createPasswordVault({
    userDataDir,
    onLock: (payload) => {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('workbench:vault-locked', payload || { reason: 'manual', status: passwordVault.getStatus() });
        } catch (_) {}
      }
    },
  });
  const cloudSync = cloudSyncApi.createCloudSync({
    userDataDir,
    kbRoot,
    kanbanStore,
    passwordVault,
  });
  const projectGitSync = projectGitSyncApi.createProjectGitSync({
    userDataDir,
    writeClipboard: (text) => clipboard.writeText(String(text || '')),
    getProjectsRoot: () => projectScanner.getProjectsRoot(app),
  });

  function enrichKanbanSnap(snap) {
    if (!snap || !Array.isArray(snap.projects)) return snap;
    const scanCfg = projectScanner.getScanConfig(app);
    const curDeviceId = scanCfg.deviceId;
    return {
      ...snap,
      currentDevice: {
        deviceId: curDeviceId,
        deviceName: scanCfg.deviceName,
        scanRoots: scanCfg.scanRoots,
      },
      projects: snap.projects.map((p) => {
        const devEntry = p && p.devices && p.devices[curDeviceId];
        const dirPath = String((devEntry && devEntry.dirPath) || (p && p.dirPath) || '').trim();
        const dirExists = Boolean(dirPath && fs.existsSync(dirPath));
        const quick = dirExists
          ? projectGitSyncApi.inspectProjectQuickSyncMeta(dirPath)
          : { hasGit: false, hasRemote: false, remoteUrl: '', branch: '', hasHandoff: false };
        return {
          ...p,
          dirPath,
          gitSync: {
            dirExists,
            hasGit: quick.hasGit,
            hasRemote: quick.hasRemote || Boolean(p.gitRemoteUrl),
            remoteUrl: quick.remoteUrl || p.gitRemoteUrl || '',
            branch: quick.branch || '',
            hasHandoff: quick.hasHandoff,
          },
        };
      }),
    };
  }

  /* ---------------- 悬浮入口 ---------------- */

  function createSidebar() {
    if (sidebar && !sidebar.isDestroyed()) return sidebar;

    sidebar = new BrowserWindow({
      width: SIDEBAR_W,
      height: SIDEBAR_H,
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
      title: 'Saint 的工作台',
      webPreferences: {
        preload: path.join(preloadRoot, 'sidebar.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    sidebar.setAlwaysOnTop(true, 'floating');
    sidebar.loadFile(path.join(rendererRoot, 'sidebar', 'index.html'));
    sidebar.webContents.on('did-finish-load', () => {
      notifySidebar(isOpen());
      notifySidebarTheme();
      notifySidebarBadge(lastBadgeCount);
    });
    sidebar.on('closed', () => {
      sidebar = null;
      sidebarVisible = false;
    });

    return sidebar;
  }

  /**
   * 按面板矩形摆入口。
   * 默认贴左边；面板本来就贴着屏幕左缘时改贴右边（否则入口会被推出屏幕）。
   */
  function placeSidebar() {
    if (!sidebar || sidebar.isDestroyed()) return;
    if (!panelState || !panelState.rect) return;

    const rect = panelState.rect;
    const wa = screen.getDisplayMatching(rect).workArea;

    let x = Math.round(rect.x - SIDEBAR_W - SIDEBAR_GAP);
    if (x < wa.x + 2) {
      x = Math.round(rect.x + rect.width + SIDEBAR_GAP);
    }

    const maxY = wa.y + wa.height - SIDEBAR_H;
    const y = Math.round(Math.min(Math.max(rect.y + SIDEBAR_TOP_OFFSET, wa.y), Math.max(wa.y, maxY)));

    const bounds = { x, y, width: SIDEBAR_W, height: SIDEBAR_H };
    const current = sidebar.getBounds();
    if (current.x === bounds.x && current.y === bounds.y && current.width === bounds.width && current.height === bounds.height) {
      return;
    }
    sidebar.setBounds(bounds);
  }

  /** 拖动面板时 moved 会连发，40ms 一次足够跟手，也不至于让 GPU 一直重排 */
  function schedulePlace() {
    if (placeTimer) return;
    placeTimer = setTimeout(() => {
      placeTimer = null;
      placeSidebar();
    }, 40);
  }

  function showSidebar() {
    const target = createSidebar();
    if (!target) return;
    if (!panelState || !panelState.rect) return;

    placeSidebar();
    if (panelState.onTop) target.setAlwaysOnTop(true, 'floating');
    else target.setAlwaysOnTop(false);

    if (!sidebarVisible) {
      sidebarVisible = true;
      // showInactive：入口浮出来但不抢走面板的键盘焦点
      try {
        target.showInactive();
      } catch (_) {
        target.show();
      }
    }
  }

  function hideSidebar() {
    if (!sidebar || sidebar.isDestroyed()) {
      sidebarVisible = false;
      return;
    }
    if (sidebarVisible) {
      sidebarVisible = false;
      sidebar.hide();
    }
  }

  /* ---------------- 工作台窗口 ---------------- */

  function createWindow() {
    if (win && !win.isDestroyed()) return win;

    win = new BrowserWindow({
      width: WORKBENCH_W,
      height: WORKBENCH_H,
      minWidth: WORKBENCH_MIN_W,
      minHeight: WORKBENCH_MIN_H,
      show: false,
      frame: false,
      backgroundColor: '#f4f5f7',
      title: 'Saint 的工作台',
      icon: path.join(rendererRoot, '..', '..', 'assets', 'icon.png'),
      webPreferences: {
        preload: path.join(preloadRoot, 'workbench.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        spellcheck: false,
      },
    });

    // 允许工作台窗口（摄像头人脸识别）和内置应用（英语跟读麦克风）申请媒体/剪贴板权限
    const ses = win.webContents.session;
    const isTrustedMediaOrigin = (urlStr) => {
      const u = String(urlStr || '');
      return u.startsWith('file://') || u.startsWith('saint-app://');
    };
    if (ses && typeof ses.setPermissionCheckHandler === 'function') {
      ses.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
        const url = requestingOrigin || String((webContents && webContents.getURL && webContents.getURL()) || '');
        if (
          isTrustedMediaOrigin(url) &&
          (permission === 'media' ||
            permission === 'mediaKeySystem' ||
            permission === 'clipboard-read' ||
            permission === 'clipboard-sanitized-write' ||
            permission === 'notifications')
        ) {
          return true;
        }
        return false;
      });
    }
    if (ses && typeof ses.setPermissionRequestHandler === 'function') {
      ses.setPermissionRequestHandler((webContents, permission, callback, details) => {
        const url =
          (details && details.requestingUrl) ||
          String((webContents && webContents.getURL && webContents.getURL()) || '');
        if (
          isTrustedMediaOrigin(url) &&
          (permission === 'media' ||
            permission === 'mediaKeySystem' ||
            permission === 'clipboard-read' ||
            permission === 'clipboard-sanitized-write' ||
            permission === 'notifications')
        ) {
          return callback(true);
        }
        return callback(false);
      });
    }

    // 内置应用跑在这个窗口的 iframe 里：限制它们的跳转与弹窗，并把换页报给渲染层
    if (opts.embeddedApps) opts.embeddedApps.attachWorkbench(win.webContents);

    win.loadFile(path.join(rendererRoot, 'workbench', 'index.html'));
    win.center();

    win.on('close', (event) => {
      if (!win || win.isDestroyed()) return;
      event.preventDefault();
      hide();
    });

    win.on('show', () => notifySidebar(true));
    win.on('hide', () => notifySidebar(false));

    // 失焦就退出置顶：用户点别处时窗该让开，而不是一直压在所有程序上面
    win.on('blur', () => {
      if (win && !win.isDestroyed() && IS_WIN) win.setAlwaysOnTop(false);
    });

    // 重新点回工作台时恢复同层置顶，避免被对话悬浮窗压住
    win.on('focus', () => {
      if (win && !win.isDestroyed() && panelState && panelState.onTop) {
        win.setAlwaysOnTop(true, 'floating');
      }
    });

    win.on('closed', () => {
      win = null;
    });

    return win;
  }

  function notifySidebar(open) {
    if (sidebar && !sidebar.isDestroyed()) {
      try {
        sidebar.webContents.send('sidebar:state', { open: Boolean(open) });
      } catch (_) {}
    }
  }

  function notifySidebarTheme() {
    if (sidebar && !sidebar.isDestroyed()) {
      try {
        sidebar.webContents.send('sidebar:theme', { dark: isDarkTheme });
      } catch (_) {}
    }
  }

  function notifySidebarBadge(count) {
    lastBadgeCount = Math.max(0, Number(count) || 0);
    if (sidebar && !sidebar.isDestroyed()) {
      try {
        sidebar.webContents.send('sidebar:badge', { count: lastBadgeCount });
      } catch (_) {}
    }
  }

  function setTheme(dark) {
    isDarkTheme = Boolean(dark);
    notifySidebarTheme();
    return isDarkTheme;
  }

  /**
   * 首次打开时贴着面板的左边（工作台在左、对话在右），放不下才居中。
   * 只在第一次生效：之后用户把窗口拖到哪儿就是哪儿。
   */
  function placeNextToPanel() {
    if (!win || win.isDestroyed()) return;
    if (placedOnce) return;
    placedOnce = true;

    const size = win.getBounds();
    if (panelState && panelState.rect) {
      const rect = panelState.rect;
      const wa = screen.getDisplayMatching(rect).workArea;
      // 侧栏在面板左边时，工作台要停到侧栏左边；侧栏在右边（面板贴左缘）就停到面板左边
      const sidebarOnLeft = rect.x - SIDEBAR_W - SIDEBAR_GAP >= wa.x + 2;
      const anchorX = sidebarOnLeft ? rect.x - SIDEBAR_W - SIDEBAR_GAP : rect.x;
      const x = Math.round(anchorX - size.width - 10);
      const y = Math.round(
        Math.min(Math.max(rect.y, wa.y), Math.max(wa.y, wa.y + wa.height - size.height))
      );
      if (x >= wa.x + 8) {
        win.setBounds({ x, y, width: size.width, height: size.height });
        return;
      }
    }
    win.center();
  }

  function isOpen() {
    return Boolean(win && !win.isDestroyed() && win.isVisible());
  }

  function scanAndMergeProjects(options) {
    const optsScan = options || {};
    const res = projectScanner.scanConfiguredRoots(app, optsScan);
    if (res.ok && optsScan.merge !== false) {
      const cur = kanbanStore.load();
      const merged = projectScanner.mergeScannedIntoKanban(cur, res);
      if (merged.changed) {
        const saved = kanbanStore.save(merged.nextData);
        if (saved && saved.ok) cloudSync.notifyLocalChange('kanban');
      }
    }
    lastAutoScanAt = Date.now();
    return {
      ...res,
      kanban: enrichKanbanSnap(kanbanStore.load()),
    };
  }

  function show() {
    const target = createWindow();
    if (!target) return false;
    revealingCorner = false;
    try {
      target.setIgnoreMouseEvents(false);
      target.setOpacity(1);
    } catch (_) {}
    if (panelState && panelState.onTop) {
      // 面板是置顶的，工作台必须同层，否则一打开就被面板压住半个身子
      target.setAlwaysOnTop(true, 'floating');
    }
    placeNextToPanel();
    target.show();
    target.focus();
    notifySidebar(true);
    if (Date.now() - lastAutoScanAt > 20000) {
      setTimeout(() => {
        try { scanAndMergeProjects(); } catch (_) {}
      }, 60);
    }
    return true;
  }

  function hide() {
    revealingCorner = false;
    if (!win || win.isDestroyed()) return false;
    try {
      win.setIgnoreMouseEvents(false);
      win.setOpacity(1);
    } catch (_) {}
    win.setAlwaysOnTop(false);
    win.hide();
    passwordVault.lock('window-hide');
    notifySidebar(false);
    return true;
  }

  function toggle() {
    return isOpen() ? !hide() : show();
  }

  function beginCornerReveal() {
    if (isOpen()) return false;
    const target = createWindow();
    if (!target) return false;
    revealingCorner = true;
    placeNextToPanel();
    try {
      target.setIgnoreMouseEvents(true);
      target.setOpacity(0.18);
    } catch (_) {}
    if (panelState && panelState.onTop) {
      target.setAlwaysOnTop(true, 'floating');
    }
    target.showInactive();
    return true;
  }

  function setCornerRevealProgress(progress) {
    if (!revealingCorner || !win || win.isDestroyed()) return;
    const p = Math.max(0, Math.min(1, Number(progress) || 0));
    try {
      win.setOpacity(0.18 + 0.82 * p);
    } catch (_) {}
  }

  function endCornerReveal(open) {
    if (!revealingCorner) return;
    revealingCorner = false;
    if (!win || win.isDestroyed()) return;
    try {
      win.setIgnoreMouseEvents(false);
      win.setOpacity(1);
    } catch (_) {}
    if (open) {
      show();
    } else {
      hide();
    }
  }

  /* ---------------- 与面板同步 ---------------- */

  /**
   * @param {{rect:{x:number,y:number,width:number,height:number},onTop:boolean}|null} state
   */
  function sync(state) {
    panelState = state && state.rect ? state : null;

    if (win && !win.isDestroyed()) {
      try {
        win.webContents.send('workbench:panel-state', { open: Boolean(panelState) });
      } catch (_) {}
    }

    if (!panelState) {
      hideSidebar();
      return;
    }

    if (!sidebarVisible) showSidebar();
    else {
      placeSidebar();
      if (sidebar && !sidebar.isDestroyed()) sidebar.setAlwaysOnTop(Boolean(panelState.onTop), 'floating');
    }
  }

  /* ---------------- IPC ---------------- */

  function registerIpc() {
    ipcMain.on('sidebar:open-workbench', () => {
      toggle();
    });

    ipcMain.handle('workbench:info', () => ({
      appVersion: getAppVersion(),
      panelVisible: Boolean(panelState),
      projectRoot,
      kbRoot,
      packaged,
      electron: process.versions.electron,
      node: process.versions.node,
      reminderPort: reminderStore.getStatus().port,
      reminderInbox: reminderStore.getStatus().inbox,
    }));

    /* ---------------- MES 缺陷数据 ---------------- */

    const mesCacheFile = path.join(userDataDir, 'mes-last.json');
    const MES_EXT = new Set(['.xlsx', '.xls', '.csv']);

    function importMes(filePath) {
      const value = String(filePath || '');
      if (!value) return { ok: false, error: '没有选择文件' };
      if (!MES_EXT.has(path.extname(value).toLowerCase())) {
        return { ok: false, error: '只支持 .xlsx / .xls / .csv' };
      }
      try {
        return dataApi.importMesFile(value, { cacheFile: mesCacheFile });
      } catch (err) {
        return { ok: false, error: (err && err.message) || '解析失败' };
      }
    }

    ipcMain.handle('workbench:mes-import', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const picked = await dialog.showOpenDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '选择 MES 导出的缺陷记录',
        buttonLabel: '导入',
        properties: ['openFile'],
        filters: [{ name: '表格文件', extensions: ['xlsx', 'xls', 'csv'] }],
      });
      if (!picked || picked.canceled || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      return importMes(picked.filePaths[0]);
    });

    /** 拖拽进来的文件走这条（路径由 preload 的 webUtils 提供） */
    ipcMain.handle('workbench:mes-file', (_event, filePath) => importMes(filePath));

    ipcMain.handle('workbench:mes-cache', () => dataApi.readJson(mesCacheFile) || null);

    /* ---------------- 项目自检 ---------------- */

    ipcMain.handle('workbench:project-inspect', () => {
      try {
        return dataApi.inspectProject({
          projectRoot,
          appVersion: getAppVersion(),
          electronVersion: process.versions.electron,
          packaged,
        });
      } catch (err) {
        return { ok: false, error: (err && err.message) || '读不到项目信息' };
      }
    });

    ipcMain.handle('workbench:run-script', (_event, name) => {
      const script = String(name || '');
      if (!dataApi.ALLOWED_SCRIPTS.has(script)) {
        return { ok: false, error: `不允许执行：${script}` };
      }
      return dataApi.runScript(projectRoot, script);
    });

    /* ---------------- 本地知识库 ---------------- */

    ipcMain.handle('workbench:kb-search', async (_event, query) => {
      try {
        return await dataApi.searchDocs(kbRoot, String(query || ''));
      } catch (err) {
        return { ok: false, error: (err && err.message) || '检索失败' };
      }
    });

    ipcMain.handle('workbench:open-path', (_event, target) => {
      // 空路径 = 打开知识库根目录，给「这里还没有笔记」的空状态用
      if (!target) {
        shell.openPath(kbRoot).catch(() => {});
        return { ok: true };
      }
      const resolved = path.resolve(kbRoot, String(target || ''));
      const rel = path.relative(kbRoot, resolved);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false };
      shell.openPath(resolved).catch(() => {});
      return { ok: true };
    });

    ipcMain.handle('workbench:reveal-path', (_event, target) => {
      const resolved = path.resolve(kbRoot, String(target || ''));
      const rel = path.relative(kbRoot, resolved);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return { ok: false };
      shell.showItemInFolder(resolved);
      return { ok: true };
    });

    /* ---------------- 提醒 ---------------- */

    ipcMain.handle('workbench:reminder-list', (_event, options) => {
      try {
        return reminderStore.list(options || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '读取提醒失败' };
      }
    });

    /** 手工粘贴 JSON 或调试用；正常由定时任务推送 */
    ipcMain.handle('workbench:reminder-ingest', (_event, payload) => {
      try {
        return reminderStore.ingest(payload, { via: 'manual', notify: false });
      } catch (err) {
        return { ok: false, error: (err && err.message) || '写入失败' };
      }
    });

    ipcMain.handle('workbench:reminder-done', (_event, payload) => {
      const data = payload || {};
      return reminderStore.markDone(String(data.id || ''), data.done !== false);
    });

    ipcMain.handle('workbench:reminder-read-all', () => reminderStore.markAllRead());

    ipcMain.handle('workbench:reminder-rules-save', (_event, rules) => reminderStore.saveRules(rules));

    ipcMain.handle('workbench:reminder-status', () => {
      const status = reminderStore.getStatus();
      return { ok: true, ...status, digest: reminderStore.digest() };
    });

    ipcMain.on('workbench:reminder-open-inbox', () => {
      const dir = reminderStore.getInboxDir();
      try {
        require('fs').mkdirSync(dir, { recursive: true });
      } catch (_) {}
      shell.openPath(dir).catch(() => {});
    });

    reminderStore.onChange((snap) => {
      const count = snap && snap.counts ? Number(snap.counts.open) || 0 : 0;
      notifySidebarBadge(count);
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('workbench:reminder-update', snap);
        } catch (_) {}
      }
    });

    // 开始接收推送：本地 HTTP 端口 + 收件箱轮询 + 每日汇总
    reminderStore.start();

    /* ---------------- 任务看板 ---------------- */

    ipcMain.handle('workbench:kanban-load', () => enrichKanbanSnap(kanbanStore.load()));

    ipcMain.handle('workbench:kanban-save', (_event, payload) => {
      const snap = kanbanStore.save(payload);
      if (snap && snap.ok) {
        for (const proj of (snap.projects || [])) {
          if (proj && proj.dirPath && proj.hasBridgeFile) {
            try {
              projectScanner.writeBridgeFile(proj);
            } catch (_) {}
          }
        }
        cloudSync.notifyLocalChange('kanban');
      }
      return enrichKanbanSnap(snap);
    });

    ipcMain.handle('workbench:projects-scan', (_event, options) => {
      try {
        return scanAndMergeProjects(options || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '扫描项目目录失败' };
      }
    });

    ipcMain.handle('workbench:projects-pick-root', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const picked = await dialog.showOpenDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '选择本地 AI 项目根目录（默认 D:\\AI项目）',
        buttonLabel: '扫描此目录',
        defaultPath: projectScanner.getProjectsRoot(app),
        properties: ['openDirectory'],
      });
      if (!picked || picked.canceled || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      projectScanner.setProjectsRoot(app, picked.filePaths[0]);
      return scanAndMergeProjects({ merge: true });
    });

    ipcMain.handle('workbench:projects-config-get', () => ({
      ok: true,
      config: projectScanner.getScanConfig(app),
      rules: projectScanner.getRulesSummary(),
    }));

    ipcMain.handle('workbench:projects-config-save', (_event, patch) => {
      try {
        const config = projectScanner.saveScanConfig(app, patch || {});
        const scan = scanAndMergeProjects({ merge: true });
        return { ok: true, config, rules: projectScanner.getRulesSummary(), scan };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '保存扫描规则失败' };
      }
    });

    ipcMain.handle('workbench:projects-add-root', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const picked = await dialog.showOpenDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '添加本地项目扫描目录',
        buttonLabel: '添加到扫描列表',
        defaultPath: projectScanner.getProjectsRoot(app),
        properties: ['openDirectory'],
      });
      if (!picked || picked.canceled || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      const config = projectScanner.addScanRoot(app, picked.filePaths[0]);
      const scan = scanAndMergeProjects({ merge: true });
      return { ok: true, config, scan };
    });

    ipcMain.handle('workbench:projects-report', (_event, options) => {
      try {
        const cur = kanbanStore.load();
        const report = projectScanner.buildProgressReport(cur, options || {});
        return { ok: true, report };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '生成进度汇报失败' };
      }
    });

    ipcMain.handle('workbench:projects-export-report', async (event, payload) => {
      const req = payload || {};
      const format = req.format === 'csv' ? 'csv' : (req.format === 'copy' ? 'copy' : 'md');
      try {
        const cur = kanbanStore.load();
        const report = projectScanner.buildProgressReport(cur, req.options || {});
        if (format === 'copy') {
          clipboard.writeText(report.markdown);
          return { ok: true, copied: true };
        }
        const target = BrowserWindow.fromWebContents(event.sender);
        const dateTag = new Date().toISOString().slice(0, 10);
        const saved = await dialog.showSaveDialog(target && !target.isDestroyed() ? target : undefined, {
          title: format === 'csv' ? '导出项目进度明细表 (CSV)' : '导出项目汇总进度汇报 (Markdown)',
          defaultPath: format === 'csv' ? `项目进度汇总-${dateTag}.csv` : `项目进度汇报-${dateTag}.md`,
          filters: format === 'csv'
            ? [{ name: 'CSV 表格', extensions: ['csv'] }]
            : [{ name: 'Markdown 文档', extensions: ['md'] }],
        });
        if (!saved || saved.canceled || !saved.filePath) {
          return { ok: false, canceled: true };
        }
        fs.writeFileSync(saved.filePath, format === 'csv' ? report.csv : report.markdown, 'utf8');
        return { ok: true, filePath: saved.filePath };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '导出汇报失败' };
      }
    });

    ipcMain.handle('workbench:project-init-bridge', (_event, payload) => {
      try {
        const req = payload || {};
        const cur = kanbanStore.load();
        const projects = Array.isArray(cur.projects) ? cur.projects : [];
        let idx = projects.findIndex((p) => req.projectId && p.id === req.projectId);
        if (idx < 0 && req.dirPath) {
          const normTarget = path.normalize(String(req.dirPath)).toLowerCase();
          idx = projects.findIndex((p) => p.dirPath && path.normalize(String(p.dirPath)).toLowerCase() === normTarget);
        }
        const targetProj = idx >= 0 ? projects[idx] : { id: req.projectId, name: req.name, dirPath: req.dirPath };
        const dirPath = String(req.dirPath || (targetProj && targetProj.dirPath) || '').trim();
        const writeRes = projectScanner.writeBridgeFile(targetProj, dirPath);
        if (!writeRes.ok) return writeRes;

        if (idx >= 0) {
          projects[idx] = {
            ...projects[idx],
            dirPath: writeRes.dirPath,
            bridgePath: writeRes.bridgePath,
            hasBridgeFile: true,
            source: projects[idx].source === 'manual' ? 'manual' : 'local-scan',
          };
          const saved = kanbanStore.save({ ...cur, projects });
          if (saved && saved.ok) cloudSync.notifyLocalChange('kanban');
        }
        return {
          ok: true,
          bridgePath: writeRes.bridgePath,
          dirPath: writeRes.dirPath,
          kanban: enrichKanbanSnap(kanbanStore.load()),
        };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '写入对接文件失败' };
      }
    });

    ipcMain.handle('workbench:project-open-dir', async (_event, payload) => {
      const req = payload || {};
      const dirPath = String(req.dirPath || '').trim();
      const bridgePath = String(req.bridgePath || '').trim();
      if (req.revealBridge && bridgePath && fs.existsSync(bridgePath)) {
        try {
          shell.showItemInFolder(bridgePath);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: (err && err.message) || '定位对接文件失败' };
        }
      }
      if (!dirPath || !fs.existsSync(dirPath)) {
        return { ok: false, error: '项目目录不存在' };
      }
      try {
        const errMsg = await shell.openPath(dirPath);
        return errMsg ? { ok: false, error: errMsg } : { ok: true };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '打开目录失败' };
      }
    });

    ipcMain.on('workbench:kanban-open-file', () => {
      const target = kanbanStore.getFilePath();
      try {
        if (!fs.existsSync(target)) {
          kanbanStore.save(kanbanStore.load());
        }
        shell.showItemInFolder(target);
      } catch (_) {}
    });

    ipcMain.handle('workbench:kanban-pick-file', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const picked = await dialog.showOpenDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '选择项目汇报资料',
        buttonLabel: '附加到项目',
        properties: ['openFile'],
        filters: [
          {
            name: '汇报资料',
            extensions: ['docx', 'doc', 'pptx', 'ppt', 'xlsx', 'xls', 'pdf', 'html', 'htm', 'md', 'csv', 'txt'],
          },
          { name: '所有文件', extensions: ['*'] },
        ],
      });
      if (!picked || picked.canceled || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      const filePath = picked.filePaths[0];
      return {
        ok: true,
        filePath,
        name: path.basename(filePath),
        type: kanbanApi.inferReportType(filePath),
      };
    });

    ipcMain.handle('workbench:kanban-open-report', async (_event, target) => {
      const value = String(target || '').trim();
      if (!value) return { ok: false, error: '路径为空' };
      if (/^https?:\/\//i.test(value)) {
        try {
          await shell.openExternal(value);
          return { ok: true };
        } catch (err) {
          return { ok: false, error: (err && err.message) || '打开链接失败' };
        }
      }
      if (!fs.existsSync(value)) {
        return { ok: false, error: '本机找不到该文件或目录' };
      }
      try {
        const errMsg = await shell.openPath(value);
        return errMsg ? { ok: false, error: errMsg } : { ok: true };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '打开文件失败' };
      }
    });

    ipcMain.handle('workbench:kanban-reveal-report', (_event, target) => {
      const value = String(target || '').trim();
      if (!value || /^https?:\/\//i.test(value)) {
        return { ok: false, error: '仅支持定位本机文件' };
      }
      if (!fs.existsSync(value)) {
        return { ok: false, error: '文件不存在' };
      }
      try {
        shell.showItemInFolder(value);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: (err && err.message) || '定位文件失败' };
      }
    });

    kanbanStore.onChange((snap) => {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('workbench:kanban-update', enrichKanbanSnap(snap));
        } catch (_) {}
      }
    });

    /* ---------------- 项目级跨电脑 Git 同步 & 多 Agent 交接 ---------------- */

    function findKanbanProject(req) {
      const cur = kanbanStore.load();
      const projects = Array.isArray(cur.projects) ? cur.projects : [];
      let proj = projects.find((p) => req.projectId && p.id === req.projectId) || null;
      if (!proj && req.dirPath) {
        const norm = path.normalize(String(req.dirPath)).toLowerCase();
        proj = projects.find((p) => p.dirPath && path.normalize(String(p.dirPath)).toLowerCase() === norm) || null;
      }
      return { cur, projects, proj };
    }

    ipcMain.handle('workbench:gitsync-config-get', () => ({
      ok: true,
      config: projectGitSync.getPublicConfig(),
    }));

    ipcMain.handle('workbench:gitsync-config-save', (_event, payload) => {
      try {
        return projectGitSync.saveConfig(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '保存 Gitee 配置失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-test-token', async (_event, payload) => {
      try {
        const token = payload && payload.token ? String(payload.token) : '';
        return await projectGitSync.testGiteeToken(token);
      } catch (err) {
        return { ok: false, error: (err && err.message) || '测试连接失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-pick-git', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const picked = await dialog.showOpenDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '选择便携版或本机 git.exe',
        buttonLabel: '使用此 Git',
        properties: ['openFile'],
        filters: [{ name: 'Git 可执行文件', extensions: ['exe', '*'] }],
      });
      if (!picked || picked.canceled || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      return projectGitSync.saveConfig({ gitExe: picked.filePaths[0] });
    });

    ipcMain.handle('workbench:gitsync-inspect', (_event, payload) => {
      const req = payload || {};
      const { proj } = findKanbanProject(req);
      const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
      return projectGitSync.inspectProject(dirPath, (proj && proj.name) || req.name || '', (proj && proj.code) || '');
    });

    ipcMain.handle('workbench:gitsync-push', async (_event, payload) => {
      try {
        const req = payload || {};
        const { cur, projects, proj } = findKanbanProject(req);
        const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
        const res = await projectGitSync.pushProject({
          ...req,
          dirPath,
          projectMeta: proj,
        });
        if (res && res.ok) {
          if (proj && res.remoteUrl && proj.gitRemoteUrl !== res.remoteUrl) {
            proj.gitRemoteUrl = res.remoteUrl;
            proj.hasBridgeFile = true;
            proj.bridgePath = path.join(dirPath, projectScanner.BRIDGE_FILENAME);
            const saved = kanbanStore.save({ ...cur, projects });
            if (saved && saved.ok) cloudSync.notifyLocalChange('kanban');
          } else {
            scanAndMergeProjects({ merge: true });
          }
          res.kanban = enrichKanbanSnap(kanbanStore.load());
        }
        return res;
      } catch (err) {
        return { ok: false, error: (err && err.message) || '上传 Gitee 失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-pull', (_event, payload) => {
      try {
        const req = payload || {};
        const { proj } = findKanbanProject(req);
        const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
        const res = projectGitSync.pullProject({
          dirPath,
          projectMeta: proj,
          target: req.target || 'local',
          copyPrompt: req.copyPrompt !== false,
        });
        if (res && res.ok) {
          const merged = scanAndMergeProjects({ merge: true });
          res.kanban = merged.kanban;
        }
        return res;
      } catch (err) {
        return { ok: false, error: (err && err.message) || '从 Gitee 拉取失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-pack', (_event, payload) => {
      try {
        const req = payload || {};
        const { proj } = findKanbanProject(req);
        const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
        return projectGitSync.packHandoffPrompt({
          dirPath,
          projectMeta: proj,
          target: req.target || 'local',
          mode: req.mode || 'full',
          copyToClipboard: req.copyToClipboard !== false,
        });
      } catch (err) {
        return { ok: false, error: (err && err.message) || '打包交接词失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-import-handoff', (_event, payload) => {
      try {
        const req = payload || {};
        const { proj } = findKanbanProject(req);
        const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
        const text = req.fromClipboard ? clipboard.readText() : String(req.text || '');
        const res = projectGitSync.importHandoffText({
          dirPath,
          projectMeta: proj,
          text,
          sourceAgent: req.sourceAgent || '豆包工作',
        });
        if (res && res.ok) {
          res.kanban = enrichKanbanSnap(kanbanStore.load());
        }
        return res;
      } catch (err) {
        return { ok: false, error: (err && err.message) || '导入交接单失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-backup', (_event, payload) => {
      try {
        const req = payload || {};
        const { proj } = findKanbanProject(req);
        const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
        return projectGitSync.createLocalZipBackup({
          dirPath,
          mode: req.mode || 'standard',
          note: req.note || '',
        });
      } catch (err) {
        return { ok: false, error: (err && err.message) || '本地备份失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-open-private', async (_event, payload) => {
      const req = payload || {};
      const { proj } = findKanbanProject(req);
      const dirPath = String(req.dirPath || (proj && proj.dirPath) || '').trim();
      if (!dirPath || !fs.existsSync(dirPath)) return { ok: false, error: '项目目录不存在' };
      const sub = req.backups ? path.join(dirPath, 'local_private', 'backups') : path.join(dirPath, 'local_private');
      fs.mkdirSync(sub, { recursive: true });
      const errMsg = await shell.openPath(sub);
      return errMsg ? { ok: false, error: errMsg } : { ok: true, path: sub };
    });

    ipcMain.handle('workbench:gitsync-list-remote', async () => {
      try {
        return await projectGitSync.listGiteeRepos();
      } catch (err) {
        return { ok: false, error: (err && err.message) || '读取云端仓库失败' };
      }
    });

    ipcMain.handle('workbench:gitsync-clone', (_event, payload) => {
      try {
        const req = payload || {};
        const res = projectGitSync.cloneGiteeProject({
          remoteUrl: req.remoteUrl,
          folderName: req.folderName,
          targetRoot: req.targetRoot,
        });
        if (res && res.ok) {
          const merged = scanAndMergeProjects({ merge: true });
          res.kanban = merged.kanban;
        }
        return res;
      } catch (err) {
        return { ok: false, error: (err && err.message) || '克隆仓库失败' };
      }
    });

    kanbanStore.start();
    setTimeout(() => {
      try { scanAndMergeProjects(); } catch (_) {}
    }, 1200);

    /* ---------------- 账号与云同步 ---------------- */

    ipcMain.handle('workbench:state-load', () => ({
      ok: true,
      state: cloudSync.loadWorkbenchState(),
    }));

    ipcMain.handle('workbench:state-save', (_event, payload) => {
      try {
        return cloudSync.saveWorkbenchState(payload || {}, { fromCloud: false });
      } catch (err) {
        return { ok: false, error: (err && err.message) || '保存状态失败' };
      }
    });

    ipcMain.handle('workbench:cloud-status', () => ({
      ok: true,
      status: cloudSync.getStatus(),
    }));

    ipcMain.handle('workbench:cloud-sql', () => ({
      ok: true,
      sql: cloudSync.getSchemaSql(),
    }));

    ipcMain.handle('workbench:cloud-set-mode', (_event, mode) => cloudSync.setMode(mode));

    ipcMain.handle('workbench:cloud-supabase-config', (_event, payload) => {
      try {
        return cloudSync.saveSupabaseConfig(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '保存配置失败' };
      }
    });

    ipcMain.handle('workbench:cloud-supabase-test', async (_event, payload) => {
      try {
        return await cloudSync.testSupabase(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '测试失败' };
      }
    });

    ipcMain.handle('workbench:cloud-auth-signup', async (_event, payload) => {
      try {
        return await cloudSync.signUp(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '注册失败' };
      }
    });

    ipcMain.handle('workbench:cloud-auth-signin', async (_event, payload) => {
      try {
        return await cloudSync.signIn(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '登录失败' };
      }
    });

    ipcMain.handle('workbench:cloud-auth-signout', async () => {
      try {
        return await cloudSync.signOut();
      } catch (err) {
        return { ok: false, error: (err && err.message) || '退出失败' };
      }
    });

    ipcMain.handle('workbench:cloud-webdav-config', (_event, payload) => {
      try {
        return cloudSync.saveWebdavConfig(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '保存网盘配置失败' };
      }
    });

    ipcMain.handle('workbench:cloud-webdav-test', async (_event, payload) => {
      try {
        return await cloudSync.testWebdav(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '网盘连接测试失败' };
      }
    });

    ipcMain.handle('workbench:cloud-prefs', (_event, payload) => {
      try {
        return cloudSync.savePrefs(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '保存同步设置失败' };
      }
    });

    ipcMain.handle('workbench:cloud-sync', async (_event, payload) => {
      try {
        return await cloudSync.syncNow(payload || {});
      } catch (err) {
        return { ok: false, error: (err && err.message) || '同步失败' };
      }
    });

    ipcMain.on('workbench:cloud-open-conflicts', () => {
      const dir = path.join(userDataDir, 'conflicts');
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (_) {}
      shell.openPath(dir).catch(() => {});
    });

    cloudSync.onChange((payload) => {
      if (win && !win.isDestroyed()) {
        try {
          win.webContents.send('workbench:cloud-update', payload);
        } catch (_) {}
      }
    });

    cloudSync.start();

    ipcMain.handle('workbench:prefs-get', () =>
      typeof opts.getPrefs === 'function' ? opts.getPrefs() : null
    );

    ipcMain.handle('workbench:prefs-set', (_event, payload) =>
      typeof opts.setPref === 'function' ? opts.setPref(payload || {}) : null
    );

    // 不强制隐藏工作台，方便并排对照着 AI 对话工作
    ipcMain.on('workbench:open-chat', () => {
      onOpenChat();
    });

    ipcMain.on('workbench:open-project', () => {
      onOpenProject();
    });

    ipcMain.on('workbench:open-external', (_event, url) => {
      const value = String(url || '');
      if (!/^https?:\/\//i.test(value)) return;
      shell.openExternal(value).catch(() => {});
    });

    ipcMain.on('workbench:minimize', (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      if (target && !target.isDestroyed()) target.minimize();
    });

    ipcMain.on('workbench:close', (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      if (target && target === win) hide();
    });

    /* ---------------- 零知识加密密码本 ---------------- */

    ipcMain.handle('workbench:vault-status', () => ({
      ok: true,
      status: passwordVault.getStatus(),
    }));

    ipcMain.handle('workbench:vault-init', (_event, masterPassword) => {
      // 刚创建时为 0 条空密文，不立即自动推上云，等用户存入第 1 条账号后再同步
      return passwordVault.initVault(masterPassword);
    });

    ipcMain.handle('workbench:vault-unlock', (_event, masterPassword) => {
      const res = passwordVault.unlock(masterPassword);
      if (res && res.ok) {
        const fs0 = passwordVault.getFaceStatus();
        if (fs0 && fs0.needsRebind) passwordVault.rebindFaceAfterUnlock();
      }
      return res;
    });

    ipcMain.handle('workbench:vault-face-status', () => ({
      ok: true,
      faceStatus: passwordVault.getFaceStatus(),
      modelsStatus: opts.faceModels ? opts.faceModels.getStatus() : { ready: false, missingFiles: [] },
    }));

    ipcMain.handle('workbench:vault-face-models-download', async (event) => {
      if (!opts.faceModels) return { ok: false, error: '人脸模型管理器未初始化' };
      return opts.faceModels.ensureDownloaded((progress) => {
        try {
          if (event.sender && !event.sender.isDestroyed()) {
            event.sender.send('workbench:vault-face-models-progress', progress);
          }
        } catch (_) {}
      });
    });

    ipcMain.handle('workbench:vault-face-enroll', (_event, payload) => {
      return passwordVault.enrollFace(payload || {});
    });

    ipcMain.handle('workbench:vault-face-delete', (_event, slotId) => {
      return passwordVault.deleteFace(slotId);
    });

    ipcMain.handle('workbench:vault-face-strictness', (_event, level) => {
      return passwordVault.setFaceStrictness(level);
    });

    ipcMain.handle('workbench:vault-face-unlock', (_event, descriptor) => {
      return passwordVault.unlockWithFace(descriptor);
    });

    ipcMain.handle('workbench:vault-lock', () => ({
      ok: true,
      status: passwordVault.lock('manual'),
    }));

    ipcMain.handle('workbench:vault-save-entry', (_event, entry) => {
      const res = passwordVault.upsertEntry(entry);
      if (res && res.ok) cloudSync.notifyLocalChange('vault');
      return res;
    });

    ipcMain.handle('workbench:vault-delete-entry', (_event, id) => {
      const res = passwordVault.deleteEntry(id);
      if (res && res.ok) cloudSync.notifyLocalChange('vault');
      return res;
    });

    ipcMain.handle('workbench:vault-change-password', (_event, payload) => {
      const p = payload || {};
      const res = passwordVault.changeMasterPassword(p.oldPassword, p.newPassword);
      if (res && res.ok) cloudSync.notifyLocalChange('vault');
      return res;
    });

    ipcMain.handle('workbench:vault-set-autolock', (_event, minutes) => {
      return passwordVault.setAutoLockMinutes(minutes);
    });

    ipcMain.handle('workbench:vault-generate-password', (_event, opts) => ({
      ok: true,
      password: passwordVault.generatePassword(opts || {}),
    }));

    ipcMain.handle('workbench:vault-copy-secret', (_event, text) => {
      const val = String(text || '');
      if (!val) return { ok: false, error: '内容为空' };
      clipboard.writeText(val);
      passwordVault.touchActivity();
      if (vaultClipboardTimer) clearTimeout(vaultClipboardTimer);
      vaultClipboardTimer = setTimeout(() => {
        vaultClipboardTimer = null;
        try {
          if (clipboard.readText() === val) clipboard.clear();
        } catch (_) {}
      }, 20000);
      if (vaultClipboardTimer && typeof vaultClipboardTimer.unref === 'function') {
        vaultClipboardTimer.unref();
      }
      return { ok: true, clearAfterSec: 20 };
    });

    ipcMain.handle('workbench:vault-export', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const saved = await dialog.showSaveDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '导出加密密码本备份',
        defaultPath: `password-vault-${new Date().toISOString().slice(0, 10)}.enc.json`,
        filters: [{ name: '加密密码本', extensions: ['json'] }],
      });
      if (!saved || saved.canceled || !saved.filePath) {
        return { ok: false, canceled: true };
      }
      try {
        return passwordVault.exportEncryptedFile(saved.filePath);
      } catch (err) {
        return { ok: false, error: (err && err.message) || '导出失败' };
      }
    });

    ipcMain.handle('workbench:vault-import', async (event) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      const picked = await dialog.showOpenDialog(target && !target.isDestroyed() ? target : undefined, {
        title: '导入加密密码本备份（.enc.json）',
        properties: ['openFile'],
        filters: [{ name: '加密密码本', extensions: ['json'] }],
      });
      if (!picked || picked.canceled || !picked.filePaths.length) {
        return { ok: false, canceled: true };
      }
      const res = passwordVault.importEncryptedFile(picked.filePaths[0]);
      if (res && res.ok) cloudSync.notifyLocalChange('vault');
      return res;
    });
  }

  function destroy() {
    if (placeTimer) {
      clearTimeout(placeTimer);
      placeTimer = null;
    }
    try {
      reminderStore.stop();
    } catch (_) {}
    try {
      kanbanStore.stop();
    } catch (_) {}
    if (vaultClipboardTimer) {
      clearTimeout(vaultClipboardTimer);
      vaultClipboardTimer = null;
    }
    try {
      passwordVault.stop();
    } catch (_) {}
    try {
      cloudSync.stop();
    } catch (_) {}
    if (sidebar && !sidebar.isDestroyed()) sidebar.destroy();
    if (win && !win.isDestroyed()) win.destroy();
    sidebar = null;
    win = null;
  }

  return {
    sync,
    schedulePlace,
    show,
    hide,
    toggle,
    isOpen,
    beginCornerReveal,
    setCornerRevealProgress,
    endCornerReveal,
    scanAndMergeProjects,
    setTheme,
    registerIpc,
    destroy,
    getSidebar: () => sidebar,
    getWindow: () => win,
  };
}

module.exports = {
  createWorkbench,
  SIDEBAR_W,
  SIDEBAR_H,
  SIDEBAR_GAP,
};
