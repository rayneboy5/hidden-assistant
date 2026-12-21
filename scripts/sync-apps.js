'use strict';

/**
 * 把两个独立网页应用复制进 apps/，供工作台「内置应用」使用（纯 Node，不需要 Electron）。
 *
 *   node scripts/sync-apps.js            同步全部
 *   node scripts/sync-apps.js english    只同步一个（quality / english）
 *   node scripts/sync-apps.js --check    只检查来源与差异，不写盘
 *
 * 来源目录写在 src/main/embedded-apps-catalog.js；挪了位置可用环境变量覆盖
 * （SAINT_APP_SRC_QUALITY / SAINT_APP_SRC_ENGLISH）。
 *
 * 逐个文件比对复制、只删目标里多出来的个别旧文件，不做「整目录删掉重拷」：
 * 装了文件安全钩子的环境里，递归删除会被判成批量删除而失败（见 HANDOVER 第 4 节）。
 */

const fs = require('fs');
const path = require('path');
const catalog = require('../src/main/embedded-apps-catalog');

const ROOT = path.resolve(__dirname, '..');
const APPS_ROOT = path.join(ROOT, 'apps');
/** 沿用 Gitee 安全门禁的单文件上限：apps/ 现在不进仓库，哪天要进私有库也推得上去 */
const MAX_FILE_BYTES = 5 * 1024 * 1024;
/** 网页应用里不该出现的类型：混进来多半是复制错了目录 */
const BLOCKED_EXT = new Set([
  '.doc', '.docx', '.xls', '.xlsx', '.ppt', '.pptx',
  '.zip', '.7z', '.rar', '.apk', '.exe', '.bat', '.cmd', '.ps1', '.py', '.map',
]);
const SKIP_NAMES = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

const args = process.argv.slice(2);
const CHECK_ONLY = args.includes('--check');
const wanted = args.filter((arg) => !arg.startsWith('--'));

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

function pad(n) {
  return String(n).padStart(2, '0');
}

function formatLocal(date) {
  const d = new Date(date);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function safeStat(file) {
  try {
    return fs.lstatSync(file);
  } catch (_) {
    return null;
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (_) {
    return '';
  }
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (_) {
    return null;
  }
}

function sourceRoot(app) {
  return path.resolve(process.env[app.source.env] || app.source.dir);
}

function webRootOf(app, srcRoot) {
  return path.join(srcRoot, ...String(app.source.webDir || '').split('/').filter(Boolean));
}

/** 要带进工作台的文件清单：[{ rel, abs, size, mtimeMs }]，有问题的文件进 problems 不带 */
function collectFiles(app, webRoot) {
  const files = [];
  const problems = [];
  const excluded = new Set((app.source.exclude || []).map((p) => p.replace(/\\/g, '/')));

  const walk = (rel) => {
    if (excluded.has(rel)) return;
    const name = rel.split('/').pop();
    if (name.startsWith('.') || SKIP_NAMES.has(name.toLowerCase())) return;
    const abs = path.join(webRoot, ...rel.split('/'));
    const stat = safeStat(abs);
    if (!stat) return;
    if (stat.isSymbolicLink()) {
      problems.push(`不跟随符号链接：${rel}`);
      return;
    }
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(abs)) walk(`${rel}/${child}`);
      return;
    }
    if (!stat.isFile()) return;
    if (BLOCKED_EXT.has(path.extname(rel).toLowerCase())) {
      problems.push(`不该出现在网页应用里的文件：${rel}`);
      return;
    }
    if (stat.size > MAX_FILE_BYTES) {
      problems.push(`单文件超过 5MB（Gitee 门禁会拦）：${rel}`);
      return;
    }
    if (!catalog.splitRelPath(rel)) {
      problems.push(`路径不合法：${rel}`);
      return;
    }
    files.push({ rel, abs, size: stat.size, mtimeMs: stat.mtimeMs });
  };

  const tops = app.source.include || fs.readdirSync(webRoot);
  for (const top of tops) {
    const rel = top.replace(/\\/g, '/');
    if (!safeStat(path.join(webRoot, ...rel.split('/')))) {
      problems.push(`来源里缺少：${rel}`);
      continue;
    }
    walk(rel);
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, problems };
}

function newestMtime(abs) {
  const stat = safeStat(abs);
  if (!stat) return 0;
  if (!stat.isDirectory()) return stat.mtimeMs;
  let best = 0;
  for (const name of fs.readdirSync(abs)) {
    if (name === 'node_modules') continue;
    best = Math.max(best, newestMtime(path.join(abs, name)));
  }
  return best;
}

/** 构建产物比源码旧 → 提醒先 build；同步本身照做（拿到的是上一次构建的版本） */
function staleWarning(app, srcRoot, webRoot) {
  const inputs = app.source.buildInputs || [];
  if (!inputs.length) return '';
  const built = safeStat(path.join(webRoot, app.entry));
  if (!built) return '';
  const newest = Math.max(0, ...inputs.map((rel) => newestMtime(path.join(srcRoot, ...rel.split('/')))));
  if (newest <= built.mtimeMs + 1000) return '';
  return `构建产物比源码旧（源码 ${formatLocal(newest)}，产物 ${formatLocal(built.mtimeMs)}），建议先在 app 目录 npm run build 再同步`;
}

function detectVersion(app, srcRoot, webRoot) {
  const how = app.source.version || {};
  try {
    if (how.kind === 'title') {
      return catalog.versionFromTitle(readText(path.join(webRoot, how.file)));
    }
    if (how.kind === 'release') {
      return catalog.versionFromReleaseNames(fs.readdirSync(path.join(srcRoot, how.dir)));
    }
  } catch (_) {
    /* 读不到就当未识别，不影响同步 */
  }
  return '';
}

/** 每个应用各自需要记进清单的东西：质量工作站的模块表、英语的题库规模 */
function appExtras(app, webRoot, files) {
  const rels = new Set(files.map((f) => f.rel));
  const warnings = [];

  if (app.id === 'quality') {
    const modules = catalog.extractSuiteModules(readText(path.join(webRoot, 'assets', 'common.js')));
    if (!modules.length) warnings.push('没能从 assets/common.js 读出模块清单（SUITE_CATALOG 格式变了？）');
    const listed = new Set(modules.map((m) => m.file));
    for (const m of modules) {
      if (!rels.has(m.file)) warnings.push(`模块清单里的页面不存在：${m.file}`);
    }
    for (const rel of rels) {
      if (/^modules\/[^/]+\.html$/i.test(rel) && !listed.has(rel)) warnings.push(`modules/ 里有页面没进模块清单：${rel}`);
    }
    return { extra: { modules }, warnings };
  }

  if (app.id === 'english') {
    const report = readJson(path.join(webRoot, 'data', 'dataset_report.json'));
    const audio = readJson(path.join(webRoot, 'audio', 'ielts', 'manifest.json'));
    const s = (report && report.summary) || {};
    if (!report) warnings.push('缺少 data/dataset_report.json，侧栏的题库规模会是空的');
    if (Number(s.errors) > 0) warnings.push(`数据集自检报告里有 ${s.errors} 个错误`);
    const stats = {
      ieltsUnits: Number(s.ieltsUnits) || 0,
      ieltsCoreWords: Number(s.ieltsCoreWords) || 0,
      ieltsTopicWords: Number(s.ieltsTopicWords) || 0,
      kaoyanLists: Number(s.kaoyanLists) || 0,
      kaoyanWords: Number(s.kaoyanWords) || 0,
      ieltsAudio: audio && Array.isArray(audio.availableIds) ? audio.availableIds.length : 0,
    };
    return { extra: { stats }, warnings };
  }

  return { extra: {}, warnings };
}

/** 镜像到 apps/<id>/：大小与修改时间都相同的文件跳过；dryRun 时只数不动 */
function mirror(app, files, dryRun) {
  const dest = path.join(APPS_ROOT, app.id);
  const keep = new Set();
  let copied = 0;
  let removed = 0;

  if (!dryRun) fs.mkdirSync(dest, { recursive: true });
  for (const f of files) {
    const target = path.join(dest, ...f.rel.split('/'));
    keep.add(target.toLowerCase());
    const cur = safeStat(target);
    if (cur && cur.isFile() && cur.size === f.size && Math.abs(cur.mtimeMs - f.mtimeMs) < 2000) continue;
    copied += 1;
    if (dryRun) continue;
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(f.abs, target);
    // 带上来源的修改时间，下次同步才能靠「大小 + 时间」跳过没变的文件
    fs.utimesSync(target, new Date(), new Date(f.mtimeMs));
  }

  const sweep = (dir) => {
    for (const name of fs.readdirSync(dir)) {
      const abs = path.join(dir, name);
      const stat = safeStat(abs);
      if (!stat) continue;
      if (stat.isDirectory()) {
        sweep(abs);
        if (!dryRun && !fs.readdirSync(abs).length) fs.rmdirSync(abs);
      } else if (!keep.has(abs.toLowerCase())) {
        removed += 1;
        if (!dryRun) fs.unlinkSync(abs);
      }
    }
  };
  if (safeStat(dest)) sweep(dest);

  return { copied, removed };
}

function writeManifest(entries) {
  const prev = catalog.readManifest(APPS_ROOT);
  const next = {
    schema: catalog.MANIFEST_SCHEMA,
    note: '由 scripts/sync-apps.js 生成，不要手改；来源更新后运行 npm run sync:apps',
    apps: { ...((prev && prev.apps) || {}), ...entries },
  };
  fs.mkdirSync(APPS_ROOT, { recursive: true });
  fs.writeFileSync(path.join(APPS_ROOT, catalog.MANIFEST_FILE), `${JSON.stringify(next, null, 2)}\n`, 'utf8');
}

function main() {
  const ids = catalog.EMBEDDED_APPS.map((a) => a.id);
  const targets = wanted.length
    ? wanted.map((id) => catalog.getApp(id) || fail(`没有这个应用：${id}（可选：${ids.join(' / ')}）`))
    : catalog.EMBEDDED_APPS;

  const entries = {};
  let hadProblem = false;

  for (const app of targets) {
    console.log(`\n▸ ${app.id} · ${app.fullName}`);
    const srcRoot = sourceRoot(app);
    const webRoot = webRootOf(app, srcRoot);
    if (!safeStat(path.join(webRoot, app.entry))) {
      console.error(`  ✗ 找不到入口：${path.join(webRoot, app.entry)}`);
      hadProblem = true;
      continue;
    }

    const stale = staleWarning(app, srcRoot, webRoot);
    if (stale) console.warn(`  ⚠ ${stale}`);

    const { files, problems } = collectFiles(app, webRoot);
    problems.forEach((p) => console.error(`  ✗ ${p}`));
    if (problems.length) {
      console.error('  这一个不同步：先处理上面的问题');
      hadProblem = true;
      continue;
    }

    const { extra, warnings } = appExtras(app, webRoot, files);
    warnings.forEach((w) => console.warn(`  ⚠ ${w}`));

    const bytes = files.reduce((sum, f) => sum + f.size, 0);
    const version = detectVersion(app, srcRoot, webRoot);
    console.log(`  来源  ${webRoot}`);
    console.log(`  版本  ${version || '（未识别）'} · ${files.length} 个文件 · ${(bytes / 1024 / 1024).toFixed(1)} MB`);

    const res = mirror(app, files, CHECK_ONLY);
    if (CHECK_ONLY) {
      console.log(`  差异  待更新 ${res.copied} · 待删除 ${res.removed}`);
      continue;
    }
    console.log(`  完成  更新 ${res.copied} · 删除 ${res.removed}`);
    entries[app.id] = {
      version,
      syncedAt: formatLocal(new Date()),
      source: srcRoot,
      files: files.length,
      bytes,
      ...extra,
    };
  }

  if (!CHECK_ONLY && Object.keys(entries).length) {
    writeManifest(entries);
    console.log(`\n▸ 已写入 apps/${catalog.MANIFEST_FILE}`);
  }
  if (hadProblem) process.exitCode = 1;
}

main();
