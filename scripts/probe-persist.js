'use strict';

/**
 * 登录态持久化探针
 *
 * 分两阶段执行，中间必须真的重启进程 —— 只有跨进程才能证明「落到磁盘了」，
 * 同进程内读回只能证明内存里有。
 *
 *   electron scripts/probe-persist.js --write
 *   electron scripts/probe-persist.js --read
 *
 * 注意：必须把 userData 指到应用真实使用的目录，否则测的是 Electron 默认目录，
 * 结论对真实应用不成立。
 */

const { app, BrowserWindow, session } = require('electron');
const path = require('path');

const REAL_USER_DATA = path.join(app.getPath('appData'), 'deepseek-floatball');
app.setPath('userData', REAL_USER_DATA);

const MODE = process.argv.includes('--write')
  ? 'write'
  : process.argv.includes('--clean')
  ? 'clean'
  : 'read';
const KEY = '__floatball_persist_probe';
/** 固定值：曾经用 argv 拼过，结果 --read 那轮把期望值也改了，误报 LOST */
const VAL = 'probe-value-v1';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

app.whenReady().then(async () => {
  console.log('userData :', REAL_USER_DATA);
  console.log('mode     :', MODE);

  const ses = session.fromPartition('persist:deepseek');

  const win = new BrowserWindow({
    show: false,
    width: 1000,
    height: 700,
    webPreferences: { partition: 'persist:deepseek', contextIsolation: true, sandbox: true },
  });
  win.webContents.setUserAgent(
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36'
  );

  try {
    await win.loadURL('https://chat.deepseek.com/');
  } catch (e) {
    console.log('load error:', e.message);
  }
  await sleep(2500);

  if (MODE === 'clean') {
    await win.webContents.executeJavaScript(
      `localStorage.removeItem(${JSON.stringify(KEY)})`,
      true
    );
    const left = await win.webContents.executeJavaScript(
      `localStorage.getItem(${JSON.stringify(KEY)})`,
      true
    );
    console.log('clean ->', left === null ? 'REMOVED' : JSON.stringify(left));
  } else if (MODE === 'write') {
    const prev = await win.webContents.executeJavaScript(
      `(() => { const p = localStorage.getItem(${JSON.stringify(KEY)}); 
                localStorage.setItem(${JSON.stringify(KEY)}, ${JSON.stringify(VAL)});
                return p; })()`,
      true
    );
    console.log('previous value:', JSON.stringify(prev));
    console.log('wrote value   :', JSON.stringify(VAL));

    // 落盘：localStorage 由 Chromium 异步刷写，不等这一下，重启后可能读不到
    try {
      await ses.cookies.flushStore();
    } catch (_) {}
    await sleep(2500);
  } else {
    const value = await win.webContents.executeJavaScript(
      `localStorage.getItem(${JSON.stringify(KEY)})`,
      true
    );
    console.log('read value    :', JSON.stringify(value));

    // 只报凭据的存在性与长度，不打印原文：
    // 令牌一旦进了控制台/日志文件，就等于多了一份泄露面。
    const tokenInfo = await win.webContents.executeJavaScript(
      `(() => {
         try {
           const raw = localStorage.getItem('userToken');
           if (!raw) return { present: false };
           let len = raw.length;
           try {
             const v = JSON.parse(raw).value;
             if (typeof v === 'string') len = v.length;
             else return { present: false, note: 'value-not-string' };
           } catch (e) { /* 非 JSON 就按原文长度 */ }
           return { present: true, len: len };
         } catch (e) { return { present: false, error: String(e) }; }
       })()`,
      true
    );
    const href = await win.webContents.executeJavaScript('location.href', true);
    console.log(
      'userToken     :',
      tokenInfo.present ? `present (${tokenInfo.len} chars, 原文不打印)` : 'absent'
    );
    console.log('current url   :', href);
    console.log('');
    console.log(value === VAL ? 'RESULT: PERSISTED' : 'RESULT: LOST');
  }

  win.destroy();
  app.exit(0);
});
