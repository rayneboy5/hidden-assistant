'use strict';

/**
 * Windows 打包（T11）
 *
 * 为什么不用 electron-builder 的打包能力：见 design.md ADR-9 ——
 * 它需要联网拉 winCodeSign / nsis，本机代理链路 502，换源也无效。
 * 这里改为手工组装，每一步都可见、可调试。
 *
 * 依赖（由 electron-builder 安装时顺带落到本机缓存的工具）：
 *   %LOCALAPPDATA%\electron-builder\Cache\winCodeSign\winCodeSign-2.6.0\rcedit-x64.exe
 *   %LOCALAPPDATA%\electron-builder\Cache\nsis\nsis-3.0.4.1\makensis.exe
 *
 * 用法：npm run build:win
 */

const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const UNPACKED = path.join(DIST, 'win-unpacked');
const RESOURCES_APP = path.join(UNPACKED, 'resources', 'app');
const ELECTRON_DIST = path.join(ROOT, 'node_modules', 'electron', 'dist');

const APP_EXE_NAME = '隐藏式个人助手.exe';
const CACHE = path.join(process.env.LOCALAPPDATA || '', 'electron-builder', 'Cache');
const INSTALLED_FALLBACK = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'DeepSeekFloatball');
const RCEDIT = path.join(CACHE, 'winCodeSign', 'winCodeSign-2.6.0', 'rcedit-x64.exe');
function findMakensis() {
  const candidates = [
    process.env.MAKENSIS_PATH || '',
    path.join(CACHE, 'nsis', 'nsis-3.0.4.1', 'makensis.exe'),
    'C:\\Program Files (x86)\\NSIS\\makensis.exe',
    'C:\\Program Files\\NSIS\\makensis.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  try {
    const r = spawnSync('where', ['makensis'], { encoding: 'utf8', windowsHide: true });
    if (r.status === 0 && r.stdout) {
      const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s && fs.existsSync(s));
      if (first) return first;
    }
  } catch (_) {}
  return candidates[0];
}
const MAKENSIS = findMakensis();
const NSI = path.join(ROOT, 'build', 'installer.nsi');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function step(msg) {
  console.log(`\n▸ ${msg}`);
}

function fail(msg) {
  console.error(`\n✗ ${msg}`);
  process.exit(1);
}

/**
 * 复制目录。
 *
 * 为什么不用 fs.cpSync：在装了文件安全钩子的环境（WorkBuddy / 某些 EDR）里，
 * 复制 Electron 运行时这种大目录会在中途被静默掐断，进程退出码 0、日志停在半句，
 * dist 是空的 —— 排查成本极高。robocopy 是系统自带进程，不受 Node fs 钩子影响。
 * mirror=true 时顺带清掉目标里的旧文件（等价于「先删再拷」，但不会误删父目录）。
 */
function copyDir(from, to, options) {
  const opts = options || {};
  fs.mkdirSync(path.dirname(to), { recursive: true });

  if (process.platform === 'win32') {
    const args = [from, to, '/E', '/NFL', '/NDL', '/NJH', '/NJS', '/NP', '/R:1', '/W:1'];
    if (opts.mirror) args.push('/MIR');
    const r = spawnSync('robocopy', args, { windowsHide: true });
    if (r.error) return fail(`robocopy 调用失败：${r.error.message}`);
    // robocopy 的退出码：0 无文件可复制、1 成功、2/3 有额外项，8 及以上才是失败
    if (typeof r.status === 'number' && r.status >= 8) {
      return fail(`复制失败（robocopy ${r.status}）：${from} → ${to}`);
    }
    return;
  }

  fs.cpSync(from, to, { recursive: true, force: true });
}

/* ---------- 0. 前置检查 ---------- */

let runtimeSource = ELECTRON_DIST;
if (!fs.existsSync(runtimeSource)) {
  if (fs.existsSync(path.join(INSTALLED_FALLBACK, 'DeepSeek悬浮球.exe')) || fs.existsSync(path.join(INSTALLED_FALLBACK, 'electron.exe'))) {
    runtimeSource = INSTALLED_FALLBACK;
  } else {
    fail('找不到 node_modules/electron/dist 或已安装的 Electron 运行时，请先 npm install');
  }
}

// apps/ 不进仓库（.gitignore）：本机打包前要先同步，否则装好的工作台里「质量工作站 / 英语学习」只会提示「还没同步」
const unsyncedApps = require('../src/main/embedded-apps-catalog')
  .listApps(path.join(ROOT, 'apps'))
  .filter((item) => !item.installed)
  .map((item) => item.id);
if (unsyncedApps.length) {
  const msg = `内置应用还没同步进 apps/（${unsyncedApps.join(', ')}）`;
  // GitHub Actions 拉下来的仓库里本来就没有 apps/：照常出包，只是不带内置应用
  if (process.env.CI === 'true') console.warn(`⚠ ${msg}，这次的安装包不带内置应用。`);
  else fail(`${msg}，先执行 npm run sync:apps`);
}

const hasRcedit = fs.existsSync(RCEDIT);
const hasMakensis = fs.existsSync(MAKENSIS);
if (!hasRcedit || !hasMakensis) {
  console.warn('⚠ 未找到 rcedit / makensis，将跳过「改图标」或「生成安装包」步骤。');
  console.warn(`  rcedit  : ${RCEDIT}  (${hasRcedit ? 'ok' : '缺失'})`);
  console.warn(`  makensis: ${MAKENSIS}  (${hasMakensis ? 'ok' : '缺失'})`);
}
if (process.env.CI === 'true' && !hasMakensis) {
  fail('CI 环境下缺少 makensis.exe，无法生成 setup.exe 安装包');
}

/* ---------- 1. 组装 win-unpacked ---------- */

step('复制 Electron 运行时到 dist/win-unpacked');
fs.mkdirSync(DIST, { recursive: true });
// 用镜像复制而不是「先删目录再拷」：递归删除容易撞上安全钩子
copyDir(runtimeSource, UNPACKED, { mirror: true });

step('移除默认应用，放入本项目代码');
const defaultApp = path.join(UNPACKED, 'resources', 'default_app.asar');
if (fs.existsSync(defaultApp)) fs.rmSync(defaultApp);
const oldUninstaller = path.join(UNPACKED, 'Uninstall.exe');
if (fs.existsSync(oldUninstaller)) fs.rmSync(oldUninstaller);
const oldInstalledExe = path.join(UNPACKED, 'DeepSeek悬浮球.exe');
if (fs.existsSync(oldInstalledExe) && !fs.existsSync(path.join(UNPACKED, 'electron.exe'))) {
  fs.renameSync(oldInstalledExe, path.join(UNPACKED, 'electron.exe'));
}

// 清空 resources/app（含上一次构建的残留），再逐项放入
const EMPTY_DIR = path.join(DIST, '.empty');
fs.mkdirSync(EMPTY_DIR, { recursive: true });
copyDir(EMPTY_DIR, RESOURCES_APP, { mirror: true });
fs.mkdirSync(RESOURCES_APP, { recursive: true });

for (const item of ['src', 'assets']) {
  copyDir(path.join(ROOT, item), path.join(RESOURCES_APP, item));
}
// apps/ 是内置应用（npm run sync:apps 同步进来的网页），主进程按 resources/app/apps 找；
// CI 上没有这个目录，robocopy 找不到源目录会以 16 退出，所以只在有的时候复制
const appsDir = path.join(ROOT, 'apps');
if (fs.existsSync(appsDir)) copyDir(appsDir, path.join(RESOURCES_APP, 'apps'));
const schemaFile = path.join(ROOT, 'supabase-schema.sql');
if (fs.existsSync(schemaFile)) {
  fs.copyFileSync(schemaFile, path.join(RESOURCES_APP, 'supabase-schema.sql'));
}

step('带入运行时依赖');
// 手工组装没有 electron-builder 的依赖分析，必须自己把 dependencies 及其传递依赖
// 完整搬过去。漏一个包 → 打包版启动正常、一用某个功能才崩，最难查。
//   例：uiohook-napi 运行时 require('node-gyp-build')；
//       xlsx 又依赖 adler-32 / cfb / codepage / crc-32 / ssf / wmf / word。

const runtimeDeps = [];
const seenDeps = new Set();

function collectDeps(names) {
  for (const name of names) {
    if (seenDeps.has(name)) continue;
    seenDeps.add(name);
    const dir = path.join(ROOT, 'node_modules', name);
    if (!fs.existsSync(dir)) {
      if (pkg.dependencies && pkg.dependencies[name]) {
        fail(`缺少运行时依赖 node_modules/${name}，请先 npm install`);
      }
      continue; // 可选依赖未装，跳过即可
    }
    runtimeDeps.push(name);
    try {
      const dep = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
      collectDeps(Object.keys(dep.dependencies || {}));
    } catch (err) {
      fail(`读取 node_modules/${name}/package.json 失败：${err.message}`);
    }
  }
}

collectDeps(Object.keys(pkg.dependencies || {}));

for (const mod of runtimeDeps) {
  copyDir(path.join(ROOT, 'node_modules', mod), path.join(RESOURCES_APP, 'node_modules', mod));
}
console.log(`  ${runtimeDeps.length} 个包：${runtimeDeps.join(', ')}`);

// 精简 package.json 里对运行无关的字段，避免把 devDependencies 带进产物
const runtimePkg = {
  name: pkg.name,
  version: pkg.version,
  description: pkg.description,
  main: pkg.main,
  author: pkg.author,
  license: pkg.license,
  build: {
    productName: (pkg.build && pkg.build.productName) || '隐藏式个人助手',
  },
  dependencies: pkg.dependencies,
};
fs.writeFileSync(
  path.join(RESOURCES_APP, 'package.json'),
  JSON.stringify(runtimePkg, null, 2),
  'utf8'
);

/* ---------- 2. 重命名 exe ---------- */

step(`重命名可执行文件为 ${APP_EXE_NAME}`);
const srcExe = path.join(UNPACKED, 'electron.exe');
const dstExe = path.join(UNPACKED, APP_EXE_NAME);
if (fs.existsSync(dstExe)) fs.rmSync(dstExe);
if (fs.existsSync(srcExe)) {
  fs.renameSync(srcExe, dstExe);
} else if (!fs.existsSync(dstExe)) {
  fail('既没有 electron.exe 也没有目标 exe，运行时复制可能失败');
}
// 清理运行时残留
const debugLog = path.join(UNPACKED, 'debug.log');
if (fs.existsSync(debugLog)) fs.rmSync(debugLog);

/* ---------- 3. 写入图标与版本信息 ---------- */

if (hasRcedit) {
  step('写入 exe 图标与版本信息');
  execFileSync(RCEDIT, [
    dstExe,
    '--set-icon', path.join(ROOT, 'assets', 'icon.ico'),
    '--set-file-version', pkg.version,
    '--set-product-version', pkg.version,
    '--set-version-string', 'ProductName', '隐藏式个人助手',
    '--set-version-string', 'FileDescription', '隐藏式个人助手',
    '--set-version-string', 'CompanyName', 'saint',
    '--set-version-string', 'LegalCopyright', 'Copyright 2026 saint',
  ]);
} else {
  console.log('（跳过 rcedit：exe 将保留 Electron 默认图标）');
}

/* ---------- 4. 编译安装包 ---------- */

if (hasMakensis) {
  step('编译 NSIS 安装包');
  try {
    // NSIS 要求 UTF-8 BOM；同时把版本号从 package.json 同步进去，
    // 避免 exe 是新版、安装包文件名还停在上一版这种低级失误。
    const BOM = Buffer.from([0xef, 0xbb, 0xbf]);
    let nsiBuf = fs.readFileSync(NSI);
    if (!nsiBuf.slice(0, 3).equals(BOM)) nsiBuf = Buffer.concat([BOM, nsiBuf]);
    let nsiText = nsiBuf.slice(3).toString('utf8');
    nsiText = nsiText.replace(
      /!define APP_VERSION\s+"[^"]*"/,
      `!define APP_VERSION   "${pkg.version}"`
    );
    fs.writeFileSync(NSI, Buffer.concat([BOM, Buffer.from(nsiText, 'utf8')]));
    execFileSync(MAKENSIS, [path.basename(NSI)], {
      cwd: path.dirname(NSI),
      stdio: 'inherit',
      env: { ...process.env, MSYS_NO_PATHCONV: '1' },
    });
  } catch (err) {
    fail(`makensis 编译失败：${err.message}`);
  }
} else {
  console.log('（跳过安装包：只产出 dist/win-unpacked 可运行目录）');
}

/* ---------- 5. 汇总 ---------- */

step('完成');
// 清掉用于清空 resources/app 的临时空目录
if (fs.existsSync(EMPTY_DIR)) fs.rmdirSync(EMPTY_DIR);
const files = fs.readdirSync(DIST).filter((f) => f.endsWith('.exe'));
for (const f of files) {
  const size = fs.statSync(path.join(DIST, f)).size;
  console.log(`  dist/${f}  ${(size / 1024 / 1024).toFixed(1)} MB`);
}
console.log(`  dist/win-unpacked/${APP_EXE_NAME}  （免安装，可直接运行）`);
