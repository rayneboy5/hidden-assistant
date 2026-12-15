'use strict';

/**
 * 登录态保管的端到端探针（一次性验收工具，不是运行时代码）
 *
 * 验的是真链路：preload（document-start）把备份写回 localStorage，
 * 以及页面里的新 token 能被主进程抄进备份。
 *
 * 关键：用独立的 userData + 独立 partition（deepseek-authtest），
 * 绝不碰用户真实的登录态 —— 拿假 token 写进真实分区会把人踢下线。
 *
 * 用法：node scripts/run.js scripts/probe-auth.js
 */

const fs = require('fs');
const path = require('path');
const { app, BrowserWindow, ipcMain } = require('electron');

const ROOT = path.resolve(__dirname, '..');
const UD = path.join(ROOT, '_tmp', 'ud-auth');
const VAULT = path.join(UD, 'auth-vault.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 必须在 whenReady 之前改，否则 Chromium 已经按默认目录初始化完了
app.setPath('userData', UD);
fs.mkdirSync(UD, { recursive: true });
try {
  fs.unlinkSync(VAULT);
} catch (_) {}

const { createAuthKeeper } = require(path.join(ROOT, 'src', 'main', 'auth.js'));

const FAKE = 'PROBE_TOKEN_' + Date.now();
const FAKE_VALUE = JSON.stringify({ value: FAKE, __version: '0' });

let win = null;

app.whenReady().then(async () => {
  let failures = 0;
  const ok = (cond, label, extra) => {
    console.log((cond ? '  PASS  ' : '  FAIL  ') + label + (extra ? '  ' + extra : ''));
    if (!cond) failures += 1;
  };

  const keeper = createAuthKeeper({
    getWebContents: () => (win && !win.webContents.isDestroyed() ? win.webContents : null),
    file: VAULT,
    logger: (...a) => console.log('    [auth]', ...a),
  });

  // 先造一份备份，模拟「上一次登录成功后被抄下来」
  keeper.saveForTest({ userToken: FAKE_VALUE, smidV2: 'probe-device' });
  ok(Boolean(keeper.getVault()), '备份写入成功', VAULT.replace(ROOT, '.'));

  // preload 会在 document-start 用这个同步通道取备份
  ipcMain.on('page:auth-vault', (event) => {
    event.returnValue = keeper.snapshotForPage();
  });

  win = new BrowserWindow({
    show: false,
    width: 900,
    height: 700,
    webPreferences: {
      partition: 'persist:deepseek-authtest',
      preload: path.join(ROOT, 'src', 'preload', 'page.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  win.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
  );

  console.log('\n  加载 chat.deepseek.com（独立分区，不影响真实登录态）…');
  try {
    await win.loadURL('https://chat.deepseek.com/');
  } catch (err) {
    console.log('  loadURL 失败:', err.message);
  }
  await sleep(1500);

  const readAfterBoot = await win.webContents.executeJavaScript(
    `(() => {
       try {
         return {
           token: localStorage.getItem('userToken') || '',
           smid: localStorage.getItem('smidV2') || '',
         };
       } catch (e) { return { token: 'ERR', smid: '' }; }
     })()`,
    true
  );

  // 设备号是「页面自己不会动」的键：它还在，就证明 preload 确实赶在页面脚本之前写进去了。
  // userToken 则会被 DeepSeek 自己的失效校验覆盖 —— 我们喂的是假 token，必然判无效，
  // 它被写成 null 是预期行为（也反过来说明页面确实读到了这个键）。
  ok(readAfterBoot.smid === 'probe-device', 'preload 在 document-start 注入成功（设备号留住了）', readAfterBoot.smid);
  const tokenCleared = !readAfterBoot.token || /"value"\s*:\s*null/.test(readAfterBoot.token);
  ok(
    readAfterBoot.token === FAKE_VALUE || tokenCleared,
    '假 token 走完了页面校验（被清成 null 属预期）',
    readAfterBoot.token.slice(0, 46)
  );

  // 反向：页面里登录成功写了新 token，主进程要能抄走
  const NEW = 'PROBE_TOKEN_NEW_' + Date.now();
  await win.webContents.executeJavaScript(
    `localStorage.setItem('userToken', JSON.stringify({ value: '${NEW}', __version: '0' }))`,
    true
  );
  await keeper.tick();
  const vault = keeper.getVault();
  const saved = vault && JSON.parse(vault.values.userToken || '{}').value;
  ok(saved === NEW, '页面里的新凭据被抄进备份', String(saved).slice(0, 32));

  // 落盘检查：文件要真的在磁盘上（重启后靠它）
  const onDisk = fs.existsSync(VAULT) ? JSON.parse(fs.readFileSync(VAULT, 'utf8')) : null;
  ok(
    Boolean(onDisk && onDisk.values && onDisk.values.userToken),
    '备份已落盘（重启后仍可读）',
    onDisk ? 'savedAt=' + new Date(onDisk.savedAt).toISOString().slice(0, 19) : '-'
  );

  // 清理：探针自己造的假凭据不能留在任何地方
  keeper.dropForTest();
  ok(!fs.existsSync(VAULT), '探针清理：备份文件已删除');

  console.log('\n  结果：' + (failures ? failures + ' 项失败' : '全部通过'));
  app.exit(failures ? 1 : 0);
});
