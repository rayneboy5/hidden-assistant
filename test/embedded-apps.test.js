'use strict';

/**
 * 内置应用（质量工程工作站 / 语境流利学）的纯逻辑部分
 *
 * saint-app:// 地址解析与越界防护、文件定位、去查询串、iframe 允许的跳转、
 * 模块清单抽取、版本号，以及本机 apps/ 的实际同步结果（单文件 ≤5MB、不带办公 / 压缩 / 脚本文件）。
 * 协议真的注册、iframe 真的加载、独立窗口的存储一致性在 scripts/probe-embedded-apps.js 里跑。
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { test, summary } = require('./harness');

const catalog = require('../src/main/embedded-apps-catalog');

const APPS_ROOT = path.join(__dirname, '..', 'apps');
const MAX_FILE_BYTES = 5 * 1024 * 1024;
const BLOCKED_EXT = /\.(docx?|xlsx?|pptx?|zip|7z|rar|apk|exe|bat|cmd|ps1|py|map)$/i;

console.log('\n[embedded-apps.test]');

function assert(cond, message) {
  if (!cond) throw new Error(message);
}

function eq(actual, expected, label) {
  if (actual !== expected) {
    throw new Error(`${label}：期望 ${JSON.stringify(expected)}，实际 ${JSON.stringify(actual)}`);
  }
}

/** 临时应用目录：只删自己建的文件和目录，不做递归删除 */
function makeTempApps(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'saint-apps-'));
  const createdFiles = [];
  const createdDirs = new Set();
  for (const [rel, text] of Object.entries(files)) {
    const file = path.join(root, ...rel.split('/'));
    let dir = path.dirname(file);
    while (dir.length > root.length) {
      createdDirs.add(dir);
      dir = path.dirname(dir);
    }
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
    createdFiles.push(file);
  }
  const cleanup = () => {
    for (const file of createdFiles) {
      try {
        fs.unlinkSync(file);
      } catch (_) {}
    }
    for (const dir of [...createdDirs].sort((a, b) => b.length - a.length)) {
      try {
        fs.rmdirSync(dir);
      } catch (_) {}
    }
    try {
      fs.rmdirSync(root);
    } catch (_) {}
  };
  return { root, cleanup };
}

function listFiles(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    const abs = path.join(dir, name);
    const stat = fs.lstatSync(abs);
    if (stat.isDirectory()) listFiles(abs, out);
    else out.push({ rel: path.relative(APPS_ROOT, abs), stat });
  }
  return out;
}

/* ---------------- 目录与地址 ---------------- */

test('目录：两个应用齐全，id 唯一且能直接当 URL host', () => {
  const ids = catalog.EMBEDDED_APPS.map((app) => app.id);
  eq(ids.join(','), 'quality,english', 'id 列表');
  eq(new Set(ids).size, ids.length, 'id 不重复');
  for (const app of catalog.EMBEDDED_APPS) {
    // 独立窗口外壳 app-host.js 用同一条规则校验 appId
    assert(/^[a-z][a-z0-9-]{0,31}$/.test(app.id), `id 不合规：${app.id}`);
    eq(new URL(catalog.appBaseUrl(app.id)).hostname, app.id, `${app.id} 的 host`);
    assert(catalog.splitRelPath(app.entry), `入口路径不安全：${app.entry}`);
    assert(app.source && app.source.dir && app.source.env, `${app.id} 缺来源目录配置`);
  }
});

test('appUrl / entryUrl：逐段编码，越界写法给空串', () => {
  eq(catalog.entryUrl('quality'), 'saint-app://quality/index.html', '质量入口');
  eq(catalog.entryUrl('english'), 'saint-app://english/index.html', '英语入口');
  eq(catalog.entryUrl('QUALITY'), 'saint-app://quality/index.html', 'id 不分大小写');
  eq(catalog.appUrl('quality', 'modules/01_mes_weekly.html'), 'saint-app://quality/modules/01_mes_weekly.html', '模块页');
  eq(catalog.appUrl('quality', 'modules\\01.html'), 'saint-app://quality/modules/01.html', '反斜杠当分隔符');
  eq(catalog.appUrl('quality', './a b/中.html'), 'saint-app://quality/a%20b/%E4%B8%AD.html', '空格与中文');
  eq(catalog.appUrl('quality', '../secret.txt'), '', '上级目录');
  eq(catalog.appUrl('quality', 'C:/Windows/win.ini'), '', '盘符');
  eq(catalog.appUrl('nope', 'index.html'), '', '未知应用');
  eq(catalog.entryUrl('nope'), '', '未知应用入口');
});

test('parseAppUrl：拆出应用、路径、查询串与锚点', () => {
  const info = catalog.parseAppUrl('saint-app://quality/modules/02_8d_workbench.html?from=mes#top');
  assert(info, '应能解析');
  eq(info.app.id, 'quality', 'app');
  eq(info.relPath, 'modules/02_8d_workbench.html', 'relPath');
  eq(info.search, '?from=mes', 'search');
  eq(info.hash, '#top', 'hash');
  eq(catalog.parseAppUrl('saint-app://quality/').relPath, '', '根目录');
  eq(catalog.parseAppUrl('saint-app://quality/a/%E4%B8%AD.html').relPath, 'a/中.html', '中文解码');
  eq(catalog.parseAppUrl('saint-app://quality/./modules/./x.html').relPath, 'modules/x.html', '单点段');
});

test('parseAppUrl：别的协议、未知应用、带端口或账号的地址一律不认', () => {
  for (const url of [
    'file:///C:/Windows/win.ini',
    'https://quality/index.html',
    'saint-app://unknown/index.html',
    'saint-app://quality:8080/index.html',
    'saint-app://user@quality/index.html',
    'saint-app://user:pw@quality/index.html',
    'not a url',
    '',
  ]) {
    eq(catalog.parseAppUrl(url), null, url || '(空串)');
  }
});

test('越界：编码过的斜杠、反斜杠、盘符、NUL、坏编码都拒绝', () => {
  for (const url of [
    'saint-app://quality/..%2F..%2Fsecret.txt',
    'saint-app://quality/a%2F..%2F..%2Fx',
    'saint-app://quality/..%5Cx',
    'saint-app://quality/modules\\..\\..\\x',
    'saint-app://quality/C:%5CWindows%5Cwin.ini',
    'saint-app://quality/C%3A%5CWindows',
    'saint-app://quality/a%00b.html',
    'saint-app://quality/%E4%B8',
  ]) {
    eq(catalog.parseAppUrl(url), null, url);
  }
  // 字面 .. 与 %2e%2e 会被 URL 解析器先消掉：结果仍落在应用根目录以内
  eq(catalog.parseAppUrl('saint-app://quality/../../etc/passwd').relPath, 'etc/passwd', '字面 ..');
  eq(catalog.parseAppUrl('saint-app://quality/%2e%2e/%2e%2e/x').relPath, 'x', '%2e%2e');
});

test('resolveAppFile：目录取 index.html，缺文件 404，越界与外链 400', () => {
  const { root, cleanup } = makeTempApps({
    'quality/index.html': '<title>门户</title>',
    'quality/modules/index.html': 'modules',
    'quality/modules/01.html': '01',
    'secret.txt': 'top secret',
  });
  try {
    let hit = catalog.resolveAppFile(root, 'saint-app://quality/');
    assert(hit.ok, '根目录应命中');
    eq(hit.file, path.join(root, 'quality', 'index.html'), '根目录 → index.html');
    eq(hit.appId, 'quality', 'appId');

    hit = catalog.resolveAppFile(root, 'saint-app://quality/modules');
    eq(hit.file, path.join(root, 'quality', 'modules', 'index.html'), '子目录 → index.html');

    hit = catalog.resolveAppFile(root, 'saint-app://quality/modules/01.html?x=1#y');
    eq(hit.file, path.join(root, 'quality', 'modules', '01.html'), '查询串不影响定位');
    eq(hit.size, 2, '文件大小');

    eq(catalog.resolveAppFile(root, 'saint-app://quality/missing.html').status, 404, '缺文件');
    eq(catalog.resolveAppFile(root, 'saint-app://english/index.html').status, 404, '没同步的应用');
    eq(catalog.resolveAppFile(root, 'saint-app://quality/..%2Fsecret.txt').status, 400, '编码越界');
    eq(catalog.resolveAppFile(root, 'saint-app://quality/../secret.txt').status, 404, '字面 .. 被消掉后只在应用目录里找');
    eq(catalog.resolveAppFile(root, 'https://quality/index.html').status, 400, '外链');
  } finally {
    cleanup();
  }
});

test('parseRange：单段 Range 给出含尾的区间，越界 416，不认识的写法忽略', () => {
  const range = (header, size = 1000) => JSON.stringify(catalog.parseRange(header, size));
  eq(range('bytes=0-99'), '{"start":0,"end":99}', '开头 100 字节');
  eq(range('bytes=0-0'), '{"start":0,"end":0}', '单字节');
  eq(range('bytes=500-'), '{"start":500,"end":999}', '到结尾');
  eq(range('bytes=900-5000'), '{"start":900,"end":999}', '尾端截到文件末');
  eq(range('bytes=-10'), '{"start":990,"end":999}', '最后 10 字节');
  eq(range('bytes=-5000'), '{"start":0,"end":999}', '后缀比文件长 → 整份');
  eq(range(' BYTES=1-2 '), '{"start":1,"end":2}', '大小写与空白');

  eq(range('bytes=1000-'), '{"unsatisfiable":true}', '起点等于长度');
  eq(range('bytes=99999999999999999999-'), '{"unsatisfiable":true}', '起点超出安全整数');
  eq(range('bytes=-0'), '{"unsatisfiable":true}', '后缀 0 字节');
  eq(range('bytes=0-', 0), '{"unsatisfiable":true}', '空文件');
  eq(range('bytes=-10', 0), '{"unsatisfiable":true}', '空文件取后缀');

  for (const header of ['bytes=99-0', 'bytes=0-99,200-299', 'bytes=-', 'bytes=a-b', 'items=0-1', '', undefined]) {
    eq(catalog.parseRange(header, 1000), null, String(header));
  }
});

test('contentTypeFor：分段响应自己报类型，扩展名不分大小写', () => {
  eq(catalog.contentTypeFor('audio/ielts/s001.mp3'), 'audio/mpeg', 'mp3');
  eq(catalog.contentTypeFor('A/INDEX.HTML'), 'text/html; charset=utf-8', '大写扩展名');
  eq(catalog.contentTypeFor('data/ielts_100.json'), 'application/json; charset=utf-8', 'json');
  eq(catalog.contentTypeFor('archive.tar.gz'), 'application/octet-stream', '不认识的扩展名');
  eq(catalog.contentTypeFor('LICENSE'), 'application/octet-stream', '没有扩展名');
  eq(catalog.contentTypeFor(undefined), 'application/octet-stream', '空值');
});

test('stableAppUrl：去掉查询串和锚点；指定应用时别家的地址给空串', () => {
  eq(
    catalog.stableAppUrl('saint-app://quality/modules/02_8d_workbench.html?from=mes#x'),
    'saint-app://quality/modules/02_8d_workbench.html',
    '去查询串'
  );
  eq(catalog.stableAppUrl('saint-app://quality/modules/02_8d_workbench.html', 'english'), '', '别家的地址');
  eq(catalog.stableAppUrl('saint-app://english/', 'english'), 'saint-app://english/', '根目录');
  eq(catalog.stableAppUrl('saint-app://quality/a%20b/%E4%B8%AD.html'), 'saint-app://quality/a%20b/%E4%B8%AD.html', '编码往返一致');
  eq(catalog.stableAppUrl('https://example.com/'), '', '外链');
  eq(catalog.stableAppUrl(undefined, 'quality'), '', '空值');
});

test('isAllowedFrameUrl：应用 iframe 只能留在内置应用里（外加 blob / data / about）', () => {
  for (const url of [
    'saint-app://quality/index.html',
    'saint-app://english/',
    'about:blank',
    'about:srcdoc',
    'blob:saint-app://quality/0b7c2f1e',
    'data:text/plain,hi',
  ]) {
    assert(catalog.isAllowedFrameUrl(url), `应放行：${url}`);
  }
  for (const url of [
    'https://example.com/',
    'http://127.0.0.1:17321/',
    'file:///C:/Windows/win.ini',
    'saint-app://evil/index.html',
    'javascript:alert(1)',
    'chrome://settings',
    '',
  ]) {
    assert(!catalog.isAllowedFrameUrl(url), `应拦下：${url}`);
  }
});

test('labelForUrl：入口报门户名，模块报标题，清单外退回文件名', () => {
  const modules = [{ file: 'modules/01_mes_weekly.html', title: '01 · MES 产品缺陷周报工作站' }];
  eq(catalog.labelForUrl('saint-app://quality/index.html', modules), '总控门户', '入口');
  eq(catalog.labelForUrl('saint-app://quality/', modules), '总控门户', '根目录');
  eq(catalog.labelForUrl('saint-app://quality/modules/01_mes_weekly.html?from=mes', modules), '01 · MES 产品缺陷周报工作站', '模块');
  eq(catalog.labelForUrl('saint-app://quality/modules/99_new.html', modules), '99_new', '清单外');
  eq(catalog.labelForUrl('saint-app://english/index.html', []), '', '英语入口不报');
  eq(catalog.labelForUrl('https://example.com/', modules), '', '外链');
});

/* ---------------- 同步时记下的信息 ---------------- */

test('extractSuiteModules：只摘 SUITE_CATALOG 里的模块，越界路径丢掉', () => {
  const js = `
    var x = 1;
    var SUITE_CATALOG = [
      { id: 'portal', group: '总控', title: '门户', sub: '总览', file: 'index.html', kw: 'home' },
      { id: '01', group: '核心', title: '01 · MES', sub: '周报', file: 'modules/01_mes_weekly.html', kw: 'mes' },
      { id: 'x', group: '坏', title: '越界', sub: '-', file: '../evil.html', kw: '' }
    ];
    var other = [{ id: 'zz', group: 'g', title: 't', sub: 's', file: 'modules/zz.html' }];
  `;
  const list = catalog.extractSuiteModules(js);
  eq(list.map((item) => item.id).join(','), 'portal,01', '模块 id');
  eq(list[1].file, 'modules/01_mes_weekly.html', 'file');
  eq(list[1].sub, '周报', 'sub');
  eq(catalog.extractSuiteModules('no catalog here').length, 0, '没有清单');
});

test('版本号：标题里的 v3.0、安装包名里的最高版本', () => {
  eq(catalog.versionFromTitle('<title>Saint 质量工程全栈指挥舱 v3.0 · 总控门户</title>'), '3.0', '标题');
  eq(catalog.versionFromTitle('<title>没有版本</title>'), '', '无版本');
  eq(
    catalog.versionFromReleaseNames(['FluentPath-v1.0.0.apk', 'FluentPath-v1.0.10.apk', 'FluentPath-v1.0.9.apk', 'notes.txt']),
    '1.0.10',
    '取最高'
  );
  eq(catalog.versionFromReleaseNames([]), '', '空目录');
  eq(catalog.compareVersions('1.10.0', '1.9.9'), 1, '按数字比较');
  eq(catalog.compareVersions('3.0', '3.0.0'), 0, '补零相等');
});

test('listApps：清单补上版本与模块；清单坏了也照样列出两个应用', () => {
  const manifest = {
    schema: catalog.MANIFEST_SCHEMA,
    apps: {
      quality: {
        version: '3.0',
        syncedAt: '2026-12-21 00:48',
        modules: [{ id: '01', group: 'g', title: '01', sub: 's', file: 'modules/01.html' }],
      },
    },
  };
  const good = makeTempApps({
    'quality/index.html': 'q',
    'manifest.json': JSON.stringify(manifest),
  });
  try {
    const list = catalog.listApps(good.root);
    eq(list.length, 2, '应用数');
    const quality = list.find((app) => app.id === 'quality');
    const english = list.find((app) => app.id === 'english');
    eq(quality.installed, true, '质量已安装');
    eq(quality.version, '3.0', '质量版本');
    eq(quality.modules.length, 1, '模块数');
    eq(quality.entry, 'index.html', 'entry');
    eq(quality.entryUrl, 'saint-app://quality/index.html', 'entryUrl');
    eq(quality.baseUrl, 'saint-app://quality/', 'baseUrl');
    eq(english.installed, false, '英语没同步');
    eq(english.version, '', '英语无版本');
  } finally {
    good.cleanup();
  }

  const bad = makeTempApps({
    'quality/index.html': 'q',
    'manifest.json': JSON.stringify({ schema: 'something-else', apps: {} }),
  });
  try {
    eq(catalog.readManifest(bad.root), null, 'schema 不对就不认');
    const list = catalog.listApps(bad.root);
    eq(list.length, 2, '清单坏了仍列出');
    eq(list[0].installed, true, '安装状态看文件');
    eq(list[0].version, '', '没有版本');
  } finally {
    bad.cleanup();
  }
});

/* ---------------- 本机同步好的 apps/ ---------------- */

// apps/ 不进仓库（见 .gitignore）：新拉下来、还没 npm run sync:apps 时跳过这两条
const testSynced = fs.existsSync(path.join(APPS_ROOT, catalog.MANIFEST_FILE))
  ? test
  : (name) => console.log(`  SKIP  ${name}（apps/ 还没同步：npm run sync:apps）`);

testSynced('apps/：两个应用都已同步，模块页都在', () => {
  const list = catalog.listApps(APPS_ROOT);
  for (const app of list) {
    assert(app.installed, `${app.id} 没同步进 apps/（npm run sync:apps）`);
    assert(app.version, `${app.id} 清单里缺版本号`);
  }
  const quality = list.find((app) => app.id === 'quality');
  assert(quality.modules.length >= 10, `质量工作站模块太少：${quality.modules.length}`);
  for (const item of quality.modules) {
    assert(fs.existsSync(path.join(APPS_ROOT, 'quality', ...item.file.split('/'))), `模块页缺失：${item.file}`);
  }
  const english = list.find((app) => app.id === 'english');
  for (const rel of ['data/ielts_100.json', 'data/kaoyan_vocab.json', 'audio/ielts/manifest.json']) {
    assert(fs.existsSync(path.join(APPS_ROOT, 'english', ...rel.split('/'))), `英语题库缺失：${rel}`);
  }
  assert(english.stats && english.stats.ieltsUnits > 0, '英语清单里缺题库规模');
});

testSynced('apps/：过得了 Gitee 门禁（单文件 ≤5MB，没有办公 / 压缩 / 脚本文件，没有 sw.js）', () => {
  const files = listFiles(APPS_ROOT);
  assert(files.length > 50, `apps/ 文件太少：${files.length}`);
  for (const { rel, stat } of files) {
    assert(!stat.isSymbolicLink(), `不该有符号链接：${rel}`);
    assert(stat.size <= MAX_FILE_BYTES, `超过 5MB：${rel}（${stat.size} 字节）`);
    assert(!BLOCKED_EXT.test(rel), `不该出现的文件类型：${rel}`);
    assert(path.basename(rel).toLowerCase() !== 'sw.js', `离线缓存脚本不该带进来：${rel}`);
  }
});

summary();
