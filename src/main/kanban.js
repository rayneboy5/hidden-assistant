'use strict';

/**
 * 项目与任务看板的数据层（%APPDATA%/deepseek-floatball/kanban.json，Schema v3）。
 *
 * 彻底解耦 + 按需可选联动：
 *   - projects[]：项目管理（状态、进度模式 manual/subtasks、推进阶段、下一步、卡点、项目子任务 subtasks[]、附带汇报资料）
 *   - tasks[]   ：个人工作任务看板三列（todo / doing / done），默认独立；仅在新建任务时显式勾选联动才带 projectId
 *   - archived[]：归档 / 不迁移重启项台账
 *
 * 兼容 v1 / v2：自动将旧版嵌套卡片或按 projectId 混入看板的项目任务归位回各自项目的 subtasks[]，不倒灌任务看板。
 */

const fs = require('fs');
const path = require('path');

const VALID_STATUSES = new Set(['进行中', '洽谈', '待验收', '已完成']);
const VALID_TASK_STATUSES = new Set(['todo', 'doing', 'done']);
const VALID_PRIORITIES = new Set(['high', 'normal', 'low']);
const VALID_TONES = new Set(['', 'warn', 'red', 'gray']);
const VALID_REPORT_TYPES = new Set([
  'url',
  'docx',
  'pptx',
  'xlsx',
  'pdf',
  'html',
  'md',
  'csv',
  'txt',
  'dir',
  'file',
]);

function clampProgress(val) {
  const n = Math.round(Number(val));
  if (!Number.isFinite(n)) return 0;
  return Math.max(0, Math.min(100, n));
}

function makeCardId() {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function makeProjectId() {
  return `p${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function makeReportId() {
  return `r${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function makeAttachmentId() {
  return `a${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
}

function normalizeAttachment(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const dataUrl = String(src.dataUrl || '').trim();
  if (!dataUrl.startsWith('data:image/') || dataUrl.length > 800000) return null;
  return {
    id: String(src.id || '').trim() || makeAttachmentId(),
    name: String(src.name || '').trim().slice(0, 80) || '图片附件',
    dataUrl,
    createdAt: String(src.createdAt || '').trim() || new Date().toISOString().slice(0, 10),
  };
}

function inferReportType(target) {
  const value = String(target || '').trim();
  if (!value) return 'file';
  if (/^https?:\/\//i.test(value)) return 'url';
  const ext = path.extname(value).toLowerCase();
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

function normalizeReport(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const target = String(src.path || src.url || '').trim();
  const typeRaw = String(src.type || '').trim().toLowerCase();
  const titleRaw = String(src.title || src.name || '').trim();
  return {
    id: String(src.id || '').trim() || makeReportId(),
    title: titleRaw || (target ? path.basename(target) || target : '未命名资料'),
    path: target,
    type: VALID_REPORT_TYPES.has(typeRaw) ? typeRaw : inferReportType(target),
    note: String(src.note || '').trim(),
    updatedAt: String(src.updatedAt || '').trim() || new Date().toISOString().slice(0, 10),
  };
}

function normalizeTask(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const statusRaw = String(src.status || '').trim();
  const resolvedStatus = VALID_TASK_STATUSES.has(statusRaw) ? statusRaw : (src.done ? 'done' : 'todo');
  const toneRaw = String(src.tone || '').trim();
  const prioRaw = String(src.priority || '').trim();
  const inferredPrio = toneRaw === 'red' || toneRaw === 'warn' ? 'high' : 'normal';
  const attachments = Array.isArray(src.attachments)
    ? src.attachments.map(normalizeAttachment).filter(Boolean).slice(0, 6)
    : [];
  return {
    id: String(src.id || '').trim() || makeCardId(),
    title: String(src.title || '').trim() || '未命名任务',
    desc: String(src.desc || '').trim(),
    status: resolvedStatus,
    projectId: String(src.projectId || '').trim(),
    priority: VALID_PRIORITIES.has(prioRaw) ? prioRaw : inferredPrio,
    tag: String(src.tag || '').trim(),
    tone: VALID_TONES.has(toneRaw) ? toneRaw : '',
    when: String(src.when || '').trim(),
    createdAt: String(src.createdAt || '').trim() || new Date().toISOString().slice(0, 10),
    attachments,
  };
}

function normalizeProject(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const statusRaw = String(src.status || '').trim();
  const code = String(src.code || '').trim() || 'TASK';
  const modeRaw = String(src.progressMode || '').trim();
  // 旧版 'auto' 是与全局看板强制绑定的模式；升级后统一转为 'manual' 保留原有手工进度基线
  const progressMode = modeRaw === 'subtasks' ? 'subtasks' : 'manual';
  const baseProgress =
    src.manualProgress !== undefined ? clampProgress(src.manualProgress) : clampProgress(src.progress);
  const toSubtasks = (arr) =>
    Array.isArray(arr)
      ? arr.map((item) => normalizeTask({ ...(item && typeof item === 'object' ? item : {}), projectId: '' }))
      : [];
  const toReports = (arr) =>
    Array.isArray(arr) ? arr.map(normalizeReport).filter((r) => Boolean(r.path)) : [];
  const toDevices = (map) => {
    if (!map || typeof map !== 'object' || Array.isArray(map)) return {};
    const out = {};
    for (const [k, v] of Object.entries(map)) {
      if (!v || typeof v !== 'object') continue;
      const devId = String(v.deviceId || k || '').trim();
      if (!devId) continue;
      out[devId] = {
        deviceId: devId,
        deviceName: String(v.deviceName || devId).trim().slice(0, 60),
        dirPath: String(v.dirPath || '').trim(),
        lastScanAt: String(v.lastScanAt || '').trim(),
        updatedAt: String(v.updatedAt || '').trim(),
      };
    }
    return out;
  };
  return {
    id: String(src.id || '').trim() || code || makeProjectId(),
    code,
    name: String(src.name || '').trim() || '未命名项目',
    status: VALID_STATUSES.has(statusRaw) ? statusRaw : '进行中',
    progressMode,
    manualProgress: baseProgress,
    progress: clampProgress(src.progress !== undefined ? src.progress : baseProgress),
    stage: String(src.stage || '').trim(),
    nextStep: String(src.nextStep || '').trim(),
    blocker: String(src.blocker || '').trim(),
    updatedAt: String(src.updatedAt || '').trim() || new Date().toISOString().slice(0, 10),
    dirPath: String(src.dirPath || '').trim(),
    bridgePath: String(src.bridgePath || '').trim(),
    hasBridgeFile: Boolean(src.hasBridgeFile),
    gitRemoteUrl: String(src.gitRemoteUrl || '').trim(),
    source: src.source === 'local-scan' ? 'local-scan' : 'manual',
    detectedBy: String(src.detectedBy || '').trim(),
    lastDevice: String(src.lastDevice || '').trim(),
    devices: toDevices(src.devices),
    subtasks: toSubtasks(src.subtasks),
    reports: toReports(src.reports),
  };
}

function normalizeArchived(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    code: String(src.code || '').trim(),
    name: String(src.name || '').trim(),
    disposition: String(src.disposition || '').trim(),
    note: String(src.note || '').trim(),
  };
}

function recomputeProjectProgress(projects) {
  return (projects || []).map((p) => {
    const subtasks = Array.isArray(p.subtasks) ? p.subtasks : [];
    let progress = clampProgress(p.manualProgress);
    if (p.progressMode === 'subtasks' && subtasks.length > 0) {
      const done = subtasks.filter((t) => t && t.status === 'done').length;
      progress = Math.round((done / subtasks.length) * 100);
    }
    return {
      ...p,
      progress,
    };
  });
}

function normalizeData(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const rawProjects = Array.isArray(src.projects) ? src.projects : [];
  const projects = rawProjects.map(normalizeProject);
  const projMap = new Map(projects.map((p) => [p.id, p]));
  const hasAnySubtasks = rawProjects.some((rp) => rp && Array.isArray(rp.subtasks));

  let tasks = [];
  if (!Array.isArray(src.tasks)) {
    // 从 v1 嵌套格式迁移：project.todo / doing / done -> 各自项目的 subtasks[]，不写入任务看板
    for (let i = 0; i < rawProjects.length; i += 1) {
      const rp = rawProjects[i];
      const normP = projects[i];
      if (!rp || typeof rp !== 'object' || !normP) continue;
      if (normP.subtasks.length > 0) continue;
      for (const col of ['todo', 'doing', 'done']) {
        const list = Array.isArray(rp[col]) ? rp[col] : [];
        for (const c of list) {
          normP.subtasks.push(
            normalizeTask({
              ...(c && typeof c === 'object' ? c : {}),
              status: col,
              projectId: '',
            })
          );
        }
      }
    }
  } else if (Number(src.version) === 2 && !hasAnySubtasks) {
    // 从 v2 迁移：将带有效 projectId 的任务归位回各自项目的 subtasks[]，任务看板仅留个人日常事项
    for (const t of src.tasks) {
      const nt = normalizeTask(t);
      const targetProj = nt.projectId ? projMap.get(nt.projectId) : null;
      if (targetProj) {
        targetProj.subtasks.push({ ...nt, projectId: '' });
      } else {
        tasks.push({ ...nt, projectId: '' });
      }
    }
  } else {
    tasks = src.tasks.map((t) => {
      const nt = normalizeTask(t);
      if (nt.projectId && !projMap.has(nt.projectId)) nt.projectId = '';
      return nt;
    });
  }

  const archived = Array.isArray(src.archived) ? src.archived.map(normalizeArchived) : [];
  const syncedProjects = recomputeProjectProgress(projects);
  const hasContent = syncedProjects.length > 0 || tasks.length > 0 || archived.length > 0;
  const rawUpdatedAt = String(src.updatedAt || '').trim();

  return {
    version: 3,
    updatedAt: rawUpdatedAt || (hasContent ? new Date().toISOString() : ''),
    projects: syncedProjects,
    tasks,
    archived,
  };
}

function createKanbanStore(options) {
  const opts = options || {};
  const userDataDir = opts.userDataDir || process.cwd();
  const pollMs = Math.max(1000, Number(opts.pollMs) || 5000);
  const filePath = path.join(userDataDir, 'kanban.json');

  const listeners = new Set();
  let timer = null;
  let lastMtimeMs = 0;

  function readMtimeMs() {
    try {
      return fs.statSync(filePath).mtimeMs || 0;
    } catch (_) {
      return 0;
    }
  }

  function load() {
    try {
      if (!fs.existsSync(filePath)) {
        lastMtimeMs = 0;
        const empty = normalizeData({});
        return { ok: true, filePath, exists: false, ...empty };
      }
      const rawText = fs.readFileSync(filePath, 'utf8');
      lastMtimeMs = readMtimeMs();
      const parsed = JSON.parse(rawText);
      const data = normalizeData(parsed);
      return { ok: true, filePath, exists: true, ...data };
    } catch (err) {
      const empty = normalizeData({});
      return {
        ok: false,
        filePath,
        exists: fs.existsSync(filePath),
        error: (err && err.message) || '读取 kanban.json 失败',
        ...empty,
      };
    }
  }

  function emit(snapshot) {
    for (const fn of listeners) {
      try {
        fn(snapshot);
      } catch (_) {
        /* 单个监听异常不影响其余监听 */
      }
    }
  }

  function writeAtomic(text) {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmpPath = `${filePath}.tmp`;
    fs.writeFileSync(tmpPath, text, 'utf8');
    try {
      fs.renameSync(tmpPath, filePath);
    } catch (_) {
      fs.writeFileSync(filePath, text, 'utf8');
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch (_) {}
    }
  }

  function save(payload, options = {}) {
    const data = normalizeData(payload);
    if (!options.preserveUpdatedAt || !data.updatedAt) {
      data.updatedAt = new Date().toISOString();
    }
    const text = JSON.stringify(data, null, 2) + '\n';
    try {
      writeAtomic(text);
      lastMtimeMs = readMtimeMs();
      const snapshot = { ok: true, filePath, exists: true, ...data };
      emit(snapshot);
      return snapshot;
    } catch (err) {
      return {
        ok: false,
        filePath,
        error: (err && err.message) || '保存 kanban.json 失败',
        ...data,
      };
    }
  }

  function checkExternalChange() {
    const currentMtime = readMtimeMs();
    if (!currentMtime || currentMtime === lastMtimeMs) return;
    const snap = load();
    if (snap.ok) emit(snap);
  }

  function start() {
    lastMtimeMs = readMtimeMs();
    if (timer) return;
    timer = setInterval(checkExternalChange, pollMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  }

  function stop() {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
  }

  function onChange(fn) {
    if (typeof fn === 'function') listeners.add(fn);
    return () => listeners.delete(fn);
  }

  return {
    getFilePath: () => filePath,
    load,
    save,
    start,
    stop,
    onChange,
  };
}

module.exports = {
  createKanbanStore,
  normalizeData,
  normalizeProject,
  normalizeTask,
  normalizeReport,
  inferReportType,
  recomputeProjectProgress,
};
