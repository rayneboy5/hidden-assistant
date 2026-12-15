'use strict';

/**
 * T30 验收：多 AI 站点与屏幕翻转的纯逻辑部分
 *
 * 覆盖 AC-83（三家站点可切、各自独立分区）、AC-85（状态迁移不丢用户设置）、
 * AC-86（翻屏脚本按 mode 生成、输出解析容错）。
 *
 * 这里只测「不碰 Electron 就能断言的部分」：
 * 真正的视图切换与登录态在 selftest 里跑（要真的建 WebContentsView）。
 */

const fs = require('fs');
const path = require('path');
const { test, summary } = require('./harness');

const sites = require('../src/main/sites');
const state = require('../src/main/state');
const flip = require('../src/main/screen-flip');

const TMP_DIR = path.join(__dirname, '..', '.tmp-test');
const FILE = path.join(TMP_DIR, 'state-sites.json');

function clean() {
  try {
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  } catch (_) {
    /* 清理失败不影响断言 */
  }
}

clean();
console.log('\n[sites.test]');

/* ---------------- 站点表 ---------------- */

test('AC-83 三家站点齐全，id / 名称 / 入口都不为空', () => {
  const ids = sites.SITES.map((s) => s.id);
  if (ids.length !== 3) throw new Error(`应有 3 家，实际 ${ids.length}`);
  for (const want of ['deepseek', 'doubao', 'qianwen']) {
    if (!ids.includes(want)) throw new Error(`缺少站点 ${want}`);
  }
  for (const s of sites.SITES) {
    if (!s.label || !s.short) throw new Error(`${s.id} 缺少显示名`);
    if (!/^https:\/\//.test(s.home)) throw new Error(`${s.id} 入口不是 https: ${s.home}`);
    if (!s.probeUrl) throw new Error(`${s.id} 缺少探活地址`);
  }
});

test('AC-83 每个站点一个独立分区，且都以 persist: 开头', () => {
  const parts = sites.SITES.map((s) => s.partition);
  if (new Set(parts).size !== parts.length) throw new Error('分区名重复，登录态会串味');
  for (const p of parts) {
    if (!p.startsWith('persist:')) throw new Error(`分区不持久化: ${p}`);
  }
});

test('AC-83 升级不丢登录：deepseek 分区名必须保持 persist:deepseek', () => {
  const ds = sites.getSite('deepseek');
  if (ds.partition !== 'persist:deepseek') {
    throw new Error(`改了分区名等于让老用户掉登录，实际 ${ds.partition}`);
  }
});

test('AC-83 脏站点 id 一律回退 deepseek，不会把界面切空', () => {
  for (const bad of [undefined, null, '', 'gpt4', 123, {}, 'DOUBAO']) {
    if (sites.normalizeSite(bad) !== 'deepseek') {
      throw new Error(`脏值 ${String(bad)} 没有回退到 deepseek`);
    }
  }
  if (sites.normalizeSite('doubao') !== 'doubao') throw new Error('合法 id 被改掉了');
});

test('AC-83 域名白名单：站内与登录域放行，外链拦截', () => {
  const ds = sites.getSite('deepseek');
  if (!sites.isHostAllowed(ds, 'chat.deepseek.com')) throw new Error('DeepSeek 子域被拦');
  if (sites.isHostAllowed(ds, 'evil-deepseek.com')) throw new Error('相似域名被误放行');

  const db = sites.getSite('doubao');
  if (!sites.isHostAllowed(db, 'www.doubao.com')) throw new Error('豆包主域被拦');

  // 千问的登录会跳阿里系域：不放行就永远登不进去
  const qw = sites.getSite('qianwen');
  for (const h of ['www.qianwen.com', 'passport.aliyun.com', 'login.taobao.com']) {
    if (!sites.isHostAllowed(qw, h)) throw new Error(`千问登录域被拦: ${h}`);
  }
  if (sites.isHostAllowed(qw, 'example.com')) throw new Error('外链没被拦');
});

test('AC-83 只有 DeepSeek 需要 localStorage 备份（其余靠 Cookie）', () => {
  const ds = sites.getSite('deepseek');
  if (!ds.authKeys || ds.authKeys[0] !== 'userToken') {
    throw new Error('DeepSeek 的凭据主键应是 userToken');
  }
  for (const id of ['doubao', 'qianwen']) {
    const s = sites.getSite(id);
    if (!Array.isArray(s.authKeys) || s.authKeys.length !== 0) {
      throw new Error(`${id} 不该逐键备份，应交给 Cookie`);
    }
  }
});

/* ---------------- 状态迁移 ---------------- */

test('AC-85 v5 旧文件读入后默认落在 DeepSeek，其它设置原样保留', () => {
  fs.mkdirSync(TMP_DIR, { recursive: true });
  fs.writeFileSync(
    FILE,
    JSON.stringify({
      version: 5,
      ball: { x: 300, y: 200 },
      revealCorner: 'top-right',
      selectionBallStyle: 'halo',
      minimalMode: true,
    }),
    'utf8'
  );

  const loaded = state.loadState(FILE);
  if (loaded.version !== state.STATE_VERSION) throw new Error('版本没有升到当前值');
  if (loaded.activeSite !== 'deepseek') throw new Error(`activeSite 应为 deepseek，实际 ${loaded.activeSite}`);
  if (loaded.primarySite !== 'deepseek') throw new Error('primarySite 应回退 deepseek');
  if (loaded.revealCorner !== 'top-right') throw new Error('旧设置被迁移弄丢了');
  if (loaded.selectionBallStyle !== 'halo') throw new Error('选区球外观被迁移弄丢了');
});

test('AC-85 当前站点与主力 AI 可持久化，且脏值回退', () => {
  state.saveState(FILE, { activeSite: 'doubao', primarySite: 'qianwen' });
  const loaded = state.loadState(FILE);
  if (loaded.activeSite !== 'doubao') throw new Error(`activeSite 未保存: ${loaded.activeSite}`);
  if (loaded.primarySite !== 'qianwen') throw new Error(`primarySite 未保存: ${loaded.primarySite}`);

  state.saveState(FILE, { activeSite: 'bogus', primarySite: null });
  const dirty = state.loadState(FILE);
  if (dirty.activeSite !== 'deepseek' || dirty.primarySite !== 'deepseek') {
    throw new Error('脏站点值没有回退');
  }
});

/* ---------------- 屏幕翻转 ---------------- */

test('AC-86 三种模式各自生成脚本，别的值一律按 status 处理', () => {
  for (const mode of ['status', 'toggle', 'restore']) {
    const script = flip.buildScript(mode);
    if (!script.includes(`[ScreenFlip]::Run("${mode}")`)) {
      throw new Error(`${mode} 没有被写进脚本`);
    }
    if (!script.includes('Add-Type -TypeDefinition')) throw new Error('缺 Add-Type');
    if (!script.includes('DEVMODE')) throw new Error('缺 DEVMODE 结构');
  }

  const fallback = flip.buildScript('rm -rf /');
  if (!fallback.includes('[ScreenFlip]::Run("status")')) {
    throw new Error('非法模式没有回退到只读 status');
  }
});

test('AC-86 脚本里不能出现 $ 插值风险（防 PowerShell 展开）', () => {
  // here-string 里 $ 会被 PowerShell 当变量，C# 代码必须一个都没有
  const script = flip.buildScript('toggle');
  const dollar = script.split('$').length - 1;
  if (dollar < 2) throw new Error('脚本里连 $src / $ErrorActionPreference 都没有，拼装可能坏了');
  for (const line of script.split('\r\n')) {
    // PowerShell 自己的语句行允许 $；要查的是夹在中间的 C# 源码
    if (/^\$|^\[|^Add-Type/.test(line)) continue;
    if (line.includes('$')) {
      throw new Error(`C# 代码里出现 $，会被 PowerShell 展开: ${line.slice(0, 60)}`);
    }
  }
});

test('AC-86 DEVMODEW 大小断言存在（结构错位时拒绝改显示设置）', () => {
  const script = flip.buildScript('toggle');
  if (!script.includes('if (size != 220)')) throw new Error('缺少 220 字节的守卫');
  if (!script.includes('DEVMODE_SIZE')) throw new Error('缺少 DEVMODE_SIZE 错误码');
  if (flip.DEVMODE_SIZE !== 220) throw new Error('常量应是 220');
});

test('AC-86 翻转不写注册表（flags 必须是 0）', () => {
  const script = flip.buildScript('toggle');
  if (script.includes('CDS_UPDATEREGISTRY')) {
    throw new Error('用了 CDS_UPDATEREGISTRY，用户重启后桌面还是倒的');
  }
  if (!script.includes('ChangeDisplaySettingsEx(name, ref dm, IntPtr.Zero, 0, IntPtr.Zero)')) {
    throw new Error('ChangeDisplaySettingsEx 的 flags 不是 0');
  }
});

test('AC-86 输出解析：能从噪声里抠出 JSON，坏输出返回 null', () => {
  const ok = flip.parseOutput('WARNING: something\r\n{"ok":true,"mode":"status","displays":[]}\r\n');
  if (!ok || ok.ok !== true) throw new Error('正常输出没解析出来');

  const noisy = flip.parseOutput('{"ok":false,"error":"NO_DISPLAY"}');
  if (!noisy || noisy.error !== 'NO_DISPLAY') throw new Error('失败输出没解析出来');

  if (flip.parseOutput('') !== null) throw new Error('空输出应返回 null');
  if (flip.parseOutput('not json at all') !== null) throw new Error('非 JSON 应返回 null');
  if (flip.parseOutput('{broken') !== null) throw new Error('坏 JSON 应返回 null');
});

test('AC-86 最近一次结果可用于托盘勾选态，且初始化时为空', () => {
  const f = flip.createScreenFlip();
  if (f.getLast() !== null) throw new Error('还没跑过就有结果');
  if (f.isFlipped()) throw new Error('还没跑过就判定已翻转');
  if (typeof f.toggle !== 'function' || typeof f.restore !== 'function') {
    throw new Error('缺 toggle / restore');
  }
});

clean();
summary();
