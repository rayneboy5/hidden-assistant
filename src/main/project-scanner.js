'use strict';

/*
 * 本地 AI 项目目录扫描与工作台对接文件（workbench-project.json）读写模块
 * Schema: saint-workbench-project/v1
 */
const fs = require('fs');
const path = require('path');

const BRIDGE_FILENAME = 'workbench-project.json';
const BRIDGE_SCHEMA = 'saint-workbench-project/v1';

const IGNORE_DIRS = new Set([
  'node_modules',
  '.git',
  '.svn',
  'dist',
  'build',
  'out',
  '.next',
  '__pycache__',
  '.venv',
  'venv',
  '.workbuddy',
  '.idea',
  '.vscode',
]);

const DEFAULT_ROOT_WIN = 'D:\\AI项目';
const DEFAULT_ROOT_LINUX = '/mnt/d/AI项目';

function defaultProjectsRoot() {
  if (process.platform === 'win32') return DEFAULT_ROOT_WIN;
  return fs.existsSync(DEFAULT_ROOT_LINUX) ? DEFAULT_ROOT_LINUX : DEFAULT_ROOT_WIN;
}

function configPath(app) {
  return path.join(app.getPath('userData'), 'projects-scan-config.json');
}

function getProjectsRoot(app) {
  try {
    const file = configPath(app);
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const saved = String((raw && raw.projectsRoot) || '').trim();
      if (saved) return saved;
    }
  } catch {
    // ignore invalid config
  }
  return defaultProjectsRoot();
}

function setProjectsRoot(app, nextRoot) {
  const clean = String(nextRoot || '').trim() || defaultProjectsRoot();
  const file = configPath(app);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ projectsRoot: clean, updatedAt: new Date().toISOString() }, null, 2), 'utf8');
  return clean;
}

function safeReadJson(filePath) {
  try {
    const text = fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function formatDate(ms) {
  const d = new Date(ms || Date.now());
  if (Number.isNaN(d.getTime())) return new Date().toISOString().slice(0, 10);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function normalizeKanbanStatus(val, progress) {
  const s = String(val || '').trim();
  if (s === '已完成' || s === '已交付' || s === 'done' || s === 'completed') return '已完成';
  if (s === '待验收' || s === '验收中' || s === 'review') return '待验收';
  if (s === '洽谈' || s === '待启动' || s === '规划中' || s === '暂停' || s === 'todo') return '洽谈';
  if (s === '进行中' || s === 'in_progress' || s === 'active') return '进行中';
  if (Number(progress) >= 100) return '已完成';
  return '进行中';
}

function clampProgress(n, subtasks) {
  const list = Array.isArray(subtasks) ? subtasks : [];
  if (list.length > 0 && (n === undefined || n === null || n === '')) {
    const done = list.filter((s) => s && (s.status === 'done' || s.done)).length;
    return Math.round((done / list.length) * 100);
  }
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.max(0, Math.min(100, Math.round(num)));
}

function resolveReportPath(dirPath, rawPath) {
  const p = String(rawPath || '').trim();
  if (!p) return '';
  if (/^(https?:|file:)/i.test(p)) return p;
  if (/^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/')) return p;
  return path.join(dirPath, p);
}

function serializeReportPath(dirPath, rawPath) {
  const p = String(rawPath || '').trim();
  if (!p || !dirPath) return p;
  try {
    const rel = path.relative(dirPath, p);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return rel.replace(/\\/g, '/');
    }
  } catch {
    // ignore
  }
  return p;
}

function makeScannedId(dirName) {
  const clean = String(dirName || '')
    .trim()
    .replace(/[^\w\u4e00-\u9fa5-]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `dir:${clean || 'project'}`;
}

function makeShortCode(dirName, idx) {
  const m = String(dirName || '').trim().match(/^([A-Za-z]\d+|\d{2,4})/);
  if (m) return m[1].toUpperCase().slice(0, 6);
  return `D${String((idx || 0) + 1).padStart(2, '0')}`;
}

function readQuickGitRemote(dirPath) {
  try {
    const cfgFile = path.join(dirPath, '.git', 'config');
    if (!fs.existsSync(cfgFile)) return '';
    const cfgText = fs.readFileSync(cfgFile, 'utf8');
    const originBlock = cfgText.match(/\[remote\s+"origin"\]([\s\S]*?)(?:\n\[|$)/);
    const anyRemote = originBlock || cfgText.match(/\[remote\s+"[^"]+"\]([\s\S]*?)(?:\n\[|$)/);
    if (!anyRemote) return '';
    const m = anyRemote[1].match(/^\s*url\s*=\s*(.+)$/m);
    return m && m[1] ? m[1].trim() : '';
  } catch {
    return '';
  }
}

function inspectDirFallback(dirPath, dirName, dirStat, index) {
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const visible = entries.filter((e) => !e.name.startsWith('.') && !IGNORE_DIRS.has(e.name));
  const files = visible.filter((e) => e.isFile());
  const subdirs = visible.filter((e) => e.isDirectory());

  let latestMtime = dirStat ? dirStat.mtimeMs : Date.now();
  const reports = [];
  let readmeSnippet = '';

  for (const f of files.slice(0, 50)) {
    const full = path.join(dirPath, f.name);
    try {
      const st = fs.statSync(full);
      if (st.mtimeMs > latestMtime) latestMtime = st.mtimeMs;
    } catch {
      // ignore
    }
    const ext = path.extname(f.name).toLowerCase();
    if (/^readme(\.|$)/i.test(f.name) && !readmeSnippet) {
      try {
        const lines = fs.readFileSync(full, 'utf8')
          .split(/\r?\n/)
          .map((l) => l.replace(/^[#>*\-\s`]+/, '').trim())
          .filter(Boolean);
        readmeSnippet = lines.slice(0, 2).join(' · ').slice(0, 110);
      } catch {
        // ignore
      }
      reports.push({ id: `rep-${reports.length + 1}`, title: f.name, path: full });
    } else if (['.md', '.html', '.htm', '.docx', '.xlsx', '.pdf', '.pptx'].includes(ext) && reports.length < 6) {
      reports.push({ id: `rep-${reports.length + 1}`, title: f.name, path: full });
    }
  }

  const pkgPath = path.join(dirPath, 'package.json');
  const pkg = fs.existsSync(pkgPath) ? safeReadJson(pkgPath) : null;
  const handoffPath = path.join(dirPath, '.ai-handoff', '00_PROJECT.md');
  const hasHandoff = fs.existsSync(handoffPath);
  if (hasHandoff && reports.length < 6) {
    reports.unshift({ id: 'rep-handoff', title: '.ai-handoff/00_PROJECT.md', path: handoffPath });
  }

  const hasGit = entries.some((e) => e.name === '.git' && e.isDirectory());
  const hasCode = Boolean(pkg) || visible.some((e) => /\.(js|ts|py|html|vue|tsx|jsx|go|rs)$/i.test(e.name))
    || subdirs.some((d) => ['src', 'app', 'scripts', 'docs'].includes(d.name.toLowerCase()));

  let progress = 10;
  if (visible.length === 0) progress = 0;
  else if (hasCode && reports.length > 0 && hasGit) progress = 55;
  else if (hasCode || reports.length > 0) progress = 30;
  else if (subdirs.length > 0) progress = 20;

  let stageText = `目录扫描（${files.length} 文件 / ${subdirs.length} 子目录，待生成 ${BRIDGE_FILENAME}）`;
  if (pkg && pkg.description) stageText = String(pkg.description).trim().slice(0, 120);
  else if (readmeSnippet) stageText = readmeSnippet;

  return {
    id: makeScannedId(dirName),
    code: makeShortCode(dirName, index),
    name: dirName,
    status: progress > 0 ? '进行中' : '洽谈',
    progressMode: 'manual',
    manualProgress: progress,
    progress,
    stage: stageText,
    nextStep: `生成并维护 ${BRIDGE_FILENAME} 对接文件`,
    blocker: '',
    updatedAt: formatDate(latestMtime),
    subtasks: [],
    reports,
    dirPath,
    bridgePath: path.join(dirPath, BRIDGE_FILENAME),
    hasBridgeFile: false,
    gitRemoteUrl: readQuickGitRemote(dirPath),
    source: 'local-scan',
  };
}

function readBridgeProject(dirPath, dirName, dirStat, index) {
  const bridgePath = path.join(dirPath, BRIDGE_FILENAME);
  if (!fs.existsSync(bridgePath)) return null;
  const raw = safeReadJson(bridgePath);
  if (!raw) return null;

  let mtime = dirStat ? dirStat.mtimeMs : Date.now();
  try {
    const st = fs.statSync(bridgePath);
    if (st.mtimeMs > mtime) mtime = st.mtimeMs;
  } catch {
    // ignore
  }

  const subtasks = Array.isArray(raw.subtasks)
    ? raw.subtasks.map((s, idx) => {
        if (typeof s === 'string') return { id: `sub-${idx + 1}`, title: s, status: 'todo' };
        const stRaw = String((s && s.status) || '').trim();
        const status = (stRaw === 'done' || stRaw === 'doing' || stRaw === 'todo')
          ? stRaw
          : (s && s.done ? 'done' : 'todo');
        return {
          id: String((s && s.id) || `sub-${idx + 1}`),
          title: String((s && (s.title || s.name)) || '').trim(),
          status,
          desc: String((s && s.desc) || '').trim(),
        };
      }).filter((s) => s.title)
    : [];

  const progress = clampProgress(raw.progress, subtasks);
  const progressMode = raw.progressMode === 'manual' ? 'manual' : (subtasks.length > 0 ? 'subtasks' : 'manual');
  const status = normalizeKanbanStatus(raw.status || raw.stage, progress);
  const reports = Array.isArray(raw.reports)
    ? raw.reports.map((r, idx) => ({
        id: String((r && r.id) || `rep-${idx + 1}`),
        title: String((r && (r.title || r.name)) || '资料').trim(),
        path: resolveReportPath(dirPath, r && (r.path || r.url || r.file)),
        note: String((r && r.note) || '').trim(),
      })).filter((r) => r.path)
    : [];

  return {
    id: String(raw.id || makeScannedId(dirName)).trim(),
    code: String(raw.code || makeShortCode(dirName, index)).trim(),
    name: String(raw.name || dirName).trim(),
    status,
    progressMode,
    manualProgress: progress,
    progress: progressMode === 'subtasks' && subtasks.length > 0
      ? Math.round((subtasks.filter((t) => t.status === 'done').length / subtasks.length) * 100)
      : progress,
    stage: String(raw.stage || raw.summary || '').trim(),
    nextStep: String(raw.nextStep || '').trim(),
    blocker: String(raw.blocker || '').trim(),
    updatedAt: String(raw.updatedAt || formatDate(mtime)).slice(0, 10),
    subtasks,
    reports,
    dirPath,
    bridgePath,
    hasBridgeFile: true,
    gitRemoteUrl: String(raw.gitRemoteUrl || readQuickGitRemote(dirPath) || '').trim(),
    source: 'local-scan',
  };
}

function scanProjectsDir(rootDir) {
  const cleanRoot = String(rootDir || '').trim() || defaultProjectsRoot();
  if (!cleanRoot || !fs.existsSync(cleanRoot)) {
    return {
      ok: false,
      rootDir: cleanRoot,
      error: `目录不存在：${cleanRoot}`,
      projects: [],
      bridgeCount: 0,
      totalDirs: 0,
      scannedAt: new Date().toISOString(),
    };
  }

  let entries = [];
  try {
    entries = fs.readdirSync(cleanRoot, { withFileTypes: true });
  } catch (err) {
    return {
      ok: false,
      rootDir: cleanRoot,
      error: `无法读取目录：${err && err.message ? err.message : String(err)}`,
      projects: [],
      bridgeCount: 0,
      totalDirs: 0,
      scannedAt: new Date().toISOString(),
    };
  }

  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !IGNORE_DIRS.has(e.name));
  const projects = [];
  dirs.forEach((entry, idx) => {
    const dirPath = path.join(cleanRoot, entry.name);
    let stat = null;
    try {
      stat = fs.statSync(dirPath);
    } catch {
      return;
    }
    const bridged = readBridgeProject(dirPath, entry.name, stat, idx);
    if (bridged) projects.push(bridged);
    else projects.push(inspectDirFallback(dirPath, entry.name, stat, idx));
  });

  projects.sort((a, b) => {
    if (a.hasBridgeFile !== b.hasBridgeFile) return a.hasBridgeFile ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const bridgeCount = projects.filter((p) => p.hasBridgeFile).length;
  return {
    ok: true,
    rootDir: cleanRoot,
    projects,
    bridgeCount,
    totalDirs: projects.length,
    scannedAt: new Date().toISOString(),
  };
}

function sameDir(a, b) {
  if (!a || !b) return false;
  return path.normalize(String(a)).toLowerCase() === path.normalize(String(b)).toLowerCase();
}

function mergeScannedIntoKanban(kanbanData, scanResult) {
  const base = kanbanData && typeof kanbanData === 'object' ? { ...kanbanData } : {};
  const existingProjects = Array.isArray(base.projects) ? base.projects : [];
  const scanned = Array.isArray(scanResult && scanResult.projects) ? scanResult.projects : [];

  if (scanned.length === 0) {
    return { nextData: base, changed: false, added: 0, updated: 0 };
  }

  const nextProjects = existingProjects.map((p) => ({ ...p }));
  let added = 0;
  let updated = 0;

  for (const sc of scanned) {
    let idx = nextProjects.findIndex((p) => sameDir(p.dirPath, sc.dirPath));
    if (idx < 0) idx = nextProjects.findIndex((p) => p.id && sc.id && p.id === sc.id);
    if (idx < 0 && sc.hasBridgeFile) {
      idx = nextProjects.findIndex((p) => p.name && sc.name && p.name.trim() === sc.name.trim());
    }

    if (idx >= 0) {
      const prev = nextProjects[idx];
      if (sc.hasBridgeFile) {
        nextProjects[idx] = {
          ...prev,
          code: sc.code || prev.code,
          name: sc.name || prev.name,
          status: sc.status || prev.status,
          progressMode: sc.progressMode || prev.progressMode,
          manualProgress: sc.manualProgress,
          progress: sc.progress,
          stage: sc.stage || prev.stage,
          nextStep: sc.nextStep || prev.nextStep,
          blocker: sc.blocker !== undefined ? sc.blocker : (prev.blocker || ''),
          updatedAt: sc.updatedAt || prev.updatedAt,
          subtasks: sc.subtasks.length ? sc.subtasks : (prev.subtasks || []),
          reports: sc.reports && sc.reports.length ? sc.reports : (prev.reports || []),
          dirPath: sc.dirPath,
          bridgePath: sc.bridgePath,
          hasBridgeFile: true,
          gitRemoteUrl: sc.gitRemoteUrl || prev.gitRemoteUrl || '',
          source: prev.source === 'manual' ? 'manual' : 'local-scan',
        };
      } else {
        const hasManualSubtasks = Array.isArray(prev.subtasks) && prev.subtasks.length > 0;
        nextProjects[idx] = {
          ...prev,
          dirPath: sc.dirPath,
          bridgePath: sc.bridgePath,
          hasBridgeFile: false,
          gitRemoteUrl: sc.gitRemoteUrl || prev.gitRemoteUrl || '',
          source: prev.source || 'local-scan',
          updatedAt: sc.updatedAt || prev.updatedAt,
          manualProgress: hasManualSubtasks ? prev.manualProgress : sc.manualProgress,
          progress: hasManualSubtasks ? prev.progress : sc.progress,
          reports: (prev.reports && prev.reports.length) ? prev.reports : sc.reports,
          stage: prev.stage || sc.stage,
        };
      }
      updated += 1;
    } else {
      nextProjects.push(sc);
      added += 1;
    }
  }

  const changed = JSON.stringify(existingProjects) !== JSON.stringify(nextProjects);

  return {
    nextData: { ...base, projects: nextProjects },
    changed,
    added,
    updated,
  };
}

function writeBridgeFile(project, targetDir) {
  const dirPath = String(targetDir || (project && project.dirPath) || '').trim();
  if (!dirPath || !fs.existsSync(dirPath)) {
    return { ok: false, error: '项目本地目录不存在' };
  }
  const bridgePath = path.join(dirPath, BRIDGE_FILENAME);
  const existing = fs.existsSync(bridgePath) ? safeReadJson(bridgePath) : null;
  const subtasks = Array.isArray(project && project.subtasks)
    ? project.subtasks.map((s, idx) => {
        const status = (s && (s.status === 'done' || s.status === 'doing' || s.status === 'todo'))
          ? s.status
          : (s && s.done ? 'done' : 'todo');
        return {
          id: String((s && s.id) || `sub-${idx + 1}`),
          title: String((s && s.title) || '').trim(),
          done: status === 'done',
          status,
        };
      }).filter((s) => s.title)
    : [];
  const progress = clampProgress(project && project.progress, subtasks);
  const reports = Array.isArray(project && project.reports)
    ? project.reports.map((r, idx) => ({
        id: String((r && r.id) || `rep-${idx + 1}`),
        title: String((r && r.title) || '资料').trim(),
        path: serializeReportPath(dirPath, r && r.path),
      })).filter((r) => r.path)
    : [];

  const payload = {
    ...(existing && typeof existing === 'object' ? existing : {}),
    schema: BRIDGE_SCHEMA,
    id: String((project && project.id) || (existing && existing.id) || makeScannedId(path.basename(dirPath))).trim(),
    code: String((project && project.code) || (existing && existing.code) || makeShortCode(path.basename(dirPath), 0)).trim(),
    name: String((project && project.name) || path.basename(dirPath)).trim(),
    status: normalizeKanbanStatus(project && project.status, progress),
    progressMode: project && project.progressMode === 'subtasks' ? 'subtasks' : (subtasks.length > 0 ? 'subtasks' : 'manual'),
    progress,
    stage: String((project && project.stage) || '').trim(),
    nextStep: String((project && project.nextStep) || '').trim(),
    blocker: String((project && project.blocker) || '').trim(),
    gitRemoteUrl: String((project && project.gitRemoteUrl) || readQuickGitRemote(dirPath) || (existing && existing.gitRemoteUrl) || '').trim(),
    updatedAt: formatDate(Date.now()),
    subtasks,
    reports,
  };

  fs.writeFileSync(bridgePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { ok: true, bridgePath, dirPath, payload };
}

module.exports = {
  BRIDGE_FILENAME,
  BRIDGE_SCHEMA,
  defaultProjectsRoot,
  getProjectsRoot,
  setProjectsRoot,
  scanProjectsDir,
  mergeScannedIntoKanban,
  writeBridgeFile,
};
