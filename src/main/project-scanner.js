'use strict';

/*
 * 本地 AI 项目多目录扫描、工作台对接文件（workbench-project.json）、
 * Markdown / .ai-handoff 任务提取、多电脑设备标识与跨电脑进度汇报模块
 * Schema: saint-workbench-project/v1
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const BRIDGE_FILENAME = 'workbench-project.json';
const BRIDGE_SCHEMA = 'saint-workbench-project/v1';

const DEFAULT_IGNORE_DIRS = [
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
];

const DEFAULT_ROOT_WIN = 'D:\\AI项目';
const DEFAULT_ROOT_LINUX = '/mnt/d/AI项目';

function defaultProjectsRoot() {
  if (process.platform === 'win32') return DEFAULT_ROOT_WIN;
  return fs.existsSync(DEFAULT_ROOT_LINUX) ? DEFAULT_ROOT_LINUX : DEFAULT_ROOT_WIN;
}

function configPath(app) {
  return path.join(app.getPath('userData'), 'projects-scan-config.json');
}

function makeDeviceId() {
  const host = String(os.hostname() || 'pc').trim().toLowerCase();
  const hash = crypto.createHash('sha1').update(`${host}|${process.platform}|${os.userInfo().username || ''}`).digest('hex').slice(0, 8);
  return `dev-${hash}`;
}

function normalizeRootList(list, fallbackRoot) {
  const arr = Array.isArray(list) ? list : [];
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item || '').trim();
    if (!clean) continue;
    const key = path.normalize(clean).toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  if (!out.length && fallbackRoot) out.push(fallbackRoot);
  return out;
}

function normalizeIgnoreList(list) {
  const arr = Array.isArray(list) && list.length ? list : DEFAULT_IGNORE_DIRS;
  const seen = new Set();
  const out = [];
  for (const item of arr) {
    const clean = String(item || '').trim();
    if (!clean || seen.has(clean.toLowerCase())) continue;
    seen.add(clean.toLowerCase());
    out.push(clean);
  }
  return out.length ? out : [...DEFAULT_IGNORE_DIRS];
}

function getScanConfig(app) {
  const fallbackRoot = defaultProjectsRoot();
  const fallbackHost = String(os.hostname() || '本机电脑').trim();
  const base = {
    deviceId: makeDeviceId(),
    deviceName: fallbackHost,
    scanRoots: [fallbackRoot],
    parseMarkdownTasks: true,
    parseHandoffDocs: true,
    ignoreDirs: [...DEFAULT_IGNORE_DIRS],
    updatedAt: '',
  };
  try {
    const file = configPath(app);
    if (fs.existsSync(file)) {
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (raw && typeof raw === 'object') {
        const legacyRoot = String(raw.projectsRoot || '').trim();
        const roots = Array.isArray(raw.scanRoots) && raw.scanRoots.length
          ? normalizeRootList(raw.scanRoots, fallbackRoot)
          : normalizeRootList(legacyRoot ? [legacyRoot] : [], fallbackRoot);
        return {
          deviceId: String(raw.deviceId || base.deviceId).trim() || base.deviceId,
          deviceName: String(raw.deviceName || fallbackHost).trim().slice(0, 60) || fallbackHost,
          scanRoots: roots,
          parseMarkdownTasks: raw.parseMarkdownTasks !== false,
          parseHandoffDocs: raw.parseHandoffDocs !== false,
          ignoreDirs: normalizeIgnoreList(raw.ignoreDirs),
          updatedAt: String(raw.updatedAt || ''),
        };
      }
    }
  } catch {
    // ignore invalid config
  }
  return base;
}

function saveScanConfig(app, patch) {
  const cur = getScanConfig(app);
  const src = patch && typeof patch === 'object' ? patch : {};
  const nextRoots = src.scanRoots !== undefined
    ? normalizeRootList(src.scanRoots, defaultProjectsRoot())
    : (src.projectsRoot ? normalizeRootList([src.projectsRoot, ...cur.scanRoots.slice(1)], defaultProjectsRoot()) : cur.scanRoots);
  const next = {
    deviceId: String(src.deviceId || cur.deviceId || makeDeviceId()).trim(),
    deviceName: String(src.deviceName !== undefined ? src.deviceName : cur.deviceName).trim().slice(0, 60) || String(os.hostname() || '本机电脑'),
    scanRoots: nextRoots,
    projectsRoot: nextRoots[0] || defaultProjectsRoot(),
    parseMarkdownTasks: src.parseMarkdownTasks !== undefined ? Boolean(src.parseMarkdownTasks) : cur.parseMarkdownTasks,
    parseHandoffDocs: src.parseHandoffDocs !== undefined ? Boolean(src.parseHandoffDocs) : cur.parseHandoffDocs,
    ignoreDirs: src.ignoreDirs !== undefined ? normalizeIgnoreList(src.ignoreDirs) : cur.ignoreDirs,
    updatedAt: new Date().toISOString(),
  };
  const file = configPath(app);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
  return next;
}

function getProjectsRoot(app) {
  const cfg = getScanConfig(app);
  return cfg.scanRoots[0] || defaultProjectsRoot();
}

function setProjectsRoot(app, nextRoot) {
  const clean = String(nextRoot || '').trim() || defaultProjectsRoot();
  const cur = getScanConfig(app);
  const rest = cur.scanRoots.filter((r) => !sameDir(r, clean));
  const saved = saveScanConfig(app, { scanRoots: [clean, ...rest] });
  return saved.scanRoots[0];
}

function addScanRoot(app, dirPath) {
  const clean = String(dirPath || '').trim();
  const cur = getScanConfig(app);
  if (!clean) return cur;
  const exists = cur.scanRoots.some((r) => sameDir(r, clean));
  if (exists) return cur;
  return saveScanConfig(app, { scanRoots: [...cur.scanRoots, clean] });
}

function removeScanRoot(app, dirPath) {
  const clean = String(dirPath || '').trim();
  const cur = getScanConfig(app);
  const next = cur.scanRoots.filter((r) => !sameDir(r, clean));
  return saveScanConfig(app, { scanRoots: next.length ? next : [defaultProjectsRoot()] });
}

function getRulesSummary() {
  return [
    {
      tier: '第 1 优先级 · 精确对接文件',
      files: 'workbench-project.json + .git/config',
      rule: '直接读取项目状态、阶段、子任务 subtasks[]、卡点、汇报资料；子任务非空时按「已完成 ÷ 总数」精确算进度，工作台编辑会自动回写。',
    },
    {
      tier: '第 2 优先级 · Markdown 与交接单清单',
      files: '.ai-handoff/01_STATE.md、03_HANDOFF.md、TODO.md、README.md 等',
      rule: '目录无对接文件时，自动扫描顶层 Markdown 与 .ai-handoff 中的「- [x] / - [ ]」任务清单并按勾选比例计算真实进度。',
    },
    {
      tier: '第 3 优先级 · 目录完整度兜底',
      files: 'package.json、README*、顶层文档与源码目录、最新修改时间',
      rule: '空目录 0%、普通文件 10%、含子目录 20%、含代码或文档 30%、同时含代码+文档+Git 55%；自动将顶层办公/Markdown 文档挂入汇报资料。',
    },
    {
      tier: '多电脑跨机汇聚',
      files: '每台电脑独立配置扫描目录与设备别名 → Supabase 云同步合并',
      rule: '同 ID 或同 Git 远端仓库的项目自动合并为 1 张卡片并标注多机来源，单机独有项目也在所有电脑和手机端可见并参与总进度汇报。',
    },
  ];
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

function normalizeGitUrl(url) {
  return String(url || '')
    .trim()
    .toLowerCase()
    .replace(/\.git$/i, '')
    .replace(/\/+$/, '');
}

function extractMarkdownChecklists(dirPath, topFiles, options) {
  const opts = options || {};
  const parseMd = opts.parseMarkdownTasks !== false;
  const parseHandoff = opts.parseHandoffDocs !== false;
  if (!parseMd && !parseHandoff) return [];

  const candidates = [];
  if (parseHandoff) {
    const handoffDir = path.join(dirPath, '.ai-handoff');
    for (const name of ['01_STATE.md', '03_HANDOFF.md', '00_PROJECT.md']) {
      const fp = path.join(handoffDir, name);
      if (fs.existsSync(fp)) candidates.push({ path: fp, label: name });
    }
  }
  if (parseMd) {
    const prioritized = [...topFiles].sort((a, b) => {
      const score = (n) => {
        const low = n.toLowerCase();
        if (/^(todo|tasks|plan)/.test(low) || /清单|计划|交接|进度/.test(n)) return 0;
        if (/^readme/.test(low)) return 1;
        return 2;
      };
      return score(a.name) - score(b.name);
    });
    for (const f of prioritized) {
      if (path.extname(f.name).toLowerCase() !== '.md') continue;
      candidates.push({ path: path.join(dirPath, f.name), label: f.name });
      if (candidates.length >= 6) break;
    }
  }

  const seenTitles = new Set();
  const subtasks = [];
  for (const item of candidates) {
    let text = '';
    try {
      text = fs.readFileSync(item.path, 'utf8').slice(0, 60000);
    } catch {
      continue;
    }
    const rx = /^\s*[-*]\s+\[([ xX])\]\s+(.+)$/gm;
    let m;
    while ((m = rx.exec(text)) !== null) {
      const done = m[1].toLowerCase() === 'x';
      const title = String(m[2] || '').replace(/[`*_]+/g, '').trim().slice(0, 120);
      if (!title || seenTitles.has(title)) continue;
      seenTitles.add(title);
      subtasks.push({
        id: `md-${subtasks.length + 1}`,
        title,
        status: done ? 'done' : 'todo',
        desc: `自动提取自 ${item.label}`,
      });
      if (subtasks.length >= 20) return subtasks;
    }
  }
  return subtasks;
}

function buildDeviceRecord(deviceMeta, dirPath, updatedAt, scanTimeIso) {
  if (!deviceMeta || !deviceMeta.deviceId) return {};
  return {
    [deviceMeta.deviceId]: {
      deviceId: deviceMeta.deviceId,
      deviceName: deviceMeta.deviceName || deviceMeta.deviceId,
      dirPath,
      lastScanAt: scanTimeIso,
      updatedAt,
    },
  };
}

function inspectDirFallback(dirPath, dirName, dirStat, index, options) {
  const opts = options || {};
  const ignoreSet = new Set((opts.ignoreDirs || DEFAULT_IGNORE_DIRS).map((s) => String(s).toLowerCase()));
  const scanTimeIso = opts.scanTimeIso || new Date().toISOString();
  let entries = [];
  try {
    entries = fs.readdirSync(dirPath, { withFileTypes: true });
  } catch {
    entries = [];
  }

  const visible = entries.filter((e) => !e.name.startsWith('.') && !ignoreSet.has(e.name.toLowerCase()));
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
  const hasHandoff = opts.parseHandoffDocs !== false && fs.existsSync(handoffPath);
  if (hasHandoff && reports.length < 6) {
    reports.unshift({ id: 'rep-handoff', title: '.ai-handoff/00_PROJECT.md', path: handoffPath });
  }

  const mdSubtasks = extractMarkdownChecklists(dirPath, files, opts);

  const hasGit = entries.some((e) => e.name === '.git' && e.isDirectory());
  const hasCode = Boolean(pkg) || visible.some((e) => /\.(js|ts|py|html|vue|tsx|jsx|go|rs)$/i.test(e.name))
    || subdirs.some((d) => ['src', 'app', 'scripts', 'docs'].includes(d.name.toLowerCase()));

  let progress = 10;
  let progressMode = 'manual';
  let detectedBy = 'heuristic';
  if (mdSubtasks.length > 0) {
    const doneCnt = mdSubtasks.filter((t) => t.status === 'done').length;
    progress = Math.round((doneCnt / mdSubtasks.length) * 100);
    progressMode = 'subtasks';
    detectedBy = 'markdown';
  } else if (visible.length === 0) {
    progress = 0;
  } else if (hasCode && reports.length > 0 && hasGit) {
    progress = 55;
  } else if (hasCode || reports.length > 0) {
    progress = 30;
  } else if (subdirs.length > 0) {
    progress = 20;
  }

  let stageText = `目录扫描（${files.length} 文件 / ${subdirs.length} 子目录，待生成 ${BRIDGE_FILENAME}）`;
  if (pkg && pkg.description) stageText = String(pkg.description).trim().slice(0, 120);
  else if (readmeSnippet) stageText = readmeSnippet;

  const updatedAt = formatDate(latestMtime);
  const devices = buildDeviceRecord(opts.deviceMeta, dirPath, updatedAt, scanTimeIso);

  return {
    id: makeScannedId(dirName),
    code: makeShortCode(dirName, index),
    name: dirName,
    status: progress >= 100 ? '已完成' : (progress > 0 ? '进行中' : '洽谈'),
    progressMode,
    manualProgress: progress,
    progress,
    stage: stageText,
    nextStep: `生成并维护 ${BRIDGE_FILENAME} 对接文件`,
    blocker: '',
    updatedAt,
    subtasks: mdSubtasks,
    reports,
    dirPath,
    bridgePath: path.join(dirPath, BRIDGE_FILENAME),
    hasBridgeFile: false,
    gitRemoteUrl: readQuickGitRemote(dirPath),
    source: 'local-scan',
    detectedBy,
    lastDevice: (opts.deviceMeta && opts.deviceMeta.deviceName) || '',
    devices,
  };
}

function readBridgeProject(dirPath, dirName, dirStat, index, options) {
  const opts = options || {};
  const scanTimeIso = opts.scanTimeIso || new Date().toISOString();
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
  const computedProgress = progressMode === 'subtasks' && subtasks.length > 0
    ? Math.round((subtasks.filter((t) => t.status === 'done').length / subtasks.length) * 100)
    : progress;
  const status = normalizeKanbanStatus(raw.status || raw.stage, computedProgress);
  const reports = Array.isArray(raw.reports)
    ? raw.reports.map((r, idx) => ({
        id: String((r && r.id) || `rep-${idx + 1}`),
        title: String((r && (r.title || r.name)) || '资料').trim(),
        path: resolveReportPath(dirPath, r && (r.path || r.url || r.file)),
        note: String((r && r.note) || '').trim(),
      })).filter((r) => r.path)
    : [];

  const updatedAt = String(raw.updatedAt || formatDate(mtime)).slice(0, 10);
  const devices = buildDeviceRecord(opts.deviceMeta, dirPath, updatedAt, scanTimeIso);

  return {
    id: String(raw.id || makeScannedId(dirName)).trim(),
    code: String(raw.code || makeShortCode(dirName, index)).trim(),
    name: String(raw.name || dirName).trim(),
    status,
    progressMode,
    manualProgress: computedProgress,
    progress: computedProgress,
    stage: String(raw.stage || raw.summary || '').trim(),
    nextStep: String(raw.nextStep || '').trim(),
    blocker: String(raw.blocker || '').trim(),
    updatedAt,
    subtasks,
    reports,
    dirPath,
    bridgePath,
    hasBridgeFile: true,
    gitRemoteUrl: String(raw.gitRemoteUrl || readQuickGitRemote(dirPath) || '').trim(),
    source: 'local-scan',
    detectedBy: 'bridge',
    lastDevice: (opts.deviceMeta && opts.deviceMeta.deviceName) || '',
    devices,
  };
}

function scanProjectsDir(rootDir, options) {
  const opts = options || {};
  const cleanRoot = String(rootDir || '').trim() || defaultProjectsRoot();
  const ignoreSet = new Set((opts.ignoreDirs || DEFAULT_IGNORE_DIRS).map((s) => String(s).toLowerCase()));
  const scanTimeIso = opts.scanTimeIso || new Date().toISOString();

  if (!cleanRoot || !fs.existsSync(cleanRoot)) {
    return {
      ok: false,
      rootDir: cleanRoot,
      error: `目录不存在：${cleanRoot}`,
      projects: [],
      bridgeCount: 0,
      markdownCount: 0,
      totalDirs: 0,
      scannedAt: scanTimeIso,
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
      markdownCount: 0,
      totalDirs: 0,
      scannedAt: scanTimeIso,
    };
  }

  const dirs = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && !ignoreSet.has(e.name.toLowerCase()));
  const projects = [];
  dirs.forEach((entry, idx) => {
    const dirPath = path.join(cleanRoot, entry.name);
    let stat = null;
    try {
      stat = fs.statSync(dirPath);
    } catch {
      return;
    }
    const bridged = readBridgeProject(dirPath, entry.name, stat, idx, { ...opts, scanTimeIso });
    if (bridged) projects.push(bridged);
    else projects.push(inspectDirFallback(dirPath, entry.name, stat, idx, { ...opts, scanTimeIso }));
  });

  projects.sort((a, b) => {
    if (a.hasBridgeFile !== b.hasBridgeFile) return a.hasBridgeFile ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const bridgeCount = projects.filter((p) => p.hasBridgeFile).length;
  const markdownCount = projects.filter((p) => p.detectedBy === 'markdown').length;
  return {
    ok: true,
    rootDir: cleanRoot,
    projects,
    bridgeCount,
    markdownCount,
    totalDirs: projects.length,
    scannedAt: scanTimeIso,
  };
}

function scanConfiguredRoots(app, overrideOptions) {
  const cfg = getScanConfig(app);
  const ov = overrideOptions || {};
  const roots = ov.rootDir
    ? [String(ov.rootDir).trim()]
    : (Array.isArray(ov.scanRoots) && ov.scanRoots.length ? ov.scanRoots : cfg.scanRoots);
  const scanTimeIso = new Date().toISOString();
  const deviceMeta = { deviceId: cfg.deviceId, deviceName: cfg.deviceName };

  const allProjects = [];
  const seenDirs = new Set();
  const rootResults = [];
  let okCount = 0;

  for (const r of roots) {
    const res = scanProjectsDir(r, {
      ignoreDirs: cfg.ignoreDirs,
      parseMarkdownTasks: cfg.parseMarkdownTasks,
      parseHandoffDocs: cfg.parseHandoffDocs,
      deviceMeta,
      scanTimeIso,
    });
    rootResults.push({
      rootDir: res.rootDir,
      ok: res.ok,
      error: res.error || '',
      totalDirs: res.totalDirs || 0,
      bridgeCount: res.bridgeCount || 0,
    });
    if (res.ok) okCount += 1;
    for (const p of res.projects || []) {
      const key = path.normalize(String(p.dirPath || '')).toLowerCase();
      if (key && seenDirs.has(key)) continue;
      if (key) seenDirs.add(key);
      allProjects.push(p);
    }
  }

  allProjects.sort((a, b) => {
    if (a.hasBridgeFile !== b.hasBridgeFile) return a.hasBridgeFile ? -1 : 1;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const bridgeCount = allProjects.filter((p) => p.hasBridgeFile).length;
  const markdownCount = allProjects.filter((p) => p.detectedBy === 'markdown').length;

  return {
    ok: okCount > 0,
    error: okCount > 0 ? '' : (rootResults[0] && rootResults[0].error) || '未找到可扫描的本地目录',
    rootDir: roots[0] || defaultProjectsRoot(),
    scanRoots: roots,
    rootResults,
    deviceId: cfg.deviceId,
    deviceName: cfg.deviceName,
    projects: allProjects,
    bridgeCount,
    markdownCount,
    totalDirs: allProjects.length,
    scannedAt: scanTimeIso,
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
  const curDeviceId = String((scanResult && scanResult.deviceId) || '').trim();
  const curDeviceName = String((scanResult && scanResult.deviceName) || '').trim();

  if (scanned.length === 0) {
    return { nextData: base, changed: false, added: 0, updated: 0 };
  }

  const nextProjects = existingProjects.map((p) => ({ ...p }));
  let added = 0;
  let updated = 0;

  for (const sc of scanned) {
    const scGitNorm = normalizeGitUrl(sc.gitRemoteUrl);
    let idx = -1;
    if (curDeviceId) {
      idx = nextProjects.findIndex((p) => p.devices && p.devices[curDeviceId] && sameDir(p.devices[curDeviceId].dirPath, sc.dirPath));
    }
    if (idx < 0) idx = nextProjects.findIndex((p) => sameDir(p.dirPath, sc.dirPath));
    if (idx < 0) idx = nextProjects.findIndex((p) => p.id && sc.id && p.id === sc.id);
    if (idx < 0 && scGitNorm) {
      idx = nextProjects.findIndex((p) => normalizeGitUrl(p.gitRemoteUrl) === scGitNorm);
    }
    if (idx < 0 && sc.hasBridgeFile) {
      idx = nextProjects.findIndex((p) => p.name && sc.name && p.name.trim() === sc.name.trim());
    }

    if (idx >= 0) {
      const prev = nextProjects[idx];
      const mergedDevices = {
        ...(prev.devices && typeof prev.devices === 'object' ? prev.devices : {}),
        ...(sc.devices && typeof sc.devices === 'object' ? sc.devices : {}),
      };
      const prevDate = String(prev.updatedAt || '');
      const scDate = String(sc.updatedAt || '');
      const localIsFresher = !prevDate || scDate >= prevDate;

      if (sc.hasBridgeFile) {
        nextProjects[idx] = {
          ...prev,
          code: sc.code || prev.code,
          name: sc.name || prev.name,
          status: localIsFresher ? (sc.status || prev.status) : (prev.status || sc.status),
          progressMode: localIsFresher ? (sc.progressMode || prev.progressMode) : (prev.progressMode || sc.progressMode),
          manualProgress: localIsFresher ? sc.manualProgress : prev.manualProgress,
          progress: localIsFresher ? sc.progress : prev.progress,
          stage: localIsFresher ? (sc.stage || prev.stage) : (prev.stage || sc.stage),
          nextStep: localIsFresher ? (sc.nextStep || prev.nextStep) : (prev.nextStep || sc.nextStep),
          blocker: localIsFresher ? (sc.blocker !== undefined ? sc.blocker : (prev.blocker || '')) : (prev.blocker || ''),
          updatedAt: localIsFresher ? (sc.updatedAt || prev.updatedAt) : prev.updatedAt,
          subtasks: localIsFresher && sc.subtasks.length ? sc.subtasks : (prev.subtasks && prev.subtasks.length ? prev.subtasks : sc.subtasks),
          reports: sc.reports && sc.reports.length ? sc.reports : (prev.reports || []),
          dirPath: sc.dirPath,
          bridgePath: sc.bridgePath,
          hasBridgeFile: true,
          gitRemoteUrl: sc.gitRemoteUrl || prev.gitRemoteUrl || '',
          source: prev.source === 'manual' ? 'manual' : 'local-scan',
          detectedBy: 'bridge',
          lastDevice: localIsFresher ? (curDeviceName || prev.lastDevice || '') : (prev.lastDevice || curDeviceName || ''),
          devices: mergedDevices,
        };
      } else {
        const hasManualSubtasks = Array.isArray(prev.subtasks) && prev.subtasks.length > 0 && prev.detectedBy !== 'markdown';
        const useMd = sc.detectedBy === 'markdown' && !hasManualSubtasks;
        nextProjects[idx] = {
          ...prev,
          dirPath: sc.dirPath,
          bridgePath: sc.bridgePath,
          hasBridgeFile: false,
          gitRemoteUrl: sc.gitRemoteUrl || prev.gitRemoteUrl || '',
          source: prev.source || 'local-scan',
          detectedBy: useMd ? 'markdown' : (prev.detectedBy || sc.detectedBy || 'heuristic'),
          updatedAt: localIsFresher ? (sc.updatedAt || prev.updatedAt) : prev.updatedAt,
          progressMode: useMd ? 'subtasks' : prev.progressMode,
          subtasks: useMd ? sc.subtasks : (prev.subtasks || []),
          manualProgress: hasManualSubtasks ? prev.manualProgress : sc.manualProgress,
          progress: hasManualSubtasks ? prev.progress : sc.progress,
          reports: (prev.reports && prev.reports.length) ? prev.reports : sc.reports,
          stage: prev.stage || sc.stage,
          lastDevice: localIsFresher ? (curDeviceName || prev.lastDevice || '') : (prev.lastDevice || curDeviceName || ''),
          devices: mergedDevices,
        };
      }
      updated += 1;
    } else {
      nextProjects.push(sc);
      added += 1;
    }
  }

  // 对比时不把纯粹的 lastScanAt 时间戳刷新算作 kanban 实质变更，避免无修改时反复触发云同步
  const stripScanTs = (arr) =>
    arr.map((p) => {
      const devs = {};
      if (p.devices && typeof p.devices === 'object') {
        for (const [k, v] of Object.entries(p.devices)) {
          devs[k] = { deviceId: v.deviceId, deviceName: v.deviceName, dirPath: v.dirPath, updatedAt: v.updatedAt };
        }
      }
      return { ...p, devices: devs };
    });

  const changed = JSON.stringify(stripScanTs(existingProjects)) !== JSON.stringify(stripScanTs(nextProjects));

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
    updatedAt: formatDate(Date.now()),
    gitRemoteUrl: String((project && project.gitRemoteUrl) || (existing && existing.gitRemoteUrl) || readQuickGitRemote(dirPath) || '').trim(),
    subtasks,
    reports,
  };

  fs.writeFileSync(bridgePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  return { ok: true, bridgePath, dirPath, payload };
}

function getProjectDeviceNames(p) {
  const names = [];
  if (p && p.devices && typeof p.devices === 'object') {
    for (const dev of Object.values(p.devices)) {
      const n = String((dev && dev.deviceName) || '').trim();
      if (n && !names.includes(n)) names.push(n);
    }
  }
  if (!names.length && p && p.lastDevice) {
    names.push(String(p.lastDevice).trim());
  }
  return names;
}

function csvCell(val) {
  const s = String(val === null || val === undefined ? '' : val).replace(/\r?\n/g, ' ');
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function buildProgressReport(kanbanData, options) {
  const opts = options || {};
  const deviceFilter = String(opts.deviceFilter || 'ALL').trim();
  const statusFilter = String(opts.statusFilter || 'ALL').trim();
  const windowDays = Math.max(0, Number(opts.windowDays) || 0);
  const allProjects = Array.isArray(kanbanData && kanbanData.projects) ? kanbanData.projects : [];
  const allTasks = Array.isArray(kanbanData && kanbanData.tasks) ? kanbanData.tasks : [];

  const allDevicesSet = new Set();
  for (const p of allProjects) {
    for (const dn of getProjectDeviceNames(p)) allDevicesSet.add(dn);
  }
  const devices = Array.from(allDevicesSet).sort();

  const nowMs = Date.now();
  const cutoffMs = windowDays > 0 ? nowMs - windowDays * 86400 * 1000 : 0;

  const rows = [];
  for (const p of allProjects) {
    const devNames = getProjectDeviceNames(p);
    if (deviceFilter !== 'ALL') {
      if (deviceFilter === 'UNBOUND') {
        if (devNames.length > 0) continue;
      } else if (!devNames.includes(deviceFilter)) {
        continue;
      }
    }
    if (statusFilter === 'ACTIVE' && p.status === '已完成') continue;
    if (statusFilter === 'BLOCKED' && !String(p.blocker || '').trim()) continue;
    if (cutoffMs > 0) {
      const ts = Date.parse(String(p.updatedAt || '')) || 0;
      if (ts && ts < cutoffMs) continue;
    }

    const subs = Array.isArray(p.subtasks) ? p.subtasks : [];
    const doneSubs = subs.filter((s) => s && (s.status === 'done' || s.done));
    const openSubs = subs.filter((s) => s && s.status !== 'done' && !s.done);
    const prog = p.progressMode === 'subtasks' && subs.length > 0
      ? Math.round((doneSubs.length / subs.length) * 100)
      : Math.max(0, Math.min(100, Math.round(Number(p.progress) || 0)));

    rows.push({
      id: p.id,
      code: p.code || '—',
      name: p.name || '未命名项目',
      status: p.status || '进行中',
      progress: prog,
      stage: String(p.stage || '').trim(),
      nextStep: String(p.nextStep || '').trim(),
      blocker: String(p.blocker || '').trim(),
      updatedAt: String(p.updatedAt || '').slice(0, 10),
      devices: devNames,
      deviceText: devNames.length ? devNames.join(' / ') : '云端/手工台账',
      hasBridgeFile: Boolean(p.hasBridgeFile),
      totalSubtasks: subs.length,
      doneSubtasks: doneSubs.length,
      openSubtasks: openSubs.map((s) => s.title),
    });
  }

  const order = { '进行中': 0, '待验收': 1, '洽谈': 2, '已完成': 3 };
  rows.sort((a, b) => {
    const oa = order[a.status] ?? 9;
    const ob = order[b.status] ?? 9;
    if (oa !== ob) return oa - ob;
    return String(b.updatedAt || '').localeCompare(String(a.updatedAt || ''));
  });

  const doneCount = rows.filter((r) => r.status === '已完成').length;
  const doingCount = rows.filter((r) => r.status === '进行中' || r.status === '待验收').length;
  const talkCount = rows.filter((r) => r.status === '洽谈').length;
  const blockedCount = rows.filter((r) => Boolean(r.blocker)).length;
  const bridgedCount = rows.filter((r) => r.hasBridgeFile).length;
  const totalSubs = rows.reduce((s, r) => s + r.totalSubtasks, 0);
  const doneSubs = rows.reduce((s, r) => s + r.doneSubtasks, 0);
  const avgProgress = rows.length ? Math.round(rows.reduce((s, r) => s + r.progress, 0) / rows.length) : 0;

  const openPersonalTasks = allTasks.filter((t) => t && t.status !== 'done');
  const today = formatDate(nowMs);
  const scopeLabel = deviceFilter === 'ALL'
    ? '全部电脑汇总'
    : (deviceFilter === 'UNBOUND' ? '未绑定本地目录项目' : `设备：${deviceFilter}`);
  const winLabel = windowDays > 0 ? `近 ${windowDays} 天更新` : '全盘在管';

  const mdLines = [
    `# 项目汇总与进度汇报（${today}）`,
    '',
    `> **统计口径**：${scopeLabel} · ${winLabel} · 共 **${rows.length}** 项（已完成 ${doneCount} / 进行中 ${doingCount} / 洽谈待定 ${talkCount}；平均进度 **${avgProgress}%**；子任务完成 **${doneSubs}/${totalSubs}**；存在阻塞卡点 **${blockedCount}** 项）`,
    '',
    '## 一、项目进度总表',
    '',
    '| 编号 | 项目名称 | 来源设备 | 状态 | 进度 | 子任务 | 当前阶段 / 核心成果 | 下一步 / 卡点 | 更新日期 |',
    '| :--- | :--- | :--- | :--- | ---: | :--- | :--- | :--- | :--- |',
  ];

  for (const r of rows) {
    const subTxt = r.totalSubtasks ? `${r.doneSubtasks}/${r.totalSubtasks}` : '—';
    const nextAndBlock = [
      r.nextStep ? `下一步：${r.nextStep}` : '',
      r.blocker ? `⚠卡点：${r.blocker}` : '',
    ].filter(Boolean).join('；') || '—';
    mdLines.push(
      `| ${r.code} | ${r.name.replace(/\|/g, '/')} | ${r.deviceText} | ${r.status} | ${r.progress}% | ${subTxt} | ${(r.stage || '—').replace(/\|/g, '/')} | ${nextAndBlock.replace(/\|/g, '/')} | ${r.updatedAt || '—'} |`
    );
  }

  const withOpen = rows.filter((r) => r.openSubtasks.length > 0 || r.blocker);
  if (withOpen.length) {
    mdLines.push('', '## 二、待完成清单与卡点聚焦', '');
    for (const r of withOpen) {
      mdLines.push(`- **【${r.code}】${r.name}**（${r.progress}% · ${r.deviceText}）`);
      if (r.blocker) mdLines.push(`  - 卡点：${r.blocker}`);
      for (const st of r.openSubtasks.slice(0, 6)) {
        mdLines.push(`  - [ ] ${st}`);
      }
    }
  }

  if (openPersonalTasks.length) {
    mdLines.push('', `## 三、个人任务看板未完成项（共 ${openPersonalTasks.length} 条）`, '');
    for (const t of openPersonalTasks.slice(0, 20)) {
      mdLines.push(`- [ ] ${t.title}${t.desc ? `（${t.desc}）` : ''}`);
    }
  }

  const csvHeader = ['编号', '项目名称', '来源设备', '状态', '进度(%)', '已完成子任务', '总子任务', '当前阶段', '下一步', '卡点', '待办子任务明细', '更新日期'];
  const csvLines = [
    csvHeader.map(csvCell).join(','),
    ...rows.map((r) =>
      [
        r.code,
        r.name,
        r.deviceText,
        r.status,
        r.progress,
        r.doneSubtasks,
        r.totalSubtasks,
        r.stage,
        r.nextStep,
        r.blocker,
        r.openSubtasks.join('；'),
        r.updatedAt,
      ].map(csvCell).join(',')
    ),
  ];

  return {
    generatedAt: new Date(nowMs).toISOString(),
    scopeLabel,
    winLabel,
    devices,
    stats: {
      total: rows.length,
      doneCount,
      doingCount,
      talkCount,
      blockedCount,
      bridgedCount,
      avgProgress,
      totalSubs,
      doneSubs,
      openPersonalCount: openPersonalTasks.length,
    },
    rows,
    markdown: mdLines.join('\n') + '\n',
    csv: '\uFEFF' + csvLines.join('\r\n') + '\r\n',
  };
}

module.exports = {
  BRIDGE_FILENAME,
  BRIDGE_SCHEMA,
  DEFAULT_IGNORE_DIRS,
  defaultProjectsRoot,
  getScanConfig,
  saveScanConfig,
  getProjectsRoot,
  setProjectsRoot,
  addScanRoot,
  removeScanRoot,
  getRulesSummary,
  scanProjectsDir,
  scanConfiguredRoots,
  mergeScannedIntoKanban,
  writeBridgeFile,
  buildProgressReport,
};
