'use strict';

/**
 * 工作台窗口的 preload。
 * 渲染层拿不到 Node，只能走这几条固定命令。
 */

const { contextBridge, ipcRenderer, webUtils } = require('electron');

/** 拖拽进来的 File 对象只有在 preload 里才能换回真实路径 */
function pathForFile(file) {
  try {
    if (webUtils && typeof webUtils.getPathForFile === 'function') {
      return webUtils.getPathForFile(file) || '';
    }
  } catch (_) {
    /* 老版本 Electron 没这个 API，返回空让上层降级成按钮选择 */
  }
  return '';
}

contextBridge.exposeInMainWorld('saintWorkbench', {
  /** 项目版本、面板是否展开等只读信息 */
  getInfo: () => ipcRenderer.invoke('workbench:info'),

  /** 唤出悬浮球面板里的对话 */
  openChat: () => ipcRenderer.send('workbench:open-chat'),

  /** 在资源管理器里打开悬浮球项目目录 */
  openProject: () => ipcRenderer.send('workbench:open-project'),

  /** 用系统默认浏览器打开链接 */
  openExternal: (url) => ipcRenderer.send('workbench:open-external', url),

  /* ---- MES 缺陷数据 ---- */
  mesImport: () => ipcRenderer.invoke('workbench:mes-import'),
  mesFile: (filePath) => ipcRenderer.invoke('workbench:mes-file', filePath),
  mesCache: () => ipcRenderer.invoke('workbench:mes-cache'),
  pathForFile,

  /* ---- 项目自检 ---- */
  inspectProject: () => ipcRenderer.invoke('workbench:project-inspect'),
  runScript: (name) => ipcRenderer.invoke('workbench:run-script', name),

  /* ---- 本地知识库 ---- */
  kbSearch: (query) => ipcRenderer.invoke('workbench:kb-search', query),
  openPath: (target) => ipcRenderer.invoke('workbench:open-path', target),
  revealPath: (target) => ipcRenderer.invoke('workbench:reveal-path', target),

  /* ---- 提醒 ---- */
  reminderList: (options) => ipcRenderer.invoke('workbench:reminder-list', options || {}),
  reminderIngest: (payload) => ipcRenderer.invoke('workbench:reminder-ingest', payload),
  reminderDone: (id, done) => ipcRenderer.invoke('workbench:reminder-done', { id, done }),
  reminderReadAll: () => ipcRenderer.invoke('workbench:reminder-read-all'),
  reminderSaveRules: (rules) => ipcRenderer.invoke('workbench:reminder-rules-save', rules),
  reminderStatus: () => ipcRenderer.invoke('workbench:reminder-status'),
  openReminderInbox: () => ipcRenderer.send('workbench:reminder-open-inbox'),

  /* ---- 任务看板 & 本地项目自动扫描 ---- */
  kanbanLoad: () => ipcRenderer.invoke('workbench:kanban-load'),
  kanbanSave: (data) => ipcRenderer.invoke('workbench:kanban-save', data),
  kanbanOpenFile: () => ipcRenderer.send('workbench:kanban-open-file'),
  kanbanPickFile: () => ipcRenderer.invoke('workbench:kanban-pick-file'),
  kanbanOpenReport: (target) => ipcRenderer.invoke('workbench:kanban-open-report', target),
  kanbanRevealReport: (target) => ipcRenderer.invoke('workbench:kanban-reveal-report', target),
  projectsScan: (options) => ipcRenderer.invoke('workbench:projects-scan', options || {}),
  projectsPickRoot: () => ipcRenderer.invoke('workbench:projects-pick-root'),
  projectsConfigGet: () => ipcRenderer.invoke('workbench:projects-config-get'),
  projectsConfigSave: (patch) => ipcRenderer.invoke('workbench:projects-config-save', patch || {}),
  projectsAddRoot: () => ipcRenderer.invoke('workbench:projects-add-root'),
  projectsReport: (options) => ipcRenderer.invoke('workbench:projects-report', options || {}),
  projectsExportReport: (payload) => ipcRenderer.invoke('workbench:projects-export-report', payload || {}),
  projectInitBridge: (payload) => ipcRenderer.invoke('workbench:project-init-bridge', payload || {}),
  projectOpenDir: (payload) => ipcRenderer.invoke('workbench:project-open-dir', payload || {}),

  /* ---- 项目级跨电脑 Gitee 同步 & 多 Agent 交接 ---- */
  gitSyncGetConfig: () => ipcRenderer.invoke('workbench:gitsync-config-get'),
  gitSyncSaveConfig: (payload) => ipcRenderer.invoke('workbench:gitsync-config-save', payload || {}),
  gitSyncTestToken: (payload) => ipcRenderer.invoke('workbench:gitsync-test-token', payload || {}),
  gitSyncPickGit: () => ipcRenderer.invoke('workbench:gitsync-pick-git'),
  gitSyncInspect: (payload) => ipcRenderer.invoke('workbench:gitsync-inspect', payload || {}),
  gitSyncPush: (payload) => ipcRenderer.invoke('workbench:gitsync-push', payload || {}),
  gitSyncPull: (payload) => ipcRenderer.invoke('workbench:gitsync-pull', payload || {}),
  gitSyncPack: (payload) => ipcRenderer.invoke('workbench:gitsync-pack', payload || {}),
  gitSyncImportHandoff: (payload) => ipcRenderer.invoke('workbench:gitsync-import-handoff', payload || {}),
  gitSyncBackup: (payload) => ipcRenderer.invoke('workbench:gitsync-backup', payload || {}),
  gitSyncOpenPrivate: (payload) => ipcRenderer.invoke('workbench:gitsync-open-private', payload || {}),
  gitSyncListRemote: () => ipcRenderer.invoke('workbench:gitsync-list-remote'),
  gitSyncClone: (payload) => ipcRenderer.invoke('workbench:gitsync-clone', payload || {}),

  /* ---- 内置应用（质量工程工作站 / 语境流利学） ---- */
  appsList: () => ipcRenderer.invoke('workbench:apps-list'),
  appsOpenWindow: (payload) => ipcRenderer.invoke('workbench:apps-open-window', payload || {}),
  appsCloseWindow: (payload) => ipcRenderer.invoke('workbench:apps-close-window', payload || {}),
  appsOpenSource: (payload) => ipcRenderer.invoke('workbench:apps-open-source', payload || {}),
  /** 应用 iframe 换页：{ appId, url, label, where: 'inline' | 'window' } */
  onAppsNav: (callback) => {
    ipcRenderer.on('workbench:apps-nav', (_event, payload) => callback(payload || {}));
  },
  /** 独立窗口开 / 关：{ appId, open, url } */
  onAppsWindow: (callback) => {
    ipcRenderer.on('workbench:apps-window', (_event, payload) => callback(payload || {}));
  },

  minimize: () => ipcRenderer.send('workbench:minimize'),
  close: () => ipcRenderer.send('workbench:close'),

  /** 悬浮球与手势偏好 */
  getPrefs: () => ipcRenderer.invoke('workbench:prefs-get'),
  setPref: (key, value) => ipcRenderer.invoke('workbench:prefs-set', { key, value }),

  /** 面板开合状态变化：{ open } */
  onPanelState: (callback) => {
    ipcRenderer.on('workbench:panel-state', (_event, payload) => callback(payload || { open: false }));
  },

  /** 提醒数据实时推送 */
  onReminderUpdate: (callback) => {
    ipcRenderer.on('workbench:reminder-update', (_event, payload) => callback(payload));
  },

  /** 任务看板实时推送（外部改写 kanban.json 时触发） */
  onKanbanUpdate: (callback) => {
    ipcRenderer.on('workbench:kanban-update', (_event, payload) => callback(payload));
  },

  /* ---- 账号与云同步 ---- */
  stateLoad: () => ipcRenderer.invoke('workbench:state-load'),
  stateSave: (data) => ipcRenderer.invoke('workbench:state-save', data),
  cloudStatus: () => ipcRenderer.invoke('workbench:cloud-status'),
  cloudSql: () => ipcRenderer.invoke('workbench:cloud-sql'),
  cloudSetMode: (mode) => ipcRenderer.invoke('workbench:cloud-set-mode', mode),
  cloudSaveSupabase: (payload) => ipcRenderer.invoke('workbench:cloud-supabase-config', payload),
  cloudTestSupabase: (payload) => ipcRenderer.invoke('workbench:cloud-supabase-test', payload),
  cloudSignUp: (payload) => ipcRenderer.invoke('workbench:cloud-auth-signup', payload),
  cloudSignIn: (payload) => ipcRenderer.invoke('workbench:cloud-auth-signin', payload),
  cloudSignOut: () => ipcRenderer.invoke('workbench:cloud-auth-signout'),
  cloudSaveWebdav: (payload) => ipcRenderer.invoke('workbench:cloud-webdav-config', payload),
  cloudTestWebdav: (payload) => ipcRenderer.invoke('workbench:cloud-webdav-test', payload),
  cloudSavePrefs: (payload) => ipcRenderer.invoke('workbench:cloud-prefs', payload),
  cloudSyncNow: (payload) => ipcRenderer.invoke('workbench:cloud-sync', payload),
  cloudOpenConflicts: () => ipcRenderer.send('workbench:cloud-open-conflicts'),
  onCloudUpdate: (callback) => {
    ipcRenderer.on('workbench:cloud-update', (_event, payload) => callback(payload));
  },

  /* ---- 零知识加密密码本 ---- */
  vaultStatus: () => ipcRenderer.invoke('workbench:vault-status'),
  vaultInit: (masterPassword) => ipcRenderer.invoke('workbench:vault-init', masterPassword),
  vaultUnlock: (masterPassword) => ipcRenderer.invoke('workbench:vault-unlock', masterPassword),
  vaultLock: () => ipcRenderer.invoke('workbench:vault-lock'),
  vaultSaveEntry: (entry) => ipcRenderer.invoke('workbench:vault-save-entry', entry),
  vaultDeleteEntry: (id) => ipcRenderer.invoke('workbench:vault-delete-entry', id),
  vaultChangePassword: (payload) => ipcRenderer.invoke('workbench:vault-change-password', payload),
  vaultSetAutoLock: (minutes) => ipcRenderer.invoke('workbench:vault-set-autolock', minutes),
  vaultGeneratePassword: (opts) => ipcRenderer.invoke('workbench:vault-generate-password', opts || {}),
  vaultCopySecret: (text) => ipcRenderer.invoke('workbench:vault-copy-secret', text),
  vaultExport: () => ipcRenderer.invoke('workbench:vault-export'),
  vaultImport: () => ipcRenderer.invoke('workbench:vault-import'),
  vaultFaceStatus: () => ipcRenderer.invoke('workbench:vault-face-status'),
  vaultFaceModelsDownload: () => ipcRenderer.invoke('workbench:vault-face-models-download'),
  vaultFaceEnroll: (payload) => ipcRenderer.invoke('workbench:vault-face-enroll', payload || {}),
  vaultFaceDelete: (slotId) => ipcRenderer.invoke('workbench:vault-face-delete', slotId),
  vaultFaceSetStrictness: (level) => ipcRenderer.invoke('workbench:vault-face-strictness', level),
  vaultFaceUnlock: (descriptor) => ipcRenderer.invoke('workbench:vault-face-unlock', descriptor),
  onVaultFaceModelProgress: (callback) => {
    ipcRenderer.on('workbench:vault-face-models-progress', (_event, payload) => callback(payload || {}));
  },
  onVaultLocked: (callback) => {
    ipcRenderer.on('workbench:vault-locked', (_event, payload) => callback(payload || {}));
  },
});
