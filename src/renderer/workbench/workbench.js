'use strict';

/**
 * Saint 的工作台 —— 渲染层逻辑
 *
 * 只依赖两个东西：localStorage（本地数据）和 window.saintWorkbench（主进程桥）。
 * 桥不在时（比如直接用浏览器打开 index.html 调试）自动降级，不报错。
 *
 * 三块功能：
 *   质量数据 —— 导入 MES 缺陷记录，出趋势与排行
 *   项目详情 —— 版本、规模、改动记录、维护操作
 *   知识库   —— 扫工作区 Markdown，做标题与正文检索
 */

const bridge = window.saintWorkbench || null;

const STORE_KEY = 'saint.workbench.v1';
/** 由主进程回填；直接双击 index.html 调试时保持空 */
let appVersion = '';

/* ---------------- 静态数据 ---------------- */

const PROJECTS = [
  {
    id: 'deepseek-floatball',
    name: '隐藏式个人助手',
    version: 'v2.1.0',
    desc: '无悬浮球极简设计：边角拖出个人工作台、工作台内一键唤出悬浮 AI 对话，自动扫描 D:\\AI项目 对接进度，集成 Supabase 加密云同步与安卓联动。',
    tags: ['Electron', '隐形工作台', '悬浮对话', '自动扫描'],
    icon: 'chat',
    featured: true,
    actions: [
      { id: 'open-chat', label: '打开对话', kind: 'primary' },
      { id: 'open-folder', label: '项目说明', kind: 'ghost' },
    ],
  },
];

const DEFAULT_LINKS = [
  { id: 'l-ds', name: 'DeepSeek', url: 'https://chat.deepseek.com', color: '#2f6fed' },
  { id: 'l-db', name: '豆包', url: 'https://www.doubao.com', color: '#0f9d76' },
  { id: 'l-qw', name: '千问', url: 'https://tongyi.aliyun.com', color: '#6b4fbb' },
  { id: 'l-gh', name: 'GitHub', url: 'https://github.com', color: '#24292f' },
];

const ICONS = {
  chat: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7.2A2.4 2.4 0 0 1 6.4 4.8h11.2A2.4 2.4 0 0 1 20 7.2v6.4a2.4 2.4 0 0 1-2.4 2.4H9.6L5.2 19.6v-3.6h-.8A1.4 1.4 0 0 1 4 14.6V7.2Z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M8.4 9.6h7.2M8.4 12.4h4.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  check: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M1.6 5.2 4 7.5 8.4 2.6" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  close: '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2.2 2.2l5.6 5.6M7.8 2.2 2.2 7.8" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

/* ---------------- 状态 ---------------- */

function defaultState() {
  return {
    todos: [],
    note: '',
    links: DEFAULT_LINKS.map((item) => ({ ...item })),
    theme: 'light',
    updatedAt: '',
  };
}

function loadState() {
  try {
    const raw = localStorage.getItem(STORE_KEY);
    if (!raw) return defaultState();
    const parsed = JSON.parse(raw);
    const base = defaultState();
    return {
      todos: Array.isArray(parsed.todos) ? parsed.todos : base.todos,
      note: typeof parsed.note === 'string' ? parsed.note : base.note,
      links: Array.isArray(parsed.links) ? parsed.links : base.links,
      theme: parsed.theme === 'dark' ? 'dark' : 'light',
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : '',
    };
  } catch (_) {
    return defaultState();
  }
}

let state = loadState();
let saveTimer = null;

function applyIncomingWorkbenchState(nextState) {
  if (!nextState || typeof nextState !== 'object') return;
  const base = defaultState();
  state = {
    todos: Array.isArray(nextState.todos) ? nextState.todos : base.todos,
    note: typeof nextState.note === 'string' ? nextState.note : base.note,
    links: Array.isArray(nextState.links) ? nextState.links : base.links,
    theme: nextState.theme === 'dark' ? 'dark' : 'light',
    updatedAt: typeof nextState.updatedAt === 'string' ? nextState.updatedAt : new Date().toISOString(),
  };
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(state));
  } catch (_) {}
  if (el.note) el.note.value = state.note;
  applyTheme(state.theme);
  renderAll();
}

function save(immediate = false) {
  state.updatedAt = new Date().toISOString();
  const write = () => {
    saveTimer = null;
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(state));
    } catch (_) {
      /* 存储满了也不该让界面崩 */
    }
    if (bridge && bridge.stateSave) {
      bridge.stateSave(state).catch(() => {});
    }
  };
  if (immediate) {
    if (saveTimer) clearTimeout(saveTimer);
    write();
    return;
  }
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(write, 320);
}

const uid = () => `i${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;

/* ---------------- DOM ---------------- */

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

const el = {
  crumb: $('#crumb'),
  scroll: $('#scroll'),
  heroDate: $('#hero-date'),
  heroGreet: $('#hero-greet'),
  clockTime: $('#clock-time'),
  clockDate: $('#clock-date'),
  statProjects: $('#stat-projects'),
  statTodos: $('#stat-todos'),
  statLinks: $('#stat-links'),
  statDot: $('#stat-dot'),
  statStatus: $('#stat-status'),
  featured: $('#featured-project'),
  todoForm: $('#todo-form'),
  todoInput: $('#todo-input'),
  todoList: $('#todo-list'),
  todoLeft: $('#todo-left'),
  note: $('#note'),
  noteState: $('#note-state'),
  linkGrid: $('#link-grid'),
  linkGridPage: $('#link-grid-page'),
  linkForm: $('#link-form'),
  linkName: $('#link-name'),
  linkUrl: $('#link-url'),
  projectList: $('#project-list'),
  railVersion: $('#rail-version'),
  aboutVersion: $('#about-version'),
  toast: $('#toast'),

  /* 质量数据 */
  mesDrop: $('#mes-drop'),
  btnMesPick: $('#btn-mes-pick'),
  mesMeta: $('#mes-meta'),
  mesReport: $('#mes-report'),
  mesEmpty: $('#mes-empty'),
  mesKpis: $('#mes-kpis'),
  mesTrend: $('#mes-trend'),
  trendTitle: $('#trend-title'),
  trendHint: $('#trend-hint'),
  mesDefects: $('#mes-defects'),
  mesProducts: $('#mes-products'),
  mesTable: $('#mes-table'),
  mesSampleHint: $('#mes-sample-hint'),

  /* 项目详情 */
  detailName: $('#detail-name'),
  detailSub: $('#detail-sub'),
  detailKpis: $('#detail-kpis'),
  detailModules: $('#detail-modules'),
  detailExt: $('#detail-ext'),
  detailScripts: $('#detail-scripts'),
  detailRecent: $('#detail-recent'),
  detailChangelog: $('#detail-changelog'),
  detailLogHint: $('#detail-log-hint'),
  detailOps: $('#detail-ops'),
  detailConsole: $('#detail-console'),

  /* 知识库 */
  kbRootLine: $('#kb-root-line'),
  kbInput: $('#kb-input'),
  kbMeta: $('#kb-meta'),
  kbList: $('#kb-list'),

  /* 提醒 */
  railReminderBadge: $('#rail-reminder-badge'),
  statReminders: $('#stat-reminders'),

  /* 任务看板（个人工作待办三列看板） */
  railKanbanBadge: $('#rail-kanban-badge'),
  kbKpis: $('#kanban-kpis'),
  kbQuickAdd: $('#kanban-quick-add'),
  ktTitle: $('#kt-title'),
  ktLinkToggle: $('#kt-link-toggle'),
  ktProject: $('#kt-project'),
  ktStatus: $('#kt-status'),
  ktPriority: $('#kt-priority'),
  ktDesc: $('#kt-desc'),
  kbFilterBar: $('#kanban-filter-bar'),
  kbBoardCols: $('#kanban-board-cols'),
  kbdCntTodo: $('#kbd-cnt-todo'),
  kbdCntDoing: $('#kbd-cnt-doing'),
  kbdCntDone: $('#kbd-cnt-done'),
  kbdColTodo: $('#kbd-col-todo'),
  kbdColDoing: $('#kbd-col-doing'),
  kbdColDone: $('#kbd-col-done'),

  /* 项目管理中心 */
  projNewForm: $('#proj-new-form'),
  projNewCode: $('#proj-new-code'),
  projNewName: $('#proj-new-name'),
  projNewStatus: $('#proj-new-status'),
  projNewStage: $('#proj-new-stage'),
  projNewNext: $('#proj-new-next'),
  projNewBlocker: $('#proj-new-blocker'),
  projScanRootHint: $('#proj-scan-root-hint'),
  projKpis: $('#proj-kpis'),
  projArchivedCount: $('#proj-archived-count'),
  projArchivedBody: $('#proj-archived-body'),

  /* 项目详情与汇报资料 */
  kpCode: $('#kp-code'),
  kpName: $('#kp-name'),
  kpStatus: $('#kp-status'),
  kpProgMode: $('#kp-prog-mode'),
  kpProgress: $('#kp-progress'),
  kpProgressVal: $('#kp-progress-val'),
  kpProgHint: $('#kp-prog-hint'),
  kpKpis: $('#kp-kpis'),
  kpMetaForm: $('#kp-meta-form'),
  kpStage: $('#kp-stage'),
  kpNext: $('#kp-next'),
  kpBlocker: $('#kp-blocker'),
  kpAddTaskForm: $('#kp-add-task-form'),
  kpTaskTitle: $('#kp-task-title'),
  kpTaskStatus: $('#kp-task-status'),
  kpTasksList: $('#kp-tasks-list'),
  kpLinkedWrap: $('#kp-linked-wrap'),
  kpLinkedList: $('#kp-linked-list'),
  kpReportForm: $('#kp-report-form'),
  kpRepTitle: $('#kp-rep-title'),
  kpRepPath: $('#kp-rep-path'),
  kpRepNote: $('#kp-rep-note'),
  kpReportsList: $('#kp-reports-list'),
  remStatus: $('#rem-status'),
  remKpis: $('#rem-kpis'),
  remTabs: $('#rem-tabs'),
  remCount: $('#rem-count'),
  remList: $('#rem-list'),
  remRules: $('#rem-rules'),
  remIntake: $('#rem-intake'),
  ruleForm: $('#rule-form'),
  ruleName: $('#rule-name'),
  ruleType: $('#rule-type'),
  ruleDays: $('#rule-days'),
  ruleKeyword: $('#rule-keyword'),

  /* 偏好设置 */
  prefsCard: $('#prefs-card'),
  prefCornerReveal: $('#pref-corner-reveal'),
  prefCorner: $('#pref-corner'),
  prefPrimarySite: $('#pref-primary-site'),
  prefSelection: $('#pref-selection'),
  prefPanelOnTop: $('#pref-panel-ontop'),
  prefAutoLaunch: $('#pref-autolaunch'),

  /* 账号与云同步 */
  railCloudDot: $('#rail-cloud-dot'),
  btnCloudPill: $('#btn-cloud-pill'),
  cloudPillText: $('#cloud-pill-text'),
  btnCloudQuickSync: $('#btn-cloud-quick-sync'),
  btnCloudModeToggle: $('#btn-cloud-mode-toggle'),
  btnCloudPull: $('#btn-cloud-pull'),
  btnCloudPush: $('#btn-cloud-push'),
  btnCloudSyncNow: $('#btn-cloud-sync-now'),
  cloudModeBadge: $('#cloud-mode-badge'),
  cloudOverviewText: $('#cloud-overview-text'),
  cloudAuthBadge: $('#cloud-auth-badge'),
  cloudSbForm: $('#cloud-sb-form'),
  sbUrl: $('#sb-url'),
  sbKey: $('#sb-key'),
  btnSbTest: $('#btn-sb-test'),
  btnSbCopySql: $('#btn-sb-copy-sql'),
  cloudAuthLoggedOut: $('#cloud-auth-logged-out'),
  cloudAuthLoggedIn: $('#cloud-auth-logged-in'),
  cloudAuthTabs: $('#cloud-auth-tabs'),
  cloudAuthForm: $('#cloud-auth-form'),
  authNameWrap: $('#auth-name-wrap'),
  authName: $('#auth-name'),
  authEmail: $('#auth-email'),
  authPassword: $('#auth-password'),
  btnAuthSubmit: $('#btn-auth-submit'),
  authUserName: $('#auth-user-name'),
  authUserEmail: $('#auth-user-email'),
  btnAuthSignout: $('#btn-auth-signout'),
  davEnabled: $('#dav-enabled'),
  davProviderGrid: $('#dav-provider-grid'),
  davGuide: $('#dav-guide'),
  cloudDavForm: $('#cloud-dav-form'),
  davUrl: $('#dav-url'),
  davUser: $('#dav-user'),
  davPass: $('#dav-pass'),
  davDir: $('#dav-dir'),
  btnDavTest: $('#btn-dav-test'),
  cloudPrefsForm: $('#cloud-prefs-form'),
  syncScopeKanban: $('#sync-scope-kanban'),
  syncScopeState: $('#sync-scope-state'),
  syncScopeKb: $('#sync-scope-kb'),
  syncScopeVault: $('#sync-scope-vault'),

  /* 零知识加密密码本 */
  railVaultDot: $('#rail-vault-dot'),
  vaultHeadActions: $('#vault-head-actions'),
  vaultAutolockSelect: $('#vault-autolock-select'),
  btnVaultExport: $('#btn-vault-export'),
  btnVaultPasswd: $('#btn-vault-passwd'),
  btnVaultLock: $('#btn-vault-lock'),
  btnVaultNew: $('#btn-vault-new'),
  vaultSetupView: $('#vault-setup-view'),
  vaultSetupForm: $('#vault-setup-form'),
  vaultSetupPwd: $('#vault-setup-pwd'),
  vaultSetupPwd2: $('#vault-setup-pwd2'),
  vaultSetupStrength: $('#vault-setup-strength'),
  vaultSetupBtn: $('#vault-setup-btn'),
  btnVaultPullCloudInit: $('#btn-vault-pull-cloud-init'),
  btnVaultImportInit: $('#btn-vault-import-init'),
  vaultLockView: $('#vault-lock-view'),
  vaultLockMeta: $('#vault-lock-meta'),
  vaultUnlockModeTabs: $('#vault-unlock-mode-tabs'),
  vaultUnlockPwdPanel: $('#vault-unlock-pwd-panel'),
  vaultUnlockFacePanel: $('#vault-unlock-face-panel'),
  vaultFaceRing: $('#vault-face-ring'),
  vaultFaceVideo: $('#vault-face-video'),
  vaultFacePlaceholder: $('#vault-face-placeholder'),
  vaultFaceCamBar: $('#vault-face-cam-bar'),
  vaultFaceCamSelect: $('#vault-face-cam-select'),
  vaultFaceStatus: $('#vault-face-status'),
  vaultFaceDl: $('#vault-face-dl'),
  vaultFaceDlBar: $('#vault-face-dl-bar'),
  vaultFaceDlTxt: $('#vault-face-dl-txt'),
  btnVaultFaceRetry: $('#btn-vault-face-retry'),
  btnVaultFaceToPwd: $('#btn-vault-face-to-pwd'),
  vaultUnlockForm: $('#vault-unlock-form'),
  vaultUnlockPwd: $('#vault-unlock-pwd'),
  vaultUnlockBtn: $('#vault-unlock-btn'),
  btnVaultPullCloud: $('#btn-vault-pull-cloud'),
  btnVaultImportLock: $('#btn-vault-import-lock'),
  vaultUnlockedView: $('#vault-unlocked-view'),
  btnVaultFaceManage: $('#btn-vault-face-manage'),
  vaultFaceModal: $('#vault-face-modal'),
  btnVfClose: $('#btn-vf-close'),
  vfModelBar: $('#vf-model-bar'),
  vfStrictBar: $('#vf-strict-bar'),
  vfStrictnessSelect: $('#vf-strictness-select'),
  vfModelTip: $('#vf-model-tip'),
  btnVfDownloadModel: $('#btn-vf-download-model'),
  vfEnrollDl: $('#vf-enroll-dl'),
  vfEnrollDlBar: $('#vf-enroll-dl-bar'),
  vfEnrollDlTxt: $('#vf-enroll-dl-txt'),
  vfSlotsList: $('#vf-slots-list'),
  vfEnrollStage: $('#vf-enroll-stage'),
  vfEnrollRing: $('#vf-enroll-ring'),
  vfEnrollVideo: $('#vf-enroll-video'),
  vfEnrollCamBar: $('#vf-enroll-cam-bar'),
  vfEnrollCamSelect: $('#vf-enroll-cam-select'),
  vfEnrollDots: $('#vf-enroll-dots'),
  vfEnrollStatus: $('#vf-enroll-status'),
  btnVfCancelEnroll: $('#btn-vf-cancel-enroll'),
  vaultSearch: $('#vault-search'),
  vaultCats: $('#vault-cats'),
  vaultCountText: $('#vault-count-text'),
  vaultList: $('#vault-list'),
  vaultEntryModal: $('#vault-entry-modal'),
  veModalTitle: $('#ve-modal-title'),
  btnVeClose: $('#btn-ve-close'),
  btnVeCancel: $('#btn-ve-cancel'),
  vaultEntryForm: $('#vault-entry-form'),
  veTitle: $('#ve-title'),
  veCategory: $('#ve-category'),
  veUrl: $('#ve-url'),
  veUsername: $('#ve-username'),
  vePassword: $('#ve-password'),
  veStrength: $('#ve-strength'),
  btnVeGen: $('#btn-ve-gen'),
  veNote: $('#ve-note'),
  veFavorite: $('#ve-favorite'),
  vaultPasswdModal: $('#vault-passwd-modal'),
  btnVpClose: $('#btn-vp-close'),
  btnVpCancel: $('#btn-vp-cancel'),
  vaultPasswdForm: $('#vault-passwd-form'),
  vpOld: $('#vp-old'),
  vpNew: $('#vp-new'),
  vpNew2: $('#vp-new2'),
  vpStrength: $('#vp-strength'),
  syncE2eeEnabled: $('#sync-e2ee-enabled'),
  syncE2eePass: $('#sync-e2ee-pass'),
  syncAutoStartup: $('#sync-auto-startup'),
  syncAutoChange: $('#sync-auto-change'),
  syncInterval: $('#sync-interval'),
  btnCloudConflicts: $('#btn-cloud-conflicts'),
  cloudLastSummary: $('#cloud-last-summary'),
  cloudLogList: $('#cloud-log-list'),

  /* 任务编辑弹窗与大图灯箱 */
  ktEditModal: $('#kt-edit-modal'),
  ktEditForm: $('#kt-edit-form'),
  kteSub: $('#kte-sub'),
  btnKteClose: $('#btn-kte-close'),
  btnKteCancel: $('#btn-kte-cancel'),
  kteTitle: $('#kte-title'),
  kteStatus: $('#kte-status'),
  ktePriority: $('#kte-priority'),
  kteLinkToggle: $('#kte-link-toggle'),
  kteProject: $('#kte-project'),
  kteDesc: $('#kte-desc'),
  kteAttachCnt: $('#kte-attach-cnt'),
  btnKtePickImg: $('#btn-kte-pick-img'),
  kteFileInput: $('#kte-file-input'),
  kteAttachDrop: $('#kte-attach-drop'),
  kteAttachGrid: $('#kte-attach-grid'),
  imgLightbox: $('#img-lightbox'),
  imgLightboxName: $('#img-lightbox-name'),
  imgLightboxImg: $('#img-lightbox-img'),
  btnLightboxClose: $('#btn-lightbox-close'),

  /* 项目级 Gitee 同步、云端拉取与多 Agent 交接弹窗 */
  btnProjGiteeCfg: $('#btn-proj-gitee-cfg'),
  btnProjGiteeCloud: $('#btn-proj-gitee-cloud'),
  btnKpPack: $('#btn-kp-pack'),
  btnKpPull: $('#btn-kp-pull'),
  btnKpPush: $('#btn-kp-push'),
  btnKpSyncModal: $('#btn-kp-sync-modal'),

  giteeCfgModal: $('#gitee-cfg-modal'),
  giteeCfgForm: $('#gitee-cfg-form'),
  btnGcfgClose: $('#btn-gcfg-close'),
  btnGcfgCancel: $('#btn-gcfg-cancel'),
  gcfgStatusBar: $('#gcfg-status-bar'),
  gcfgMachine: $('#gcfg-machine'),
  gcfgAgent: $('#gcfg-agent'),
  gcfgUser: $('#gcfg-user'),
  gcfgEmail: $('#gcfg-email'),
  gcfgToken: $('#gcfg-token'),
  btnGcfgTest: $('#btn-gcfg-test'),
  gcfgGitExe: $('#gcfg-git-exe'),
  btnGcfgPickGit: $('#btn-gcfg-pick-git'),
  gcfgGitDetected: $('#gcfg-git-detected'),

  giteeCloudModal: $('#gitee-cloud-modal'),
  btnGcloudClose: $('#btn-gcloud-close'),
  gcloudSub: $('#gcloud-sub'),
  gcloudFilter: $('#gcloud-filter'),
  btnGcloudRefresh: $('#btn-gcloud-refresh'),
  giteeCloudList: $('#gitee-cloud-list'),
  gcloudManualUrl: $('#gcloud-manual-url'),
  gcloudManualFolder: $('#gcloud-manual-folder'),
  btnGcloudManualClone: $('#btn-gcloud-manual-clone'),

  projSyncModal: $('#proj-sync-modal'),
  btnPsyncClose: $('#btn-psync-close'),
  psyncTitle: $('#psync-title'),
  psyncPath: $('#psync-path'),
  psyncStatusBar: $('#psync-status-bar'),
  psyncBlockAlert: $('#psync-block-alert'),
  psyncBlockTitle: $('#psync-block-title'),
  psyncBlockList: $('#psync-block-list'),
  psyncIsolateWrap: $('#psync-isolate-wrap'),
  btnPsyncIsolatePush: $('#btn-psync-isolate-push'),
  psyncRemotePill: $('#psync-remote-pill'),
  psyncSummary: $('#psync-summary'),
  psyncRemoteSetup: $('#psync-remote-setup'),
  psyncSlug: $('#psync-slug'),
  btnPsyncAutocreate: $('#btn-psync-autocreate'),
  psyncRemoteInput: $('#psync-remote-input'),
  btnPsyncBindPush: $('#btn-psync-bind-push'),
  psyncBoundActions: $('#psync-bound-actions'),
  btnPsyncPush: $('#btn-psync-push'),
  btnPsyncPull: $('#btn-psync-pull'),
  btnPsyncEditRemote: $('#btn-psync-edit-remote'),
  btnPsyncPackLocal: $('#btn-psync-pack-local'),
  btnPsyncPackWeb: $('#btn-psync-pack-web'),
  btnPsyncImportClip: $('#btn-psync-import-clip'),
  psyncImportText: $('#psync-import-text'),
  psyncImportAgent: $('#psync-import-agent'),
  btnPsyncImportBtn: $('#btn-psync-import-btn'),
  btnPsyncImportAndPush: $('#btn-psync-import-and-push'),
  btnPsyncBakStd: $('#btn-psync-bak-std'),
  btnPsyncBakFull: $('#btn-psync-bak-full'),
  btnPsyncOpenLp: $('#btn-psync-open-lp'),
  btnPsyncOpenBak: $('#btn-psync-open-bak'),

  /* 扫描规则与跨电脑项目汇报 */
  projDeviceTabs: $('#proj-device-tabs'),
  btnProjRules: $('#btn-proj-rules'),
  btnProjReport: $('#btn-proj-report'),
  projRulesModal: $('#proj-rules-modal'),
  btnPrClose: $('#btn-pr-close'),
  btnPrCancel: $('#btn-pr-cancel'),
  projRulesForm: $('#proj-rules-form'),
  prDeviceName: $('#pr-device-name'),
  prRootsList: $('#pr-roots-list'),
  btnPrAddRoot: $('#btn-pr-add-root'),
  prParseMd: $('#pr-parse-md'),
  prParseHandoff: $('#pr-parse-handoff'),
  prIgnoreDirs: $('#pr-ignore-dirs'),
  prRulesDoc: $('#pr-rules-doc'),
  projReportModal: $('#proj-report-modal'),
  btnPrpClose: $('#btn-prp-close'),
  prpDevice: $('#prp-device'),
  prpWindow: $('#prp-window'),
  prpStatus: $('#prp-status'),
  prpKpis: $('#prp-kpis'),
  prpPreview: $('#prp-preview'),
  btnPrpCopy: $('#btn-prp-copy'),
  btnPrpExportMd: $('#btn-prp-export-md'),
  btnPrpExportCsv: $('#btn-prp-export-csv'),
};

/* ---------------- 工具 ---------------- */

let toastTimer = null;
function toast(message) {
  el.toast.textContent = message;
  el.toast.classList.add('is-on');
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.toast.classList.remove('is-on'), 1800);
}

function escapeHtml(text) {
  return String(text === null || text === undefined ? '' : text).replace(/[&<>"']/g, (ch) => {
    return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch];
  });
}

function safeColor(value) {
  return /^#[0-9a-f]{3,8}$/i.test(String(value || '')) ? value : '#2f6fed';
}

function initialOf(name) {
  const trimmed = String(name || '').trim();
  if (!trimmed) return '?';
  const first = trimmed[0];
  return /[a-z0-9]/i.test(first) ? first.toUpperCase() : first;
}

function hostOf(url) {
  try {
    return new URL(url).host.replace(/^www\./, '');
  } catch (_) {
    return url;
  }
}

const WEEK = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function greeting(hour) {
  if (hour < 5) return '夜深了';
  if (hour < 11) return '早上好';
  if (hour < 13) return '中午好';
  if (hour < 18) return '下午好';
  return '晚上好';
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function fmtNum(n) {
  const value = Number(n);
  if (!Number.isFinite(value)) return '0';
  return value.toLocaleString('zh-CN');
}

function fmtDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function agoText(iso) {
  if (!iso) return '—';
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return '—';
  const min = Math.floor((Date.now() - t) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 30) return `${day} 天前`;
  return `${Math.floor(day / 30)} 个月前`;
}

function needBridge(what) {
  if (bridge) return true;
  toast(`${what}需要从桌面版打开`);
  return false;
}

/* ---------------- 渲染：项目 ---------------- */

function projectCard(project) {
  return `
    <div class="proj-top">
      <div class="proj-icon">${ICONS[project.icon] || ICONS.chat}</div>
      <div>
        <div class="proj-name">${project.name}</div>
        <div class="proj-meta">${project.version} · 本机运行</div>
      </div>
    </div>
    <p class="proj-desc">${project.desc}</p>
    <div class="tags">${project.tags.map((tag) => `<span class="tag">${tag}</span>`).join('')}</div>
    <div class="proj-actions">
      ${project.actions
        .map(
          (action) =>
            `<button class="${action.kind === 'primary' ? 'primary-btn' : 'ghost-btn'}" data-action="${action.id}">${action.label}</button>`
        )
        .join('')}
    </div>
  `;
}

function renderFeatured() {
  const project = PROJECTS.find((item) => item.featured) || PROJECTS[0];
  if (!project) {
    el.featured.innerHTML = '<p class="empty">还没有项目</p>';
    return;
  }
  el.featured.innerHTML = projectCard(project);
  el.featured.querySelectorAll('[data-action]').forEach((btn) => {
    btn.addEventListener('click', () => runProjectAction(btn.dataset.action));
  });
}

let projDeviceFilter = 'ALL';

function projectDeviceNames(p) {
  const names = [];
  if (p && p.devices && typeof p.devices === 'object') {
    Object.values(p.devices).forEach((d) => {
      const n = String((d && d.deviceName) || '').trim();
      if (n && !names.includes(n)) names.push(n);
    });
  }
  if (!names.length && p && p.lastDevice) names.push(String(p.lastDevice).trim());
  return names;
}

function renderProjects() {
  const allKbProjects = kanbanData && Array.isArray(kanbanData.projects) ? kanbanData.projects : [];
  const archived = kanbanData && Array.isArray(kanbanData.archived) ? kanbanData.archived : [];

  const allDevices = [];
  allKbProjects.forEach((p) => {
    projectDeviceNames(p).forEach((n) => {
      if (!allDevices.includes(n)) allDevices.push(n);
    });
  });
  const hasUnbound = allKbProjects.some((p) => projectDeviceNames(p).length === 0);
  if (projDeviceFilter !== 'ALL' && projDeviceFilter !== 'UNBOUND' && !allDevices.includes(projDeviceFilter)) {
    projDeviceFilter = 'ALL';
  }
  if (el.projDeviceTabs) {
    if (allDevices.length > 0) {
      el.projDeviceTabs.hidden = false;
      const tabs = [
        `<button class="rem-tab ${projDeviceFilter === 'ALL' ? 'is-on' : ''}" data-proj-dev="ALL" type="button">全部电脑 (${allKbProjects.length})</button>`,
        ...allDevices.map((dn) => {
          const cnt = allKbProjects.filter((p) => projectDeviceNames(p).includes(dn)).length;
          return `<button class="rem-tab ${projDeviceFilter === dn ? 'is-on' : ''}" data-proj-dev="${escapeHtml(dn)}" type="button">${escapeHtml(dn)} (${cnt})</button>`;
        }),
      ];
      if (hasUnbound) {
        const uCnt = allKbProjects.filter((p) => projectDeviceNames(p).length === 0).length;
        tabs.push(`<button class="rem-tab ${projDeviceFilter === 'UNBOUND' ? 'is-on' : ''}" data-proj-dev="UNBOUND" type="button">云端/手工台账 (${uCnt})</button>`);
      }
      el.projDeviceTabs.innerHTML = tabs.join('');
    } else {
      el.projDeviceTabs.hidden = true;
    }
  }

  const kbProjects = allKbProjects.filter((p) => {
    if (projDeviceFilter === 'ALL') return true;
    const names = projectDeviceNames(p);
    if (projDeviceFilter === 'UNBOUND') return names.length === 0;
    return names.includes(projDeviceFilter);
  });

  const doingCount = kbProjects.filter((p) => p.status === '进行中').length;
  const talkCount = kbProjects.filter((p) => p.status === '洽谈').length;
  const totalReports = kbProjects.reduce((sum, p) => sum + ((p.reports || []).length), 0);

  if (el.projKpis) {
    el.projKpis.innerHTML = [
      kpiNode('在管项目', String(kbProjects.length), '项目总盘'),
      kpiNode('进行中', String(doingCount), '主力推进'),
      kpiNode('洽谈 / 待定', String(talkCount), '等外部对齐'),
      kpiNode('附带汇报资料', String(totalReports), '可一键打开'),
    ].join('');
  }

  const kbHtml = kbProjects.length
    ? kbProjects
        .map((p) => {
          const st = projectSubtaskStats(p);
          const linkedCount = projectLinkedTasks(p.id).length;
          const prog = computeProjectProgress(p);
          const modeLabel =
            p.progressMode === 'subtasks' && st.total > 0
              ? `子任务进度 ${st.done}/${st.total}`
              : '手动进度';
          const linkedLabel = linkedCount > 0 ? ` · 看板联动 ${linkedCount}` : '';
          const reports = Array.isArray(p.reports) ? p.reports : [];
          const repChips = reports.length
            ? `<div class="proj-rep-chips">
                <span class="proj-rep-label">汇报资料 (${reports.length})：</span>
                ${reports
                  .map(
                    (r) =>
                      `<button class="proj-rep-chip" type="button" data-rep-open-direct="${escapeHtml(r.path)}" title="${escapeHtml(r.path)}"><i>${escapeHtml(r.type || 'file')}</i><span>${escapeHtml(r.title)}</span></button>`
                  )
                  .join('')}
              </div>`
            : `<div class="proj-rep-chips"><span class="proj-rep-label">汇报资料：暂无（点「管理项目与资料」可附加）</span></div>`;

          const gs = p.gitSync || null;
          const dirOk = Boolean(p.dirPath && (!gs || gs.dirExists));
          const remoteOnly = Boolean(gs && !gs.dirExists && gs.remoteUrl);

          const bridgeBadge = dirOk
            ? (p.hasBridgeFile
                ? `<span class="proj-bridge-badge is-linked" title="${escapeHtml(p.bridgePath || '')}">已对接 workbench-project.json</span>`
                : '<span class="proj-bridge-badge is-missing" title="点击下方按钮可自动生成对接文件">未建对接文件</span>')
            : '';
          const remoteHostLabel = gs && gs.remoteUrl
            ? (/gitee\.com/i.test(gs.remoteUrl)
                ? 'Gitee 已绑定'
                : (/github\.com/i.test(gs.remoteUrl) ? 'GitHub 已绑定' : 'Git 已绑定'))
            : 'Git 已绑定';
          const gitBadge = remoteOnly
            ? `<span class="proj-git-badge is-remote-only" title="${escapeHtml(gs.remoteUrl)}">云端可拉取</span>`
            : (gs && gs.hasRemote
                ? `<span class="proj-git-badge is-synced" title="${escapeHtml(gs.remoteUrl || '')}">${remoteHostLabel}</span>`
                : (gs && gs.hasGit ? '<span class="proj-git-badge">本地 Git</span>' : ''));
          const handoffBadge = dirOk && gs && gs.hasHandoff
            ? '<span class="proj-git-badge is-handoff" title="已维护 .ai-handoff 跨电脑多 Agent 交接记忆">AI交接就绪</span>'
            : '';
          const devNames = projectDeviceNames(p);
          const deviceBadge = devNames.length
            ? `<span class="proj-device-badge" title="来源设备：${escapeHtml(devNames.join(' / '))}">${escapeHtml(devNames.join(' · '))}</span>`
            : '';

          return `<article class="card proj-kb-card">
            <div class="kb-pcard-head">
              <div class="kb-pcard-title">
                <span class="kb-code-badge">${escapeHtml(p.code)}</span>
                <span>${escapeHtml(p.name)}</span>
              </div>
              <div class="kb-pcard-badges">
                ${deviceBadge}
                ${bridgeBadge}
                ${gitBadge}
                ${handoffBadge}
                <span class="kb-status-pill ${kbStatusClass(p.status)}">${escapeHtml(p.status)}</span>
              </div>
            </div>
            <div class="kb-prog-row">
              <div class="kb-prog-track"><div class="kb-prog-fill" style="width:${prog}%"></div></div>
              <span class="kb-prog-val">${prog}%</span>
            </div>
            <div class="kb-kv"><b>阶段：</b>${escapeHtml(p.stage || '—')}</div>
            <div class="kb-kv"><b>下一步：</b>${escapeHtml(p.nextStep || '—')}</div>
            ${p.blocker ? `<div class="kb-kv kb-kv--warn"><b>卡点：</b>${escapeHtml(p.blocker)}</div>` : ''}
            ${repChips}
            <div class="kb-pcard-foot">
              <span class="kb-counts">${modeLabel} · 子任务 ${st.total} 项（已完成 ${st.done}）${linkedLabel}</span>
              <div class="rem-actions">
                ${remoteOnly ? `<button class="primary-btn" type="button" data-proj-clone-card="${escapeHtml(p.id)}">拉取到本机</button>` : ''}
                ${dirOk ? `<button class="ghost-btn" type="button" data-proj-open-dir="${escapeHtml(p.id)}">打开目录</button>` : ''}
                ${dirOk && !p.hasBridgeFile ? `<button class="ghost-btn" type="button" data-proj-init-bridge="${escapeHtml(p.id)}">生成对接文件</button>` : ''}
                ${dirOk ? `<button class="ghost-btn" type="button" data-proj-pack="${escapeHtml(p.id)}" title="一键复制最新 AI 交接提示词到剪贴板">复制交接词</button>` : ''}
                ${dirOk && gs && gs.hasRemote ? `<button class="ghost-btn" type="button" data-proj-pull="${escapeHtml(p.id)}" title="从 Gitee 拉取最新并自动复制交接词">拉取</button>` : ''}
                ${dirOk ? `<button class="ghost-btn proj-push-btn" type="button" data-proj-push="${escapeHtml(p.id)}" title="安全检查并一键上传推送到 Gitee 私有云">上传 Gitee</button>` : ''}
                ${dirOk ? `<button class="ghost-btn" type="button" data-proj-sync-modal="${escapeHtml(p.id)}" title="网页AI导入、本地ZIP备份与私有库设置">同步/备份</button>` : ''}
                <button class="primary-btn" type="button" data-proj-detail="${escapeHtml(p.id)}">管理项目与资料</button>
              </div>
            </div>
          </article>`;
        })
        .join('')
    : '<div class="card empty-card"><p class="empty">还没有项目，点右上角「新建项目」创建第一个。</p></div>';

  const builtinHtml = PROJECTS.map(
    (project) => `
      <div class="project-row" data-project="${project.id}" role="button" tabindex="0">
        <div class="proj-icon">${ICONS[project.icon] || ICONS.chat}</div>
        <div class="project-row-main">
          <div class="proj-name">${project.name} <span class="proj-meta">${project.version}</span></div>
          <p class="proj-desc">${project.desc}</p>
        </div>
        <span class="row-arrow">详情 ›</span>
      </div>`
  ).join('');

  el.projectList.innerHTML = `${kbHtml}<div class="proj-divider">本机工作台项目</div>${builtinHtml}`;

  if (el.projArchivedCount && el.projArchivedBody) {
    el.projArchivedCount.textContent = `${archived.length} 项`;
    el.projArchivedBody.innerHTML = archived.length
      ? archived
          .map(
            (item) => `<tr>
              <td class="td-mono">${escapeHtml(item.code)}</td>
              <td>${escapeHtml(item.name)}</td>
              <td>${escapeHtml(item.disposition)}</td>
              <td>${escapeHtml(item.note)}</td>
            </tr>`
          )
          .join('')
      : '<tr><td colspan="4" class="empty">暂无归档记录</td></tr>';
  }

  el.projectList.querySelectorAll('[data-project]').forEach((row) => {
    row.addEventListener('click', () => openProjectDetail());
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        openProjectDetail();
      }
    });
  });
}

function runProjectAction(action) {
  if (action === 'open-chat') {
    if (bridge && bridge.openChat) {
      bridge.openChat();
      toast('已唤出对话面板');
    } else {
      toast('桌面上打开才能唤出面板');
    }
    return;
  }
  if (action === 'open-folder') {
    if (bridge && bridge.openProject) {
      bridge.openProject();
      toast('已在资源管理器里打开');
    } else {
      toast('桌面上打开才能定位项目目录');
    }
  }
}

/* ---------------- 渲染：待办 ---------------- */

function renderTodos() {
  const list = state.todos;
  const left = list.filter((item) => !item.done).length;
  el.todoLeft.textContent = list.length ? `${left} 项未完成` : '还没有待办';
  el.statTodos.textContent = String(left);

  if (!list.length) {
    el.todoList.innerHTML = '<li class="empty">列表是空的。加一件今天该做的事。</li>';
    return;
  }

  el.todoList.innerHTML = list
    .map(
      (item) => `
      <li class="todo-item ${item.done ? 'is-done' : ''}" data-id="${item.id}">
        <button class="todo-check" data-toggle title="${item.done ? '标记未完成' : '标记完成'}">${ICONS.check}</button>
        <span class="todo-text">${escapeHtml(item.text)}</span>
        <button class="todo-del" data-del title="删除">${ICONS.close}</button>
      </li>`
    )
    .join('');

  el.todoList.querySelectorAll('[data-toggle]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.closest('.todo-item').dataset.id;
      const todo = state.todos.find((item) => item.id === id);
      if (!todo) return;
      todo.done = !todo.done;
      save();
      renderTodos();
    });
  });

  el.todoList.querySelectorAll('[data-del]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const id = btn.closest('.todo-item').dataset.id;
      state.todos = state.todos.filter((item) => item.id !== id);
      save();
      renderTodos();
    });
  });
}

/* ---------------- 渲染：快捷方式 ---------------- */

function linkNode(link) {
  const node = document.createElement('div');
  node.className = 'link-item';
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.title = link.url;
  node.innerHTML = `
    <span class="link-dot" style="background:${safeColor(link.color)}">${escapeHtml(initialOf(link.name))}</span>
    <span class="link-name">${escapeHtml(link.name)}</span>
    <button class="link-del" data-del title="移除">${ICONS.close}</button>
  `;

  const open = () => {
    if (bridge && bridge.openExternal) {
      bridge.openExternal(link.url);
    } else {
      window.open(link.url, '_blank');
    }
  };

  node.addEventListener('click', (event) => {
    if (event.target.closest('[data-del]')) return;
    open();
  });
  node.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      open();
    }
  });
  node.querySelector('[data-del]').addEventListener('click', (event) => {
    event.stopPropagation();
    state.links = state.links.filter((item) => item.id !== link.id);
    save();
    renderLinks();
    toast(`已移除 ${link.name}`);
  });

  return node;
}

function renderLinks() {
  const fill = (host) => {
    host.innerHTML = '';
    if (!state.links.length) {
      host.innerHTML = '<p class="empty">还没有快捷方式</p>';
      return;
    }
    state.links.forEach((link) => host.appendChild(linkNode(link)));
  };
  fill(el.linkGrid);
  fill(el.linkGridPage);
  el.statLinks.textContent = String(state.links.length);
}

/* ---------------- 渲染：概览 ---------------- */

function renderStats() {
  const kanbanCount =
    kanbanData && Array.isArray(kanbanData.projects) ? kanbanData.projects.length : 0;
  el.statProjects.textContent = String(kanbanCount || PROJECTS.length);
  el.statTodos.textContent = String(state.todos.filter((item) => !item.done).length);
  el.statLinks.textContent = String(state.links.length);
}

function renderClock() {
  const now = new Date();
  const h = now.getHours();
  el.clockTime.textContent = `${pad(h)}:${pad(now.getMinutes())}`;
  el.clockDate.textContent = `${now.getFullYear()}年${now.getMonth() + 1}月${now.getDate()}日 · ${WEEK[now.getDay()]}`;
  el.heroDate.textContent = `${now.getFullYear()}.${pad(now.getMonth() + 1)}.${pad(now.getDate())} ${WEEK[now.getDay()]}`;
  el.heroGreet.textContent = greeting(h);
}

function renderAll() {
  renderClock();
  renderStats();
  renderTodos();
  renderLinks();
}

/* ============================================================
 * 质量数据
 * ============================================================ */

let mesLoaded = false;
let mesCurrent = null;

function kpiNode(label, value, hint) {
  return `<div class="kpi">
    <span class="kpi-num">${escapeHtml(value)}</span>
    <span class="kpi-label">${escapeHtml(label)}</span>
    ${hint ? `<span class="kpi-hint">${escapeHtml(hint)}</span>` : ''}
  </div>`;
}

function renderTrend(byDate) {
  const items = (byDate || []).filter((item) => item.date !== '未标注日期');
  if (!items.length) {
    el.mesTrend.innerHTML = '<p class="empty">表里没有可识别的日期列</p>';
    el.trendHint.textContent = '';
    return;
  }

  const max = Math.max(...items.map((item) => item.count), 1);
  const step = Math.max(1, Math.ceil(items.length / 9));

  el.trendHint.textContent = `${items.length} 天 · 峰值 ${max} 条`;
  el.mesTrend.innerHTML = `<div class="chart-bars">${items
    .map((item, index) => {
      const height = Math.max(4, Math.round((item.count / max) * 100));
      const label = index % step === 0 ? item.date.slice(5) : '';
      return `<div class="bar-col" title="${item.date}：${item.count} 条 / ${item.qty} 件">
        <span class="bar-val">${item.count}</span>
        <div class="bar-track"><div class="bar-fill" style="height:${height}%"></div></div>
        <span class="bar-x">${label}</span>
      </div>`;
    })
    .join('')}</div>`;
}

function renderBars(host, rows, emptyText) {
  if (!rows || !rows.length) {
    host.innerHTML = `<p class="empty">${emptyText}</p>`;
    return;
  }
  const max = Math.max(...rows.map((row) => row.count), 1);
  host.innerHTML = rows
    .map((row) => {
      const width = Math.max(3, Math.round((row.count / max) * 100));
      return `<div class="bar-row" title="${escapeHtml(row.name)}：${row.count} 条 / ${row.qty} 件">
        <span class="bar-name">${escapeHtml(row.name)}</span>
        <span class="bar-line"><i style="width:${width}%"></i></span>
        <span class="bar-num">${row.count}</span>
      </div>`;
    })
    .join('');
}

function renderMesTable(sample) {
  if (!sample || !sample.length) {
    el.mesTable.innerHTML = '';
    return;
  }
  const showOrder = sample.some((row) => row.workOrder);
  const showLine = sample.some((row) => row.line);

  const head = ['日期', '缺陷', '产品', ...(showOrder ? ['工单'] : []), ...(showLine ? ['产线'] : []), '数量'];
  el.mesTable.innerHTML = `
    <thead><tr>${head.map((text) => `<th>${text}</th>`).join('')}</tr></thead>
    <tbody>${sample
      .slice(0, 80)
      .map(
        (row) => `<tr>
          <td class="td-date">${escapeHtml(row.date || '—')}</td>
          <td>${escapeHtml(row.defect)}</td>
          <td>${escapeHtml(row.product)}</td>
          ${showOrder ? `<td class="td-mono">${escapeHtml(row.workOrder || '—')}</td>` : ''}
          ${showLine ? `<td>${escapeHtml(row.line || '—')}</td>` : ''}
          <td class="td-num">${row.qty}</td>
        </tr>`
      )
      .join('')}</tbody>`;
}

function renderMesReport(data) {
  if (!data || !data.ok) return;
  mesCurrent = data;

  el.mesEmpty.hidden = true;
  el.mesReport.hidden = false;
  el.mesMeta.hidden = false;

  const stats = data.stats;
  const range = stats.range ? `${stats.range.from} ~ ${stats.range.to}` : '无日期列';

  el.mesMeta.innerHTML = `
    <div class="meta-line">
      <strong>${escapeHtml(data.file.name)}</strong>
      <span>${escapeHtml(data.file.sheet)} · ${fmtNum(data.file.dataRows)} 行</span>
      <span>${escapeHtml(range)}</span>
      <span>导入于 ${escapeHtml(agoText(data.importedAt))}</span>
    </div>
    <div class="meta-cols">识别列：${Object.entries(data.columns.mapping)
      .map(([key, name]) => `<span class="col-chip">${escapeHtml(name)}<i>${key}</i></span>`)
      .join('')}</div>`;

  el.mesKpis.innerHTML = [
    kpiNode('缺陷记录', fmtNum(stats.total), '行'),
    kpiNode('不良数量', fmtNum(stats.qtyTotal), '件'),
    kpiNode('覆盖天数', fmtNum(stats.dayCount), '天'),
    kpiNode('缺陷种类', fmtNum(stats.defectKinds), `涉及 ${stats.productCount} 个产品`),
  ].join('');

  renderTrend(stats.byDate);
  renderBars(el.mesDefects, stats.byDefect, '没有缺陷列');
  renderBars(el.mesProducts, stats.byProduct, '没有产品列');
  renderMesTable(data.sample);
  el.mesSampleHint.textContent = `共 ${stats.total} 条，显示前 ${Math.min(80, data.sample.length)} 条`;

  if (stats.undatedCount) {
    el.trendHint.textContent += ` · ${stats.undatedCount} 条无日期`;
  }
}

async function ensureMesLoaded(force) {
  if (mesLoaded && !force) return;
  mesLoaded = true;
  if (!needBridge('读取数据')) return;
  try {
    const cached = await bridge.mesCache();
    if (cached && cached.ok) renderMesReport(cached);
  } catch (_) {
    /* 首次没有缓存，静默 */
  }
}

async function importMesPath(filePath) {
  const result = await bridge.mesFile(filePath);
  handleImportResult(result);
}

function handleImportResult(result) {
  if (!result) return;
  if (result.canceled) return;
  if (!result.ok) {
    toast(`导入失败：${result.error || '未知原因'}`);
    return;
  }
  renderMesReport(result);
  el.scroll.scrollTop = 0;
  toast(`已导入 ${result.file.dataRows} 条记录`);
}

/* ============================================================
 * 项目详情
 * ============================================================ */

let detailLoading = false;

function renderDetail(data) {
  if (!data || !data.ok) {
    el.detailSub.textContent = (data && data.error) || '读不到项目信息';
    return;
  }

  const app = data.app;
  el.detailName.textContent = app.productName || app.name;
  el.detailSub.textContent = `v${app.version} · Electron ${app.electron || '—'} · Node ${app.node} · ${app.platform}`;
  el.aboutVersion.textContent = `v${app.version}`;
  el.railVersion.textContent = `v${app.version}`;

  const newest = data.code.recent[0];
  el.detailKpis.innerHTML = [
    kpiNode('源码文件', fmtNum(data.code.files), 'src 下'),
    kpiNode('代码行', fmtNum(data.code.lines), '含 html/css'),
    kpiNode('模块', String(data.code.byModule.length), 'main / preload / renderer'),
    kpiNode('最近改动', newest ? newest.ago : '—', newest ? newest.path.split('/').pop() : ''),
  ].join('');

  const maxLines = Math.max(...data.code.byModule.map((m) => m.lines), 1);
  el.detailModules.innerHTML = data.code.byModule
    .map((m) => {
      const width = Math.max(4, Math.round((m.lines / maxLines) * 100));
      return `<div class="bar-row">
        <span class="bar-name">${escapeHtml(m.name)}</span>
        <span class="bar-line"><i style="width:${width}%"></i></span>
        <span class="bar-num">${fmtNum(m.lines)} 行</span>
      </div>`;
    })
    .join('');

  el.detailExt.innerHTML = Object.entries(data.code.byExt)
    .sort((a, b) => b[1] - a[1])
    .map(([ext, count]) => `<span class="ext-chip">${escapeHtml(ext)} <b>${count}</b></span>`)
    .join('');

  el.detailScripts.innerHTML = `<span class="ext-label">可跑脚本</span>${(data.scripts || [])
    .map((name) => `<span class="ext-chip ext-chip--script">${escapeHtml(name)}</span>`)
    .join('')}`;

  el.detailRecent.innerHTML = data.code.recent
    .map(
      (file) => `<li>
        <span class="file-path" title="${escapeHtml(file.path)}">${escapeHtml(file.path)}</span>
        <span class="file-meta">${file.lines ? `${file.lines} 行 · ` : ''}${escapeHtml(file.ago)}</span>
      </li>`
    )
    .join('');

  const logs = data.changelog || [];
  el.detailLogHint.textContent = logs.length ? `${logs.length} 条` : '未建档';
  el.detailChangelog.innerHTML = logs.length
    ? logs
        .map(
          (entry) => `<div class="tl-item">
            <div class="tl-head">
              <span class="tl-ver">v${escapeHtml(entry.version || '—')}</span>
              <span class="tl-date">${escapeHtml(entry.date || '')}</span>
            </div>
            <div class="tl-title">${escapeHtml(entry.title || '')}</div>
            ${
              Array.isArray(entry.items) && entry.items.length
                ? `<ul class="tl-list">${entry.items.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}</ul>`
                : ''
            }
          </div>`
        )
        .join('')
    : '<p class="empty">还没有改动记录。第一次交付后补一份 CHANGELOG.workbench.json。</p>';

  renderOps(data);
}

function renderOps(data) {
  if (data.app && data.app.packaged) {
    el.detailOps.innerHTML =
      '<div class="op-note">打包版不执行命令：源码在 asar 里跑 npm 没有意义。要看测试与打包结果，请在源码目录执行。</div>';
    return;
  }

  const ops = [
    { id: 'open-folder', label: '打开项目目录', desc: '在资源管理器里定位源码' },
    { id: 'inspect', label: '重新体检', desc: '重扫源码规模与改动' },
    { id: 'test', label: '跑单元测试', desc: 'npm test，约十几秒' },
    { id: 'build:win', label: '打包 Windows 安装包', desc: 'npm run build:win，会覆盖 dist', danger: true },
  ];

  el.detailOps.innerHTML = ops
    .map(
      (op) => `<button class="op-btn ${op.danger ? 'op-btn--danger' : ''}" data-op="${op.id}">
        <span class="op-label">${op.label}</span>
        <span class="op-desc">${op.desc}</span>
      </button>`
    )
    .join('');

  el.detailOps.querySelectorAll('[data-op]').forEach((btn) => {
    btn.addEventListener('click', () => handleOp(btn.dataset.op, btn));
  });
}

async function handleOp(op, btn) {
  if (!needBridge('执行操作')) return;

  if (op === 'open-folder') {
    bridge.openProject();
    toast('已在资源管理器里打开');
    return;
  }

  if (op === 'inspect') {
    loadProjectDetail(true);
    toast('正在重扫');
    return;
  }

  if (op === 'build:win') {
    const ok = window.confirm('打包会覆盖 dist 目录，并需要先退出正在运行的隐藏式个人助手。继续？');
    if (!ok) return;
  }

  const label = btn ? btn.querySelector('.op-label').textContent : op;
  if (btn) {
    btn.disabled = true;
    btn.classList.add('is-busy');
  }
  el.detailConsole.hidden = false;
  el.detailConsole.textContent = `$ npm run ${op}\n正在执行…`;

  try {
    const result = await bridge.runScript(op);
    el.detailConsole.textContent = `$ npm run ${op}\n退出码 ${result.code} · ${(result.ms / 1000).toFixed(1)}s\n\n${result.output || '（无输出）'}`;
    toast(`${label}${result.ok ? '完成' : '失败'}`);
  } catch (err) {
    el.detailConsole.textContent = `$ npm run ${op}\n启动失败：${err && err.message}`;
    toast('命令没跑起来');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.classList.remove('is-busy');
    }
  }
}

async function loadProjectDetail(force) {
  if (detailLoading) return;
  if (!needBridge('读取项目信息')) return;
  detailLoading = true;
  el.detailSub.textContent = '正在读取…';
  try {
    const data = await bridge.inspectProject();
    renderDetail(data);
  } catch (err) {
    el.detailSub.textContent = '读取失败';
  } finally {
    detailLoading = false;
  }
}

function openProjectDetail() {
  switchView('project-detail');
  loadProjectDetail();
}

/* ============================================================
 * 知识库
 * ============================================================ */

let kbLoaded = false;

function renderKbResults(payload) {
  if (!payload || !payload.ok) {
    el.kbList.innerHTML = `<p class="empty">${escapeHtml((payload && payload.error) || '检索失败')}</p>`;
    return;
  }

  const results = payload.results || [];
  const hasQuery = Boolean(el.kbInput.value.trim());

  if (hasQuery) {
    el.kbMeta.textContent = `命中 ${payload.total} 篇${payload.scanned ? ` · 共扫 ${payload.scanned} 篇` : ''}`;
  } else {
    el.kbMeta.textContent =
      payload.total > results.length
        ? `共 ${payload.total} 篇 · 显示最近 ${results.length} 篇`
        : `共 ${payload.total} 篇 · 按最近改动排序`;
  }

  if (!results.length) {
    const keyword = el.kbInput.value.trim();

    // 一篇文档都没有：别只告诉用户「空」，告诉他该往哪放
    if (!payload.scanned) {
      el.kbList.innerHTML = `<div class="kb-empty">
        <p class="empty">这个文件夹里还没有 Markdown 或文本笔记。</p>
        <p class="kb-empty__hint">把笔记放进去，这里就能按标题和正文搜到。</p>
        <button class="ghost-btn" id="kb-open-folder">打开知识库文件夹</button>
      </div>`;
      const openBtn = document.getElementById('kb-open-folder');
      if (openBtn) {
        openBtn.addEventListener('click', () => {
          if (bridge && bridge.openPath) bridge.openPath('');
        });
      }
      return;
    }

    el.kbList.innerHTML = keyword
      ? `<p class="empty">没有找到含「${escapeHtml(keyword)}」的文档。英文缩写按整词匹配，可以换个词。</p>`
      : '<p class="empty">这里还没有 Markdown 或文本笔记。</p>';
    return;
  }

  el.kbList.innerHTML = results
    .map(
      (doc) => `<div class="kb-item" data-path="${escapeHtml(doc.path)}" role="button" tabindex="0">
        <div class="kb-head">
          <span class="kb-title">${escapeHtml(doc.title)}</span>
          <span class="kb-time">${escapeHtml(agoText(doc.mtime))}</span>
        </div>
        <div class="kb-path">${escapeHtml(doc.path)}</div>
        <p class="kb-snippet">${escapeHtml(doc.snippet || doc.preview || '')}</p>
        <button class="kb-reveal" data-reveal title="在资源管理器里定位">定位</button>
      </div>`
    )
    .join('');

  el.kbList.querySelectorAll('.kb-item').forEach((node) => {
    const open = () => bridge && bridge.openPath && bridge.openPath(node.dataset.path);
    node.addEventListener('click', (event) => {
      if (event.target.closest('[data-reveal]')) return;
      open();
    });
    node.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') open();
    });
    const reveal = node.querySelector('[data-reveal]');
    if (reveal) {
      reveal.addEventListener('click', (event) => {
        event.stopPropagation();
        if (bridge && bridge.revealPath) bridge.revealPath(node.dataset.path);
      });
    }
  });
}

async function searchKb(query) {
  if (!needBridge('检索知识库')) return;
  el.kbMeta.textContent = '正在扫描…';
  try {
    const payload = await bridge.kbSearch(query);
    renderKbResults(payload);
  } catch (err) {
    el.kbMeta.textContent = '检索失败';
  }
}

/* ---------------- 主题 ---------------- */

function applyTheme(theme) {
  state.theme = theme === 'dark' ? 'dark' : 'light';
  document.body.dataset.theme = state.theme;
  $$('#theme-seg [data-theme-set]').forEach((btn) => {
    btn.classList.toggle('is-on', btn.dataset.themeSet === state.theme);
  });
  save(true);
}

/* ---------------- 提醒 ---------------- */

let remData = null;
let remView = 'all';
let remTimer = null;

const REM_SAMPLE = `{
  "source": "QRAP",
  "items": [
    {
      "id": "Q-1001",
      "title": "A柱护板划伤未结案",
      "detail": "客户投诉批次 B2601",
      "severity": "高",
      "owner": "张三",
      "due": "2026-11-20",
      "createdAt": "2026-11-12",
      "status": "处理中",
      "url": "http://你的系统地址/issue/Q-1001"
    }
  ]
}`;

const REM_TYPE_TEXT = {
  overdue: '超期未关闭',
  stale: '挂起超时',
  severity: '高优先级',
  keyword: '关键词',
};

function ruleCondition(rule) {
  const days = Number(rule.days) || 0;
  if (rule.type === 'overdue') {
    return days > 0 ? `截止日期过 ${days} 天仍未关闭` : '过了截止日期仍未关闭';
  }
  if (rule.type === 'stale') return `登记超过 ${days || 7} 天仍未关闭`;
  if (rule.type === 'severity') return '标记为高优先级且未关闭';
  if (rule.type === 'keyword') return `标题或详情含「${rule.keyword || '—'}」且未关闭`;
  return '';
}

function todayDay() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function updateReminderBadge(counts) {
  const n = counts ? Number(counts.open) || 0 : 0;
  el.railReminderBadge.hidden = n <= 0;
  el.railReminderBadge.textContent = n > 99 ? '99+' : String(n);
  el.statReminders.textContent = String(n);
}

function renderReminderStatus(data) {
  if (!data || !data.status) {
    el.remStatus.innerHTML = '<span>提醒功能需要在桌面版里使用。</span>';
    return;
  }
  const status = data.status;
  const portText = status.port
    ? `接收端 <b>127.0.0.1:${status.port}</b>`
    : `<span class="rem-status__warn">接收端未启动${status.portError ? `（${escapeHtml(status.portError)}）` : ''}</span>`;
  const lastPush = status.lastPushAt
    ? `最近推送 <b>${escapeHtml(status.lastPushAt.slice(0, 16).replace('T', ' '))}</b>`
    : '还没有收到推送';
  const sources = (data.sources || []).length
    ? `来源 <b>${data.sources.map((s) => escapeHtml(s.name)).join(' · ')}</b>`
    : '来源 —';
  el.remStatus.innerHTML = `<span>${portText}</span><span>${lastPush}</span><span>${sources}</span>`;
}

function renderReminderKpis(counts) {
  const c = counts || {};
  const cells = [
    { num: c.open || 0, label: '待处理', hint: '未标记完成' },
    { num: c.manage || 0, label: '需管理', hint: '命中问题清单规则' },
    { num: c.high || 0, label: '高优先级', hint: '需要先看' },
    { num: c.today || 0, label: '今日新增', hint: '今天收到或登记' },
  ];
  el.remKpis.innerHTML = cells
    .map(
      (cell) => `<div class="kpi">
        <span class="kpi-num">${cell.num}</span>
        <span class="kpi-label">${cell.label}</span>
        <span class="kpi-hint">${cell.hint}</span>
      </div>`
    )
    .join('');
}

function remItemHtml(item) {
  const overdue = item.due && item.due < todayDay() && !item.done;
  const tags = (item.hits || [])
    .map((name) => `<span class="rem-tag">${escapeHtml(name)}</span>`)
    .join('');
  return `<div class="rem-item ${item.done ? 'is-done' : ''}">
    <button class="rem-check ${item.done ? 'is-on' : ''}" data-rem-done="${escapeHtml(item.id)}" type="button" title="${item.done ? '标记未完成' : '标记完成'}">✓</button>
    <div class="rem-main">
      <div class="rem-title">
        <span>${escapeHtml(item.title)}</span>
        <em class="rem-src">${escapeHtml(item.source)}</em>
        ${item.severity === 'high' ? '<em class="rem-sev rem-sev--high">高</em>' : ''}
      </div>
      ${item.detail ? `<div class="rem-detail">${escapeHtml(item.detail)}</div>` : ''}
      ${tags ? `<div class="rem-tags">${tags}</div>` : ''}
    </div>
    <div class="rem-meta">
      ${item.due ? `<span class="${overdue ? 'is-overdue' : ''}">${overdue ? '超期 ' : '截止 '}${escapeHtml(item.due.slice(5))}</span>` : ''}
      ${item.url ? `<a class="rem-open" href="#" data-rem-url="${escapeHtml(item.url)}">打开</a>` : ''}
    </div>
  </div>`;
}

function renderReminderList(data) {
  if (!data || !Array.isArray(data.items)) {
    el.remList.innerHTML = '<p class="empty">提醒功能需要在桌面版里使用。</p>';
    el.remCount.textContent = '—';
    return;
  }

  const all = data.items;
  let items = all;
  if (remView === 'manage') items = all.filter((it) => it.needManage && !it.done);
  else if (remView === 'high') items = all.filter((it) => it.severity === 'high' && !it.done);
  else if (remView === 'done') items = all.filter((it) => it.done);
  else items = all.filter((it) => !it.done);

  el.remCount.textContent = `${items.length} 条${remView === 'done' ? '已完成' : ''}`;

  if (!items.length) {
    const tips = {
      all: '还没有待处理的提醒。等定时任务推送，或者到右边看怎么接。',
      manage: '没有命中规则的问题。规则可以在右边调。',
      high: '没有高优先级的待处理项。',
      done: '还没有标记完成的提醒。',
    };
    el.remList.innerHTML = `<p class="empty">${tips[remView] || tips.all}</p>`;
    return;
  }

  el.remList.innerHTML = items.map(remItemHtml).join('');
}

function renderReminderRules(rules) {
  const list = Array.isArray(rules) ? rules : [];
  if (!list.length) {
    el.remRules.innerHTML = '<p class="empty">还没有规则。下面加一条。</p>';
    return;
  }
  el.remRules.innerHTML = list
    .map(
      (rule) => `<div class="rule-item">
        <label class="rule-switch">
          <input type="checkbox" data-rule-toggle="${escapeHtml(rule.id)}" ${rule.enabled ? 'checked' : ''} />
          <span></span>
        </label>
        <div class="rule-main">
          <div class="rule-name">${escapeHtml(rule.name)}</div>
          <div class="rule-cond">${escapeHtml(ruleCondition(rule))}${rule.source ? ` · 仅 ${escapeHtml(rule.source)}` : ''}</div>
        </div>
        <button class="rule-del" data-rule-del="${escapeHtml(rule.id)}" type="button" title="删除规则">×</button>
      </div>`
    )
    .join('');
}

function renderReminderIntake(status) {
  if (!status) {
    el.remIntake.innerHTML = '<p class="intake-empty">桌面版可用。</p>';
    return;
  }
  const portLine = status.port
    ? `<div class="intake-row">
         <span class="intake-label">推送地址</span>
         <code>http://127.0.0.1:${status.port}/reminder</code>
       </div>`
    : `<div class="intake-row">
         <span class="intake-label">推送地址</span>
         <code>未启动${status.portError ? ` · ${escapeHtml(status.portError)}` : ''}</code>
       </div>`;

  el.remIntake.innerHTML = `
    ${portLine}
    <div class="intake-row">
      <span class="intake-label">收件箱</span>
      <code>${escapeHtml(status.inbox)}</code>
    </div>
    <p class="intake-note">两种投递都行：POST 一段 JSON 到上面的地址，或把 <code>.json</code> 文件放进收件箱（15 秒扫一次）。字段中英文都认；同一 id 重复推送只更新，不会重复。</p>
    <pre class="intake-sample">${escapeHtml(REM_SAMPLE)}</pre>
    <p class="intake-note">命令行测试：<br /><code>curl -X POST http://127.0.0.1:${status.port || 17321}/reminder -H "Content-Type: application/json" -d @push.json</code></p>
  `;
}

function renderReminder(data) {
  if (!data || data.ok === false) {
    const message = (data && data.error) || '读取提醒失败';
    el.remStatus.innerHTML = `<span>${escapeHtml(message)}</span>`;
    el.remKpis.innerHTML = '';
    el.remList.innerHTML = `<p class="empty">${escapeHtml(message)}</p>`;
    return;
  }
  renderReminderStatus(data);
  renderReminderKpis(data.counts);
  renderReminderList(data);
  renderReminderRules(data.rules);
  renderReminderIntake(data.status);
  updateReminderBadge(data.counts);
}

async function loadReminders() {
  if (!bridge || !bridge.reminderList) {
    renderReminder(null);
    updateReminderBadge(null);
    return;
  }
  try {
    const data = await bridge.reminderList({ view: 'all' });
    remData = data;
    // 不在提醒页时只更新角标，避免后台刷新把用户正在看的列表重排
    const active = document.querySelector('.view.is-active');
    if (active && active.dataset.scene === 'reminder') renderReminder(data);
    else updateReminderBadge(data.counts);
  } catch (_) {
    renderReminder({ ok: false, error: '读取提醒失败' });
  }
}

async function toggleReminderDone(id, done) {
  if (!bridge || !bridge.reminderDone) return;
  const result = await bridge.reminderDone(id, done);
  if (result && result.ok) {
    await loadReminders();
  } else {
    toast((result && result.error) || '操作失败');
  }
}

async function saveReminderRules(rules) {
  if (!bridge || !bridge.reminderSaveRules) return false;
  const result = await bridge.reminderSaveRules(rules);
  if (result && result.ok) {
    await loadReminders();
    return true;
  }
  toast((result && result.error) || '规则保存失败');
  return false;
}

/* ---------------- 任务看板 & 项目管理（默认独立，按需可选联动，Schema v3） ---------------- */

const KANBAN_LOCAL_KEY = 'saint.workbench.kanban.v3';
let kanbanData = { version: 3, updatedAt: '', projects: [], tasks: [], archived: [] };
let kanbanFilterProjectId = 'ALL'; // 'ALL' | 'DAILY' | <projectId>
let activeProjectDetailId = null;

function kanbanDetailProject() {
  if (!activeProjectDetailId) return null;
  return (kanbanData.projects || []).find((p) => p.id === activeProjectDetailId) || null;
}

function projectById(id) {
  if (!id) return null;
  return (kanbanData.projects || []).find((p) => p.id === id) || null;
}

function projectSubtaskStats(project) {
  let todo = 0;
  let doing = 0;
  let done = 0;
  for (const t of (project && project.subtasks) || []) {
    if (!t) continue;
    if (t.status === 'done') done += 1;
    else if (t.status === 'doing') doing += 1;
    else todo += 1;
  }
  return { todo, doing, done, total: todo + doing + done };
}

function projectLinkedTasks(projectId) {
  if (!projectId) return [];
  return (kanbanData.tasks || []).filter((t) => t && t.projectId === projectId);
}

function computeProjectProgress(project) {
  if (!project) return 0;
  const st = projectSubtaskStats(project);
  if (project.progressMode === 'subtasks' && st.total > 0) {
    return Math.round((st.done / st.total) * 100);
  }
  const manual = Number(
    project.manualProgress !== undefined ? project.manualProgress : project.progress
  );
  return Number.isFinite(manual) ? Math.max(0, Math.min(100, Math.round(manual))) : 0;
}

function syncProjectProgressInMemory() {
  for (const p of kanbanData.projects || []) {
    p.progress = computeProjectProgress(p);
  }
}

function inferReportTypeClient(target) {
  const value = String(target || '').trim();
  if (!value) return 'file';
  if (/^https?:\/\//i.test(value)) return 'url';
  const dot = value.lastIndexOf('.');
  const ext = dot >= 0 ? value.slice(dot).toLowerCase() : '';
  if (ext === '.docx' || ext === '.doc') return 'docx';
  if (ext === '.pptx' || ext === '.ppt') return 'pptx';
  if (ext === '.xlsx' || ext === '.xls') return 'xlsx';
  if (ext === '.pdf') return 'pdf';
  if (ext === '.html' || ext === '.htm') return 'html';
  if (ext === '.md' || ext === '.markdown') return 'md';
  if (ext === '.csv') return 'csv';
  if (ext === '.txt') return 'txt';
  return 'file';
}

function renderReportsList(container, project) {
  if (!container) return;
  const reports = Array.isArray(project && project.reports) ? project.reports : [];
  if (!reports.length) {
    container.innerHTML =
      '<p class="empty">还没有附带汇报资料。点上方「选择本地文件」或「添加链接/路径」即可挂到本项目下。</p>';
    return;
  }
  container.innerHTML = reports
    .map((r) => {
      const isUrl = /^https?:\/\//i.test(String(r.path || ''));
      const revealBtn = !isUrl
        ? `<button class="kbd-act-btn" type="button" data-rep-act="reveal" data-rep-id="${escapeHtml(r.id)}" title="在文件夹中定位">定位</button>`
        : '';
      return `<div class="kp-rep-item">
        <span class="kp-rep-badge">${escapeHtml(r.type || inferReportTypeClient(r.path))}</span>
        <div class="kp-rep-main">
          <div class="kp-rep-title">${escapeHtml(r.title)}</div>
          <div class="kp-rep-path">${escapeHtml(r.path)}</div>
          ${r.note ? `<div class="kp-rep-note">${escapeHtml(r.note)}</div>` : ''}
        </div>
        <div class="kp-rep-actions">
          <button class="kbd-act-btn" type="button" data-rep-act="open" data-rep-id="${escapeHtml(r.id)}">打开</button>
          ${revealBtn}
          <button class="kbd-act-btn kbd-act-btn--del" type="button" data-rep-act="del" data-rep-id="${escapeHtml(r.id)}" title="移除关联">×</button>
        </div>
      </div>`;
    })
    .join('');
}

async function openReportTarget(target) {
  const val = String(target || '').trim();
  if (!val) return;
  if (bridge && bridge.kanbanOpenReport) {
    const res = await bridge.kanbanOpenReport(val);
    if (!res || !res.ok) {
      toast((res && res.error) || '无法打开该资料');
    }
    return;
  }
  if (/^https?:\/\//i.test(val)) {
    window.open(val, '_blank');
  } else {
    toast('本地文件需要在桌面版里打开');
  }
}

async function revealReportTarget(target) {
  const val = String(target || '').trim();
  if (!val) return;
  if (!needBridge('定位文件') || !bridge.kanbanRevealReport) return;
  const res = await bridge.kanbanRevealReport(val);
  if (!res || !res.ok) {
    toast((res && res.error) || '定位文件失败');
  }
}

async function pickAndAttachReport(project) {
  if (!project) return;
  if (!needBridge('选择本地文件') || !bridge.kanbanPickFile) return;
  const res = await bridge.kanbanPickFile();
  if (!res || res.canceled) return;
  if (!res.ok || !res.filePath) {
    toast((res && res.error) || '未能读取文件路径');
    return;
  }
  const existing = Array.isArray(project.reports) ? project.reports : [];
  if (existing.some((r) => r.path === res.filePath)) {
    toast('该资料已在本项目中');
    return;
  }
  project.reports = [
    ...existing,
    {
      id: uid(),
      title: res.name || res.filePath,
      path: res.filePath,
      type: res.type || inferReportTypeClient(res.filePath),
      note: '',
      updatedAt: todayDay(),
    },
  ];
  project.updatedAt = todayDay();
  if (await saveKanban()) toast(`已附加：${res.name}`);
}

function renderKanbanProjectDetail(project) {
  if (!project) return;
  const st = projectSubtaskStats(project);
  const linked = projectLinkedTasks(project.id);
  const prog = computeProjectProgress(project);
  const mode = project.progressMode === 'subtasks' ? 'subtasks' : 'manual';

  el.kpCode.textContent = project.code;
  el.kpName.textContent = project.name;
  el.kpStatus.value = project.status || '进行中';
  el.kpProgMode.value = mode;
  el.kpProgress.value = String(prog);
  el.kpProgressVal.textContent = `${prog}%`;
  el.kpProgHint.textContent =
    mode === 'subtasks'
      ? st.total > 0
        ? `自动计算：已完成 ${st.done} / 共 ${st.total} 项子任务`
        : '暂无子任务，暂按基线值显示'
      : '手动锁定（拖动滑块调整）';

  el.kpStage.value = project.stage || '';
  el.kpNext.value = project.nextStep || '';
  el.kpBlocker.value = project.blocker || '';

  const repLen = (project.reports || []).length;
  el.kpKpis.innerHTML = [
    kpiNode('实时进度', `${prog}%`, mode === 'subtasks' ? '按项目子任务计算' : '手动模式'),
    kpiNode('进行中 / 待办', `${st.doing} / ${st.todo}`, '本项目子任务'),
    kpiNode('已完成子任务', String(st.done), `共 ${st.total} 项`),
    kpiNode('汇报资料', String(repLen), '可一键打开'),
  ].join('');

  const subtasks = [...((project && project.subtasks) || [])].sort((a, b) => {
    const rank = { doing: 0, todo: 1, done: 2 };
    return (rank[a.status] ?? 9) - (rank[b.status] ?? 9);
  });

  el.kpTasksList.innerHTML = subtasks.length
    ? subtasks
        .map((t) => {
          const isDone = t.status === 'done';
          const statusLabel = isDone ? '已完成' : t.status === 'doing' ? '进行中' : '待办';
          const badgeCls = isDone ? 'is-done' : t.status === 'todo' ? 'is-todo' : '';
          const nextMove =
            t.status === 'todo' ? 'doing' : t.status === 'doing' ? 'todo' : 'doing';
          const moveText = t.status === 'todo' ? '开始做' : t.status === 'doing' ? '退待办' : '重开';
          return `<div class="kp-task-row ${isDone ? 'is-done' : ''}">
            <button class="kt-card-check ${isDone ? 'is-on' : ''}" type="button" data-kp-task-act="toggle" data-kp-task-id="${escapeHtml(t.id)}" title="${isDone ? '标为未完成' : '勾选完成'}">✓</button>
            <span class="kp-task-row-title">${escapeHtml(t.title)}</span>
            <span class="kp-task-row-badge ${badgeCls}">${statusLabel}</span>
            <button class="kbd-act-btn" type="button" data-kp-task-act="move" data-kp-target="${nextMove}" data-kp-task-id="${escapeHtml(t.id)}">${moveText}</button>
            <button class="kbd-act-btn kbd-act-btn--del" type="button" data-kp-task-act="del" data-kp-task-id="${escapeHtml(t.id)}" title="删除">×</button>
          </div>`;
        })
        .join('')
    : '<p class="empty">本项目还没有子任务，可在上方直接添加（不会自动写入任务看板）。</p>';

  if (el.kpLinkedWrap && el.kpLinkedList) {
    if (linked.length > 0) {
      el.kpLinkedWrap.hidden = false;
      el.kpLinkedList.innerHTML = linked
        .map((t) => {
          const isDone = t.status === 'done';
          const statusLabel = isDone ? '已完成' : t.status === 'doing' ? '进行中' : '待办';
          const badgeCls = isDone ? 'is-done' : t.status === 'todo' ? 'is-todo' : '';
          return `<div class="kp-task-row ${isDone ? 'is-done' : ''}">
            <button class="kt-card-check ${isDone ? 'is-on' : ''}" type="button" data-kp-linked-toggle="${escapeHtml(t.id)}" title="${isDone ? '标为未完成' : '勾选完成'}">✓</button>
            <span class="kp-task-row-title">${escapeHtml(t.title)}</span>
            <span class="kp-task-row-badge ${badgeCls}">${statusLabel}</span>
            <button class="kbd-act-btn" type="button" data-kp-linked-jump="${escapeHtml(project.id)}" title="去任务看板查看">看板</button>
          </div>`;
        })
        .join('');
    } else {
      el.kpLinkedWrap.hidden = true;
      el.kpLinkedList.innerHTML = '';
    }
  }

  renderReportsList(el.kpReportsList, project);

  const gs = project.gitSync || null;
  const dirOk = Boolean(project.dirPath && (!gs || gs.dirExists));
  if (el.btnKpPack) el.btnKpPack.hidden = !dirOk;
  if (el.btnKpPull) el.btnKpPull.hidden = !(dirOk && gs && gs.hasRemote);
  if (el.btnKpPush) el.btnKpPush.hidden = !dirOk;
  if (el.btnKpSyncModal) el.btnKpSyncModal.hidden = !dirOk;
}

function openKanbanProjectDetail(projectId) {
  activeProjectDetailId = projectId;
  const proj = kanbanDetailProject();
  if (!proj) return;
  switchView('kanban-project-detail');
  renderKanbanProjectDetail(proj);
}

function updateKanbanBadge() {
  const openCount = (kanbanData.tasks || []).filter((t) => t.status !== 'done').length;
  if (el.railKanbanBadge) {
    el.railKanbanBadge.hidden = openCount <= 0;
    el.railKanbanBadge.textContent = openCount > 99 ? '99+' : String(openCount);
  }
  renderStats();
}

function kbStatusClass(status) {
  if (status === '洽谈') return 'is-warn';
  if (status === '已完成') return 'is-ok';
  return '';
}

function renderTaskProjectOptions() {
  if (!el.ktProject) return;
  const projects = kanbanData.projects || [];
  const prev = el.ktProject.value;
  el.ktProject.innerHTML = projects.length
    ? projects
        .map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.code)} · ${escapeHtml(p.name)}</option>`)
        .join('')
    : '<option value="">暂无可用项目</option>';
  if (prev && projects.some((p) => p.id === prev)) {
    el.ktProject.value = prev;
  } else if (kanbanFilterProjectId !== 'ALL' && kanbanFilterProjectId !== 'DAILY' && projects.some((p) => p.id === kanbanFilterProjectId)) {
    el.ktProject.value = kanbanFilterProjectId;
  }
  if (el.ktLinkToggle) {
    el.ktLinkToggle.disabled = projects.length === 0;
    if (projects.length === 0) {
      el.ktLinkToggle.checked = false;
      el.ktProject.hidden = true;
    } else {
      el.ktProject.hidden = !el.ktLinkToggle.checked;
    }
  }
}

function renderKanbanFilterBar() {
  if (!el.kbFilterBar) return;
  const tasks = kanbanData.tasks || [];
  const linkedMap = new Map();
  for (const t of tasks) {
    if (!t || !t.projectId) continue;
    const proj = projectById(t.projectId);
    if (!proj) continue;
    linkedMap.set(proj.id, (linkedMap.get(proj.id) || 0) + (t.status !== 'done' ? 1 : 0));
  }

  // 没有任何手动联动了项目的任务时隐藏筛选条，保持个人看板纯粹简洁
  if (linkedMap.size === 0) {
    kanbanFilterProjectId = 'ALL';
    el.kbFilterBar.hidden = true;
    el.kbFilterBar.innerHTML = '';
    return;
  }

  el.kbFilterBar.hidden = false;
  const openTotal = tasks.filter((t) => t.status !== 'done').length;
  const dailyOpen = tasks.filter((t) => !t.projectId && t.status !== 'done').length;

  const pills = [
    `<button class="kt-filter-pill ${kanbanFilterProjectId === 'ALL' ? 'is-on' : ''}" type="button" data-kt-filter="ALL">全部任务 <em>${openTotal}</em></button>`,
    `<button class="kt-filter-pill ${kanbanFilterProjectId === 'DAILY' ? 'is-on' : ''}" type="button" data-kt-filter="DAILY">个人事项 <em>${dailyOpen}</em></button>`,
  ];

  for (const p of kanbanData.projects || []) {
    if (!linkedMap.has(p.id)) continue;
    const active = kanbanFilterProjectId === p.id ? 'is-on' : '';
    pills.push(
      `<button class="kt-filter-pill ${active}" type="button" data-kt-filter="${escapeHtml(p.id)}">${escapeHtml(p.code)} · ${escapeHtml(p.name)} <em>${linkedMap.get(p.id)}</em></button>`
    );
  }
  el.kbFilterBar.innerHTML = pills.join('');
}

function kbCardHtml(task) {
  const isDone = task.status === 'done';
  const proj = projectById(task.projectId);
  const projBadge = proj
    ? `<button class="kt-proj-chip" type="button" data-kt-jump-proj="${escapeHtml(proj.id)}" title="打开联动项目：${escapeHtml(proj.name)}">联动 · ${escapeHtml(proj.code)} ${escapeHtml(proj.name)}</button>`
    : '';
  const attachments = Array.isArray(task.attachments) ? task.attachments : [];
  const thumbsHtml = attachments.length
    ? `<div class="kbd-thumbs">${attachments
        .map(
          (att) =>
            `<button class="kbd-thumb" type="button" data-kb-img-preview="${escapeHtml(att.id)}" data-kb-card="${escapeHtml(task.id)}" title="${escapeHtml(att.name || '点击查看大图')}"><img src="${escapeHtml(att.dataUrl)}" alt="" /></button>`
        )
        .join('')}</div>`
    : '';

  const pillCls =
    task.tone === 'warn'
      ? 'kbd-pill--warn'
      : task.tone === 'red'
      ? 'kbd-pill--red'
      : task.tone === 'gray'
      ? 'kbd-pill--gray'
      : '';
  const leftBtn =
    task.status !== 'todo'
      ? `<button class="kbd-act-btn" type="button" data-kb-act="left" data-kb-card="${escapeHtml(task.id)}" title="左移一列">←</button>`
      : '';
  const rightBtn =
    task.status !== 'done'
      ? `<button class="kbd-act-btn" type="button" data-kb-act="right" data-kb-card="${escapeHtml(task.id)}" title="右移一列">→</button>`
      : '';

  return `<div class="kbd-task ${isDone ? 'is-done' : ''}">
    <div class="kbd-task-top">
      <button class="kt-card-check ${isDone ? 'is-on' : ''}" type="button" data-kb-act="toggle" data-kb-card="${escapeHtml(task.id)}" title="${isDone ? '标为未完成' : '勾选完成'}">✓</button>
      <div class="kbd-task-body" data-kb-act="edit" data-kb-card="${escapeHtml(task.id)}" title="点击编辑任务、补备注或传截图" style="flex:1;min-width:0;">
        <div class="kbd-task-title">${escapeHtml(task.title)}</div>
        ${task.desc ? `<div class="kbd-task-desc">${escapeHtml(task.desc)}</div>` : ''}
      </div>
    </div>
    ${thumbsHtml}
    <div class="kbd-task-foot">
      ${projBadge}
      ${task.priority === 'high' ? '<span class="kt-prio-high">高优</span>' : ''}
      ${task.tag ? `<span class="kbd-pill ${pillCls}">${escapeHtml(task.tag)}</span>` : ''}
      ${task.when ? `<span class="kbd-when">${escapeHtml(task.when)}</span>` : ''}
      <div class="kbd-task-acts">
        <button class="kbd-act-btn" type="button" data-kb-act="edit" data-kb-card="${escapeHtml(task.id)}" title="编辑 / 备注 / 截图">编辑</button>
        ${leftBtn}
        ${rightBtn}
        <button class="kbd-act-btn kbd-act-btn--del" type="button" data-kb-act="del" data-kb-card="${escapeHtml(task.id)}" title="删除">×</button>
      </div>
    </div>
  </div>`;
}

function renderKanbanBoard() {
  renderTaskProjectOptions();
  renderKanbanFilterBar();

  const allTasks = kanbanData.tasks || [];
  let filtered = allTasks;
  if (kanbanFilterProjectId === 'DAILY') {
    filtered = allTasks.filter((t) => !t.projectId);
  } else if (kanbanFilterProjectId !== 'ALL') {
    filtered = allTasks.filter((t) => t.projectId === kanbanFilterProjectId);
  }

  const todoList = filtered.filter((t) => t.status === 'todo');
  const doingList = filtered.filter((t) => t.status === 'doing');
  const doneList = filtered.filter((t) => t.status === 'done');
  const pct = filtered.length ? Math.round((doneList.length / filtered.length) * 100) : 0;

  if (el.kbKpis) {
    el.kbKpis.innerHTML = [
      kpiNode('待办', String(todoList.length), '待开始'),
      kpiNode('进行中', String(doingList.length), '正在推进'),
      kpiNode('已完成', String(doneList.length), '已勾选闭环'),
      kpiNode('当前视图完成率', `${pct}%`, `共 ${filtered.length} 项任务`),
    ].join('');
  }

  const cols = [
    [todoList, el.kbdColTodo, el.kbdCntTodo],
    [doingList, el.kbdColDoing, el.kbdCntDoing],
    [doneList, el.kbdColDone, el.kbdCntDone],
  ];
  cols.forEach(([items, listEl, cntEl]) => {
    if (!listEl || !cntEl) return;
    cntEl.textContent = String(items.length);
    listEl.innerHTML = items.length
      ? items.map((t) => kbCardHtml(t)).join('')
      : '<p class="empty">暂无任务</p>';
  });
}

function renderKanban() {
  syncProjectProgressInMemory();
  updateKanbanBadge();
  renderKanbanBoard();
  renderProjects();
  const detailProj = kanbanDetailProject();
  if (detailProj) {
    renderKanbanProjectDetail(detailProj);
  } else {
    activeProjectDetailId = null;
  }
}

async function loadKanban(showErrorToast = false) {
  if (bridge && bridge.kanbanLoad) {
    try {
      const res = await bridge.kanbanLoad();
      if (res && Array.isArray(res.projects)) {
        kanbanData = {
          version: res.version || 3,
          updatedAt: res.updatedAt || '',
          projects: res.projects,
          tasks: Array.isArray(res.tasks) ? res.tasks : [],
          archived: Array.isArray(res.archived) ? res.archived : [],
        };
        if (res.ok === false && showErrorToast) {
          toast(`读取看板失败：${res.error || '文件损坏'}`);
        }
        renderKanban();
        return;
      }
    } catch (_) {
      if (showErrorToast) toast('读取 kanban.json 失败');
    }
  }
  try {
    const raw = localStorage.getItem(KANBAN_LOCAL_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.projects)) kanbanData = parsed;
    }
  } catch (_) {}
  renderKanban();
}

async function saveKanban() {
  syncProjectProgressInMemory();
  kanbanData.updatedAt = new Date().toISOString();
  try {
    localStorage.setItem(KANBAN_LOCAL_KEY, JSON.stringify(kanbanData));
  } catch (_) {}
  if (bridge && bridge.kanbanSave) {
    try {
      const res = await bridge.kanbanSave(kanbanData);
      if (res && res.ok) {
        kanbanData = {
          version: res.version || 3,
          updatedAt: res.updatedAt || kanbanData.updatedAt,
          projects: res.projects,
          tasks: Array.isArray(res.tasks) ? res.tasks : [],
          archived: Array.isArray(res.archived) ? res.archived : [],
        };
        renderKanban();
        return true;
      }
      toast((res && res.error) || '保存看板失败');
      return false;
    } catch (_) {
      toast('保存看板失败');
      return false;
    }
  }
  renderKanban();
  return true;
}

/* ---------------- 视图切换 ---------------- */

const SCENES = {
  home: '工作台',
  kanban: '任务看板',
  reminder: '提醒',
  data: '质量数据',
  projects: '项目',
  'kanban-project-detail': '项目详情与资料',
  'project-detail': '项目详情',
  kb: '知识库',
  tools: '快捷方式',
  cloud: '账号与云同步',
  vault: '密码本',
  'app-quality': '质量工作站',
  'app-english': '英语学习',
  settings: '设置',
};

/** 内置应用页 → 应用 id（与主进程 embedded-apps-catalog 的 id 一致） */
const APP_SCENES = { 'app-quality': 'quality', 'app-english': 'english' };

function switchView(view) {
  if (!SCENES[view]) return;
  $$('.rail-btn[data-view]').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.view === view);
  });
  $$('.view').forEach((section) => {
    section.classList.toggle('is-active', section.dataset.scene === view);
  });
  el.crumb.textContent = SCENES[view];
  el.scroll.scrollTop = 0;
  el.scroll.classList.toggle('scroll--app', Boolean(APP_SCENES[view]));

  if (view !== 'vault') stopDesktopFaceFlows();
  if (APP_SCENES[view]) showEmbeddedApp(APP_SCENES[view]);
  if (view === 'kanban') loadKanban(true);
  if (view === 'projects') {
    loadKanban(false).then(() => scanLocalProjects({ showToast: false }));
  }
  if (view === 'data') ensureMesLoaded(false);
  if (view === 'reminder') loadReminders();
  if (view === 'project-detail') loadProjectDetail();
  if (view === 'cloud') loadCloudStatus();
  if (view === 'vault') loadVaultStatus();
  if (view === 'settings') loadPrefs();
  if (view === 'kb' && !kbLoaded) {
    kbLoaded = true;
    searchKb('');
  }
}

/* ---------------- 账号与云同步 ---------------- */

let cloudState = null;
let cloudAuthMode = 'signin'; // 'signin' | 'signup'
let selectedDavProvider = 'jianguoyun';

function applyDavProviderUi(provider, fillDefaultUrl = false) {
  selectedDavProvider = provider || 'jianguoyun';
  const presets = (cloudState && cloudState.presets) || {};
  const info = presets[selectedDavProvider] || {
    defaultUrl: 'https://dav.jianguoyun.com/dav/',
    guide: '请填写标准 WebDAV 服务地址与账号密码。',
  };
  if (el.davProviderGrid) {
    el.davProviderGrid.querySelectorAll('[data-dav-provider]').forEach((btn) => {
      btn.classList.toggle('is-on', btn.dataset.davProvider === selectedDavProvider);
    });
  }
  if (el.davGuide) {
    el.davGuide.textContent = info.guide || '';
  }
  if (fillDefaultUrl && el.davUrl) {
    el.davUrl.value = info.defaultUrl || '';
  }
}

function renderCloudStatus(st) {
  if (!st) return;
  cloudState = st;
  const isOnline = st.mode === 'online';
  const isLoggedIn = Boolean(st.session && st.session.loggedIn && st.session.user);
  const userName = isLoggedIn ? st.session.user.name || st.session.user.email : '';

  if (el.railCloudDot) {
    el.railCloudDot.classList.toggle('is-online', isOnline);
    el.railCloudDot.classList.toggle('is-syncing', Boolean(st.syncing));
    el.railCloudDot.title = st.syncing ? '正在同步…' : isOnline ? '线上模式' : '离线模式';
  }
  if (el.btnCloudPill && el.cloudPillText) {
    el.btnCloudPill.classList.toggle('is-online', isOnline);
    el.cloudPillText.textContent = st.syncing
      ? '同步中…'
      : isOnline
      ? `线上${userName ? ` · ${userName}` : ''}`
      : '离线模式';
  }

  if (el.cloudModeBadge) {
    el.cloudModeBadge.textContent = st.syncing ? '同步中…' : isOnline ? '线上模式' : '离线模式';
    el.cloudModeBadge.classList.toggle('is-online', isOnline);
  }
  if (el.btnCloudModeToggle) {
    el.btnCloudModeToggle.textContent = isOnline ? '切回离线模式' : '切换为线上模式';
  }
  if (el.cloudOverviewText) {
    const parts = [];
    parts.push(isOnline ? '当前已开启线上模式' : '当前处于本地离线模式');
    if (isLoggedIn) parts.push(`云端账号：${st.session.user.email}`);
    if (st.webdav && st.webdav.enabled) {
      const pLabel = ((st.presets || {})[st.webdav.provider] || {}).label || st.webdav.provider;
      parts.push(`网盘通道：${pLabel}`);
    }
    if (st.e2eeEnabled) parts.push('端到端加密已开启');
    el.cloudOverviewText.textContent = parts.join(' · ') + '。';
  }

  if (el.sbUrl && document.activeElement !== el.sbUrl) {
    el.sbUrl.value = (st.supabase && st.supabase.url) || '';
  }
  if (el.sbKey && document.activeElement !== el.sbKey) {
    el.sbKey.placeholder =
      st.supabase && st.supabase.hasAnonKey
        ? '已安全加密保存（如需更换再粘贴）'
        : '粘贴你的 Supabase anon public key';
  }

  if (el.cloudAuthBadge) {
    el.cloudAuthBadge.textContent = isLoggedIn ? `已登录 · ${st.session.user.email}` : '未登录';
  }
  if (el.cloudAuthLoggedOut && el.cloudAuthLoggedIn) {
    el.cloudAuthLoggedOut.hidden = isLoggedIn;
    el.cloudAuthLoggedIn.hidden = !isLoggedIn;
  }
  if (isLoggedIn) {
    if (el.authUserName) el.authUserName.textContent = st.session.user.name || '已登录用户';
    if (el.authUserEmail) el.authUserEmail.textContent = st.session.user.email || '';
  }

  if (st.webdav) {
    if (el.davEnabled) el.davEnabled.checked = Boolean(st.webdav.enabled);
    applyDavProviderUi(st.webdav.provider || 'jianguoyun', false);
    if (el.davUrl && document.activeElement !== el.davUrl) el.davUrl.value = st.webdav.url || '';
    if (el.davUser && document.activeElement !== el.davUser) el.davUser.value = st.webdav.username || '';
    if (el.davDir && document.activeElement !== el.davDir) {
      el.davDir.value = st.webdav.remoteDir || '/隐藏式个人助手';
    }
    if (el.davPass && document.activeElement !== el.davPass) {
      el.davPass.placeholder = st.webdav.hasPassword ? '已安全加密保存（留空不改）' : '填网盘应用密码';
    }
  }

  if (st.scopes) {
    if (el.syncScopeKanban) el.syncScopeKanban.checked = st.scopes.kanban !== false;
    if (el.syncScopeState) el.syncScopeState.checked = st.scopes.workbenchState !== false;
    if (el.syncScopeKb) el.syncScopeKb.checked = Boolean(st.scopes.kb);
    if (el.syncScopeVault) el.syncScopeVault.checked = st.scopes.vault !== false;
  }
  if (el.syncE2eeEnabled) el.syncE2eeEnabled.checked = Boolean(st.e2eeEnabled);
  if (el.syncE2eePass && document.activeElement !== el.syncE2eePass) {
    el.syncE2eePass.placeholder = st.hasPassphrase
      ? '已设置加密口令（留空不改）'
      : '设置端到端加密口令';
  }
  if (st.autoSync) {
    if (el.syncAutoStartup) el.syncAutoStartup.checked = st.autoSync.onStartup !== false;
    if (el.syncAutoChange) el.syncAutoChange.checked = st.autoSync.onChange !== false;
    if (el.syncInterval) el.syncInterval.value = String(st.autoSync.intervalMin ?? 10);
  }

  if (el.cloudLastSummary && st.lastSync) {
    const timeText = st.lastSync.at ? st.lastSync.at.replace('T', ' ').slice(0, 19) : '—';
    el.cloudLastSummary.textContent = `最近同步（${timeText}）：${st.lastSync.summary || '尚未同步'}`;
  }
  if (el.cloudLogList) {
    const logs = Array.isArray(st.logs) ? st.logs : [];
    el.cloudLogList.innerHTML = logs.length
      ? logs
          .map(
            (item) => `<div class="cloud-log-row ${item.level === 'error' ? 'is-error' : ''}">
              <span class="cloud-log-time">${escapeHtml((item.at || '').slice(11, 19))}</span>
              <span class="cloud-log-msg">${escapeHtml(item.message || '')}</span>
            </div>`
          )
          .join('')
      : '<p class="empty">暂无同步日志</p>';
  }
}

async function loadCloudStatus() {
  if (!bridge || !bridge.cloudStatus) return;
  try {
    const res = await bridge.cloudStatus();
    if (res && res.ok && res.status) {
      renderCloudStatus(res.status);
    }
  } catch (_) {}
}

async function triggerCloudSync(direction = 'both') {
  if (!needBridge('云同步') || !bridge.cloudSyncNow) return;
  toast(direction === 'pull' ? '正在从云端拉取…' : direction === 'push' ? '正在推送到云端…' : '正在同步…');
  const res = await bridge.cloudSyncNow({ direction, target: 'all' });
  if (res && res.status) renderCloudStatus(res.status);
  if (res && res.ok) {
    if (res.reloadedKanban) await loadKanban(false);
    if (res.reloadedState && bridge.stateLoad) {
      const sRes = await bridge.stateLoad();
      if (sRes && sRes.ok && sRes.state) applyIncomingWorkbenchState(sRes.state);
    }
    if (res.reloadedKb && kbLoaded) searchKb(el.kbInput ? el.kbInput.value.trim() : '');
    if (res.reloadedVault) await loadVaultStatus();
    toast(res.summary || '云同步完成');
  } else {
    toast((res && res.error) || '云同步失败');
  }
}

/* ---------------- 悬浮球与手势偏好 ---------------- */

function applyPrefsToDom(prefs) {
  if (!prefs) return;
  if (Array.isArray(prefs.corners) && el.prefCorner) {
    el.prefCorner.innerHTML = prefs.corners
      .map((c) => `<option value="${escapeHtml(c.value)}">${escapeHtml(c.label)}</option>`)
      .join('');
  }
  if (Array.isArray(prefs.sites) && el.prefPrimarySite) {
    el.prefPrimarySite.innerHTML = prefs.sites
      .map((s) => `<option value="${escapeHtml(s.id)}">${escapeHtml(s.label)}</option>`)
      .join('');
  }
  if (el.prefCornerReveal) el.prefCornerReveal.checked = prefs.cornerReveal !== false;
  if (el.prefCorner && prefs.revealCorner) el.prefCorner.value = prefs.revealCorner;
  if (el.prefPrimarySite && prefs.primarySite) el.prefPrimarySite.value = prefs.primarySite;
  if (el.prefSelection) el.prefSelection.checked = prefs.selectionMenu !== false;
  if (el.prefPanelOnTop) el.prefPanelOnTop.checked = prefs.panelOnTop !== false;
  if (el.prefAutoLaunch) el.prefAutoLaunch.checked = Boolean(prefs.autoLaunch);
}

async function loadPrefs() {
  if (!bridge || !bridge.getPrefs) {
    if (el.prefsCard) el.prefsCard.hidden = true;
    return;
  }
  try {
    const prefs = await bridge.getPrefs();
    if (prefs) applyPrefsToDom(prefs);
  } catch (_) {}
}

async function updatePref(key, value) {
  if (!needBridge('修改设置') || !bridge.setPref) return;
  try {
    const res = await bridge.setPref(key, value);
    if (res && res.prefs) applyPrefsToDom(res.prefs);
    toast('设置已保存');
  } catch (_) {
    toast('设置保存失败');
  }
}

function updatePanelStatus(open) {
  el.statDot.classList.toggle('is-on', open);
  el.statDot.classList.toggle('is-off', !open);
  el.statStatus.textContent = open ? '对话面板已展开' : '对话面板已收起';
}

/* ---------------- 事件绑定 ---------------- */

$$('.rail-btn[data-view]').forEach((btn) => {
  btn.addEventListener('click', () => switchView(btn.dataset.view));
});

/* ---- 任务看板事件（全局待办三列） ---- */

$('#btn-kanban-refresh').addEventListener('click', () => {
  loadKanban(true);
  toast('看板已刷新');
});

$('#btn-kanban-file').addEventListener('click', () => {
  if (!needBridge('定位文件')) return;
  bridge.kanbanOpenFile();
});

if (el.ktLinkToggle) {
  el.ktLinkToggle.addEventListener('change', () => {
    const checked = el.ktLinkToggle.checked;
    if (el.ktProject) {
      el.ktProject.hidden = !checked;
      if (checked && !el.ktProject.value && el.ktProject.options.length > 0) {
        el.ktProject.selectedIndex = 0;
      }
    }
  });
}

el.kbQuickAdd.addEventListener('submit', async (event) => {
  event.preventDefault();
  const title = el.ktTitle.value.trim();
  if (!title) return;
  const now = new Date();
  const when = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;
  const status = el.ktStatus.value || 'todo';
  const priority = el.ktPriority.value || 'normal';
  const projectId =
    el.ktLinkToggle && el.ktLinkToggle.checked && el.ktProject && el.ktProject.value
      ? el.ktProject.value
      : '';
  const newTask = {
    id: uid(),
    title,
    desc: el.ktDesc.value.trim(),
    status,
    projectId,
    priority,
    tag: status === 'doing' ? '进行中' : '待办',
    tone: priority === 'high' ? 'warn' : '',
    when,
    createdAt: todayDay(),
  };
  kanbanData.tasks = [newTask, ...(kanbanData.tasks || [])];
  el.ktTitle.value = '';
  el.ktDesc.value = '';
  if (el.ktLinkToggle) el.ktLinkToggle.checked = false;
  if (el.ktProject) el.ktProject.hidden = true;
  if (await saveKanban()) toast(projectId ? '已添加到任务看板（已联动项目）' : '已添加到任务看板');
});

el.kbFilterBar.addEventListener('click', (event) => {
  const pill = event.target.closest('[data-kt-filter]');
  if (!pill) return;
  kanbanFilterProjectId = pill.dataset.ktFilter || 'ALL';
  renderKanbanBoard();
});

el.kbBoardCols.addEventListener('click', async (event) => {
  const previewBtn = event.target.closest('[data-kb-img-preview]');
  if (previewBtn) {
    const task = (kanbanData.tasks || []).find((t) => t.id === previewBtn.dataset.kbCard);
    const att = task && (task.attachments || []).find((a) => a.id === previewBtn.dataset.kbImgPreview);
    if (att) openLightbox(att.dataUrl, att.name || task.title);
    return;
  }
  const jumpBtn = event.target.closest('[data-kt-jump-proj]');
  if (jumpBtn) {
    openKanbanProjectDetail(jumpBtn.dataset.ktJumpProj);
    return;
  }
  const actBtn = event.target.closest('[data-kb-act]');
  if (!actBtn) return;
  const act = actBtn.dataset.kbAct;
  const cardId = actBtn.dataset.kbCard;
  const tasks = kanbanData.tasks || [];
  const task = tasks.find((t) => t.id === cardId);
  if (!task) return;

  if (act === 'edit') {
    openTaskEditModal(cardId);
    return;
  }

  const colsOrder = ['todo', 'doing', 'done'];
  if (act === 'del') {
    kanbanData.tasks = tasks.filter((t) => t.id !== cardId);
  } else if (act === 'toggle') {
    task.status = task.status === 'done' ? 'todo' : 'done';
    task.tag = task.status === 'done' ? '已完成' : '待办';
  } else if (act === 'left' || act === 'right') {
    const idx = colsOrder.indexOf(task.status);
    const nextIdx = act === 'left' ? idx - 1 : idx + 1;
    if (nextIdx < 0 || nextIdx >= colsOrder.length) return;
    task.status = colsOrder[nextIdx];
    task.tag = task.status === 'done' ? '已完成' : task.status === 'doing' ? '进行中' : '待办';
  }
  await saveKanban();
});

/* ---- 任务编辑弹窗、截图压缩与大图预览 ---- */

let editingTaskId = null;
let editingAttachments = [];

function openLightbox(dataUrl, name = '图片预览') {
  if (!el.imgLightbox || !el.imgLightboxImg) return;
  el.imgLightboxImg.src = dataUrl;
  if (el.imgLightboxName) el.imgLightboxName.textContent = name || '图片预览';
  el.imgLightbox.hidden = false;
}

function closeLightbox() {
  if (!el.imgLightbox) return;
  el.imgLightbox.hidden = true;
  if (el.imgLightboxImg) el.imgLightboxImg.src = '';
}

function compressImageFile(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('读取图片失败'));
    reader.onload = () => {
      const img = new Image();
      img.onerror = () => reject(new Error('无法解析该图片'));
      img.onload = () => {
        const maxSide = 1280;
        let w = img.naturalWidth || img.width || 1;
        let h = img.naturalHeight || img.height || 1;
        if (w > maxSide || h > maxSide) {
          if (w >= h) {
            h = Math.max(1, Math.round((h * maxSide) / w));
            w = maxSide;
          } else {
            w = Math.max(1, Math.round((w * maxSide) / h));
            h = maxSide;
          }
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0, w, h);
        let dataUrl = canvas.toDataURL('image/webp', 0.78);
        if (!dataUrl.startsWith('data:image/webp')) {
          dataUrl = canvas.toDataURL('image/jpeg', 0.8);
        }
        resolve({
          id: `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
          name: String(file.name || '截图').slice(0, 80),
          dataUrl,
          createdAt: todayDay(),
        });
      };
      img.src = String(reader.result || '');
    };
    reader.readAsDataURL(file);
  });
}

function renderEditAttachments() {
  if (!el.kteAttachGrid) return;
  if (el.kteAttachCnt) el.kteAttachCnt.textContent = String(editingAttachments.length);
  el.kteAttachGrid.innerHTML = editingAttachments
    .map(
      (att) => `<div class="kte-attach-item">
        <img src="${escapeHtml(att.dataUrl)}" alt="${escapeHtml(att.name)}" data-kte-preview="${escapeHtml(att.id)}" />
        <button class="kte-attach-del" type="button" data-kte-del="${escapeHtml(att.id)}" title="移除图片">×</button>
      </div>`
    )
    .join('');
}

async function appendAttachmentFiles(fileList) {
  const files = Array.from(fileList || []).filter((f) => f && /^image\//i.test(f.type));
  if (!files.length) {
    toast('请选择或粘贴图片文件');
    return;
  }
  const remain = Math.max(0, 6 - editingAttachments.length);
  if (remain <= 0) {
    toast('每个任务最多附带 6 张图片');
    return;
  }
  for (const file of files.slice(0, remain)) {
    try {
      const att = await compressImageFile(file);
      editingAttachments.push(att);
    } catch (err) {
      toast((err && err.message) || '图片处理失败');
    }
  }
  renderEditAttachments();
}

function openTaskEditModal(taskId) {
  const task = (kanbanData.tasks || []).find((t) => t.id === taskId);
  if (!task || !el.ktEditModal) return;
  editingTaskId = taskId;
  editingAttachments = Array.isArray(task.attachments) ? task.attachments.map((a) => ({ ...a })) : [];

  el.kteTitle.value = task.title || '';
  el.kteStatus.value = task.status || 'todo';
  el.ktePriority.value = task.priority || 'normal';
  el.kteDesc.value = task.desc || '';
  if (el.kteSub) {
    el.kteSub.textContent =
      task.status === 'done'
        ? '已完成任务同样可以随时修改标题、补充结案备注与照片截图'
        : '修改标题、状态、备注或添加照片截图（支持 Ctrl+V 粘贴）';
  }

  const projects = kanbanData.projects || [];
  if (el.kteProject) {
    el.kteProject.innerHTML = projects.length
      ? projects.map((p) => `<option value="${escapeHtml(p.id)}">${escapeHtml(p.code)} · ${escapeHtml(p.name)}</option>`).join('')
      : '<option value="">暂无项目</option>';
  }
  const hasProj = Boolean(task.projectId && projects.some((p) => p.id === task.projectId));
  if (el.kteLinkToggle) {
    el.kteLinkToggle.disabled = projects.length === 0;
    el.kteLinkToggle.checked = hasProj;
  }
  if (el.kteProject) {
    el.kteProject.hidden = !hasProj;
    if (hasProj) el.kteProject.value = task.projectId;
  }

  renderEditAttachments();
  el.ktEditModal.hidden = false;
  el.kteTitle.focus();
}

function closeTaskEditModal() {
  if (!el.ktEditModal) return;
  el.ktEditModal.hidden = true;
  editingTaskId = null;
  editingAttachments = [];
}

if (el.kteLinkToggle) {
  el.kteLinkToggle.addEventListener('change', () => {
    const on = el.kteLinkToggle.checked;
    if (el.kteProject) {
      el.kteProject.hidden = !on;
      if (on && !el.kteProject.value && el.kteProject.options.length > 0) {
        el.kteProject.selectedIndex = 0;
      }
    }
  });
}
if (el.btnKteClose) el.btnKteClose.addEventListener('click', closeTaskEditModal);
if (el.btnKteCancel) el.btnKteCancel.addEventListener('click', closeTaskEditModal);
if (el.ktEditModal) {
  el.ktEditModal.addEventListener('click', (event) => {
    if (event.target === el.ktEditModal) closeTaskEditModal();
  });
  el.ktEditModal.addEventListener('paste', (event) => {
    if (el.ktEditModal.hidden) return;
    const items = event.clipboardData && event.clipboardData.items;
    if (!items) return;
    const imgFiles = [];
    for (const item of items) {
      if (item.kind === 'file' && /^image\//i.test(item.type)) {
        const f = item.getAsFile();
        if (f) imgFiles.push(f);
      }
    }
    if (imgFiles.length) {
      event.preventDefault();
      appendAttachmentFiles(imgFiles);
    }
  });
}
if (el.btnKtePickImg && el.kteFileInput) {
  el.btnKtePickImg.addEventListener('click', () => el.kteFileInput.click());
  el.kteFileInput.addEventListener('change', async () => {
    if (el.kteFileInput.files && el.kteFileInput.files.length) {
      await appendAttachmentFiles(el.kteFileInput.files);
      el.kteFileInput.value = '';
    }
  });
}
if (el.kteAttachDrop) {
  el.kteAttachDrop.addEventListener('dragover', (event) => {
    event.preventDefault();
    event.stopPropagation();
    el.kteAttachDrop.classList.add('is-over');
  });
  el.kteAttachDrop.addEventListener('dragleave', () => {
    el.kteAttachDrop.classList.remove('is-over');
  });
  el.kteAttachDrop.addEventListener('drop', async (event) => {
    event.preventDefault();
    event.stopPropagation();
    el.kteAttachDrop.classList.remove('is-over');
    if (event.dataTransfer && event.dataTransfer.files) {
      await appendAttachmentFiles(event.dataTransfer.files);
    }
  });
}
if (el.kteAttachGrid) {
  el.kteAttachGrid.addEventListener('click', (event) => {
    const delBtn = event.target.closest('[data-kte-del]');
    if (delBtn) {
      editingAttachments = editingAttachments.filter((a) => a.id !== delBtn.dataset.kteDel);
      renderEditAttachments();
      return;
    }
    const imgEl = event.target.closest('[data-kte-preview]');
    if (imgEl) {
      const att = editingAttachments.find((a) => a.id === imgEl.dataset.ktePreview);
      if (att) openLightbox(att.dataUrl, att.name);
    }
  });
}
if (el.ktEditForm) {
  el.ktEditForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    const task = (kanbanData.tasks || []).find((t) => t.id === editingTaskId);
    if (!task) {
      closeTaskEditModal();
      return;
    }
    const title = el.kteTitle.value.trim();
    if (!title) return;
    const status = el.kteStatus.value || 'todo';
    const priority = el.ktePriority.value || 'normal';
    const projectId =
      el.kteLinkToggle && el.kteLinkToggle.checked && el.kteProject && el.kteProject.value
        ? el.kteProject.value
        : '';

    task.title = title;
    task.desc = el.kteDesc.value.trim();
    task.status = status;
    task.priority = priority;
    task.projectId = projectId;
    task.tag = status === 'done' ? '已完成' : status === 'doing' ? '进行中' : '待办';
    task.tone = priority === 'high' ? 'warn' : '';
    task.attachments = editingAttachments.map((a) => ({ ...a }));

    closeTaskEditModal();
    if (await saveKanban()) toast('任务已保存');
  });
}
if (el.btnLightboxClose) el.btnLightboxClose.addEventListener('click', closeLightbox);
if (el.imgLightbox) {
  el.imgLightbox.addEventListener('click', (event) => {
    if (event.target === el.imgLightbox) closeLightbox();
  });
}

/* ---- 项目管理中心 & 详情资料事件 ---- */

async function scanLocalProjects({ showToast = false } = {}) {
  if (!bridge || !bridge.projectsScan) return null;
  try {
    const res = await bridge.projectsScan({ merge: true });
    if (res && res.kanban) {
      kanbanData = res.kanban;
      renderKanban();
      renderProjects();
    }
    if (el.projScanRootHint && res) {
      if (res.ok) {
        const rootsCnt = Array.isArray(res.scanRoots) ? res.scanRoots.length : 1;
        const devLabel = res.deviceName ? `本机：${res.deviceName} · ` : '';
        const rootText = rootsCnt > 1 ? `${res.rootDir} 等 ${rootsCnt} 个目录` : res.rootDir;
        const mdNote = res.markdownCount ? `，MD 清单识别 ${res.markdownCount} 个` : '';
        el.projScanRootHint.textContent = `${devLabel}扫描目录：${rootText}（共 ${res.totalDirs || 0} 个项目，已对接 ${res.bridgeCount || 0} 个${mdNote}）`;
      } else {
        el.projScanRootHint.textContent = `扫描目录：${res.rootDir || 'D:\\AI项目'}（${res.error || '目录不可用'}）`;
      }
    }
    if (showToast && res) {
      toast(res.ok ? `已扫描 ${res.totalDirs || 0} 个项目（已对接 ${res.bridgeCount || 0} 个）` : (res.error || '扫描失败'));
    }
    return res;
  } catch (_) {
    if (showToast) toast('扫描项目目录失败');
    return null;
  }
}

$('#btn-proj-scan').addEventListener('click', () => {
  if (!needBridge('扫描项目目录')) return;
  scanLocalProjects({ showToast: true });
});

$('#btn-proj-root').addEventListener('click', async () => {
  if (!needBridge('更换扫描目录') || !bridge.projectsPickRoot) return;
  const res = await bridge.projectsPickRoot();
  if (!res || res.canceled) return;
  if (res.kanban) {
    kanbanData = res.kanban;
    renderKanban();
    renderProjects();
  }
  if (el.projScanRootHint && res.rootDir) {
    el.projScanRootHint.textContent = `扫描目录：${res.rootDir}（共 ${res.totalDirs || 0} 个项目目录，已建对接文件 ${res.bridgeCount || 0} 个）`;
  }
  toast(res.ok ? `已切换目录并扫描 ${res.totalDirs || 0} 个项目` : (res.error || '切换失败'));
});

$('#btn-proj-file').addEventListener('click', () => {
  if (!needBridge('定位文件')) return;
  bridge.kanbanOpenFile();
});

$('#btn-proj-refresh').addEventListener('click', async () => {
  await loadKanban(true);
  await scanLocalProjects({ showToast: false });
  toast('已同步最新项目目录与任务进度');
});

$('#btn-proj-new').addEventListener('click', () => {
  el.projNewForm.hidden = !el.projNewForm.hidden;
  if (!el.projNewForm.hidden) el.projNewCode.focus();
});

$('#btn-proj-new-cancel').addEventListener('click', () => {
  el.projNewForm.hidden = true;
  el.projNewForm.reset();
});

el.projNewForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const code = el.projNewCode.value.trim().toUpperCase() || `P${(kanbanData.projects || []).length + 1}`;
  const name = el.projNewName.value.trim();
  if (!name) return;
  const proj = {
    id: `${code}-${Date.now().toString(36)}`,
    code,
    name,
    status: el.projNewStatus.value || '进行中',
    progressMode: 'manual',
    manualProgress: 0,
    progress: 0,
    stage: el.projNewStage.value.trim(),
    nextStep: el.projNewNext.value.trim(),
    blocker: el.projNewBlocker.value.trim(),
    updatedAt: todayDay(),
    subtasks: [],
    reports: [],
  };
  kanbanData.projects = [...(kanbanData.projects || []), proj];
  el.projNewForm.hidden = true;
  el.projNewForm.reset();
  if (await saveKanban()) toast(`已创建项目：${name}`);
});

el.projectList.addEventListener('click', async (event) => {
  const repChip = event.target.closest('[data-rep-open-direct]');
  if (repChip) {
    openReportTarget(repChip.dataset.repOpenDirect);
    return;
  }
  const openDirBtn = event.target.closest('[data-proj-open-dir]');
  if (openDirBtn) {
    const p = (kanbanData.projects || []).find((item) => item.id === openDirBtn.dataset.projOpenDir);
    if (p && p.dirPath && bridge && bridge.projectOpenDir) {
      const res = await bridge.projectOpenDir({ dirPath: p.dirPath });
      if (res && !res.ok) toast(res.error || '打开目录失败');
    }
    return;
  }
  const revealBridgeBtn = event.target.closest('[data-proj-reveal-bridge]');
  if (revealBridgeBtn) {
    const p = (kanbanData.projects || []).find((item) => item.id === revealBridgeBtn.dataset.projRevealBridge);
    if (p && bridge && bridge.projectOpenDir) {
      const res = await bridge.projectOpenDir({ dirPath: p.dirPath, bridgePath: p.bridgePath, revealBridge: true });
      if (res && !res.ok) toast(res.error || '定位对接文件失败');
    }
    return;
  }
  const initBridgeBtn = event.target.closest('[data-proj-init-bridge]');
  if (initBridgeBtn) {
    const p = (kanbanData.projects || []).find((item) => item.id === initBridgeBtn.dataset.projInitBridge);
    if (p && bridge && bridge.projectInitBridge) {
      const res = await bridge.projectInitBridge({ projectId: p.id, name: p.name, dirPath: p.dirPath });
      if (res && res.ok) {
        if (res.kanban) {
          kanbanData = res.kanban;
          renderKanban();
          renderProjects();
        }
        toast('已生成 workbench-project.json 对接文件');
      } else {
        toast((res && res.error) || '生成对接文件失败');
      }
    }
    return;
  }
  const cloneCardBtn = event.target.closest('[data-proj-clone-card]');
  if (cloneCardBtn) {
    const p = projectById(cloneCardBtn.dataset.projCloneCard);
    if (p) await quickCloneCardProject(p, cloneCardBtn);
    return;
  }
  const packBtn = event.target.closest('[data-proj-pack]');
  if (packBtn) {
    const p = projectById(packBtn.dataset.projPack);
    if (p) await quickPackProject(p, 'local');
    return;
  }
  const pullBtn = event.target.closest('[data-proj-pull]');
  if (pullBtn) {
    const p = projectById(pullBtn.dataset.projPull);
    if (p) await quickPullProject(p, pullBtn);
    return;
  }
  const pushBtn = event.target.closest('[data-proj-push]');
  if (pushBtn) {
    const p = projectById(pushBtn.dataset.projPush);
    if (p) await quickPushProject(p, pushBtn);
    return;
  }
  const syncModalBtn = event.target.closest('[data-proj-sync-modal]');
  if (syncModalBtn) {
    const p = projectById(syncModalBtn.dataset.projSyncModal);
    if (p) openProjSyncModal(p);
    return;
  }
  const detailBtn = event.target.closest('[data-proj-detail]');
  if (detailBtn) {
    openKanbanProjectDetail(detailBtn.dataset.projDetail);
  }
});

$('#btn-kp-back').addEventListener('click', () => switchView('projects'));

$('#btn-kp-del-proj').addEventListener('click', async () => {
  const proj = kanbanDetailProject();
  if (!proj) return;
  if (!window.confirm(`确定删除项目「${proj.name}」吗？任务看板中曾手动联动的任务将保留为普通任务。`)) return;
  kanbanData.projects = (kanbanData.projects || []).filter((p) => p.id !== proj.id);
  kanbanData.tasks = (kanbanData.tasks || []).map((t) =>
    t.projectId === proj.id ? { ...t, projectId: '' } : t
  );
  if (kanbanFilterProjectId === proj.id) kanbanFilterProjectId = 'ALL';
  activeProjectDetailId = null;
  if (await saveKanban()) {
    toast(`已删除项目：${proj.name}`);
    switchView('projects');
  }
});

el.kpStatus.addEventListener('change', async () => {
  const proj = kanbanDetailProject();
  if (!proj) return;
  proj.status = el.kpStatus.value;
  proj.updatedAt = todayDay();
  if (await saveKanban()) toast('项目状态已更新');
});

el.kpProgMode.addEventListener('change', async () => {
  const proj = kanbanDetailProject();
  if (!proj) return;
  proj.progressMode = el.kpProgMode.value === 'subtasks' ? 'subtasks' : 'manual';
  if (proj.progressMode === 'manual') {
    proj.manualProgress = computeProjectProgress(proj);
  }
  proj.updatedAt = todayDay();
  if (await saveKanban()) {
    toast(proj.progressMode === 'subtasks' ? '已切换为按本项目子任务自动计算' : '已切换为手动进度');
  }
});

el.kpProgress.addEventListener('input', () => {
  el.kpProgressVal.textContent = `${el.kpProgress.value}%`;
});

el.kpProgress.addEventListener('change', async () => {
  const proj = kanbanDetailProject();
  if (!proj) return;
  proj.progressMode = 'manual';
  proj.manualProgress = Number(el.kpProgress.value) || 0;
  proj.progress = proj.manualProgress;
  proj.updatedAt = todayDay();
  if (await saveKanban()) toast(`已手动设为 ${proj.manualProgress}%`);
});

el.kpMetaForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const proj = kanbanDetailProject();
  if (!proj) return;
  proj.stage = el.kpStage.value.trim();
  proj.nextStep = el.kpNext.value.trim();
  proj.blocker = el.kpBlocker.value.trim();
  proj.updatedAt = todayDay();
  if (await saveKanban()) toast('推进信息已保存');
});

el.kpAddTaskForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const proj = kanbanDetailProject();
  if (!proj) return;
  const title = el.kpTaskTitle.value.trim();
  if (!title) return;
  const now = new Date();
  const when = `${String(now.getMonth() + 1).padStart(2, '0')}/${String(now.getDate()).padStart(2, '0')}`;
  const status = el.kpTaskStatus.value || 'todo';
  proj.subtasks = [
    {
      id: uid(),
      title,
      desc: '',
      status,
      projectId: '',
      priority: 'normal',
      tag: status === 'doing' ? '进行中' : '待办',
      tone: '',
      when,
      createdAt: todayDay(),
    },
    ...(Array.isArray(proj.subtasks) ? proj.subtasks : []),
  ];
  proj.updatedAt = todayDay();
  el.kpTaskTitle.value = '';
  if (await saveKanban()) toast('已添加项目子任务');
});

el.kpTasksList.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-kp-task-act]');
  if (!btn) return;
  const proj = kanbanDetailProject();
  if (!proj) return;
  const act = btn.dataset.kpTaskAct;
  const taskId = btn.dataset.kpTaskId;
  const subtasks = Array.isArray(proj.subtasks) ? proj.subtasks : [];
  const task = subtasks.find((t) => t.id === taskId);
  if (!task) return;

  if (act === 'toggle') {
    task.status = task.status === 'done' ? 'todo' : 'done';
    task.tag = task.status === 'done' ? '已完成' : '待办';
  } else if (act === 'move') {
    const target = btn.dataset.kpTarget || 'todo';
    task.status = target;
    task.tag = target === 'doing' ? '进行中' : '待办';
  } else if (act === 'del') {
    proj.subtasks = subtasks.filter((t) => t.id !== taskId);
  }
  proj.updatedAt = todayDay();
  await saveKanban();
});

if (el.kpLinkedList) {
  el.kpLinkedList.addEventListener('click', async (event) => {
    const jump = event.target.closest('[data-kp-linked-jump]');
    if (jump) {
      kanbanFilterProjectId = jump.dataset.kpLinkedJump || 'ALL';
      switchView('kanban');
      return;
    }
    const toggleBtn = event.target.closest('[data-kp-linked-toggle]');
    if (!toggleBtn) return;
    const taskId = toggleBtn.dataset.kpLinkedToggle;
    const task = (kanbanData.tasks || []).find((t) => t.id === taskId);
    if (!task) return;
    task.status = task.status === 'done' ? 'todo' : 'done';
    task.tag = task.status === 'done' ? '已完成' : '待办';
    await saveKanban();
  });
}

$('#btn-kp-pick-report').addEventListener('click', () => pickAndAttachReport(kanbanDetailProject()));

$('#btn-kp-add-link-toggle').addEventListener('click', () => {
  el.kpReportForm.hidden = !el.kpReportForm.hidden;
  if (!el.kpReportForm.hidden) el.kpRepTitle.focus();
});
$('#btn-kp-rep-cancel').addEventListener('click', () => {
  el.kpReportForm.hidden = true;
  el.kpReportForm.reset();
});

async function submitReportForm(project, formEl, titleEl, pathEl, noteEl) {
  if (!project) return;
  const title = titleEl.value.trim();
  const targetPath = pathEl.value.trim();
  const note = noteEl.value.trim();
  if (!title || !targetPath) return;
  const existing = Array.isArray(project.reports) ? project.reports : [];
  project.reports = [
    ...existing,
    {
      id: uid(),
      title,
      path: targetPath,
      type: inferReportTypeClient(targetPath),
      note,
      updatedAt: todayDay(),
    },
  ];
  project.updatedAt = todayDay();
  formEl.hidden = true;
  formEl.reset();
  if (await saveKanban()) toast(`已添加资料：${title}`);
}

el.kpReportForm.addEventListener('submit', (event) => {
  event.preventDefault();
  submitReportForm(kanbanDetailProject(), el.kpReportForm, el.kpRepTitle, el.kpRepPath, el.kpRepNote);
});

async function handleReportListAction(event, project) {
  const btn = event.target.closest('[data-rep-act]');
  if (!btn || !project) return;
  const act = btn.dataset.repAct;
  const repId = btn.dataset.repId;
  const rep = (project.reports || []).find((r) => r.id === repId);
  if (!rep) return;

  if (act === 'open') {
    await openReportTarget(rep.path);
  } else if (act === 'reveal') {
    await revealReportTarget(rep.path);
  } else if (act === 'del') {
    project.reports = (project.reports || []).filter((r) => r.id !== repId);
    project.updatedAt = todayDay();
    if (await saveKanban()) toast(`已移除：${rep.title}`);
  }
}

el.kpReportsList.addEventListener('click', (event) => handleReportListAction(event, kanbanDetailProject()));

/* ---- 提醒 ---- */

el.remTabs.addEventListener('click', (event) => {
  const btn = event.target.closest('[data-rem-view]');
  if (!btn) return;
  remView = btn.dataset.remView;
  el.remTabs.querySelectorAll('[data-rem-view]').forEach((item) => {
    item.classList.toggle('is-on', item === btn);
  });
  renderReminderList(remData);
});

$('#btn-rem-refresh').addEventListener('click', () => {
  loadReminders();
  toast('已刷新');
});

$('#btn-rem-readall').addEventListener('click', async () => {
  if (!bridge || !bridge.reminderReadAll) return;
  await bridge.reminderReadAll();
  await loadReminders();
  toast('已全部标为已读');
});

$('#btn-rem-inbox').addEventListener('click', () => {
  if (bridge && bridge.openReminderInbox) bridge.openReminderInbox();
});

el.remList.addEventListener('click', (event) => {
  const doneBtn = event.target.closest('[data-rem-done]');
  if (doneBtn) {
    const id = doneBtn.dataset.remDone;
    const current = remData && remData.items ? remData.items.find((it) => it.id === id) : null;
    toggleReminderDone(id, !(current && current.done));
    return;
  }
  const link = event.target.closest('[data-rem-url]');
  if (link) {
    event.preventDefault();
    if (bridge && bridge.openExternal) bridge.openExternal(link.dataset.remUrl);
  }
});

el.remRules.addEventListener('change', (event) => {
  const input = event.target.closest('[data-rule-toggle]');
  if (!input || !remData) return;
  const rules = remData.rules.map((rule) =>
    rule.id === input.dataset.ruleToggle ? { ...rule, enabled: input.checked } : rule
  );
  saveReminderRules(rules);
});

el.remRules.addEventListener('click', (event) => {
  const del = event.target.closest('[data-rule-del]');
  if (!del || !remData) return;
  saveReminderRules(remData.rules.filter((rule) => rule.id !== del.dataset.ruleDel));
});

el.ruleForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (!remData) return;
  const name = el.ruleName.value.trim();
  if (!name) return;
  const rule = {
    id: `rule-${Date.now().toString(36)}`,
    name,
    type: el.ruleType.value,
    days: Number(el.ruleDays.value) || 0,
    level: 'high',
    keyword: el.ruleKeyword.value.trim(),
    source: '',
    enabled: true,
  };
  const ok = await saveReminderRules([...remData.rules, rule]);
  if (ok) {
    el.ruleName.value = '';
    el.ruleKeyword.value = '';
    toast('规则已加，规则改完立刻生效');
  }
});

el.todoForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const text = el.todoInput.value.trim();
  if (!text) return;
  state.todos.unshift({ id: uid(), text, done: false });
  el.todoInput.value = '';
  save();
  renderTodos();
});

let noteStateTimer = null;
el.note.addEventListener('input', () => {
  state.note = el.note.value;
  el.noteState.textContent = '正在保存…';
  save();
  if (noteStateTimer) clearTimeout(noteStateTimer);
  noteStateTimer = setTimeout(() => {
    el.noteState.textContent = '已保存';
    noteStateTimer = null;
  }, 600);
});

el.linkForm.addEventListener('submit', (event) => {
  event.preventDefault();
  const name = el.linkName.value.trim();
  let url = el.linkUrl.value.trim();
  if (!name || !url) return;
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  const palette = ['#2f6fed', '#0f9d76', '#d9822b', '#8b5cf6', '#dc4b45', '#0891b2'];
  state.links.push({
    id: uid(),
    name,
    url,
    color: palette[state.links.length % palette.length],
  });
  el.linkName.value = '';
  el.linkUrl.value = '';
  save();
  renderLinks();
  toast(`已添加 ${name}`);
});

$$('#theme-seg [data-theme-set]').forEach((btn) => {
  btn.addEventListener('click', () => applyTheme(btn.dataset.themeSet));
});

[
  [el.prefCornerReveal, 'cornerReveal', (node) => node.checked],
  [el.prefCorner, 'revealCorner', (node) => node.value],
  [el.prefPrimarySite, 'primarySite', (node) => node.value],
  [el.prefSelection, 'selectionMenu', (node) => node.checked],
  [el.prefPanelOnTop, 'panelOnTop', (node) => node.checked],
  [el.prefAutoLaunch, 'autoLaunch', (node) => node.checked],
].forEach(([node, key, readVal]) => {
  if (!node) return;
  node.addEventListener('change', () => updatePref(key, readVal(node)));
});

$('#btn-reset').addEventListener('click', () => {
  if (!window.confirm('清空待办、便签和自定义快捷方式？此操作不可撤销。')) return;
  const theme = state.theme;
  state = defaultState();
  state.theme = theme;
  save(true);
  el.note.value = '';
  renderAll();
  applyTheme(theme);
  toast('本地数据已清空');
});

$('#btn-chat').addEventListener('click', () => runProjectAction('open-chat'));
$('#btn-min').addEventListener('click', () => bridge && bridge.minimize && bridge.minimize());
$('#btn-close').addEventListener('click', () => bridge && bridge.close && bridge.close());

/* 质量数据 —— 导入 */
el.btnMesPick.addEventListener('click', async () => {
  if (!needBridge('选择文件')) return;
  el.btnMesPick.disabled = true;
  el.btnMesPick.textContent = '解析中…';
  try {
    const result = await bridge.mesImport();
    handleImportResult(result);
  } catch (err) {
    toast('导入失败');
  } finally {
    el.btnMesPick.disabled = false;
    el.btnMesPick.textContent = '选择文件';
  }
});

/* 拖拽：整个窗口都接受，落到 drop 区只是视觉提示 */
let dragDepth = 0;
document.addEventListener('dragenter', (event) => {
  event.preventDefault();
  dragDepth += 1;
  if (isFileDrag(event)) el.mesDrop.classList.add('is-over');
});
document.addEventListener('dragover', (event) => {
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
});
document.addEventListener('dragleave', (event) => {
  event.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) el.mesDrop.classList.remove('is-over');
});
document.addEventListener('drop', async (event) => {
  event.preventDefault();
  dragDepth = 0;
  el.mesDrop.classList.remove('is-over');
  if (el.ktEditModal && !el.ktEditModal.hidden) return;
  if (el.giteeCfgModal && !el.giteeCfgModal.hidden) return;
  if (el.giteeCloudModal && !el.giteeCloudModal.hidden) return;
  if (el.projSyncModal && !el.projSyncModal.hidden) return;
  if (el.vaultEntryModal && !el.vaultEntryModal.hidden) return;
  if (el.vaultPasswdModal && !el.vaultPasswdModal.hidden) return;
  if (el.vaultFaceModal && !el.vaultFaceModal.hidden) return;
  // 内置应用页上松手多半是没对准应用里的拖放区，不该被当成 MES 导入
  if (APP_SCENES[currentScene()]) return;
  const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
  if (!file) return;
  if (!needBridge('导入文件')) return;

  const filePath = bridge.pathForFile ? bridge.pathForFile(file) : '';
  if (!filePath) {
    toast('拿不到文件路径，请用「选择文件」');
    return;
  }
  switchView('data');
  try {
    await importMesPath(filePath);
  } catch (err) {
    toast('导入失败');
  }
});

function isFileDrag(event) {
  const types = event.dataTransfer && event.dataTransfer.types;
  return Boolean(types && Array.from(types).includes('Files'));
}

/* 项目详情 */
$('#btn-back-projects').addEventListener('click', () => switchView('projects'));
$('#btn-detail-refresh').addEventListener('click', () => {
  loadProjectDetail(true);
  toast('已刷新');
});
$('#btn-detail-chat').addEventListener('click', () => runProjectAction('open-chat'));

/* 知识库 */
el.kbInput.addEventListener('keydown', (event) => {
  if (event.key === 'Enter') searchKb(el.kbInput.value.trim());
});
$('#btn-kb-search').addEventListener('click', () => searchKb(el.kbInput.value.trim()));

/* ---- 账号与云同步事件 ---- */

if (el.btnCloudPill) {
  el.btnCloudPill.addEventListener('click', () => switchView('cloud'));
}
if (el.btnCloudQuickSync) {
  el.btnCloudQuickSync.addEventListener('click', () => triggerCloudSync('both'));
}
if (el.btnCloudSyncNow) {
  el.btnCloudSyncNow.addEventListener('click', () => triggerCloudSync('both'));
}
if (el.btnCloudPull) {
  el.btnCloudPull.addEventListener('click', () => triggerCloudSync('pull'));
}
if (el.btnCloudPush) {
  el.btnCloudPush.addEventListener('click', () => triggerCloudSync('push'));
}
if (el.btnCloudModeToggle) {
  el.btnCloudModeToggle.addEventListener('click', async () => {
    if (!needBridge('切换模式') || !bridge.cloudSetMode) return;
    const nextMode = cloudState && cloudState.mode === 'online' ? 'offline' : 'online';
    const res = await bridge.cloudSetMode(nextMode);
    if (res && res.status) renderCloudStatus(res.status);
    if (res && res.ok) {
      toast(nextMode === 'online' ? '已切换为线上模式' : '已切换为离线模式');
    } else {
      toast((res && res.error) || '切换模式失败');
    }
  });
}

if (el.cloudSbForm) {
  el.cloudSbForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!needBridge('保存 Supabase 配置') || !bridge.cloudSaveSupabase) return;
    const res = await bridge.cloudSaveSupabase({
      url: el.sbUrl.value.trim(),
      anonKey: el.sbKey.value.trim(),
    });
    if (res && res.status) renderCloudStatus(res.status);
    el.sbKey.value = '';
    toast(res && res.ok ? 'Supabase 配置已加密保存' : (res && res.error) || '保存失败');
  });
}
if (el.btnSbTest) {
  el.btnSbTest.addEventListener('click', async () => {
    if (!needBridge('测试连接') || !bridge.cloudTestSupabase) return;
    const res = await bridge.cloudTestSupabase({
      url: el.sbUrl.value.trim(),
      anonKey: el.sbKey.value.trim(),
    });
    toast(res && res.ok ? res.message || 'Supabase 连接成功' : (res && res.error) || '连接失败');
  });
}
if (el.btnSbCopySql) {
  el.btnSbCopySql.addEventListener('click', async () => {
    if (!needBridge('获取 SQL') || !bridge.cloudSql) return;
    const res = await bridge.cloudSql();
    if (!res || !res.ok || !res.sql) return;
    try {
      await navigator.clipboard.writeText(res.sql);
      toast('已复制 Supabase 建表与 RLS SQL，请到 SQL Editor 执行');
    } catch (_) {
      toast('复制失败，请查看应用目录下 supabase-schema.sql');
    }
  });
}

if (el.cloudAuthTabs) {
  el.cloudAuthTabs.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-auth-tab]');
    if (!btn) return;
    cloudAuthMode = btn.dataset.authTab === 'signup' ? 'signup' : 'signin';
    el.cloudAuthTabs.querySelectorAll('[data-auth-tab]').forEach((item) => {
      item.classList.toggle('is-on', item === btn);
    });
    if (el.authNameWrap) el.authNameWrap.hidden = cloudAuthMode !== 'signup';
    if (el.btnAuthSubmit) {
      el.btnAuthSubmit.textContent =
        cloudAuthMode === 'signup' ? '注册账号' : '登录并进入线上模式';
    }
  });
}
if (el.cloudAuthForm) {
  el.cloudAuthForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!needBridge('云端账号')) return;
    const payload = {
      email: el.authEmail.value.trim(),
      password: el.authPassword.value,
      displayName: el.authName ? el.authName.value.trim() : '',
    };
    const res =
      cloudAuthMode === 'signup'
        ? await bridge.cloudSignUp(payload)
        : await bridge.cloudSignIn(payload);
    if (res && res.status) renderCloudStatus(res.status);
    if (res && res.ok) {
      el.authPassword.value = '';
      if (cloudAuthMode !== 'signup') {
        toast('登录成功，正在从云端同步数据…');
        triggerCloudSync('both');
      } else {
        toast(res.message || '注册成功');
      }
    } else {
      toast((res && res.error) || '认证失败');
    }
  });
}
if (el.btnAuthSignout) {
  el.btnAuthSignout.addEventListener('click', async () => {
    if (!needBridge('退出账号') || !bridge.cloudSignOut) return;
    const res = await bridge.cloudSignOut();
    if (res && res.status) renderCloudStatus(res.status);
    toast('已退出登录并切回离线模式');
  });
}

if (el.davProviderGrid) {
  el.davProviderGrid.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-dav-provider]');
    if (!btn) return;
    applyDavProviderUi(btn.dataset.davProvider, true);
  });
}
if (el.davEnabled) {
  el.davEnabled.addEventListener('change', async () => {
    if (!needBridge('网盘开关') || !bridge.cloudSaveWebdav) return;
    const res = await bridge.cloudSaveWebdav({ enabled: el.davEnabled.checked });
    if (res && res.status) renderCloudStatus(res.status);
    toast(el.davEnabled.checked ? '已开启网盘 WebDAV 同步' : '已关闭网盘 WebDAV 同步');
  });
}
if (el.cloudDavForm) {
  el.cloudDavForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!needBridge('保存网盘配置') || !bridge.cloudSaveWebdav) return;
    const res = await bridge.cloudSaveWebdav({
      enabled: el.davEnabled ? el.davEnabled.checked : true,
      provider: selectedDavProvider,
      url: el.davUrl.value.trim(),
      username: el.davUser.value.trim(),
      password: el.davPass.value,
      remoteDir: el.davDir.value.trim() || '/隐藏式个人助手',
    });
    if (res && res.status) renderCloudStatus(res.status);
    el.davPass.value = '';
    toast(res && res.ok ? '网盘配置已加密保存' : (res && res.error) || '保存失败');
  });
}
if (el.btnDavTest) {
  el.btnDavTest.addEventListener('click', async () => {
    if (!needBridge('测试网盘连接') || !bridge.cloudTestWebdav) return;
    toast('正在测试网盘 WebDAV 连接…');
    const res = await bridge.cloudTestWebdav({
      url: el.davUrl.value.trim(),
      username: el.davUser.value.trim(),
      password: el.davPass.value,
    });
    toast(res && res.ok ? res.message || '网盘连接成功' : (res && res.error) || '连接失败');
  });
}

if (el.cloudPrefsForm) {
  el.cloudPrefsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!needBridge('保存同步设置') || !bridge.cloudSavePrefs) return;
    const res = await bridge.cloudSavePrefs({
      scopes: {
        kanban: el.syncScopeKanban ? el.syncScopeKanban.checked : true,
        workbenchState: el.syncScopeState ? el.syncScopeState.checked : true,
        kb: el.syncScopeKb ? el.syncScopeKb.checked : false,
        vault: el.syncScopeVault ? el.syncScopeVault.checked : true,
      },
      e2eeEnabled: el.syncE2eeEnabled ? el.syncE2eeEnabled.checked : false,
      e2eePassphrase: el.syncE2eePass ? el.syncE2eePass.value : '',
      autoSync: {
        onStartup: el.syncAutoStartup ? el.syncAutoStartup.checked : true,
        onChange: el.syncAutoChange ? el.syncAutoChange.checked : true,
        intervalMin: el.syncInterval ? Number(el.syncInterval.value) || 0 : 10,
      },
    });
    if (res && res.status) renderCloudStatus(res.status);
    if (el.syncE2eePass) el.syncE2eePass.value = '';
    toast(res && res.ok ? '同步范围与加密策略已保存' : (res && res.error) || '保存失败');
  });
}
if (el.btnCloudConflicts) {
  el.btnCloudConflicts.addEventListener('click', () => {
    if (needBridge('打开冲突备份目录') && bridge.cloudOpenConflicts) {
      bridge.cloudOpenConflicts();
    }
  });
}

/* ---------------- 项目级跨电脑 Gitee 同步 & 多 Agent 交接控制 ---------------- */

let activeSyncProjectId = null;
let cachedCloudRepos = [];
let lastPendingPushOpts = {};

function applyKanbanFromSyncRes(res) {
  if (res && res.kanban && Array.isArray(res.kanban.projects)) {
    kanbanData = {
      version: res.kanban.version || 3,
      updatedAt: res.kanban.updatedAt || '',
      projects: res.kanban.projects,
      tasks: Array.isArray(res.kanban.tasks) ? res.kanban.tasks : [],
      archived: Array.isArray(res.kanban.archived) ? res.kanban.archived : [],
    };
    renderKanban();
  }
}

async function refreshGiteeHeaderButton() {
  if (!bridge || !bridge.gitSyncGetConfig || !el.btnProjGiteeCfg) return;
  try {
    const res = await bridge.gitSyncGetConfig();
    if (!res || !res.ok || !res.config) return;
    const cfg = res.config;
    if (cfg.hasToken && cfg.giteeUsername) {
      el.btnProjGiteeCfg.textContent = `Gitee: @${cfg.giteeUsername}`;
    } else if (cfg.hasToken) {
      el.btnProjGiteeCfg.textContent = 'Gitee 已连接';
    } else {
      el.btnProjGiteeCfg.textContent = '设置 Gitee';
    }
  } catch (_) {}
}

function setStatusBanner(node, text, tone = '') {
  if (!node) return;
  node.textContent = text;
  node.classList.remove('is-ok', 'is-err');
  if (tone === 'ok') node.classList.add('is-ok');
  if (tone === 'err') node.classList.add('is-err');
}

async function openGiteeConfigModal() {
  if (!needBridge('Gitee 账号设置') || !bridge.gitSyncGetConfig || !el.giteeCfgModal) return;
  el.giteeCfgModal.hidden = false;
  el.gcfgToken.value = '';
  setStatusBanner(el.gcfgStatusBar, '正在读取本机 Git 与 Gitee 令牌状态…');

  const res = await bridge.gitSyncGetConfig();
  if (!res || !res.ok || !res.config) {
    setStatusBanner(el.gcfgStatusBar, '读取配置失败', 'err');
    return;
  }
  const cfg = res.config;
  el.gcfgMachine.value = cfg.machineName || '';
  if (cfg.defaultAgent) el.gcfgAgent.value = cfg.defaultAgent;
  el.gcfgUser.value = cfg.giteeUsername || '';
  el.gcfgEmail.value = cfg.giteeEmail || '';
  el.gcfgGitExe.value = cfg.gitExe || '';
  el.gcfgGitDetected.textContent = cfg.gitAvailable
    ? `已就绪 Git：${cfg.detectedGitExe}`
    : '未检测到本机 Git，请点击「浏览 git.exe」选择便携版 PortableGit';

  if (cfg.hasToken) {
    const srcText = cfg.tokenSource === 'external' ? '已自动继承互通便携包凭据' : '已通过 Windows DPAPI 本机加密保存';
    setStatusBanner(
      el.gcfgStatusBar,
      `Gitee 令牌已就绪（${srcText}${cfg.giteeUsername ? ` · 账号 @${cfg.giteeUsername}` : ''}）。可点「测试连接」验证。`,
      'ok'
    );
  } else {
    setStatusBanner(
      el.gcfgStatusBar,
      '尚未配置 Gitee 私人令牌。请在 Gitee「设置 → 私人令牌」生成勾选 projects 权限的令牌并粘贴保存。'
    );
  }
}

function closeGiteeConfigModal() {
  if (el.giteeCfgModal) el.giteeCfgModal.hidden = true;
}

if (el.btnProjGiteeCfg) el.btnProjGiteeCfg.addEventListener('click', openGiteeConfigModal);
if (el.btnGcfgClose) el.btnGcfgClose.addEventListener('click', closeGiteeConfigModal);
if (el.btnGcfgCancel) el.btnGcfgCancel.addEventListener('click', closeGiteeConfigModal);
if (el.giteeCfgModal) {
  el.giteeCfgModal.addEventListener('click', (event) => {
    if (event.target === el.giteeCfgModal) closeGiteeConfigModal();
  });
}

if (el.btnGcfgPickGit) {
  el.btnGcfgPickGit.addEventListener('click', async () => {
    if (!needBridge('选择 Git') || !bridge.gitSyncPickGit) return;
    const res = await bridge.gitSyncPickGit();
    if (!res || res.canceled) return;
    if (res.ok && res.config) {
      el.gcfgGitExe.value = res.config.gitExe || '';
      el.gcfgGitDetected.textContent = res.config.gitAvailable
        ? `已就绪 Git：${res.config.detectedGitExe}`
        : '所选路径无法执行，请确认选择了 git.exe';
      toast('已更新 Git 可执行文件路径');
    }
  });
}

if (el.btnGcfgTest) {
  el.btnGcfgTest.addEventListener('click', async () => {
    if (!needBridge('测试 Gitee 连接') || !bridge.gitSyncTestToken) return;
    el.btnGcfgTest.disabled = true;
    el.btnGcfgTest.textContent = '连接中…';
    setStatusBanner(el.gcfgStatusBar, '正在连接 Gitee OpenAPI 验证令牌…');
    try {
      const res = await bridge.gitSyncTestToken({ token: el.gcfgToken.value.trim() });
      if (res && res.ok) {
        if (res.login && !el.gcfgUser.value.trim()) {
          el.gcfgUser.value = res.login;
        }
        setStatusBanner(el.gcfgStatusBar, res.message || `连接成功：@${res.login}`, 'ok');
        toast(res.message || 'Gitee 连接验证成功');
        refreshGiteeHeaderButton();
      } else {
        setStatusBanner(el.gcfgStatusBar, (res && res.error) || 'Gitee 验证失败', 'err');
        toast((res && res.error) || 'Gitee 验证失败');
      }
    } finally {
      el.btnGcfgTest.disabled = false;
      el.btnGcfgTest.textContent = '测试连接';
    }
  });
}

if (el.giteeCfgForm) {
  el.giteeCfgForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!needBridge('保存 Gitee 设置') || !bridge.gitSyncSaveConfig) return;
    const res = await bridge.gitSyncSaveConfig({
      machineName: el.gcfgMachine.value.trim(),
      defaultAgent: el.gcfgAgent.value,
      giteeUsername: el.gcfgUser.value.trim(),
      giteeEmail: el.gcfgEmail.value.trim(),
      giteeToken: el.gcfgToken.value.trim(),
      gitExe: el.gcfgGitExe.value.trim(),
    });
    if (res && res.ok) {
      el.gcfgToken.value = '';
      await refreshGiteeHeaderButton();
      closeGiteeConfigModal();
      toast('Gitee 账号与本机 Agent 设置已加密保存');
    } else {
      toast((res && res.error) || '保存失败');
    }
  });
}

function renderGiteeCloudList() {
  if (!el.giteeCloudList) return;
  const kw = (el.gcloudFilter ? el.gcloudFilter.value : '').trim().toLowerCase();
  const list = kw
    ? cachedCloudRepos.filter(
        (r) =>
          String(r.name || '').toLowerCase().includes(kw) ||
          String(r.fullName || '').toLowerCase().includes(kw) ||
          String(r.description || '').toLowerCase().includes(kw)
      )
    : cachedCloudRepos;

  if (!list.length) {
    el.giteeCloudList.innerHTML = `<p class="empty">${cachedCloudRepos.length ? '没有匹配的云端仓库' : '暂无仓库，请先确认已保存 Gitee 私人令牌'}</p>`;
    return;
  }

  el.giteeCloudList.innerHTML = list
    .map((r) => {
      const privBadge = r.private
        ? '<span class="proj-git-badge is-synced">私有</span>'
        : '<span class="proj-git-badge">公开</span>';
      const actionHtml = r.localExists
        ? `<span class="proj-bridge-badge is-linked" title="${escapeHtml(r.localPath || '')}">本机已有</span>`
        : `<button class="primary-btn" type="button" data-cloud-clone-url="${escapeHtml(r.cloneUrl)}" data-cloud-clone-name="${escapeHtml(r.name || r.path)}">一键拉取到本机</button>`;
      return `<div class="gitee-repo-row">
        <div class="gitee-repo-main">
          <div class="gitee-repo-title">
            <span>${escapeHtml(r.name || r.fullName)}</span>
            ${privBadge}
            <span class="card-hint">${escapeHtml(r.fullName || '')}</span>
          </div>
          <div class="gitee-repo-desc">${escapeHtml(r.description || r.cloneUrl)}</div>
        </div>
        <div>${actionHtml}</div>
      </div>`;
    })
    .join('');
}

async function loadGiteeCloudRepos() {
  if (!needBridge('读取云端仓库') || !bridge.gitSyncListRemote) return;
  if (el.giteeCloudList) {
    el.giteeCloudList.innerHTML = '<p class="empty">正在从 Gitee 读取你的私有与协同仓库列表…</p>';
  }
  const res = await bridge.gitSyncListRemote();
  if (!res || !res.ok) {
    if (el.giteeCloudList) {
      el.giteeCloudList.innerHTML = `<p class="empty">${escapeHtml((res && res.error) || '读取失败')}</p>`;
    }
    if (res && res.authRequired) {
      toast(res.error || '请先配置 Gitee 私人令牌');
      closeGiteeCloudModal();
      openGiteeConfigModal();
    }
    return;
  }
  if (el.gcloudSub && res.projectsRoot) {
    el.gcloudSub.textContent = `拉取后的项目会自动存入 ${res.projectsRoot} 并出现在工作台「项目」卡片中`;
  }
  cachedCloudRepos = Array.isArray(res.repos) ? res.repos : [];
  renderGiteeCloudList();
}

function openGiteeCloudModal() {
  if (!needBridge('从 Gitee 拉取项目') || !el.giteeCloudModal) return;
  el.giteeCloudModal.hidden = false;
  loadGiteeCloudRepos();
}

function closeGiteeCloudModal() {
  if (el.giteeCloudModal) el.giteeCloudModal.hidden = true;
}

if (el.btnProjGiteeCloud) el.btnProjGiteeCloud.addEventListener('click', openGiteeCloudModal);
if (el.btnGcloudClose) el.btnGcloudClose.addEventListener('click', closeGiteeCloudModal);
if (el.btnGcloudRefresh) el.btnGcloudRefresh.addEventListener('click', loadGiteeCloudRepos);
if (el.gcloudFilter) el.gcloudFilter.addEventListener('input', renderGiteeCloudList);
if (el.giteeCloudModal) {
  el.giteeCloudModal.addEventListener('click', (event) => {
    if (event.target === el.giteeCloudModal) closeGiteeCloudModal();
  });
}

async function executeCloneRepo(remoteUrl, folderName, triggerBtn = null) {
  if (!needBridge('克隆项目') || !bridge.gitSyncClone) return;
  const origText = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '拉取中…';
  }
  try {
    const res = await bridge.gitSyncClone({ remoteUrl, folderName });
    if (res && res.ok) {
      applyKanbanFromSyncRes(res);
      toast(res.message || '已成功拉取到本机');
      if (el.giteeCloudModal && !el.giteeCloudModal.hidden) {
        await loadGiteeCloudRepos();
      }
      if (res.dirPath && bridge.gitSyncPack) {
        await bridge.gitSyncPack({ dirPath: res.dirPath, target: 'local', copyToClipboard: true });
      }
    } else {
      toast((res && res.error) || '克隆失败');
      if (res && res.authRequired) {
        closeGiteeCloudModal();
        openGiteeConfigModal();
      }
    }
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = origText;
    }
  }
}

if (el.giteeCloudList) {
  el.giteeCloudList.addEventListener('click', (event) => {
    const btn = event.target.closest('[data-cloud-clone-url]');
    if (!btn) return;
    executeCloneRepo(btn.dataset.cloudCloneUrl, btn.dataset.cloudCloneName || '', btn);
  });
}

if (el.btnGcloudManualClone) {
  el.btnGcloudManualClone.addEventListener('click', () => {
    const url = el.gcloudManualUrl ? el.gcloudManualUrl.value.trim() : '';
    const folder = el.gcloudManualFolder ? el.gcloudManualFolder.value.trim() : '';
    if (!url) {
      toast('请先粘贴 Gitee 仓库克隆地址');
      return;
    }
    executeCloneRepo(url, folder, el.btnGcloudManualClone);
  });
}

async function quickCloneCardProject(project, btn) {
  const remoteUrl = (project.gitSync && project.gitSync.remoteUrl) || project.gitRemoteUrl || '';
  if (!remoteUrl) {
    toast('该项目没有记录云端仓库地址');
    return;
  }
  await executeCloneRepo(remoteUrl, project.name || '', btn);
}

async function quickPackProject(project, target = 'local') {
  if (!needBridge('复制交接词') || !bridge.gitSyncPack) return;
  const res = await bridge.gitSyncPack({
    projectId: project.id,
    dirPath: project.dirPath,
    target,
    copyToClipboard: true,
  });
  if (res && res.ok) {
    toast(res.message || '已复制 AI 交接词到剪贴板');
    scanLocalProjects({ showToast: false });
  } else {
    toast((res && res.error) || '生成交接词失败');
  }
}

async function quickPullProject(project, btn = null) {
  if (!needBridge('从 Gitee 拉取') || !bridge.gitSyncPull) return;
  const orig = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '拉取中…';
  }
  try {
    const res = await bridge.gitSyncPull({
      projectId: project.id,
      dirPath: project.dirPath,
      target: 'local',
      copyPrompt: true,
    });
    if (res && res.ok) {
      applyKanbanFromSyncRes(res);
      toast(res.message || '已拉取最新代码并复制交接词');
    } else {
      toast((res && res.error) || '拉取失败');
      if (res && res.authRequired) openGiteeConfigModal();
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
}

async function quickPushProject(project, btn = null) {
  if (!needBridge('上传 Gitee') || !bridge.gitSyncPush) return;
  const gs = project.gitSync || null;
  if (!gs || !gs.hasRemote) {
    openProjSyncModal(project, { focusRemoteSetup: true });
    return;
  }
  const orig = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '上传中…';
  }
  try {
    const res = await bridge.gitSyncPush({
      projectId: project.id,
      dirPath: project.dirPath,
    });
    if (res && res.ok) {
      applyKanbanFromSyncRes(res);
      toast(res.message || '已安全上传到 Gitee 私有云');
    } else if (res && res.authRequired) {
      toast(res.error || '请先配置 Gitee 私人令牌');
      openGiteeConfigModal();
    } else if (res && (res.blocked || res.needRemoteSetup)) {
      openProjSyncModal(project, { lastPushError: res });
    } else {
      toast((res && res.error) || '上传 Gitee 失败');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
}

function renderSyncBlockAlert(res) {
  if (!el.psyncBlockAlert) return;
  if (!res || !res.blocked || !res.security || !Array.isArray(res.security.errors)) {
    el.psyncBlockAlert.hidden = true;
    el.psyncBlockList.innerHTML = '';
    el.psyncIsolateWrap.hidden = true;
    return;
  }
  el.psyncBlockAlert.hidden = false;
  el.psyncBlockTitle.textContent = `安全门禁拦截了 ${res.security.errors.length} 项风险文件（未上传 Git）：`;
  el.psyncBlockList.innerHTML = res.security.errors
    .slice(0, 12)
    .map((e) => `<li><b>${escapeHtml(e.file)}</b>：${escapeHtml(e.detail)}</li>`)
    .join('');
  el.psyncIsolateWrap.hidden = !res.canAutoIsolate;
}

async function refreshProjSyncModalInspect(project, opts = {}) {
  if (!bridge || !bridge.gitSyncInspect || !project) return;
  const info = await bridge.gitSyncInspect({
    projectId: project.id,
    dirPath: project.dirPath,
    name: project.name,
  });
  if (!info || !info.ok) {
    setStatusBanner(el.psyncStatusBar, (info && info.error) || '无法读取项目目录状态', 'err');
    return;
  }

  if (el.psyncSlug && (!el.psyncSlug.value || opts.resetFields)) {
    el.psyncSlug.value = info.suggestedSlug || '';
  }
  if (el.psyncRemoteInput && opts.resetFields) {
    el.psyncRemoteInput.value = info.remoteUrl || '';
  }

  if (info.hasRemote) {
    el.psyncRemotePill.textContent = `已绑定 · ${info.branch || 'master'}`;
    el.psyncRemotePill.className = 'proj-git-badge is-synced';
    el.psyncRemotePill.title = info.remoteUrl || '';
    el.psyncRemoteSetup.hidden = !opts.showEditRemote;
    el.psyncBoundActions.hidden = false;
  } else {
    el.psyncRemotePill.textContent = '尚未绑定 Gitee 仓库';
    el.psyncRemotePill.className = 'proj-git-badge';
    el.psyncRemoteSetup.hidden = false;
    el.psyncBoundActions.hidden = true;
  }

  const parts = [
    info.hasGit ? `本地 Git 分支：${info.branch || 'master'}` : '尚未初始化 Git（上传时自动初始化）',
    `待提交改动：${info.dirtyCount || 0} 项`,
    info.aheadCount ? `领先云端：${info.aheadCount} 次提交` : '',
    info.lastCommit ? `最近提交：${info.lastCommit}` : '',
    info.remoteUrl ? `远端：${info.remoteUrl}` : '点击下方「自动建私有库并上传」可一键绑定 Gitee 私有云',
  ].filter(Boolean);
  setStatusBanner(el.psyncStatusBar, parts.join(' ｜ '), info.hasRemote ? 'ok' : '');
}

async function openProjSyncModal(project, opts = {}) {
  if (!needBridge('项目同步与备份') || !project || !el.projSyncModal) return;
  activeSyncProjectId = project.id;
  lastPendingPushOpts = {};
  el.projSyncModal.hidden = false;
  el.psyncTitle.textContent = `${project.code} · ${project.name} —— 跨电脑同步与多 Agent 交接`;
  el.psyncPath.textContent = project.dirPath || '未关联本地目录';
  if (el.psyncSummary) el.psyncSummary.value = '';
  renderSyncBlockAlert(opts.lastPushError || null);

  await refreshProjSyncModalInspect(project, { resetFields: true });
  if (opts.focusRemoteSetup && el.psyncSlug) {
    el.psyncSlug.focus();
  }
  if (opts.lastPushError && opts.lastPushError.error) {
    setStatusBanner(el.psyncStatusBar, opts.lastPushError.error, 'err');
  }
}

function closeProjSyncModal() {
  if (el.projSyncModal) el.projSyncModal.hidden = true;
  activeSyncProjectId = null;
}

function activeSyncProject() {
  return activeSyncProjectId ? projectById(activeSyncProjectId) : null;
}

if (el.btnPsyncClose) el.btnPsyncClose.addEventListener('click', closeProjSyncModal);
if (el.projSyncModal) {
  el.projSyncModal.addEventListener('click', (event) => {
    if (event.target === el.projSyncModal) closeProjSyncModal();
  });
}

if (el.btnPsyncEditRemote) {
  el.btnPsyncEditRemote.addEventListener('click', () => {
    if (el.psyncRemoteSetup) {
      el.psyncRemoteSetup.hidden = !el.psyncRemoteSetup.hidden;
    }
  });
}

async function runModalPush(extraOpts = {}, triggerBtn = null) {
  const proj = activeSyncProject();
  if (!proj || !bridge || !bridge.gitSyncPush) return;
  const orig = triggerBtn ? triggerBtn.textContent : '';
  if (triggerBtn) {
    triggerBtn.disabled = true;
    triggerBtn.textContent = '执行中…';
  }
  const reqPayload = {
    projectId: proj.id,
    dirPath: proj.dirPath,
    summary: el.psyncSummary ? el.psyncSummary.value.trim() : '',
    ...extraOpts,
  };
  if (!extraOpts.isolateBlockedFiles) {
    lastPendingPushOpts = {
      autoCreateRepo: Boolean(extraOpts.autoCreateRepo),
      repoSlug: extraOpts.repoSlug || '',
      remoteUrl: extraOpts.remoteUrl || '',
      importText: extraOpts.importText || '',
      sourceAgent: extraOpts.sourceAgent || '',
    };
  }
  try {
    setStatusBanner(el.psyncStatusBar, '正在执行安全门禁检查并同步至 Gitee 私有云…');
    const res = await bridge.gitSyncPush(reqPayload);
    if (res && res.ok) {
      renderSyncBlockAlert(null);
      if (el.psyncSummary) el.psyncSummary.value = '';
      if (extraOpts.importText && el.psyncImportText) el.psyncImportText.value = '';
      applyKanbanFromSyncRes(res);
      const updatedProj = projectById(proj.id) || proj;
      await refreshProjSyncModalInspect(updatedProj, { resetFields: true });
      setStatusBanner(el.psyncStatusBar, res.message || '已同步到 Gitee 私有云', 'ok');
      toast(res.message || '已同步到 Gitee 私有云');
    } else {
      renderSyncBlockAlert(res);
      setStatusBanner(el.psyncStatusBar, (res && res.error) || '上传失败', 'err');
      toast((res && res.error) || '上传失败');
      if (res && res.authRequired) {
        openGiteeConfigModal();
      }
    }
  } finally {
    if (triggerBtn) {
      triggerBtn.disabled = false;
      triggerBtn.textContent = orig;
    }
  }
}

if (el.btnPsyncAutocreate) {
  el.btnPsyncAutocreate.addEventListener('click', () => {
    runModalPush(
      { autoCreateRepo: true, repoSlug: el.psyncSlug ? el.psyncSlug.value.trim() : '' },
      el.btnPsyncAutocreate
    );
  });
}
if (el.btnPsyncBindPush) {
  el.btnPsyncBindPush.addEventListener('click', () => {
    const url = el.psyncRemoteInput ? el.psyncRemoteInput.value.trim() : '';
    if (!url) {
      toast('请先填写 Gitee 私有仓库地址');
      return;
    }
    runModalPush({ remoteUrl: url }, el.btnPsyncBindPush);
  });
}
if (el.btnPsyncPush) {
  el.btnPsyncPush.addEventListener('click', () => runModalPush({}, el.btnPsyncPush));
}
if (el.btnPsyncIsolatePush) {
  el.btnPsyncIsolatePush.addEventListener('click', () => {
    runModalPush({ ...lastPendingPushOpts, isolateBlockedFiles: true }, el.btnPsyncIsolatePush);
  });
}
if (el.btnPsyncPull) {
  el.btnPsyncPull.addEventListener('click', async () => {
    const proj = activeSyncProject();
    if (!proj) return;
    await quickPullProject(proj, el.btnPsyncPull);
    const updated = projectById(proj.id) || proj;
    await refreshProjSyncModalInspect(updated);
  });
}
if (el.btnPsyncPackLocal) {
  el.btnPsyncPackLocal.addEventListener('click', () => {
    const proj = activeSyncProject();
    if (proj) quickPackProject(proj, 'local');
  });
}
if (el.btnPsyncPackWeb) {
  el.btnPsyncPackWeb.addEventListener('click', () => {
    const proj = activeSyncProject();
    if (proj) quickPackProject(proj, 'web');
  });
}
if (el.btnPsyncImportClip) {
  el.btnPsyncImportClip.addEventListener('click', async () => {
    const proj = activeSyncProject();
    if (!proj || !bridge || !bridge.gitSyncImportHandoff) return;
    const res = await bridge.gitSyncImportHandoff({
      projectId: proj.id,
      dirPath: proj.dirPath,
      fromClipboard: true,
      sourceAgent: el.psyncImportAgent ? el.psyncImportAgent.value : '豆包工作',
    });
    if (res && res.ok) {
      applyKanbanFromSyncRes(res);
      setStatusBanner(el.psyncStatusBar, res.message, 'ok');
      toast(res.message);
    } else {
      toast((res && res.error) || '剪贴板为空或导入失败');
    }
  });
}
if (el.btnPsyncImportBtn) {
  el.btnPsyncImportBtn.addEventListener('click', async () => {
    const proj = activeSyncProject();
    if (!proj || !bridge || !bridge.gitSyncImportHandoff) return;
    const text = el.psyncImportText ? el.psyncImportText.value.trim() : '';
    if (!text) {
      toast('请先粘贴网页 AI 输出的交接内容');
      return;
    }
    const res = await bridge.gitSyncImportHandoff({
      projectId: proj.id,
      dirPath: proj.dirPath,
      text,
      sourceAgent: el.psyncImportAgent ? el.psyncImportAgent.value : '豆包工作',
    });
    if (res && res.ok) {
      el.psyncImportText.value = '';
      applyKanbanFromSyncRes(res);
      await refreshProjSyncModalInspect(projectById(proj.id) || proj);
      setStatusBanner(el.psyncStatusBar, res.message, 'ok');
      toast(res.message);
    } else {
      toast((res && res.error) || '导入失败');
    }
  });
}
if (el.btnPsyncImportAndPush) {
  el.btnPsyncImportAndPush.addEventListener('click', () => {
    const text = el.psyncImportText ? el.psyncImportText.value.trim() : '';
    if (!text) {
      toast('请先粘贴网页 AI 输出的交接内容');
      return;
    }
    runModalPush(
      {
        importText: text,
        sourceAgent: el.psyncImportAgent ? el.psyncImportAgent.value : '豆包工作',
      },
      el.btnPsyncImportAndPush
    );
  });
}

async function runModalBackup(mode, btn) {
  const proj = activeSyncProject();
  if (!proj || !bridge || !bridge.gitSyncBackup) return;
  const orig = btn ? btn.textContent : '';
  if (btn) {
    btn.disabled = true;
    btn.textContent = '打包中…';
  }
  try {
    const res = await bridge.gitSyncBackup({ projectId: proj.id, dirPath: proj.dirPath, mode });
    if (res && res.ok) {
      setStatusBanner(el.psyncStatusBar, res.message, 'ok');
      toast(res.message);
    } else {
      toast((res && res.error) || '备份失败');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = orig;
    }
  }
}

if (el.btnPsyncBakStd) {
  el.btnPsyncBakStd.addEventListener('click', () => runModalBackup('standard', el.btnPsyncBakStd));
}
if (el.btnPsyncBakFull) {
  el.btnPsyncBakFull.addEventListener('click', () => runModalBackup('full', el.btnPsyncBakFull));
}
if (el.btnPsyncOpenLp) {
  el.btnPsyncOpenLp.addEventListener('click', async () => {
    const proj = activeSyncProject();
    if (!proj || !bridge || !bridge.gitSyncOpenPrivate) return;
    const res = await bridge.gitSyncOpenPrivate({ projectId: proj.id, dirPath: proj.dirPath, backups: false });
    if (res && !res.ok) toast(res.error || '打开目录失败');
  });
}
if (el.btnPsyncOpenBak) {
  el.btnPsyncOpenBak.addEventListener('click', async () => {
    const proj = activeSyncProject();
    if (!proj || !bridge || !bridge.gitSyncOpenPrivate) return;
    const res = await bridge.gitSyncOpenPrivate({ projectId: proj.id, dirPath: proj.dirPath, backups: true });
    if (res && !res.ok) toast(res.error || '打开备份目录失败');
  });
}

/* 项目详情页顶部快捷按钮 */
if (el.btnKpPack) {
  el.btnKpPack.addEventListener('click', () => {
    const proj = kanbanDetailProject();
    if (proj) quickPackProject(proj, 'local');
  });
}
if (el.btnKpPull) {
  el.btnKpPull.addEventListener('click', () => {
    const proj = kanbanDetailProject();
    if (proj) quickPullProject(proj, el.btnKpPull);
  });
}
if (el.btnKpPush) {
  el.btnKpPush.addEventListener('click', () => {
    const proj = kanbanDetailProject();
    if (proj) quickPushProject(proj, el.btnKpPush);
  });
}
if (el.btnKpSyncModal) {
  el.btnKpSyncModal.addEventListener('click', () => {
    const proj = kanbanDetailProject();
    if (proj) openProjSyncModal(proj);
  });
}

document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape') {
    if (el.imgLightbox && !el.imgLightbox.hidden) {
      closeLightbox();
      return;
    }
    if (el.projReportModal && !el.projReportModal.hidden) {
      el.projReportModal.hidden = true;
      return;
    }
    if (el.projRulesModal && !el.projRulesModal.hidden) {
      el.projRulesModal.hidden = true;
      return;
    }
    if (el.projSyncModal && !el.projSyncModal.hidden) {
      closeProjSyncModal();
      return;
    }
    if (el.giteeCloudModal && !el.giteeCloudModal.hidden) {
      closeGiteeCloudModal();
      return;
    }
    if (el.giteeCfgModal && !el.giteeCfgModal.hidden) {
      closeGiteeConfigModal();
      return;
    }
    if (el.vaultEntryModal && !el.vaultEntryModal.hidden) {
      closeVaultEntryModal();
      return;
    }
    if (el.vaultPasswdModal && !el.vaultPasswdModal.hidden) {
      closeVaultPasswdModal();
      return;
    }
    if (el.vaultFaceModal && !el.vaultFaceModal.hidden) {
      closeVaultFaceModal();
      return;
    }
    if (el.ktEditModal && !el.ktEditModal.hidden) {
      closeTaskEditModal();
      return;
    }
    if (bridge && bridge.close) bridge.close();
  }
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') runProjectAction('open-chat');
});

/* ============================================================
 * 内置应用 —— 质量工程工作站 / 语境流利学
 *
 * 页面由主进程的 saint-app:// 协议提供，跑在 iframe 里：与 file:// 的工作台不同源，
 * 拿不到 saintWorkbench 桥，也读不到工作台自己的 localStorage。
 * 同一个应用同一时刻只活一份（工作台里或独立窗口里），两份页面会互相覆盖进度。
 * ============================================================ */

const APPS_MEMO_KEY = 'saint.workbench.apps.v1';
const APP_FRAME_SANDBOX = 'allow-scripts allow-same-origin allow-forms allow-modals allow-popups allow-downloads';
const APP_FRAME_ALLOW = 'microphone; autoplay; clipboard-read; clipboard-write; fullscreen';

const APP_NOTICES = {
  popped: {
    title: '正在独立窗口里用',
    text: '同一个应用只开一份，免得两边的进度互相覆盖。',
    actions: [
      { act: 'focus', label: '切到窗口', kind: 'primary' },
      { act: 'dock', label: '收回到工作台', kind: 'ghost' },
    ],
  },
  missing: {
    title: '这个应用还没同步进工作台',
    text: '在工作台项目目录运行 <code>npm run sync:apps</code>，再点右上角「刷新」。',
  },
  restart: {
    title: '工作台刚升级，需要重开一次',
    text: '从托盘图标选「退出」，再重新打开工作台。',
  },
  preview: {
    title: '浏览器预览里用不了',
    text: '内置应用要在桌面版工作台里打开。',
  },
};

/** 主进程给的清单：listApps() 的结果，外加 windowOpen / lastUrl */
let embeddedApps = [];
let embeddedAppsLoading = null;
/** 清单没拿到：多半是主进程还是升级前的旧版（没接内置应用的 IPC），该提示重开而不是「还没同步」 */
let embeddedAppsFailed = false;
/** appId → iframe：第一次进页面才建，切走不销毁，回来接着用 */
const appFrames = new Map();
/** 正在独立窗口里开着的 appId */
const appPopped = new Set();
/** appId → { url, label, at }：上次停在哪一页，下次打开接着看 */
let appsMemo = loadAppsMemo();

function loadAppsMemo() {
  try {
    const parsed = JSON.parse(localStorage.getItem(APPS_MEMO_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_) {
    return {};
  }
}

function saveAppsMemo() {
  try {
    localStorage.setItem(APPS_MEMO_KEY, JSON.stringify(appsMemo));
  } catch (_) {}
}

function appById(appId) {
  return embeddedApps.find((app) => app.id === appId) || null;
}

function currentScene() {
  const active = document.querySelector('.view.is-active');
  return active ? active.dataset.scene : '';
}

function sceneOfApp(appId) {
  return Object.keys(APP_SCENES).find((scene) => APP_SCENES[scene] === appId) || '';
}

function isAppVisible(appId) {
  return Boolean(appId) && currentScene() === sceneOfApp(appId);
}

function appSection(appId) {
  return document.querySelector(`.view--app[data-app="${appId}"]`);
}

function appHost(appId) {
  const section = appSection(appId);
  return section ? section.querySelector('[data-app-host]') : null;
}

/** 只认这个应用自己的页面地址；主进程报上来的地址已经去掉了查询串和锚点 */
function isOwnAppUrl(appId, url) {
  return typeof url === 'string' && url.startsWith(`saint-app://${appId}/`) && !/[?#]/.test(url);
}

function appPageUrl(app, file) {
  return app.baseUrl + String(file).split('/').map(encodeURIComponent).join('/');
}

/** 入口页或清单里的模块页；同步后被删掉的页面不再拿来恢复，免得一打开就是 Not Found */
function isKnownAppPage(app, url) {
  if (url === app.entryUrl) return true;
  return (app.modules || []).some((item) => appPageUrl(app, item.file) === url);
}

function appResumeUrl(app) {
  const memo = appsMemo[app.id];
  const candidates = [app.lastUrl, memo && memo.url];
  return candidates.find((url) => isOwnAppUrl(app.id, url) && isKnownAppPage(app, url)) || app.entryUrl;
}

function rememberAppUrl(appId, url, label) {
  appsMemo[appId] = { url, label: String(label || ''), at: new Date().toISOString() };
  saveAppsMemo();
}

function ensureEmbeddedApps(force = false) {
  if (!bridge || !bridge.appsList) return Promise.resolve(embeddedApps);
  if (embeddedAppsLoading) return embeddedAppsLoading;
  if (embeddedApps.length && !force) return Promise.resolve(embeddedApps);
  embeddedAppsLoading = bridge
    .appsList()
    .then((res) => {
      embeddedAppsFailed = !(res && res.ok && Array.isArray(res.apps));
      if (!embeddedAppsFailed) {
        embeddedApps = res.apps;
        embeddedApps.forEach((app) => {
          if (Boolean(app.windowOpen) !== appPopped.has(app.id)) setAppPopped(app.id, Boolean(app.windowOpen));
        });
      }
      return embeddedApps;
    })
    .catch(() => {
      embeddedAppsFailed = true;
      return embeddedApps;
    })
    .finally(() => {
      embeddedAppsLoading = null;
    });
  return embeddedAppsLoading;
}

function appMetaLine(app) {
  if (!app.installed) return '还没同步进工作台';
  const parts = [];
  if (app.version) parts.push(`v${app.version}`);
  const moduleCount = (app.modules || []).filter((item) => item.file !== app.entry).length;
  if (moduleCount) parts.push(`${moduleCount} 个模块`);
  if (app.syncedAt) parts.push(`${app.syncedAt} 同步`);
  if (appPopped.has(app.id)) parts.push('在独立窗口里开着');
  return parts.join(' · ');
}

function renderAppTiles() {
  $$('[data-app-tile-sub]').forEach((node) => {
    const appId = node.dataset.appTileSub;
    if (!node.dataset.defaultText) node.dataset.defaultText = node.textContent;
    const app = appById(appId);
    const memo = appsMemo[appId];
    let text = node.dataset.defaultText;
    if (app && !app.installed) text = '还没同步进工作台';
    else if (appPopped.has(appId)) text = '正在独立窗口里用';
    else if (memo && memo.label) text = `上次停在：${memo.label}`;
    node.textContent = text;
  });
}

function renderAppChrome(appId) {
  const section = appSection(appId);
  if (!section) return;
  const app = appById(appId);
  const popped = appPopped.has(appId);
  const ready = Boolean(app && app.installed);

  const meta = section.querySelector('[data-app-meta]');
  if (meta) meta.textContent = app ? appMetaLine(app) : bridge && bridge.appsList && !embeddedAppsFailed ? '正在读取…' : '—';

  section.querySelectorAll('.app-tools [data-app-act]').forEach((btn) => {
    const act = btn.dataset.appAct;
    if (act === 'home') btn.disabled = popped || !ready;
    if (act === 'reload') btn.disabled = popped;
    if (act === 'popout') {
      btn.disabled = !ready;
      btn.textContent = popped ? '切到窗口' : '独立窗口';
    }
    if (act === 'source') btn.disabled = !app;
  });

  if (appId === 'quality') renderQualityJump(app, popped);
  if (appId === 'english') renderEnglishFacts(app);
}

function renderQualityJump(app, popped) {
  const select = $('#app-quality-jump');
  if (!select) return;
  const modules = app && app.installed ? app.modules || [] : [];
  if (!modules.length) {
    select.hidden = true;
    return;
  }
  const signature = `${app.version}|${app.syncedAt}|${modules.length}`;
  if (select.dataset.signature !== signature) {
    const groups = new Map();
    modules.forEach((item) => {
      if (!groups.has(item.group)) groups.set(item.group, []);
      groups.get(item.group).push(item);
    });
    select.innerHTML =
      '<option value="">跳到模块…</option>' +
      [...groups]
        .map(([group, items]) => {
          const options = items
            .map((item) => `<option value="${escapeHtml(appPageUrl(app, item.file))}" title="${escapeHtml(item.sub)}">${escapeHtml(item.title)}</option>`)
            .join('');
          return `<optgroup label="${escapeHtml(group)}">${options}</optgroup>`;
        })
        .join('');
    select.dataset.signature = signature;
  }
  select.hidden = false;
  select.disabled = Boolean(popped);
  syncQualityJump(appResumeUrl(app));
}

function syncQualityJump(url) {
  const select = $('#app-quality-jump');
  if (!select || select.hidden) return;
  const hit = Array.from(select.options).some((opt) => opt.value && opt.value === url);
  select.value = hit ? url : '';
}

function renderEnglishFacts(app) {
  const list = $('#app-english-facts');
  if (!list) return;
  const stats = (app && app.stats) || {};
  const facts = [
    [stats.ieltsUnits, '雅思情景单元'],
    [stats.ieltsAudio, '真人音频（句）'],
    [stats.ieltsCoreWords, '雅思核心词'],
    [stats.ieltsTopicWords, '雅思话题词'],
    [stats.kaoyanLists, '考研词表'],
    [stats.kaoyanWords, '考研词汇'],
  ].filter(([count]) => Number(count) > 0);
  list.innerHTML = facts.length
    ? facts
        .map(([count, label]) => `<li><b>${Number(count).toLocaleString('zh-CN')}</b><span>${escapeHtml(label)}</span></li>`)
        .join('')
    : '<li class="app-facts-empty">同步进工作台后，这里显示题库规模。</li>';
}

function renderAppNotice(appId, kind) {
  const host = appHost(appId);
  const notice = APP_NOTICES[kind];
  if (!host || !notice) return;
  const actions = (notice.actions || [])
    .map((item) => {
      const cls = item.kind === 'primary' ? 'primary-btn' : 'ghost-btn';
      return `<button class="${cls}" type="button" data-app-act="${item.act}">${item.label}</button>`;
    })
    .join('');
  host.innerHTML = `
    <div class="app-notice">
      <div class="app-notice-card">
        <h3>${notice.title}</h3>
        <p>${notice.text}</p>
        ${actions ? `<div class="app-notice-actions">${actions}</div>` : ''}
      </div>
    </div>`;
}

function mountAppFrame(app, url) {
  const host = appHost(app.id);
  if (!host) return null;
  const existing = appFrames.get(app.id);
  if (existing && existing.isConnected) return existing;
  const frame = document.createElement('iframe');
  frame.className = 'app-frame';
  frame.title = app.fullName || app.name;
  // sandbox 不给 allow-top-navigation：应用页面导不走工作台本身
  frame.setAttribute('sandbox', APP_FRAME_SANDBOX);
  frame.setAttribute('allow', APP_FRAME_ALLOW);
  frame.setAttribute('allowfullscreen', '');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  frame.src = url;
  host.replaceChildren(frame);
  appFrames.set(app.id, frame);
  return frame;
}

function unmountAppFrame(appId) {
  const frame = appFrames.get(appId);
  appFrames.delete(appId);
  if (frame) frame.remove();
}

function updateAppCrumb(appId) {
  if (!isAppVisible(appId)) return;
  const scene = sceneOfApp(appId);
  const memo = appsMemo[appId];
  el.crumb.textContent = memo && memo.label ? `${SCENES[scene]} / ${memo.label}` : SCENES[scene];
}

function showEmbeddedApp(appId) {
  renderAppChrome(appId);
  updateAppCrumb(appId);
  if (!bridge) {
    renderAppNotice(appId, 'preview');
    return;
  }
  if (!bridge.appsList) {
    renderAppNotice(appId, 'restart');
    return;
  }
  ensureEmbeddedApps().then(() => {
    renderAppChrome(appId);
    renderAppTiles();
    if (!isAppVisible(appId)) return;
    const app = appById(appId);
    if (!app || !app.installed) {
      unmountAppFrame(appId);
      renderAppNotice(appId, !app && embeddedAppsFailed ? 'restart' : 'missing');
      return;
    }
    if (appPopped.has(appId)) {
      renderAppNotice(appId, 'popped');
      return;
    }
    mountAppFrame(app, appResumeUrl(app));
  });
}

/** 独立窗口开着时，工作台这边只留说明和「切到窗口 / 收回」 */
function setAppPopped(appId, popped) {
  const was = appPopped.has(appId);
  if (popped) appPopped.add(appId);
  else appPopped.delete(appId);

  const dot = document.querySelector(`[data-app-dot="${appId}"]`);
  if (dot) {
    dot.classList.toggle('is-on', popped);
    dot.title = popped ? '在独立窗口里开着' : '';
  }
  renderAppChrome(appId);
  renderAppTiles();

  if (popped) {
    unmountAppFrame(appId);
    renderAppNotice(appId, 'popped');
  } else if (was && isAppVisible(appId)) {
    showEmbeddedApp(appId);
  }
}

function navigateApp(appId, url) {
  const app = appById(appId);
  if (!app || !app.installed || appPopped.has(appId) || !isOwnAppUrl(appId, url)) return;
  const frame = appFrames.get(appId);
  if (frame && frame.isConnected) {
    frame.src = url;
    return;
  }
  app.lastUrl = url;
  showEmbeddedApp(appId);
}

function reloadApp(appId) {
  if (appPopped.has(appId)) return;
  // 顺手重读清单：刚跑完 npm run sync:apps 时，版本号与模块列表跟着更新
  ensureEmbeddedApps(true).then(() => {
    const app = appById(appId);
    const frame = appFrames.get(appId);
    if (app && app.installed && frame && frame.isConnected) {
      // 跨源拿不到 contentWindow.location，重设 src 就是重载当前页
      frame.src = appResumeUrl(app);
    } else {
      showEmbeddedApp(appId);
    }
  });
}

async function popOutApp(appId) {
  if (!needBridge('独立窗口') || !bridge.appsOpenWindow) return;
  const app = appById(appId);
  if (!app || !app.installed) return;
  const url = appResumeUrl(app);
  // 先撤掉工作台里这一份，独立窗口再加载：同一时刻只让一份页面读写进度
  unmountAppFrame(appId);
  renderAppNotice(appId, 'popped');
  try {
    const res = await bridge.appsOpenWindow({ appId, url });
    if (res && res.ok) {
      setAppPopped(appId, true);
      return;
    }
    toast((res && res.error) || '独立窗口没开成');
  } catch (_) {
    toast('独立窗口没开成');
  }
  if (isAppVisible(appId)) showEmbeddedApp(appId);
}

async function focusAppWindow(appId) {
  if (!bridge || !bridge.appsOpenWindow) return;
  try {
    const res = await bridge.appsOpenWindow({ appId });
    if (!res || !res.ok) toast((res && res.error) || '找不到独立窗口');
  } catch (_) {
    toast('找不到独立窗口');
  }
}

async function dockApp(appId) {
  if (!bridge || !bridge.appsCloseWindow) return;
  try {
    const res = await bridge.appsCloseWindow({ appId });
    // 窗口早就不在了就不会再有关窗通知，这里直接放回工作台；否则等通知到了再挂，免得两份同时活着
    if (res && res.ok && !res.wasOpen) setAppPopped(appId, false);
  } catch (_) {
    toast('收回失败');
  }
}

async function openAppSource(appId) {
  if (!needBridge('打开源文件夹') || !bridge.appsOpenSource) return;
  try {
    const res = await bridge.appsOpenSource({ appId });
    if (!res || !res.ok) toast((res && res.error) || '打不开源文件夹');
  } catch (_) {
    toast('打不开源文件夹');
  }
}

function onAppAction(appId, act) {
  const app = appById(appId);
  if (act === 'home') {
    if (app) navigateApp(appId, app.entryUrl);
  } else if (act === 'reload') {
    reloadApp(appId);
  } else if (act === 'popout' || act === 'focus') {
    if (appPopped.has(appId)) focusAppWindow(appId);
    else popOutApp(appId);
  } else if (act === 'dock') {
    dockApp(appId);
  } else if (act === 'source') {
    openAppSource(appId);
  }
}

/** 工作台里或独立窗口里，应用每换一页主进程报一次 */
function onAppNavigated(payload) {
  const appId = String((payload && payload.appId) || '');
  if (!sceneOfApp(appId) || !isOwnAppUrl(appId, payload.url)) return;
  rememberAppUrl(appId, payload.url, payload.label);
  const app = appById(appId);
  if (app) app.lastUrl = payload.url;
  if (appId === 'quality') syncQualityJump(payload.url);
  updateAppCrumb(appId);
  renderAppTiles();
}

function initEmbeddedApps() {
  $$('.view--app').forEach((section) => {
    const appId = section.dataset.app;
    section.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-app-act]');
      if (!btn || btn.disabled) return;
      onAppAction(appId, btn.dataset.appAct);
    });
  });
  $$('[data-open-app]').forEach((tile) => {
    tile.addEventListener('click', () => switchView(tile.dataset.openApp));
  });
  const jump = $('#app-quality-jump');
  if (jump) {
    jump.addEventListener('change', () => {
      if (jump.value) navigateApp('quality', jump.value);
    });
  }

  if (bridge && bridge.onAppsNav) bridge.onAppsNav(onAppNavigated);
  if (bridge && bridge.onAppsWindow) {
    bridge.onAppsWindow((payload) => {
      const appId = String((payload && payload.appId) || '');
      if (!sceneOfApp(appId)) return;
      const app = appById(appId);
      if (app && isOwnAppUrl(appId, payload.url)) app.lastUrl = payload.url;
      setAppPopped(appId, Boolean(payload.open));
    });
  }

  renderAppTiles();
  ensureEmbeddedApps().then(() => {
    renderAppTiles();
    Object.values(APP_SCENES).forEach((appId) => renderAppChrome(appId));
  });
}

/* ---------------- 启动 ---------------- */

function boot() {
  el.note.value = state.note;

  applyTheme(state.theme);
  renderFeatured();
  renderProjects();
  renderAll();
  renderClock();
  setInterval(renderClock, 1000);

  // 看板：启动先拉一次，之后订阅主进程 kanban.json 外部改动推送
  loadKanban(false);
  if (bridge && bridge.onKanbanUpdate) {
    bridge.onKanbanUpdate((snap) => {
      if (!snap || !snap.ok || !Array.isArray(snap.projects)) return;
      kanbanData = {
        version: snap.version || 3,
        updatedAt: snap.updatedAt || '',
        projects: snap.projects,
        tasks: Array.isArray(snap.tasks) ? snap.tasks : [],
        archived: Array.isArray(snap.archived) ? snap.archived : [],
      };
      renderKanban();
    });
  }

  // 提醒：启动先拉一次更新角标，之后订阅主进程实时推送（保留轮询兜底）
  loadReminders();
  if (remTimer) clearInterval(remTimer);
  remTimer = setInterval(loadReminders, 60000);

  if (bridge && bridge.onReminderUpdate) {
    bridge.onReminderUpdate((data) => {
      if (!data) return;
      remData = data;
      const active = document.querySelector('.view.is-active');
      if (active && active.dataset.scene === 'reminder') renderReminder(data);
      else updateReminderBadge(data.counts);
    });
  }

  if (bridge && bridge.onPanelState) {
    bridge.onPanelState((payload) => {
      updatePanelStatus(Boolean(payload && payload.open));
    });
  }

  loadPrefs();

  // 初始化工作台待办/便签/快捷方式镜像文件，并接入云同步状态订阅
  if (bridge && bridge.stateLoad) {
    bridge
      .stateLoad()
      .then((res) => {
        if (!res || !res.ok || !res.state) return;
        const remoteTs = Date.parse(res.state.updatedAt || '') || 0;
        const localTs = Date.parse(state.updatedAt || '') || 0;
        const hasLocalData =
          (Array.isArray(state.todos) && state.todos.length > 0) ||
          Boolean(state.note && state.note.trim());
        if (remoteTs > localTs) {
          applyIncomingWorkbenchState(res.state);
        } else if (!remoteTs && hasLocalData && bridge.stateSave) {
          bridge.stateSave(state).catch(() => {});
        }
      })
      .catch(() => {});
  }

  loadCloudStatus();
  refreshGiteeHeaderButton();
  if (bridge && bridge.onCloudUpdate) {
    bridge.onCloudUpdate((payload) => {
      if (!payload) return;
      if (payload.status) renderCloudStatus(payload.status);
      if (payload.reloadedKanban) loadKanban(false);
      if (payload.reloadedState && bridge.stateLoad) {
        bridge.stateLoad().then((res) => {
          if (res && res.ok && res.state) applyIncomingWorkbenchState(res.state);
        }).catch(() => {});
      }
      if (payload.reloadedKb && kbLoaded) {
        searchKb(el.kbInput ? el.kbInput.value.trim() : '');
      }
      if (payload.reloadedVault) loadVaultStatus();
    });
  }

  /* ---------------- 零知识加密密码本 ---------------- */
  initPasswordVaultUi();

  // 内置应用：首页入口、独立窗口状态；iframe 等第一次点进去再建
  initEmbeddedApps();

  // 主进程回填项目版本 / 面板状态（拿不到就保持默认文案）
  if (bridge && bridge.getInfo) {
    bridge
      .getInfo()
      .then((info) => {
        if (!info) return;
        const project = PROJECTS[0];
        if (info.appVersion) {
          appVersion = info.appVersion;
          project.version = `v${appVersion}`;
        }
        el.railVersion.textContent = appVersion ? `v${appVersion}` : '本地版';
        el.aboutVersion.textContent = appVersion ? `v${appVersion}` : '本地版';
        renderFeatured();
        renderProjects();

        if (info.projectRoot) {
          el.detailSub.textContent = info.projectRoot;
        }
        if (info.kbRoot) {
          el.kbRootLine.textContent = `扫 ${info.kbRoot} 里的 Markdown 与文本笔记。`;
        }

        updatePanelStatus(Boolean(info.panelVisible));
      })
      .catch(() => {
        el.railVersion.textContent = '本地版';
        el.statDot.classList.add('is-off');
        el.statStatus.textContent = '独立模式';
      });
  } else {
    el.railVersion.textContent = '本地版';
    el.aboutVersion.textContent = '本地版';
    el.statDot.classList.add('is-off');
    el.statStatus.textContent = '独立模式';
    el.kbRootLine.textContent = '这是浏览器里打开的预览，检索与导入需要在桌面版使用。';
  }
}

/* ---------------- 零知识加密密码本（渲染层仅解锁态持有内存副本） ---------------- */

const VAULT_CATS = ['工作系统', '个人账号', '邮箱', '开发工具', '服务器', '其他'];
const VAULT_TONES = {
  工作系统: 'work',
  个人账号: 'personal',
  邮箱: 'mail',
  开发工具: 'dev',
  服务器: 'server',
  其他: 'other',
};
const VAULT_STRENGTH_TEXT = ['', '弱', '一般', '较强', '很强'];
const VAULT_ICONS = {
  copy: '<svg viewBox="0 0 20 20" aria-hidden="true"><rect x="7" y="7" width="9.5" height="9.5" rx="2.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M13 7V5.3a1.8 1.8 0 0 0-1.8-1.8H5.3a1.8 1.8 0 0 0-1.8 1.8v5.9A1.8 1.8 0 0 0 5.3 13H7" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  check: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m4.6 10.4 3.5 3.5 7.3-7.8" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  eye: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M1.9 10S4.9 4.6 10 4.6s8.1 5.4 8.1 5.4-3 5.4-8.1 5.4S1.9 10 1.9 10Z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><circle cx="10" cy="10" r="2.5" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  eyeOff: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M8.3 4.8A8 8 0 0 1 10 4.6c5.1 0 8.1 5.4 8.1 5.4a13.7 13.7 0 0 1-2 2.8M12.1 15.1a7.8 7.8 0 0 1-2.1.3c-5.1 0-8.1-5.4-8.1-5.4a13.9 13.9 0 0 1 3-3.5M8.2 8.2a2.5 2.5 0 0 0 3.6 3.6M3.2 3.2l13.6 13.6" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  star: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2.8 2.2 4.6 5 .7-3.6 3.5.9 5L10 14.2l-4.5 2.4.9-5L2.8 8.1l5-.7L10 2.8Z" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/></svg>',
  link: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M11.5 3.5h5v5M16.5 3.5 9.2 10.8M14.5 11.5v3.3a1.7 1.7 0 0 1-1.7 1.7H5.2a1.7 1.7 0 0 1-1.7-1.7V7.2a1.7 1.7 0 0 1 1.7-1.7h3.3" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  key: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="8" cy="15.5" r="4.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m11 12.5 8.5-8.5M16.2 7.3l2.6 2.6M13.8 9.7l2 2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
  search: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="10.8" cy="10.8" r="6.3" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="m15.6 15.6 4.4 4.4" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>',
};

let vaultStatus = { initialized: false, unlocked: false, entryCount: 0, autoLockMinutes: 5, updatedAt: '' };
let vaultEntries = [];
let vaultFilterCat = 'ALL';
let vaultEditingId = null;
let vaultBusy = ''; // '' | 'setup' | 'unlock' | 'pull'
const vaultRevealedIds = new Set();

function vaultCatOf(item) {
  return VAULT_CATS.includes(item && item.category) ? item.category : '其他';
}

function vaultStrength(pwd) {
  const s = String(pwd || '');
  if (!s) return 0;
  if (s.length < 8) return 1;
  const kinds = [/[a-z]/, /[A-Z]/, /\d/, /[^A-Za-z0-9]/].filter((re) => re.test(s)).length;
  const score = kinds + (s.length >= 12 ? 1 : 0) + (s.length >= 16 ? 1 : 0);
  if (score >= 5) return 4;
  if (score >= 4) return 3;
  if (score >= 3) return 2;
  return 1;
}

function renderVaultStrength(box, pwd) {
  if (!box) return;
  const level = vaultStrength(pwd);
  box.dataset.level = String(level);
  const label = box.querySelector('span');
  if (label) label.textContent = VAULT_STRENGTH_TEXT[level];
}

function setVaultPeek(input, show) {
  if (!input) return;
  input.type = show ? 'text' : 'password';
  const btn = document.querySelector(`[data-vault-peek="${input.id}"]`);
  if (!btn) return;
  btn.innerHTML = show ? VAULT_ICONS.eyeOff : VAULT_ICONS.eye;
  btn.classList.toggle('is-on', show);
  btn.title = show ? '隐藏密码' : '显示密码';
}

function setVaultBtnBusy(btn, busy, busyText) {
  if (!btn) return;
  const label = btn.querySelector('span') || btn;
  if (!btn.dataset.idleText) btn.dataset.idleText = label.textContent;
  label.textContent = busy ? busyText : btn.dataset.idleText;
  btn.disabled = busy;
}

function vaultFmtTime(iso) {
  const d = new Date(iso || '');
  if (Number.isNaN(d.getTime())) return '';
  const pad = (n) => String(n).padStart(2, '0');
  const year = d.getFullYear() === new Date().getFullYear() ? '' : `${d.getFullYear()}-`;
  return `${year}${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function vaultInitial(title) {
  const ch = Array.from(String(title || '').trim())[0] || '#';
  return /[a-z]/i.test(ch) ? ch.toUpperCase() : ch;
}

// 只打开网页地址；没写协议的按 https 补全，其它协议一律不打开
function vaultNormUrl(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https?:\/\//i.test(s)) return s;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s) || /^(javascript|data|vbscript|file|blob|about|mailto|tel):/i.test(s)) return '';
  return `https://${s}`;
}

function vaultHostOf(url) {
  const full = vaultNormUrl(url);
  if (!full) return '';
  try {
    return new URL(full).host.replace(/^www\./i, '');
  } catch (_) {
    return '';
  }
}

function clearVaultMemory() {
  stopDesktopFaceFlows();
  vaultEntries = [];
  vaultRevealedIds.clear();
  vaultFilterCat = 'ALL';
  closeVaultEntryModal();
  closeVaultPasswdModal();
  closeVaultFaceModal();
  [el.vaultUnlockPwd, el.vaultSetupPwd, el.vaultSetupPwd2].forEach((input) => {
    if (!input) return;
    input.value = '';
    setVaultPeek(input, false);
  });
  renderVaultStrength(el.vaultSetupStrength, '');
  if (el.vaultSearch) el.vaultSearch.value = '';
  if (el.vaultList) el.vaultList.innerHTML = '';
}

function renderVaultView() {
  const initialized = Boolean(vaultStatus && vaultStatus.initialized);
  const unlocked = Boolean(vaultStatus && vaultStatus.unlocked);

  if (el.railVaultDot) {
    el.railVaultDot.classList.toggle('is-unlocked', unlocked);
    el.railVaultDot.title = unlocked ? '密码本已解锁' : (initialized ? '密码本已锁定' : '尚未创建密码本');
  }
  if (el.vaultSetupView) el.vaultSetupView.hidden = initialized;
  if (el.vaultLockView) el.vaultLockView.hidden = !initialized || unlocked;
  if (el.vaultUnlockedView) el.vaultUnlockedView.hidden = !unlocked;
  if (el.vaultHeadActions) el.vaultHeadActions.hidden = !unlocked;
  if (el.vaultAutolockSelect && vaultStatus.autoLockMinutes) {
    el.vaultAutolockSelect.value = String(vaultStatus.autoLockMinutes);
  }

  setVaultBtnBusy(el.vaultSetupBtn, vaultBusy === 'setup', '正在创建…');
  setVaultBtnBusy(el.vaultUnlockBtn, vaultBusy === 'unlock', '正在解密…');
  setVaultBtnBusy(el.btnVaultPullCloudInit, vaultBusy === 'pull', '正在拉取…');
  setVaultBtnBusy(el.btnVaultPullCloud, vaultBusy === 'pull', '正在拉取…');

  if (initialized && !unlocked && el.vaultLockMeta) {
    const cnt = Number(vaultStatus.entryCount) || 0;
    const upd = vaultFmtTime(vaultStatus.updatedAt);
    el.vaultLockMeta.textContent = `本机已加密保存 ${cnt} 个账号${upd ? `，更新于 ${upd}` : ''}。可选择主密码或人脸识别解锁。`;
  }

  renderDesktopFaceUi();
  if (unlocked) renderVaultEntries();
}

/* ---------------- 桌面端密码本人脸识别解锁（支持 2 张人脸） ---------------- */

const DESKTOP_FACE_MODE_KEY = 'ha.desktop.vault.unlockMode';
let vaultFaceStatus = { maxSlots: 2, enrolledCount: 0, slots: [], boundSaltMatches: false, ready: false, needsRebind: false };
let vaultFaceModels = { ready: false, readyFiles: 0, totalFiles: 7 };
let vaultUnlockMode = localStorage.getItem(DESKTOP_FACE_MODE_KEY) === 'face' ? 'face' : 'password';
let desktopFaceRunId = 0;
let desktopFaceBusy = false;
let desktopFaceEnrollingSlot = '';

function populateDesktopCameraSelect(barEl, selectEl, cameras, activeId) {
  if (!barEl || !selectEl) return;
  const list = Array.isArray(cameras) ? cameras : [];
  if (!list.length) {
    barEl.hidden = true;
    return;
  }
  barEl.hidden = false;
  selectEl.innerHTML = list
    .map((c) => {
      const tag = c.isVirtual ? '（虚拟）' : '';
      return `<option value="${escapeHtml(c.deviceId)}">${escapeHtml(c.label)}${tag}</option>`;
    })
    .join('');
  if (activeId && list.some((c) => c.deviceId === activeId)) {
    selectEl.value = activeId;
  }
}

function formatDesktopCameraIssue(det, camInfo) {
  const name = (det && det.label) || (camInfo && camInfo.label) || '当前摄像头';
  const dim = det && det.width ? `（${det.width}×${det.height}）` : '';
  if (det && det.reason === 'no-video-frames') {
    return `摄像头「${name}」没有输出画面：可在上方切换其他摄像头，或检查是否被其他软件占用`;
  }
  if (det && det.reason === 'black-frame') {
    return `摄像头「${name}」${dim}当前画面全黑：请切换上方摄像头，或检查笔记本物理隐私拨片 / 小米电脑管家摄像头隐私保护`;
  }
  if (det && det.reason === 'too-small') {
    return '人脸距离过远，请靠近摄像头正对画面中央';
  }
  if (det && det.reason === 'invalid') {
    return '正在切换本地推理引擎，请保持正对摄像头…';
  }
  return '未检测到清晰正脸，请面对摄像头并确保光线充足';
}

function stopDesktopFaceFlows() {
  desktopFaceRunId += 1;
  desktopFaceBusy = false;
  desktopFaceEnrollingSlot = '';
  if (window.SaintFaceAuth) {
    window.SaintFaceAuth.stopCamera(el.vaultFaceVideo);
    window.SaintFaceAuth.stopCamera(el.vfEnrollVideo);
  }
  if (el.vaultFacePlaceholder) el.vaultFacePlaceholder.hidden = false;
  if (el.vaultFaceRing) el.vaultFaceRing.classList.remove('is-scanning', 'is-ok', 'is-err');
  if (el.vfEnrollStage) el.vfEnrollStage.hidden = true;
  if (el.vfSlotsList) el.vfSlotsList.hidden = false;
  if (el.vfModelBar) el.vfModelBar.hidden = false;
  if (el.vfStrictBar) el.vfStrictBar.hidden = false;
}

function setDesktopFaceStatusText(node, text, tone = '') {
  if (!node) return;
  node.textContent = String(text || '');
  node.classList.toggle('is-err', tone === 'err');
  node.classList.toggle('is-ok', tone === 'ok');
}

function updateDesktopFaceProgress(progress) {
  const pct = Math.max(0, Math.min(100, Number(progress && progress.percent) || 0));
  const cur = progress && progress.currentFile ? `（${progress.currentFile}）` : '';
  const txt = pct >= 100 ? '离线模型下载完成，正在加载…' : `正在下载离线人脸模型 ${pct}% ${cur}`;
  if (el.vaultFaceDlBar) el.vaultFaceDlBar.style.width = `${pct}%`;
  if (el.vaultFaceDlTxt) el.vaultFaceDlTxt.textContent = txt;
  if (el.vfEnrollDlBar) el.vfEnrollDlBar.style.width = `${pct}%`;
  if (el.vfEnrollDlTxt) el.vfEnrollDlTxt.textContent = txt;
}

function renderDesktopFaceUi() {
  const count = Number(vaultFaceStatus && vaultFaceStatus.enrolledCount) || 0;
  if (el.btnVaultFaceManage) {
    el.btnVaultFaceManage.textContent = count > 0 ? `人脸识别 (${count}/2)` : '人脸识别';
  }
  if (el.vaultUnlockModeTabs) {
    el.vaultUnlockModeTabs.querySelectorAll('[data-vault-unlock-mode]').forEach((btn) => {
      const active = btn.dataset.vaultUnlockMode === vaultUnlockMode;
      btn.classList.toggle('is-on', active);
      btn.setAttribute('aria-selected', active ? 'true' : 'false');
    });
  }
  if (el.vaultUnlockPwdPanel) el.vaultUnlockPwdPanel.hidden = vaultUnlockMode !== 'password';
  if (el.vaultUnlockFacePanel) el.vaultUnlockFacePanel.hidden = vaultUnlockMode !== 'face';

  // 更新管理弹窗内容
  if (el.vfStrictnessSelect && vaultFaceStatus) {
    el.vfStrictnessSelect.value = vaultFaceStatus.strictness === 'standard' ? 'standard' : 'strict';
  }
  if (el.vfModelTip) {
    el.vfModelTip.textContent = vaultFaceModels && vaultFaceModels.ready
      ? '高精度离线人脸模型已缓存到本机（可断网秒开）'
      : '尚未下载高精度人脸模型（首次录入将自动下载约 4.5 MB 并永久缓存）';
  }
  if (el.btnVfDownloadModel) {
    el.btnVfDownloadModel.hidden = Boolean(vaultFaceModels && vaultFaceModels.ready);
  }
  const slotMap = new Map(((vaultFaceStatus && vaultFaceStatus.slots) || []).map((s) => [s.id, s]));
  ['slot1', 'slot2'].forEach((id) => {
    const slot = slotMap.get(id);
    const nameInput = document.getElementById(`vf-name-${id}`);
    const stateEl = document.getElementById(`vf-state-${id}`);
    const enrollBtn = document.getElementById(`btn-vf-enroll-${id}`);
    const delBtn = document.getElementById(`btn-vf-del-${id}`);
    if (nameInput && document.activeElement !== nameInput && slot && slot.name) {
      nameInput.value = slot.name;
    }
    if (stateEl) {
      if (slot) {
        const t = vaultFmtTime(slot.enrolledAt);
        const legacyTip = slot.metric && slot.metric !== 'raw-v2' ? '（建议重录）' : '';
        stateEl.textContent = (t ? `已录入 · ${t}` : '已录入') + legacyTip;
        stateEl.classList.add('is-ok');
      } else {
        stateEl.textContent = '未录入';
        stateEl.classList.remove('is-ok');
      }
    }
    if (enrollBtn) {
      enrollBtn.textContent = slot ? '重新录入' : `录入${id === 'slot1' ? '人脸 1' : '人脸 2'}`;
    }
    if (delBtn) delBtn.hidden = !slot;
  });
}

async function loadVaultFaceStatus() {
  if (!bridge || !bridge.vaultFaceStatus) return;
  try {
    const res = await bridge.vaultFaceStatus();
    if (res && res.ok) {
      if (res.faceStatus) vaultFaceStatus = res.faceStatus;
      if (res.modelsStatus) vaultFaceModels = res.modelsStatus;
    }
  } catch (_) {}
  renderDesktopFaceUi();
}

async function ensureDesktopFaceModelsReady(dlBoxEl) {
  if (vaultFaceModels && vaultFaceModels.ready) return true;
  if (!bridge || !bridge.vaultFaceModelsDownload) throw new Error('当前环境不支持下载离线模型');
  if (dlBoxEl) dlBoxEl.hidden = false;
  updateDesktopFaceProgress({ percent: 3 });
  try {
    const res = await bridge.vaultFaceModelsDownload();
    if (!res || !res.ok) throw new Error((res && res.error) || '离线人脸模型下载失败');
    if (res.status) vaultFaceModels = res.status;
    renderDesktopFaceUi();
    return true;
  } finally {
    if (dlBoxEl) dlBoxEl.hidden = true;
  }
}

async function startDesktopFaceUnlock(overrideDeviceId = '') {
  stopDesktopFaceFlows();
  if (!vaultStatus || !vaultStatus.initialized || vaultStatus.unlocked) return;
  if (vaultUnlockMode !== 'face' || currentScene() !== 'vault') return;

  if (el.btnVaultFaceRetry) el.btnVaultFaceRetry.hidden = true;
  if (!vaultFaceStatus || !vaultFaceStatus.enrolledCount) {
    setDesktopFaceStatusText(el.vaultFaceStatus, '本机尚未录入人脸：请先用「主密码」解锁，在顶部点「人脸识别」录入（支持 2 张人脸）');
    return;
  }
  if (vaultFaceStatus.needsRebind || !vaultFaceStatus.ready) {
    setDesktopFaceStatusText(el.vaultFaceStatus, '密码本主密码已变更，请先用新主密码解锁一次以自动同步人脸授权', 'err');
    return;
  }

  const runId = ++desktopFaceRunId;
  desktopFaceBusy = true;
  try {
    if (!vaultFaceModels.ready) {
      setDesktopFaceStatusText(el.vaultFaceStatus, '首次使用正在下载离线人脸模型…');
      await ensureDesktopFaceModelsReady(el.vaultFaceDl);
      if (runId !== desktopFaceRunId) return;
    }
    setDesktopFaceStatusText(el.vaultFaceStatus, '正在打开摄像头并加载本地模型…');
    if (el.vaultFaceRing) el.vaultFaceRing.classList.add('is-scanning');
    const [camInfo] = await Promise.all([
      window.SaintFaceAuth.startCamera(el.vaultFaceVideo, {
        deviceId: overrideDeviceId,
        autoSkipBlack: !overrideDeviceId,
      }),
      window.SaintFaceAuth.ensureLoaded(),
    ]);
    if (runId !== desktopFaceRunId) {
      window.SaintFaceAuth.stopCamera(el.vaultFaceVideo);
      return;
    }
    populateDesktopCameraSelect(el.vaultFaceCamBar, el.vaultFaceCamSelect, camInfo.cameras, camInfo.deviceId);
    if (el.vaultFacePlaceholder) el.vaultFacePlaceholder.hidden = true;
    if (camInfo.isBlack) {
      setDesktopFaceStatusText(
        el.vaultFaceStatus,
        formatDesktopCameraIssue({ reason: camInfo.hasFrames ? 'black-frame' : 'no-video-frames', label: camInfo.label, width: camInfo.width, height: camInfo.height }, camInfo),
        'err'
      );
    } else {
      setDesktopFaceStatusText(el.vaultFaceStatus, `已打开「${camInfo.label}」，请正对摄像头…`);
    }

    const started = Date.now();
    const timeoutMs = 20000;
    let prevVec = null;
    while (runId === desktopFaceRunId && Date.now() - started < timeoutMs) {
      const det = await window.SaintFaceAuth.detectDescriptor(el.vaultFaceVideo, { scoreThreshold: 0.52 });
      if (runId !== desktopFaceRunId) return;
      if (!det.ok) {
        prevVec = null;
        const isCamErr = det.reason === 'black-frame' || det.reason === 'no-video-frames';
        setDesktopFaceStatusText(el.vaultFaceStatus, formatDesktopCameraIssue(det, camInfo), isCamErr ? 'err' : '');
        await new Promise((r) => setTimeout(r, isCamErr ? 420 : 220));
        continue;
      }
      if (!prevVec) {
        prevVec = det.descriptor;
        setDesktopFaceStatusText(el.vaultFaceStatus, '检测到人脸，正在比对特征…');
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      const selfDist = window.SaintFaceAuth.euclidean(prevVec, det.descriptor);
      if (selfDist > 0.32) {
        prevVec = det.descriptor;
        await new Promise((r) => setTimeout(r, 150));
        continue;
      }
      const avg = window.SaintFaceAuth.averageDescriptors([prevVec, det.descriptor]);
      const res = await bridge.vaultFaceUnlock(avg);
      if (runId !== desktopFaceRunId) return;
      if (res && res.ok) {
        if (el.vaultFaceRing) {
          el.vaultFaceRing.classList.remove('is-scanning', 'is-err');
          el.vaultFaceRing.classList.add('is-ok');
        }
        const who = (res.matchedSlot && res.matchedSlot.name) || '已录入人脸';
        setDesktopFaceStatusText(el.vaultFaceStatus, `识别成功 · ${who}`, 'ok');
        window.SaintFaceAuth.stopCamera(el.vaultFaceVideo);
        await new Promise((r) => setTimeout(r, 260));
        if (runId !== desktopFaceRunId) return;
        desktopFaceBusy = false;
        vaultStatus = res.status;
        vaultEntries = res.entries || [];
        vaultRevealedIds.clear();
        vaultFilterCat = 'ALL';
        renderVaultView();
        toast(`刷脸解锁成功（${who}）`);
        return;
      }
      if (res && res.needsRebind) {
        throw new Error(res.error || '请先用主密码解锁一次以同步授权');
      }
      prevVec = null;
      setDesktopFaceStatusText(
        el.vaultFaceStatus,
        (res && res.error) || '人脸不匹配，拒绝解锁',
        'err'
      );
      await new Promise((r) => setTimeout(r, 380));
    }
    if (runId !== desktopFaceRunId) return;
    window.SaintFaceAuth.stopCamera(el.vaultFaceVideo);
    if (el.vaultFacePlaceholder) el.vaultFacePlaceholder.hidden = false;
    if (el.vaultFaceRing) {
      el.vaultFaceRing.classList.remove('is-scanning');
      el.vaultFaceRing.classList.add('is-err');
    }
    setDesktopFaceStatusText(el.vaultFaceStatus, '识别超时，请点「重新识别」或改用主密码解锁', 'err');
    if (el.btnVaultFaceRetry) el.btnVaultFaceRetry.hidden = false;
  } catch (err) {
    if (runId !== desktopFaceRunId) return;
    window.SaintFaceAuth.stopCamera(el.vaultFaceVideo);
    if (el.vaultFacePlaceholder) el.vaultFacePlaceholder.hidden = false;
    if (el.vaultFaceRing) {
      el.vaultFaceRing.classList.remove('is-scanning');
      el.vaultFaceRing.classList.add('is-err');
    }
    setDesktopFaceStatusText(el.vaultFaceStatus, (err && err.message) || '人脸识别失败', 'err');
    if (el.btnVaultFaceRetry) el.btnVaultFaceRetry.hidden = false;
  } finally {
    if (runId === desktopFaceRunId) desktopFaceBusy = false;
  }
}

function setDesktopUnlockMode(mode, autoStart = true) {
  const next = mode === 'face' ? 'face' : 'password';
  vaultUnlockMode = next;
  try { localStorage.setItem(DESKTOP_FACE_MODE_KEY, next); } catch (_) {}
  if (next !== 'face') stopDesktopFaceFlows();
  renderDesktopFaceUi();
  if (next === 'face' && autoStart) {
    startDesktopFaceUnlock();
  } else if (next === 'password' && el.vaultUnlockPwd && vaultStatus.initialized && !vaultStatus.unlocked) {
    el.vaultUnlockPwd.focus();
  }
}

function openVaultFaceModal() {
  if (!el.vaultFaceModal) return;
  stopDesktopFaceFlows();
  el.vaultFaceModal.hidden = false;
  loadVaultFaceStatus();
}

function closeVaultFaceModal() {
  stopDesktopFaceFlows();
  if (el.vaultFaceModal) el.vaultFaceModal.hidden = true;
}

function renderEnrollDots(count) {
  if (!el.vfEnrollDots) return;
  el.vfEnrollDots.querySelectorAll('i').forEach((dot, idx) => {
    dot.classList.toggle('is-done', idx < count);
  });
}

async function startDesktopFaceEnroll(slotId, overrideDeviceId = '') {
  stopDesktopFaceFlows();
  if (!vaultStatus || !vaultStatus.unlocked) {
    toast('请先解锁密码本后再录入人脸');
    return;
  }
  const runId = ++desktopFaceRunId;
  desktopFaceBusy = true;
  desktopFaceEnrollingSlot = slotId;
  const nameInput = document.getElementById(`vf-name-${slotId}`);
  const slotName = (nameInput && nameInput.value.trim()) || (slotId === 'slot1' ? '本人' : '备用人脸');
  try {
    if (!vaultFaceModels.ready) {
      setDesktopFaceStatusText(el.vfEnrollStatus, '正在下载离线人脸模型…');
      await ensureDesktopFaceModelsReady(el.vfEnrollDl);
      if (runId !== desktopFaceRunId) return;
    }
    if (el.vfSlotsList) el.vfSlotsList.hidden = true;
    if (el.vfModelBar) el.vfModelBar.hidden = true;
    if (el.vfStrictBar) el.vfStrictBar.hidden = true;
    if (el.vfEnrollStage) el.vfEnrollStage.hidden = false;
    renderEnrollDots(0);
    setDesktopFaceStatusText(el.vfEnrollStatus, '正在打开物理摄像头并初始化模型…');
    const [camInfo] = await Promise.all([
      window.SaintFaceAuth.startCamera(el.vfEnrollVideo, {
        deviceId: overrideDeviceId,
        autoSkipBlack: !overrideDeviceId,
      }),
      window.SaintFaceAuth.ensureLoaded(),
    ]);
    if (runId !== desktopFaceRunId) {
      window.SaintFaceAuth.stopCamera(el.vfEnrollVideo);
      return;
    }
    populateDesktopCameraSelect(el.vfEnrollCamBar, el.vfEnrollCamSelect, camInfo.cameras, camInfo.deviceId);
    if (camInfo.isBlack) {
      setDesktopFaceStatusText(
        el.vfEnrollStatus,
        formatDesktopCameraIssue({ reason: camInfo.hasFrames ? 'black-frame' : 'no-video-frames', label: camInfo.label, width: camInfo.width, height: camInfo.height }, camInfo),
        'err'
      );
    } else {
      setDesktopFaceStatusText(el.vfEnrollStatus, `已打开「${camInfo.label}」· 正在录入「${slotName}」，请正对镜头…`);
    }

    const samples = [];
    const deadline = Date.now() + 30000;
    while (runId === desktopFaceRunId && samples.length < 4 && Date.now() < deadline) {
      const det = await window.SaintFaceAuth.detectDescriptor(el.vfEnrollVideo, { scoreThreshold: 0.6 });
      if (runId !== desktopFaceRunId) return;
      if (!det.ok) {
        const isCamErr = det.reason === 'black-frame' || det.reason === 'no-video-frames';
        setDesktopFaceStatusText(el.vfEnrollStatus, formatDesktopCameraIssue(det, camInfo), isCamErr ? 'err' : '');
        await new Promise((r) => setTimeout(r, isCamErr ? 450 : 260));
        continue;
      }
      if (samples.length > 0 && window.SaintFaceAuth.euclidean(samples[0], det.descriptor) > 0.34) {
        setDesktopFaceStatusText(el.vfEnrollStatus, '请保持同一位正对镜头完成录入');
        await new Promise((r) => setTimeout(r, 260));
        continue;
      }
      samples.push(det.descriptor);
      renderEnrollDots(samples.length);
      setDesktopFaceStatusText(el.vfEnrollStatus, `已采集 ${samples.length} / 4 帧，请稍候…`, 'ok');
      await new Promise((r) => setTimeout(r, 300));
    }

    if (runId !== desktopFaceRunId) return;
    window.SaintFaceAuth.stopCamera(el.vfEnrollVideo);
    if (samples.length < 4) {
      throw new Error('录入超时：未能采集到清晰画面，请确认摄像头已正常出图后重试');
    }

    const avg = window.SaintFaceAuth.averageDescriptors(samples);
    const res = await bridge.vaultFaceEnroll({ slotId, name: slotName, descriptor: avg });
    if (!res || !res.ok) throw new Error((res && res.error) || '保存人脸失败');
    vaultFaceStatus = res.faceStatus || vaultFaceStatus;
    stopDesktopFaceFlows();
    renderDesktopFaceUi();
    toast(`已录入「${slotName}」，下次锁定可直接刷脸解锁`);
  } catch (err) {
    if (runId !== desktopFaceRunId) return;
    stopDesktopFaceFlows();
    toast((err && err.message) || '人脸录入失败');
  } finally {
    if (runId === desktopFaceRunId) desktopFaceBusy = false;
  }
}

function vaultCardHtml(item) {
  const id = escapeHtml(item.id);
  const cat = vaultCatOf(item);
  const host = vaultHostOf(item.url);
  const openUrl = host ? vaultNormUrl(item.url) : '';
  const upd = vaultFmtTime(item.updatedAt);
  const rev = vaultRevealedIds.has(item.id);
  const empty = '<span class="vault-field-val is-empty">未填写</span>';
  const userVal = item.username
    ? `<span class="vault-field-val" title="${escapeHtml(item.username)}">${escapeHtml(item.username)}</span>`
    : empty;
  let pwdVal = empty;
  if (item.password) {
    pwdVal = rev
      ? `<span class="vault-field-val">${escapeHtml(item.password)}</span>`
      : '<span class="vault-field-val is-masked">••••••••</span>';
  }
  const sub = openUrl
    ? `<button class="vault-host" type="button" data-ve-open="${escapeHtml(openUrl)}" title="在浏览器打开 ${escapeHtml(openUrl)}"><span>${escapeHtml(host)}</span>${VAULT_ICONS.link}</button>`
    : `<span class="vault-sub">${escapeHtml(upd ? `更新于 ${upd}` : '未填写网址')}</span>`;
  return `<article class="vault-card" data-tone="${VAULT_TONES[cat]}" data-ve-id="${id}">
    <div class="vault-card-head">
      <span class="vault-avatar" aria-hidden="true">${escapeHtml(vaultInitial(item.title))}</span>
      <div class="vault-card-title">
        <strong title="${escapeHtml(item.title || '')}">${escapeHtml(item.title || '未命名账号')}</strong>
        ${sub}
      </div>
      <button class="vault-star${item.favorite ? ' is-on' : ''}" type="button" data-ve-fav="${id}" title="${item.favorite ? '取消星标' : '星标置顶'}">${VAULT_ICONS.star}</button>
    </div>
    <div class="vault-fields">
      <div class="vault-field">
        <span class="vault-field-lbl">账号</span>
        ${userVal}
        ${item.username ? `<button class="vault-icon-btn" type="button" data-ve-copy-user="${id}" title="复制账号">${VAULT_ICONS.copy}</button>` : ''}
      </div>
      <div class="vault-field">
        <span class="vault-field-lbl">密码</span>
        ${pwdVal}
        ${item.password ? `<button class="vault-icon-btn" type="button" data-ve-toggle="${id}" title="${rev ? '隐藏密码' : '显示密码'}">${rev ? VAULT_ICONS.eyeOff : VAULT_ICONS.eye}</button>
        <button class="vault-icon-btn" type="button" data-ve-copy-pwd="${id}" title="复制密码">${VAULT_ICONS.copy}</button>` : ''}
      </div>
    </div>
    ${item.note ? `<p class="vault-note" title="${escapeHtml(item.note)}">${escapeHtml(item.note)}</p>` : ''}
    <div class="vault-card-foot">
      <span class="vault-tag">${escapeHtml(cat)}</span>
      ${openUrl && upd ? `<span class="vault-time" title="最近更新">${escapeHtml(upd)}</span>` : ''}
      <span class="vault-spacer"></span>
      <button class="vault-text-btn" type="button" data-ve-edit="${id}">编辑</button>
      <button class="vault-text-btn vault-text-btn--danger" type="button" data-ve-del="${id}">删除</button>
    </div>
  </article>`;
}

function renderVaultEntries() {
  if (!el.vaultList) return;
  const total = vaultEntries.length;
  const counts = { ALL: total, FAV: 0 };
  vaultEntries.forEach((item) => {
    const cat = vaultCatOf(item);
    counts[cat] = (counts[cat] || 0) + 1;
    if (item.favorite) counts.FAV += 1;
  });
  if (!counts[vaultFilterCat]) vaultFilterCat = 'ALL';

  if (el.vaultCats) {
    el.vaultCats.hidden = total === 0;
    el.vaultCats.querySelectorAll('[data-vault-cat]').forEach((btn) => {
      const key = btn.dataset.vaultCat;
      const n = counts[key] || 0;
      btn.hidden = key !== 'ALL' && n === 0;
      btn.classList.toggle('is-on', key === vaultFilterCat);
      const em = btn.querySelector('em');
      if (em) em.textContent = String(n);
    });
  }
  const searchBox = el.vaultSearch ? el.vaultSearch.closest('.vault-search-box') : null;
  if (searchBox) searchBox.hidden = total === 0;

  const q = el.vaultSearch ? el.vaultSearch.value.trim().toLowerCase() : '';
  const list = vaultEntries
    .filter((item) => {
      if (vaultFilterCat === 'FAV' && !item.favorite) return false;
      if (vaultFilterCat !== 'ALL' && vaultFilterCat !== 'FAV' && vaultCatOf(item) !== vaultFilterCat) return false;
      if (!q) return true;
      const hay = `${item.title || ''} ${item.url || ''} ${item.username || ''} ${item.note || ''} ${vaultCatOf(item)}`.toLowerCase();
      return hay.includes(q);
    })
    .sort((a, b) => {
      if (Boolean(a.favorite) !== Boolean(b.favorite)) return a.favorite ? -1 : 1;
      return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
    });

  if (el.vaultCountText) {
    el.vaultCountText.textContent = list.length === total ? `共 ${total} 个账号` : `筛选出 ${list.length} / ${total} 个账号`;
  }

  if (!total) {
    el.vaultList.innerHTML = `<div class="vault-empty">
      <span class="vault-empty-icon">${VAULT_ICONS.key}</span>
      <strong>还没有保存账号</strong>
      <p>点「新增账号」把常用账号加密存进来；手机端新增的账号同步后也会出现在这里。</p>
      <button class="primary-btn" type="button" data-vault-new>新增第一个账号</button>
    </div>`;
    return;
  }
  if (!list.length) {
    el.vaultList.innerHTML = `<div class="vault-empty">
      <span class="vault-empty-icon">${VAULT_ICONS.search}</span>
      <strong>没有匹配的账号</strong>
      <p>换个关键词，或者切回「全部」看看。</p>
    </div>`;
    return;
  }
  el.vaultList.innerHTML = list.map(vaultCardHtml).join('');
}

async function loadVaultStatus() {
  if (!bridge || !bridge.vaultStatus) return;
  try {
    const res = await bridge.vaultStatus();
    if (res && res.ok && res.status) {
      vaultStatus = res.status;
      if (!vaultStatus.unlocked) clearVaultMemory();
      await loadVaultFaceStatus();
      renderVaultView();
      if (vaultStatus.initialized && !vaultStatus.unlocked && currentScene() === 'vault') {
        if (vaultUnlockMode === 'face' && vaultFaceStatus && vaultFaceStatus.ready) {
          startDesktopFaceUnlock();
        } else if (el.vaultUnlockPwd && vaultUnlockMode === 'password') {
          el.vaultUnlockPwd.focus();
        }
      }
    }
  } catch (_) {}
}

function openVaultEntryModal(item = null) {
  if (!el.vaultEntryModal || !el.vaultEntryForm) return;
  el.vaultEntryForm.reset();
  vaultEditingId = item ? item.id : null;
  if (el.veModalTitle) el.veModalTitle.textContent = item ? '编辑账号' : '新增账号';
  if (el.veTitle) el.veTitle.value = item ? item.title || '' : '';
  if (el.veCategory) el.veCategory.value = item ? vaultCatOf(item) : (VAULT_CATS.includes(vaultFilterCat) ? vaultFilterCat : '工作系统');
  if (el.veUrl) el.veUrl.value = item ? item.url || '' : '';
  if (el.veUsername) el.veUsername.value = item ? item.username || '' : '';
  if (el.vePassword) el.vePassword.value = item ? item.password || '' : '';
  setVaultPeek(el.vePassword, false);
  renderVaultStrength(el.veStrength, el.vePassword ? el.vePassword.value : '');
  if (el.veNote) el.veNote.value = item ? item.note || '' : '';
  if (el.veFavorite) el.veFavorite.checked = item ? Boolean(item.favorite) : vaultFilterCat === 'FAV';
  el.vaultEntryModal.hidden = false;
  if (el.veTitle) el.veTitle.focus();
}

function closeVaultEntryModal() {
  vaultEditingId = null;
  if (el.vaultEntryForm) el.vaultEntryForm.reset();
  setVaultPeek(el.vePassword, false);
  renderVaultStrength(el.veStrength, '');
  if (el.vaultEntryModal) el.vaultEntryModal.hidden = true;
}

function openVaultPasswdModal() {
  if (!el.vaultPasswdModal) return;
  if (el.vaultPasswdForm) el.vaultPasswdForm.reset();
  renderVaultStrength(el.vpStrength, '');
  el.vaultPasswdModal.hidden = false;
  if (el.vpOld) el.vpOld.focus();
}

function closeVaultPasswdModal() {
  if (el.vaultPasswdForm) el.vaultPasswdForm.reset();
  renderVaultStrength(el.vpStrength, '');
  if (el.vaultPasswdModal) el.vaultPasswdModal.hidden = true;
}

async function pullVaultFromCloud() {
  if (vaultBusy || !bridge.cloudSyncNow) return;
  if (cloudState && !(cloudState.session && cloudState.session.loggedIn)) {
    toast('先登录云同步账号（和手机端用同一个），再回来拉取');
    switchView('cloud');
    return;
  }
  vaultBusy = 'pull';
  renderVaultView();
  let res = null;
  try {
    res = await bridge.cloudSyncNow({ direction: 'pull', target: 'vault' });
  } catch (_) {}
  vaultBusy = '';
  if (res && res.status) renderCloudStatus(res.status);
  if (res && res.reloadedVault) {
    await loadVaultStatus();
    toast('已拉取云端密码本，输入主密码解锁');
    return;
  }
  renderVaultView();
  if (!res) toast('拉取失败');
  else toast(res.ok ? res.summary || '云端没有更新的密码本' : res.error || '拉取失败');
}

function initPasswordVaultUi() {
  if (!bridge || !bridge.vaultStatus) return;

  if (bridge.onVaultLocked) {
    bridge.onVaultLocked((payload) => {
      vaultStatus = (payload && payload.status) || { ...vaultStatus, unlocked: false };
      clearVaultMemory();
      renderVaultView();
      if (payload && payload.reason === 'timeout') {
        toast('密码本空闲超时已自动上锁');
      } else if (payload && payload.reason === 'cloud-updated') {
        toast('已拉取云端新密文，请重新输入主密码解锁');
      }
    });
  }

  document.querySelectorAll('[data-vault-peek]').forEach((btn) => {
    btn.innerHTML = VAULT_ICONS.eye;
    btn.addEventListener('click', () => {
      const input = document.getElementById(btn.dataset.vaultPeek);
      if (input) setVaultPeek(input, input.type === 'password');
    });
  });

  if (el.vaultSetupPwd) {
    el.vaultSetupPwd.addEventListener('input', () => renderVaultStrength(el.vaultSetupStrength, el.vaultSetupPwd.value));
  }
  if (el.vePassword) {
    el.vePassword.addEventListener('input', () => renderVaultStrength(el.veStrength, el.vePassword.value));
  }
  if (el.vpNew) {
    el.vpNew.addEventListener('input', () => renderVaultStrength(el.vpStrength, el.vpNew.value));
  }

  if (el.vaultSetupForm) {
    el.vaultSetupForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (vaultBusy) return;
      const p1 = el.vaultSetupPwd ? el.vaultSetupPwd.value : '';
      const p2 = el.vaultSetupPwd2 ? el.vaultSetupPwd2.value : '';
      if (p1.length < 6) {
        toast('主密码至少需要 6 位');
        return;
      }
      if (p1 !== p2) {
        toast('两次输入的主密码不一致');
        return;
      }
      vaultBusy = 'setup';
      renderVaultView();
      let res = null;
      try {
        res = await bridge.vaultInit(p1);
      } catch (_) {}
      vaultBusy = '';
      [el.vaultSetupPwd, el.vaultSetupPwd2].forEach((input) => {
        if (!input) return;
        input.value = '';
        setVaultPeek(input, false);
      });
      renderVaultStrength(el.vaultSetupStrength, '');
      if (res && res.ok) {
        vaultStatus = res.status;
        vaultEntries = res.entries || [];
        vaultRevealedIds.clear();
        renderVaultView();
        toast('密码本已创建并解锁');
      } else {
        toast((res && res.error) || '创建失败');
        loadVaultStatus();
      }
    });
  }

  if (el.vaultUnlockForm) {
    el.vaultUnlockForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (vaultBusy) return;
      const pwd = el.vaultUnlockPwd ? el.vaultUnlockPwd.value : '';
      if (!pwd) return;
      vaultBusy = 'unlock';
      renderVaultView();
      let res = null;
      try {
        res = await bridge.vaultUnlock(pwd);
      } catch (_) {}
      vaultBusy = '';
      if (el.vaultUnlockPwd) {
        el.vaultUnlockPwd.value = '';
        setVaultPeek(el.vaultUnlockPwd, false);
      }
      if (res && res.ok) {
        vaultStatus = res.status;
        vaultEntries = res.entries || [];
        vaultRevealedIds.clear();
        vaultFilterCat = 'ALL';
        loadVaultFaceStatus();
        renderVaultView();
        toast('密码本已解锁');
      } else {
        renderVaultView();
        toast((res && res.error) || '主密码错误');
        if (el.vaultUnlockPwd) el.vaultUnlockPwd.focus();
      }
    });
  }

  if (bridge.onVaultFaceModelProgress) {
    bridge.onVaultFaceModelProgress((progress) => updateDesktopFaceProgress(progress));
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) stopDesktopFaceFlows();
  });

  if (el.vaultUnlockModeTabs) {
    el.vaultUnlockModeTabs.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-vault-unlock-mode]');
      if (!btn) return;
      setDesktopUnlockMode(btn.dataset.vaultUnlockMode, true);
    });
  }
  if (el.btnVaultFaceRetry) {
    el.btnVaultFaceRetry.addEventListener('click', () => startDesktopFaceUnlock());
  }
  if (el.vaultFaceCamSelect) {
    el.vaultFaceCamSelect.addEventListener('change', () => {
      const id = el.vaultFaceCamSelect.value;
      if (window.SaintFaceAuth) window.SaintFaceAuth.setSavedCameraId(id);
      startDesktopFaceUnlock(id);
    });
  }
  if (el.vfEnrollCamSelect) {
    el.vfEnrollCamSelect.addEventListener('change', () => {
      const id = el.vfEnrollCamSelect.value;
      if (window.SaintFaceAuth) window.SaintFaceAuth.setSavedCameraId(id);
      if (desktopFaceEnrollingSlot) startDesktopFaceEnroll(desktopFaceEnrollingSlot, id);
    });
  }
  if (el.btnVaultFaceToPwd) {
    el.btnVaultFaceToPwd.addEventListener('click', () => setDesktopUnlockMode('password', false));
  }
  if (el.btnVaultFaceManage) {
    el.btnVaultFaceManage.addEventListener('click', () => openVaultFaceModal());
  }
  if (el.btnVfClose) {
    el.btnVfClose.addEventListener('click', () => closeVaultFaceModal());
  }
  if (el.vaultFaceModal) {
    el.vaultFaceModal.addEventListener('click', (event) => {
      if (event.target === el.vaultFaceModal) closeVaultFaceModal();
    });
  }
  if (el.btnVfCancelEnroll) {
    el.btnVfCancelEnroll.addEventListener('click', () => {
      stopDesktopFaceFlows();
      toast('已取消录入');
    });
  }
  if (el.btnVfDownloadModel) {
    el.btnVfDownloadModel.addEventListener('click', async () => {
      try {
        await ensureDesktopFaceModelsReady(el.vfEnrollDl);
        toast('离线人脸模型已缓存到本机');
      } catch (err) {
        toast((err && err.message) || '模型下载失败');
      }
    });
  }
  if (el.vfStrictnessSelect) {
    el.vfStrictnessSelect.addEventListener('change', async () => {
      if (!bridge || !bridge.vaultFaceSetStrictness) return;
      const level = el.vfStrictnessSelect.value === 'standard' ? 'standard' : 'strict';
      const res = await bridge.vaultFaceSetStrictness(level);
      if (res && res.ok && res.faceStatus) {
        vaultFaceStatus = res.faceStatus;
        renderDesktopFaceUi();
        toast(level === 'strict' ? '已设为严格识别（防他人误解锁）' : '已设为标准识别');
      }
    });
  }
  if (el.vfSlotsList) {
    el.vfSlotsList.addEventListener('click', async (event) => {
      const enrollBtn = event.target.closest('[data-vf-enroll]');
      if (enrollBtn) {
        startDesktopFaceEnroll(enrollBtn.dataset.vfEnroll);
        return;
      }
      const delBtn = event.target.closest('[data-vf-del]');
      if (delBtn) {
        const slotId = delBtn.dataset.vfDel;
        const slot = (vaultFaceStatus.slots || []).find((s) => s.id === slotId);
        const label = (slot && slot.name) || (slotId === 'slot1' ? '人脸 1' : '人脸 2');
        if (!window.confirm(`确定删除已录入的「${label}」吗？`)) return;
        const res = await bridge.vaultFaceDelete(slotId);
        if (res && res.ok) {
          vaultFaceStatus = res.faceStatus || vaultFaceStatus;
          renderDesktopFaceUi();
          toast(`已删除「${label}」`);
        } else {
          toast((res && res.error) || '删除失败');
        }
      }
    });
  }

  if (el.btnVaultLock) {
    el.btnVaultLock.addEventListener('click', async () => {
      const res = await bridge.vaultLock();
      vaultStatus = (res && res.status) || { ...vaultStatus, unlocked: false };
      clearVaultMemory();
      renderVaultView();
      toast('密码本已上锁');
    });
  }

  if (el.btnVaultNew) {
    el.btnVaultNew.addEventListener('click', () => openVaultEntryModal(null));
  }

  if (el.vaultAutolockSelect) {
    el.vaultAutolockSelect.addEventListener('change', async () => {
      const mins = Number(el.vaultAutolockSelect.value) || 5;
      const res = await bridge.vaultSetAutoLock(mins);
      if (res && res.ok) {
        vaultStatus = res.status;
        toast(`已设为空闲 ${mins} 分钟自动上锁`);
      }
    });
  }

  if (el.btnVaultExport) {
    el.btnVaultExport.addEventListener('click', async () => {
      const res = await bridge.vaultExport();
      if (!res || res.canceled) return;
      toast(res.ok ? '已导出加密备份 (.enc.json)' : (res.error || '导出失败'));
    });
  }

  const handleImport = async () => {
    const res = await bridge.vaultImport();
    if (!res || res.canceled) return;
    if (res.ok) {
      vaultStatus = res.status;
      clearVaultMemory();
      renderVaultView();
      toast('已导入加密备份，请输入对应主密码解锁');
    } else {
      toast(res.error || '导入失败');
    }
  };
  if (el.btnVaultImportInit) el.btnVaultImportInit.addEventListener('click', handleImport);
  if (el.btnVaultImportLock) el.btnVaultImportLock.addEventListener('click', handleImport);

  if (el.btnVaultPullCloudInit) el.btnVaultPullCloudInit.addEventListener('click', pullVaultFromCloud);
  if (el.btnVaultPullCloud) el.btnVaultPullCloud.addEventListener('click', pullVaultFromCloud);

  if (el.btnVaultPasswd) el.btnVaultPasswd.addEventListener('click', openVaultPasswdModal);
  if (el.btnVpClose) el.btnVpClose.addEventListener('click', closeVaultPasswdModal);
  if (el.btnVpCancel) el.btnVpCancel.addEventListener('click', closeVaultPasswdModal);
  if (el.vaultPasswdModal) {
    el.vaultPasswdModal.addEventListener('click', (event) => {
      if (event.target === el.vaultPasswdModal) closeVaultPasswdModal();
    });
  }

  if (el.vaultPasswdForm) {
    el.vaultPasswdForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submitBtn = el.vaultPasswdForm.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      const oldPassword = el.vpOld ? el.vpOld.value : '';
      const newPassword = el.vpNew ? el.vpNew.value : '';
      const newPassword2 = el.vpNew2 ? el.vpNew2.value : '';
      if (newPassword.length < 6) {
        toast('新主密码至少需要 6 位');
        return;
      }
      if (newPassword !== newPassword2) {
        toast('两次输入的新主密码不一致');
        return;
      }
      setVaultBtnBusy(submitBtn, true, '正在重新加密…');
      let res = null;
      try {
        res = await bridge.vaultChangePassword({ oldPassword, newPassword });
      } catch (_) {}
      setVaultBtnBusy(submitBtn, false);
      if (res && res.ok) {
        vaultStatus = res.status;
        closeVaultPasswdModal();
        loadVaultFaceStatus();
        toast('主密码已修改，全部账号已重新加密');
      } else {
        toast((res && res.error) || '修改失败');
      }
    });
  }

  if (el.btnVeClose) el.btnVeClose.addEventListener('click', closeVaultEntryModal);
  if (el.btnVeCancel) el.btnVeCancel.addEventListener('click', closeVaultEntryModal);
  if (el.vaultEntryModal) {
    el.vaultEntryModal.addEventListener('click', (event) => {
      if (event.target === el.vaultEntryModal) closeVaultEntryModal();
    });
  }
  if (el.btnVeGen && el.vePassword) {
    el.btnVeGen.addEventListener('click', async () => {
      const res = await bridge.vaultGeneratePassword({ length: 16, symbols: true });
      if (res && res.ok && res.password) {
        el.vePassword.value = res.password;
        setVaultPeek(el.vePassword, true);
        renderVaultStrength(el.veStrength, res.password);
        toast('已生成 16 位随机强密码');
      }
    });
  }

  if (el.vaultEntryForm) {
    el.vaultEntryForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      const submitBtn = el.vaultEntryForm.querySelector('button[type="submit"]');
      if (submitBtn && submitBtn.disabled) return;
      const payload = {
        id: vaultEditingId || undefined,
        title: el.veTitle ? el.veTitle.value.trim() : '',
        category: el.veCategory ? el.veCategory.value : '其他',
        url: el.veUrl ? el.veUrl.value.trim() : '',
        username: el.veUsername ? el.veUsername.value.trim() : '',
        password: el.vePassword ? el.vePassword.value : '',
        note: el.veNote ? el.veNote.value.trim() : '',
        favorite: Boolean(el.veFavorite && el.veFavorite.checked),
      };
      if (!payload.title) {
        toast('请填写平台 / 名称');
        if (el.veTitle) el.veTitle.focus();
        return;
      }
      const isEdit = Boolean(vaultEditingId);
      if (submitBtn) submitBtn.disabled = true;
      let res = null;
      try {
        res = await bridge.vaultSaveEntry(payload);
      } catch (_) {}
      if (submitBtn) submitBtn.disabled = false;
      if (res && res.ok) {
        vaultStatus = res.status;
        vaultEntries = res.entries || [];
        closeVaultEntryModal();
        renderVaultView();
        toast(isEdit ? '已更新并重新加密' : '已加密保存');
      } else {
        toast((res && res.error) || '保存失败');
      }
    });
  }

  if (el.vaultSearch) {
    el.vaultSearch.addEventListener('input', renderVaultEntries);
  }
  if (el.vaultCats) {
    el.vaultCats.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-vault-cat]');
      if (!btn) return;
      vaultFilterCat = btn.dataset.vaultCat || 'ALL';
      renderVaultEntries();
    });
  }

  if (el.vaultList) {
    el.vaultList.addEventListener('click', async (event) => {
      if (event.target.closest('[data-vault-new]')) {
        openVaultEntryModal(null);
        return;
      }
      const favBtn = event.target.closest('[data-ve-fav]');
      if (favBtn) {
        const item = vaultEntries.find((e) => e.id === favBtn.dataset.veFav);
        if (!item) return;
        const res = await bridge.vaultSaveEntry({ ...item, favorite: !item.favorite });
        if (res && res.ok) {
          vaultStatus = res.status;
          vaultEntries = res.entries || [];
          renderVaultView();
        }
        return;
      }
      const toggleBtn = event.target.closest('[data-ve-toggle]');
      if (toggleBtn) {
        const id = toggleBtn.dataset.veToggle;
        if (vaultRevealedIds.has(id)) vaultRevealedIds.delete(id);
        else vaultRevealedIds.add(id);
        renderVaultEntries();
        return;
      }
      const copyBtn = event.target.closest('[data-ve-copy-user], [data-ve-copy-pwd]');
      if (copyBtn) {
        const isPwd = copyBtn.hasAttribute('data-ve-copy-pwd');
        const item = vaultEntries.find((e) => e.id === (isPwd ? copyBtn.dataset.veCopyPwd : copyBtn.dataset.veCopyUser));
        const text = item ? (isPwd ? item.password : item.username) : '';
        if (!text) return;
        const res = await bridge.vaultCopySecret(text);
        if (!res || !res.ok) {
          toast((res && res.error) || '复制失败');
          return;
        }
        copyBtn.innerHTML = VAULT_ICONS.check;
        copyBtn.classList.add('is-done');
        setTimeout(() => {
          if (!copyBtn.isConnected) return;
          copyBtn.innerHTML = VAULT_ICONS.copy;
          copyBtn.classList.remove('is-done');
        }, 1500);
        toast(`${isPwd ? '密码' : '账号'}已复制，${res.clearAfterSec || 20} 秒后自动清空剪贴板`);
        return;
      }
      const openBtn = event.target.closest('[data-ve-open]');
      if (openBtn) {
        const url = vaultNormUrl(openBtn.dataset.veOpen);
        if (url && bridge.openExternal) bridge.openExternal(url);
        return;
      }
      const editBtn = event.target.closest('[data-ve-edit]');
      if (editBtn) {
        const item = vaultEntries.find((e) => e.id === editBtn.dataset.veEdit);
        if (item) openVaultEntryModal(item);
        return;
      }
      const delBtn = event.target.closest('[data-ve-del]');
      if (delBtn) {
        const item = vaultEntries.find((e) => e.id === delBtn.dataset.veDel);
        if (!item) return;
        if (!window.confirm(`确定删除「${item.title}」吗？删除后无法恢复。`)) return;
        const res = await bridge.vaultDeleteEntry(item.id);
        if (res && res.ok) {
          vaultStatus = res.status;
          vaultEntries = res.entries || [];
          vaultRevealedIds.delete(item.id);
          renderVaultView();
          toast('已删除并重新加密');
        } else {
          toast((res && res.error) || '删除失败');
        }
      }
    });
  }

  loadVaultStatus();
  initProjectRulesAndReportUi();
}

/* ---------------- 项目扫描规则与跨电脑进度汇报 ---------------- */

let projRulesRootsDraft = [];

function renderScanRootsDraft() {
  if (!el.prRootsList) return;
  if (!projRulesRootsDraft.length) {
    el.prRootsList.innerHTML = '<div class="empty">暂未配置目录</div>';
    return;
  }
  el.prRootsList.innerHTML = projRulesRootsDraft
    .map(
      (dir, idx) => `<div class="proj-root-item">
        <span>${escapeHtml(dir)}</span>
        ${projRulesRootsDraft.length > 1 ? `<button class="ghost-btn" type="button" data-pr-rm-root="${idx}">移除</button>` : '<span class="card-hint">默认主目录</span>'}
      </div>`
    )
    .join('');
}

async function openProjectRulesModal() {
  if (!needBridge('查看扫描规则') || !bridge.projectsConfigGet) return;
  const res = await bridge.projectsConfigGet();
  if (!res || !res.ok || !res.config) {
    toast((res && res.error) || '读取扫描规则失败');
    return;
  }
  const cfg = res.config;
  projRulesRootsDraft = Array.isArray(cfg.scanRoots) ? [...cfg.scanRoots] : [];
  if (el.prDeviceName) el.prDeviceName.value = cfg.deviceName || '';
  if (el.prParseMd) el.prParseMd.checked = cfg.parseMarkdownTasks !== false;
  if (el.prParseHandoff) el.prParseHandoff.checked = cfg.parseHandoffDocs !== false;
  if (el.prIgnoreDirs) el.prIgnoreDirs.value = (cfg.ignoreDirs || []).join(', ');
  renderScanRootsDraft();

  if (el.prRulesDoc && Array.isArray(res.rules)) {
    el.prRulesDoc.innerHTML = res.rules
      .map(
        (r) => `<div class="proj-rule-item">
          <strong>${escapeHtml(r.tier)}（${escapeHtml(r.files)}）</strong>
          <span>${escapeHtml(r.rule)}</span>
        </div>`
      )
      .join('');
  }
  if (el.projRulesModal) el.projRulesModal.hidden = false;
}

function getReportFilterOptions() {
  return {
    deviceFilter: el.prpDevice ? el.prpDevice.value : 'ALL',
    windowDays: el.prpWindow ? Number(el.prpWindow.value) || 0 : 0,
    statusFilter: el.prpStatus ? el.prpStatus.value : 'ALL',
  };
}

async function refreshProjectReportModal(populateDevices = false) {
  if (!bridge || !bridge.projectsReport) return;
  const res = await bridge.projectsReport(getReportFilterOptions());
  if (!res || !res.ok || !res.report) {
    toast((res && res.error) || '生成进度汇报失败');
    return;
  }
  const rep = res.report;
  if (populateDevices && el.prpDevice) {
    const prevVal = el.prpDevice.value || 'ALL';
    const opts = [
      '<option value="ALL">全部电脑汇总</option>',
      ...(rep.devices || []).map((dn) => `<option value="${escapeHtml(dn)}">仅看设备：${escapeHtml(dn)}</option>`),
      '<option value="UNBOUND">仅看云端/手工台账</option>',
    ];
    el.prpDevice.innerHTML = opts.join('');
    el.prpDevice.value = Array.from(el.prpDevice.options).some((o) => o.value === prevVal) ? prevVal : 'ALL';
  }
  if (el.prpKpis && rep.stats) {
    const s = rep.stats;
    el.prpKpis.innerHTML = [
      kpiNode('汇总项目', String(s.total), `均进度 ${s.avgProgress}%`),
      kpiNode('已完成 / 进行中', `${s.doneCount} / ${s.doingCount}`, `洽谈 ${s.talkCount}`),
      kpiNode('子任务完成', `${s.doneSubs}/${s.totalSubs}`, `对接文件 ${s.bridgedCount}`),
      kpiNode('卡点 / 个人待办', `${s.blockedCount} / ${s.openPersonalCount}`, '需推进关注'),
    ].join('');
  }
  if (el.prpPreview) el.prpPreview.value = rep.markdown || '';
}

function initProjectRulesAndReportUi() {
  if (el.projDeviceTabs) {
    el.projDeviceTabs.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-proj-dev]');
      if (!btn) return;
      projDeviceFilter = btn.dataset.projDev || 'ALL';
      renderProjects();
    });
  }

  if (el.btnProjRules) {
    el.btnProjRules.addEventListener('click', () => openProjectRulesModal());
  }
  const closeRules = () => {
    if (el.projRulesModal) el.projRulesModal.hidden = true;
  };
  if (el.btnPrClose) el.btnPrClose.addEventListener('click', closeRules);
  if (el.btnPrCancel) el.btnPrCancel.addEventListener('click', closeRules);
  if (el.projRulesModal) {
    el.projRulesModal.addEventListener('click', (event) => {
      if (event.target === el.projRulesModal) closeRules();
    });
  }

  if (el.btnPrAddRoot) {
    el.btnPrAddRoot.addEventListener('click', async () => {
      if (!needBridge('添加扫描目录') || !bridge.projectsAddRoot) return;
      const res = await bridge.projectsAddRoot();
      if (!res || res.canceled) return;
      if (res.ok && res.config) {
        projRulesRootsDraft = [...(res.config.scanRoots || [])];
        renderScanRootsDraft();
        if (res.scan && res.scan.kanban) {
          kanbanData = res.scan.kanban;
          renderKanban();
          renderProjects();
        }
        toast('已添加目录并完成扫描');
      } else {
        toast((res && res.error) || '添加目录失败');
      }
    });
  }

  if (el.prRootsList) {
    el.prRootsList.addEventListener('click', (event) => {
      const btn = event.target.closest('[data-pr-rm-root]');
      if (!btn) return;
      const idx = Number(btn.dataset.prRmRoot);
      if (!Number.isInteger(idx) || projRulesRootsDraft.length <= 1) return;
      projRulesRootsDraft.splice(idx, 1);
      renderScanRootsDraft();
    });
  }

  if (el.projRulesForm) {
    el.projRulesForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (!needBridge('保存扫描规则') || !bridge.projectsConfigSave) return;
      const ignoreDirs = (el.prIgnoreDirs ? el.prIgnoreDirs.value : '')
        .split(/[,，\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const res = await bridge.projectsConfigSave({
        deviceName: el.prDeviceName ? el.prDeviceName.value.trim() : '',
        scanRoots: projRulesRootsDraft,
        parseMarkdownTasks: Boolean(el.prParseMd && el.prParseMd.checked),
        parseHandoffDocs: Boolean(el.prParseHandoff && el.prParseHandoff.checked),
        ignoreDirs,
      });
      if (res && res.ok) {
        if (res.scan && res.scan.kanban) {
          kanbanData = res.scan.kanban;
          renderKanban();
          renderProjects();
        }
        closeRules();
        toast(`规则已保存，共扫描 ${res.scan ? res.scan.totalDirs || 0 : 0} 个项目`);
      } else {
        toast((res && res.error) || '保存规则失败');
      }
    });
  }

  if (el.btnProjReport) {
    el.btnProjReport.addEventListener('click', async () => {
      if (!needBridge('生成进度汇报')) return;
      if (el.projReportModal) el.projReportModal.hidden = false;
      await refreshProjectReportModal(true);
    });
  }
  if (el.btnPrpClose) {
    el.btnPrpClose.addEventListener('click', () => {
      if (el.projReportModal) el.projReportModal.hidden = true;
    });
  }
  if (el.projReportModal) {
    el.projReportModal.addEventListener('click', (event) => {
      if (event.target === el.projReportModal) el.projReportModal.hidden = true;
    });
  }
  [el.prpDevice, el.prpWindow, el.prpStatus].forEach((sel) => {
    if (sel) sel.addEventListener('change', () => refreshProjectReportModal(false));
  });

  if (el.btnPrpCopy) {
    el.btnPrpCopy.addEventListener('click', async () => {
      if (!bridge || !bridge.projectsExportReport) return;
      const res = await bridge.projectsExportReport({ format: 'copy', options: getReportFilterOptions() });
      toast(res && res.ok ? '已复制跨电脑进度汇报（Markdown）到剪贴板' : (res && res.error) || '复制失败');
    });
  }
  if (el.btnPrpExportMd) {
    el.btnPrpExportMd.addEventListener('click', async () => {
      if (!bridge || !bridge.projectsExportReport) return;
      const res = await bridge.projectsExportReport({ format: 'md', options: getReportFilterOptions() });
      if (res && res.canceled) return;
      toast(res && res.ok ? '已导出 Markdown 进度汇报' : (res && res.error) || '导出失败');
    });
  }
  if (el.btnPrpExportCsv) {
    el.btnPrpExportCsv.addEventListener('click', async () => {
      if (!bridge || !bridge.projectsExportReport) return;
      const res = await bridge.projectsExportReport({ format: 'csv', options: getReportFilterOptions() });
      if (res && res.canceled) return;
      toast(res && res.ok ? '已导出 CSV 项目进度明细表' : (res && res.error) || '导出失败');
    });
  }
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', boot);
} else {
  boot();
}
